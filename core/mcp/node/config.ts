/**
 * Node-side server config resolution for the runners: parsing CLI server flags,
 * reading and seeding the `mcp.json` catalog or a read-only `--config` file,
 * and applying ad-hoc overrides. Uses `fs`, so it is kept out of the
 * browser-safe core/mcp/config.ts.
 */

import { existsSync, mkdirSync, readFileSync, writeFileSync } from "fs";
import { dirname, resolve } from "path";
import { getDefaultMcpConfigPath } from "../../storage/store-io.js";
import type {
  MCPConfig,
  MCPServerConfig,
  StdioServerConfig,
  SseServerConfig,
  StreamableHttpServerConfig,
} from "../types.js";
import { isProtocolEra, normalizeServerType } from "../serverList.js";
import { isSkillCatalogLimit } from "../../extension/skills/conformance.js";
import type { ServerProtocolEra } from "../types.js";
import { toRecord } from "../../json/jsonUtils.js";
import { getOwnEntry } from "../../storage/own-entry.js";
import { assertServerUrlScheme } from "../config.js";
// The refusals below are of the command line itself (a malformed `-e` /
// `--header` pair, conflicting target flags, an unknown `--server`), so they
// carry the CLI's `usage` envelope code like every other one (#3138). The
// module is a leaf with no Node-only imports of its own.
import { UsageError } from "../../cli/exit-codes.js";

/**
 * Options object passed to resolveServerConfigs by runners (parsed from argv).
 * Core exports this type so runners can type the subset they pass in.
 */
export interface ServerConfigOptions {
  /**
   * Writable catalog file (`--catalog` / `MCP_CATALOG_PATH`): seeded as an empty
   * catalog if it doesn't exist, then served. This is the slot the no-flag
   * default (`~/.mcp-inspector/mcp.json`) fills. Wins over `configPath`.
   */
  catalogPath?: string;
  /**
   * Read-only session file (`--config`): served as-is and never written, seeded,
   * or migrated. Errors if absent (so a typo'd path is a clear error, not a
   * silently empty list). Used when `catalogPath` is unset.
   */
  configPath?: string;
  serverName?: string;
  /** Command + args for stdio, or [url] for SSE/HTTP. Positional / args after -- */
  target?: string[];
  transport?: "stdio" | "sse" | "http";
  serverUrl?: string;
  cwd?: string;
  env?: Record<string, string>;
}

/**
 * Parse KEY=VALUE into a record. Used as Commander option coerce/accumulator for -e.
 * Pure function; no Commander dependency.
 *
 * Only the key must be non-empty: `KEY=` sets `KEY` to the empty string, as a
 * config file's `"env": { "KEY": "" }` already does (#3069, #3066). A missing
 * `=` is still rejected, since `KEY` alone names no value at all.
 */
export function parseKeyValuePair(
  value: string,
  previous: Record<string, string> = {},
): Record<string, string> {
  const parts = value.split("=");
  const key = parts[0] ?? "";
  const val = parts.slice(1).join("=");

  if (!key || parts.length < 2) {
    throw new UsageError(
      `Invalid parameter format: ${value}. Use key=value format.`,
    );
  }

  return { ...previous, [key]: val };
}

/**
 * Parse "HeaderName: Value" into a record. Used as Commander option coerce/accumulator for --header.
 * Pure function; no Commander dependency.
 *
 * Only the name must be non-empty: `X-Empty:` sends an empty field value,
 * which HTTP allows (RFC 9110 §5.5) (#3069).
 */
export function parseHeaderPair(
  value: string,
  previous: Record<string, string> = {},
): Record<string, string> {
  const colonIndex = value.indexOf(":");

  if (colonIndex === -1) {
    throw new UsageError(
      `Invalid header format: ${value}. Use "HeaderName: Value" format.`,
    );
  }

  const key = value.slice(0, colonIndex).trim();
  const val = value.slice(colonIndex + 1).trim();

  if (key === "") {
    throw new UsageError(
      `Invalid header format: ${value}. Use "HeaderName: Value" format.`,
    );
  }

  return { ...previous, [key]: val };
}

/**
 * Validate a `--protocol-era` value. Used as the Commander option coerce for
 * all three clients, so an ad-hoc launch can pick the era without writing an
 * `mcp.json` entry for it (#2208). Pure function; no Commander dependency.
 */
