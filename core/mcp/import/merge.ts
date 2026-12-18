/**
 * Strategy-agnostic merge helpers (#1348). Operate purely on the canonical
 * `MCPConfig` a strategy produces, so they don't care which client the servers
 * came from. The UI uses `planImport` to split incoming servers into
 * conflict-free additions vs. id collisions, then drives the per-conflict
 * resolution (overwrite / skip / rename) and calls the add/update endpoints.
 */
import { isRecord } from "../../json/isRecord.js";
import {
  INSPECTOR_FIELD_KEYS,
  inspectorSettingsToStoredFields,
  storedFieldsToInspectorSettings,
  stripInspectorFields,
} from "../serverList.js";
import type {
  InspectorServerSettings,
  MCPConfig,
  MCPServerConfig,
  StoredMCPServer,
} from "../types.js";

/** How the user chose to resolve a single id collision. */
export type ConflictResolution = "overwrite" | "skip" | "rename";

/** One incoming server whose id already exists in the current catalog. */
export interface ImportConflict {
  id: string;
  config: StoredMCPServer;
}

/** One incoming server whose id is free to add as-is. */
export interface ImportAddition {
  id: string;
  config: StoredMCPServer;
}

export interface ImportPlan {
  /** Servers whose ids are not yet taken — safe to add directly. */
  additions: ImportAddition[];
  /** Servers whose ids collide with an existing one — need a resolution. */
  conflicts: ImportConflict[];
}

/**
 * Split an incoming config into conflict-free additions and id collisions
 * against the set of ids already present. Order of the source map is preserved.
 */
export function planImport(
  incoming: MCPConfig,
  existingIds: readonly string[],
): ImportPlan {
  const taken = new Set(existingIds);
  const additions: ImportAddition[] = [];
  const conflicts: ImportConflict[] = [];
  for (const [id, config] of Object.entries(incoming.mcpServers)) {
    if (taken.has(id)) conflicts.push({ id, config });
    else additions.push({ id, config });
  }
  return { additions, conflicts };
}

/** Whether `value` is an object whose values are all strings. */
function isStringRecord(value: unknown): value is Record<string, string> {
  return (
    isRecord(value) && Object.values(value).every((v) => typeof v === "string")
  );
}

/**
 * Whether `value` is a `metadata` the conversion reads in full: an object, or
 * the `{ key, value }` rows it was before #1910.
 */
function isMetadata(value: unknown): boolean {
  if (!Array.isArray(value)) return isRecord(value);
  return value.every((row) => isRecord(row) && typeof row.key === "string");
}

/** An imported entry in the two parts `/api/servers` takes. */
export interface ImportedServer {
  config: MCPServerConfig;
  /** Absent when the source entry carried no Inspector field. */
  settings?: InspectorServerSettings;
}

/**
 * Split an imported entry into its transport `config` and the `settings` that
 * carry its Inspector fields (`headers`, `oauth`, timeouts, …). The route
 * strips those fields from a `config`, because only `settings` is validated, so
 * an entry sent whole loses them (#3277).
 *
 * `existing` is the settings of the server being overwritten. Settings are
 * replaced as a whole on write, so each field the source lacks is taken from
 * there; a field the source has wins outright.
 *
 * Throws when `headers`, `oauth` or `metadata` has the wrong shape. Converting
 * one would drop it, so the route could not reject it and an overwrite would
 * clear the existing value. The message leaves the value out, since it may be a
 * credential.
 */
export function splitImportedServer(
  entry: StoredMCPServer,
  existing?: InspectorServerSettings,
): ImportedServer {
  const config = stripInspectorFields(entry);
  const fields = Object.fromEntries(
    Object.entries(entry).filter(([key]) =>
      (INSPECTOR_FIELD_KEYS as ReadonlySet<string>).has(key),
    ),
  );
  if (Object.keys(fields).length === 0) return { config };
  if (fields.headers !== undefined && !isStringRecord(fields.headers)) {
    throw new Error("`headers` must be an object whose values are all strings");
  }
  if (fields.oauth !== undefined && !isRecord(fields.oauth)) {
    throw new Error("`oauth` must be an object");
  }
  if (fields.metadata !== undefined && !isMetadata(fields.metadata)) {
    throw new Error("`metadata` must be an object");
  }
  return {
    config,
    settings: storedFieldsToInspectorSettings({
      ...(existing && inspectorSettingsToStoredFields(existing)),
      ...fields,
      // Settings mirror a stdio server's `env` and `cwd`, and a later settings
      // save writes the mirror back, so it has to hold the imported values.
      ...("command" in config && { env: config.env, cwd: config.cwd }),
    }),
  };
}

/**
 * Produce an id derived from `base` that isn't in `taken`. Tries `base`,
 * `base-2`, `base-3`, … and sanitizes `base` to the allowed id charset
 * (`[A-Za-z0-9_-]`) first so a renamed id always validates server-side.
 */
export function uniqueId(base: string, taken: readonly string[]): string {
  const takenSet = new Set(taken);
  const cleaned =
    base.replace(/[^A-Za-z0-9_-]/g, "-").replace(/^-+|-+$/g, "") || "server";
  if (!takenSet.has(cleaned)) return cleaned;
  for (let n = 2; ; n++) {
    const candidate = `${cleaned}-${n}`;
    if (!takenSet.has(candidate)) return candidate;
  }
}