export function parseProtocolEra(value: string): ServerProtocolEra {
  if (!isProtocolEra(value)) {
    throw new UsageError(
      `Invalid protocol era: ${value}. Valid eras are: legacy, auto, modern`,
    );
  }
  return value;
}

/**
 * Build the Commander coerce for a skills-catalog budget flag
 * (`--skill-catalog-max-skills` / `--skill-catalog-max-bytes`), so the CLI and
 * TUI can set the per-server budget the web exposes in Server Settings (#2420).
 * Accepts only a plain run of decimal digits denoting a positive safe integer —
 * the values {@link isSkillCatalogLimit} keeps when it reads `mcp.json` — so
 * `0`, `-1`, `1.5`, `1e3` and `0x10` are rejected up front, rather than falling
 * back to the default the way a hand-edited file value does. `flag` names the
 * option in the error. Pure function; no Commander dependency.
 */
export function skillCatalogLimitParser(
  flag: string,
): (value: string) => number {
  return (value: string): number => {
    const trimmed = value.trim();
    const n = /^\d+$/.test(trimmed) ? Number(trimmed) : NaN;
    if (!isSkillCatalogLimit(n)) {
      throw new UsageError(
        `Invalid ${flag}: ${value}. Expected a positive integer written as plain decimal digits, at most ${Number.MAX_SAFE_INTEGER}.`,
      );
    }
    return n;
  };
}

/** On-disk contents of a freshly seeded empty catalog (pretty-printed). */
const EMPTY_CATALOG_CONTENT = `${JSON.stringify({ mcpServers: {} }, null, 2)}\n`;

/**
 * Write an empty catalog (`{ "mcpServers": {} }`) to `resolvedPath`, creating
 * parent directories. Seeds a writable catalog on first run so CLI/TUI match
 * the web backend instead of erroring on a missing default file.
 */
function seedEmptyCatalog(resolvedPath: string): void {
  mkdirSync(dirname(resolvedPath), { recursive: true });
  writeFileSync(resolvedPath, EMPTY_CATALOG_CONTENT, { mode: 0o600 });
}

/**
 * Read the raw contents of a server-list file. A missing *writable* catalog is
 * seeded as an empty catalog and its contents returned; a missing *read-only*
 * config throws so a typo'd path is a clear error, not a silently empty list.
 */
function readServerListContent(configPath: string, writable: boolean): string {
  const resolvedPath = resolve(process.cwd(), configPath);
  if (!existsSync(resolvedPath)) {
    if (writable) {
      seedEmptyCatalog(resolvedPath);
      return EMPTY_CATALOG_CONTENT;
    }
    throw new Error(`Config file not found: ${resolvedPath}`);
  }
  return readFileSync(resolvedPath, "utf-8");
}

/**
 * Loads and validates an MCP servers configuration file.
 * Seeds an empty catalog when `writable` and the file is missing; otherwise a
 * missing file throws. Normalizes each server's type (missing → "stdio",
 * "http" → "streamable-http").
 *
 * @param configPath - Path to the config file (relative to process.cwd() or absolute)
 * @param writable - true for a `--catalog`/default source (seed-if-missing); false for `--config` (error-if-missing)
 * @returns The parsed MCPConfig with normalized server types
 * @throws Error if a read-only file is missing, or any file cannot be loaded, parsed, or is invalid
 */
function loadMcpServersConfig(
  configPath: string,
  writable: boolean,
): MCPConfig {
  try {
    const configContent = readServerListContent(configPath, writable);
    const config = JSON.parse(configContent) as MCPConfig;

    if (!config.mcpServers) {
      throw new Error("Configuration file must contain an mcpServers element");
    }

    const normalizedServers: Record<string, MCPServerConfig> = {};
    for (const [name, raw] of Object.entries(config.mcpServers)) {
      normalizedServers[name] = normalizeServerType(toRecord(raw));
    }
    return { ...config, mcpServers: normalizedServers };
  } catch (error) {
    if (error instanceof Error) {
      throw new Error(`Error loading configuration: ${error.message}`, {
        cause: error,
      });
    }
    throw new Error("Error loading configuration: Unknown error", {
      cause: error,
    });
  }
}

/**
 * Loads a single server config from an MCP config file by name.
 * Delegates to loadMcpServersConfig (file existence and type normalization are done there).
 *
 * The lookup is an own-property read (`getOwnEntry`): `serverName` is user
 * input, and a bare `mcpServers[serverName]` resolves an absent `constructor`
 * or `toString` to the inherited `Object.prototype` member, which then fails
 * downstream with an unrelated error instead of "not found" (#2537).
 */
function loadServerFromConfig(
  configPath: string,
  serverName: string,
  writable: boolean,
): MCPServerConfig {
  const config = loadMcpServersConfig(configPath, writable);
  const server = getOwnEntry(config.mcpServers, serverName);
  if (!server) {
    const available = Object.keys(config.mcpServers).join(", ");
    throw new UsageError(
      `Server '${serverName}' not found in config file. Available servers: ${available}`,
    );
  }
  return server;
}

/**
 * Build one MCPServerConfig from ad-hoc options (no config file).
 *
 * The target is decided before the transport, and a contradiction between
 * flags is refused rather than resolved by precedence (#2611): a positional
 * target next to `--server-url` names two servers, and `--transport stdio`
 * next to a URL names a transport that URL cannot use. Either used to be
 * dropped silently in favour of the URL. Path sniffing (`/mcp`, `/sse`) runs
 * only when `--transport` was absent, so a given transport is never reported
 * as missing.
 */
function buildConfigFromOptions(options: ServerConfigOptions): MCPServerConfig {
  const target = options.target ?? [];
  const first = target[0];
  const rest = target.slice(1);

  if (first && options.serverUrl) {
    throw new UsageError(
      `Cannot combine a positional target (${first}) with --server-url (${options.serverUrl}). Pass one or the other.`,
    );
  }

  const urlFromTarget =
    first && (first.startsWith("http://") || first.startsWith("https://"))
      ? first
      : null;
  const url = urlFromTarget ?? options.serverUrl ?? null;

  if (url) {
    // A URL that does not parse is a bad flag value (#3138). Checked here, not
    // left to the `new URL` below, which an explicit --transport skips and
    // which would throw a plain TypeError reported as the `error` catch-all.
    // The value is left out of the message: envelope redaction only finds
    // well-formed http(s) URLs, so a malformed one carrying a token in its
    // query would reach stderr verbatim.
    if (!URL.canParse(url)) {
      throw new UsageError(
        "Invalid server URL: it does not parse as a URL. Use an http:// or https:// URL.",
      );
    }
    assertServerUrlScheme(url);
    if (rest.length > 0) {
      throw new UsageError(
        "Arguments cannot be passed to a URL-based MCP server.",
      );
    }
    if (options.transport === "stdio") {
      throw new UsageError(
        `stdio transport cannot be used with a URL (${url}). Use --transport http or --transport sse, or pass a local command instead.`,
      );
    }
    let transportType: "sse" | "streamable-http";
    const t =
      options.transport === "http" ? "streamable-http" : options.transport;
    if (t === "sse" || t === "streamable-http") {
      transportType = t;
    } else if (t) {
      throw new UsageError(
        `Invalid transport type: ${t}. Valid types are: sse, http, stdio`,
      );
    } else {
      const u = new URL(url);
      if (u.pathname.endsWith("/mcp")) {
        transportType = "streamable-http";
      } else if (u.pathname.endsWith("/sse")) {
        transportType = "sse";
      } else {
        throw new UsageError(
          `Transport type not specified and could not be determined from URL: ${url}.`,
        );
      }
    }
    if (transportType === "sse") {
      const config: SseServerConfig = { type: "sse", url };
      return config;
    }
    const config: StreamableHttpServerConfig = { type: "streamable-http", url };
    return config;
  }

  if (target.length === 0 || !first) {
    throw new UsageError(
      "Target is required. Specify a URL or a command to execute.",
    );
  }

  if (options.transport && options.transport !== "stdio") {
    throw new UsageError(
      "Only stdio transport can be used with local commands.",
    );
  }

  const config: StdioServerConfig = { type: "stdio", command: first };
  if (rest.length > 0) config.args = rest;
  if (options.env && Object.keys(options.env).length > 0)
    config.env = options.env;
  if (options.cwd?.trim()) config.cwd = options.cwd.trim();
  return config;
}

/** Apply env/cwd overrides to a stdio config. SSE / streamable-http configs
 * carry no overridable per-request fields here — custom headers live in
 * `InspectorServerSettings.headers` (the persisted per-server settings node),
 * not on `MCPServerConfig`. */
export function applyOverrides(
  config: MCPServerConfig,
  overrides: {
    env?: Record<string, string>;
    cwd?: string;
  },
): MCPServerConfig {
  if (config.type === "stdio") {
    const c = { ...config } as StdioServerConfig;
    if (overrides.env && Object.keys(overrides.env).length > 0) {
      c.env = { ...(c.env ?? {}), ...overrides.env };
    }
    if (overrides.cwd?.trim()) c.cwd = overrides.cwd.trim();
    return c;
  }
  return config;
}

export type ResolveServerConfigsMode = "single" | "multi";

export function hasAdHocServerOptions(options: ServerConfigOptions): boolean {
  return (
    (options.target != null && options.target.length > 0) ||
    Boolean(options.transport) ||
    Boolean(options.serverUrl?.trim())
  );
}

/**
 * Identify the active server-list source and whether it's writable.
 * `--catalog` (writable: seeded if missing) wins over `--config` (read-only:
 * served as-is, never seeded/written). Returns null when neither is set
 * (ad-hoc / no source).
 */
export function resolveServerSource(
  options: ServerConfigOptions,
): { path: string; writable: boolean } | null {
  if (options.catalogPath?.trim()) {
    return { path: options.catalogPath, writable: true };
  }
  if (options.configPath?.trim()) {
    return { path: options.configPath, writable: false };
  }
  return null;
}

export interface ServerSourceFlags {
  hasCatalog: boolean;
  hasConfig: boolean;
  hasAdHoc: boolean;
}

/**
 * Validate the `--catalog` / `--config` / ad-hoc combination shared by all
 * runners (mirrors the *source-selection* portion of the web `run-web` conflict
 * matrix). It deliberately omits web's `--header` + `--catalog`/`--config`
 * rejection: unlike web, the CLI/TUI merge `--header` into per-server settings
 * (`headersToServerSettings` / `mergeSettings`), so headers are allowed
 * alongside a catalog/config here. Returns an error message for an illegal
 * combination, or null when the flags are coherent.
 */
export function serverSourceConflict(flags: ServerSourceFlags): string | null {
  if (flags.hasCatalog && flags.hasConfig) {
    return "--catalog and --config are mutually exclusive. --catalog is the writable catalog; --config is a read-only session file.";
  }
  if (flags.hasCatalog && flags.hasAdHoc) {
    return "--catalog cannot be combined with an ad-hoc server URL/command.";
  }
  if (flags.hasConfig && flags.hasAdHoc) {
    return "--config cannot be combined with an ad-hoc server URL/command. --config selects a read-only session file.";
  }
  return null;
}

export interface CatalogPathFlags {
  /** The explicit `--catalog` flag value, as parsed. */
  catalog?: string;
  /** The explicit `--config` flag value, as parsed. */
  config?: string;
  /** Whether an ad-hoc target (command, `--server-url`, `--transport`) was given. */
  adHoc?: boolean;
}

/**
 * Resolve the writable catalog path a runner should use, from the explicit
 * `--catalog` flag and the ambient `MCP_CATALOG_PATH` env var.
 *
 * The env var only relocates the DEFAULT catalog, so it must never behave like
 * an explicit `--catalog`: when the invocation already names another source —
 * a read-only `--config` file (#3021) or, where the caller passes it, an
 * ad-hoc target (#1573) — the env var is ignored, and `serverSourceConflict`
 * never sees a catalog the user did not ask for. An explicit `--catalog`
 * always wins and is returned as-is, so `--catalog` + `--config` still fails
 * as mutually exclusive. A blank flag (`--catalog ""`) counts as absent and
 * falls back to the env var, as the CLI and TUI have always done.
 *
 * Values are trimmed only to test for presence; the path returned is the one
 * given, untouched, so a path that genuinely ends in whitespace still names
 * the same file. Callers that normalize their own flags (the CLI, TUI and
 * mcpdo trim `--catalog`) do so before calling.
 */
export function resolveCatalogPath(
  flags: CatalogPathFlags,
  env: NodeJS.ProcessEnv = process.env,
): string | undefined {
  if (flags.catalog?.trim()) return flags.catalog;
  if (flags.config?.trim() || flags.adHoc) return undefined;
  const fromEnv = env.MCP_CATALOG_PATH;
  return fromEnv?.trim() ? fromEnv : undefined;
}

/**
 * Public catalog/config loader for runners that need the raw server map (e.g.
 * the TUI, which derives per-server settings via `mcpConfigToServerEntries`).
 * Applies the same seed-if-writable / error-if-read-only semantics as
 * `resolveServerConfigs`; server `type` fields are normalized.
 */
export function readServerListFile(
  configPath: string,
  writable: boolean,
): MCPConfig {
  return loadMcpServersConfig(configPath, writable);
}

/**
 * When no `--catalog`, no `--config`, and no ad-hoc target is given, default the
 * writable catalog to ~/.mcp-inspector/mcp.json (the same file the web backend
 * uses). Fills the *catalog* (writable, seed-if-missing) slot — not `--config`.
 */
export function withDefaultCatalogPath(
  options: ServerConfigOptions,
): ServerConfigOptions {
  if (
    options.catalogPath?.trim() ||
    options.configPath?.trim() ||
    hasAdHocServerOptions(options)
  ) {
    return options;
  }
  return { ...options, catalogPath: getDefaultMcpConfigPath() };
}

/**
 * Resolves server config(s) from explicit options and mode.
 * Single mode: one config (from file + overrides, or from args).
 * Multi mode: all servers from file (with optional env/cwd/headers overrides), or one from args; errors if config path + transport/serverUrl/positional.
 */
export function resolveServerConfigs(
  options: ServerConfigOptions,
  mode: ResolveServerConfigsMode,
): MCPServerConfig[] {
  const source = resolveServerSource(options);
  const hasAdHoc = hasAdHocServerOptions(options);

  if (mode === "single") {
    if (source && options.serverName) {
      const config = loadServerFromConfig(
        source.path,
        options.serverName,
        source.writable,
      );
      return [
        applyOverrides(config, {
          env: options.env,
          cwd: options.cwd,
        }),
      ];
    }
    if (source && !options.serverName) {
      const mcpConfig = loadMcpServersConfig(source.path, source.writable);
      const servers = Object.keys(mcpConfig.mcpServers);
      if (servers.length === 0)
        throw new Error("No servers found in config file");
      if (servers.length > 1) {
        throw new UsageError(
          `Multiple servers found in config file. Please specify one with --server. Available servers: ${servers.join(", ")}`,
        );
      }
      const serverName = servers[0];
      if (!serverName) throw new Error("No servers found in config file");
      const config = loadServerFromConfig(
        source.path,
        serverName,
        source.writable,
      );
      return [
        applyOverrides(config, {
          env: options.env,
          cwd: options.cwd,
        }),
      ];
    }
    return [buildConfigFromOptions(options)];
  }

  if (mode === "multi") {
    if (source && hasAdHoc) {
      throw new UsageError(
        "In multi-server mode with a config file, do not pass --transport, --server-url, or positional command/URL. Use only --config with optional -e, --cwd.",
      );
    }
    if (source) {
      const mcpConfig = loadMcpServersConfig(source.path, source.writable);
      const configs = Object.values(mcpConfig.mcpServers).map((c) =>
        applyOverrides({ ...c } as MCPServerConfig, {
          env: options.env,
          cwd: options.cwd,
        }),
      );
      return configs;
    }
    return [buildConfigFromOptions(options)];
  }

  return [];
}

/**
 * Returns named server configs from a catalog/config file (multi-server). Use
 * when the caller needs server names. Resolves the active source via
 * `resolveServerSource` (a writable `--catalog` is seeded if missing; a
 * read-only `--config` errors if absent). Errors if neither source is set or if
 * ad-hoc options (target, transport, serverUrl) are also provided.
 */
export function getNamedServerConfigs(
  options: ServerConfigOptions,
): Record<string, MCPServerConfig> {
  const source = resolveServerSource(options);
  const hasAdHoc = hasAdHocServerOptions(options);

  if (!source) {
    throw new Error("Config path is required for getNamedServerConfigs.");
  }
  if (hasAdHoc) {
    throw new UsageError(
      "With a config file, do not pass --transport, --server-url, or positional command/URL. Use only --config with optional -e, --cwd.",
    );
  }

  const mcpConfig = loadMcpServersConfig(source.path, source.writable);
  const result: Record<string, MCPServerConfig> = {};
  for (const [name, config] of Object.entries(mcpConfig.mcpServers)) {
    result[name] = applyOverrides(
      { ...config },
      {
        env: options.env,
        cwd: options.cwd,
      },
    );
  }
  return result;
}
