/**
 * SEP-2243 `x-mcp-header` annotation tooling.
 *
 * A modern (≥2026-07-28) Streamable HTTP server may annotate a tool
 * `inputSchema` property with `x-mcp-header: "{Name}"`; a conforming client then
 * mirrors that argument's value into an `Mcp-Param-{Name}` HTTP header on the
 * `tools/call`. The spec places strict constraints on which properties may carry
 * the annotation, and — crucially for a debugging tool — makes a *violating*
 * annotation invalidate the WHOLE tool: a Streamable HTTP client MUST drop such
 * a tool from `tools/list`.
 *
 * The client SDK enforces that exclusion internally (its `listTools()` silently
 * filters invalid tools), but it does not surface *which* tools were dropped or
 * *why*. This module re-implements the SDK's scan so the Inspector can show
 * excluded tools with their reason, and indicate which args mirror to headers on
 * the tools it keeps. It is a faithful port of the SDK's
 * `scanXMcpHeaderDeclarations` (the helper is not part of the SDK's public
 * surface), kept pure and fully unit-testable — no rendering, no I/O.
 */

import type { Tool } from "@modelcontextprotocol/client";

/** The schema-extension property name a tool's `inputSchema` carries. */
export const X_MCP_HEADER_KEY = "x-mcp-header";

/** The fixed prefix every mirrored custom-parameter header carries. */
export const MCP_PARAM_HEADER_PREFIX = "Mcp-Param-";

/**
 * RFC 9110 §5.1 `token` syntax (`1*tchar`). Rejects empty, space, control
 * characters (including CR/LF), and the listed HTTP delimiters.
 */
const RFC9110_TOKEN = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;

/**
 * JSON Schema `type` values the spec admits on an `x-mcp-header` property:
 * `integer`, `string` and `boolean`. `number` is explicitly not permitted
 * (2026-07-28 Streamable HTTP, "Schema Extension"), so a tool that annotates a
 * `number`-typed property is invalid. The SDK accepted `number` through 2.3.x
 * to satisfy an older conformance fixture and rejects it from 2.4.0; this port
 * follows it so exclusions agree exactly. Everything else (`object`, `array`,
 * `null`, absent) is rejected too.
 */
const PERMITTED_X_MCP_HEADER_TYPES: ReadonlySet<string> = new Set([
  "string",
  "integer",
  "boolean",
]);

/**
 * JSON Schema keywords whose subschemas the static-reachability constraint
 * excludes from the `properties`-only chain. An `x-mcp-header` found under any
 * of these invalidates the tool definition.
 */
const NON_REACHABLE_SUBSCHEMA_KEYWORDS = [
  "items",
  "prefixItems",
  "contains",
  "additionalProperties",
  "unevaluatedProperties",
  "unevaluatedItems",
  "propertyNames",
  "patternProperties",
  "dependentSchemas",
  "oneOf",
  "anyOf",
  "allOf",
  "not",
  "if",
  "then",
  "else",
  "$defs",
  "definitions",
] as const;

/**
 * Subschema-carrying keywords whose value is a `name → subschema` object (not a
 * single subschema or array of subschemas). The visit branches over
 * `Object.values()` for these.
 */
const OBJECT_VALUED_SUBSCHEMA_KEYWORDS: ReadonlySet<string> = new Set([
  "patternProperties",
  "dependentSchemas",
  "$defs",
  "definitions",
]);

/** One validated `x-mcp-header` declaration found on a tool's input schema. */
export interface XMcpHeaderDeclaration {
  /** The chain of `properties` keys locating the annotated property. */
  path: string[];
  /** The declared header suffix — the `{Name}` in `Mcp-Param-{Name}`. */
  headerName: string;
  /** The property's JSON Schema `type` (a permitted primitive). */
  type: string;
}

/** The result of scanning a tool's input schema for `x-mcp-header` usage. */
export type XMcpHeaderScan =
  | { valid: true; declarations: XMcpHeaderDeclaration[] }
  | { valid: false; reason: string };

function pathName(path: string[]): string {
  return path.length === 0 ? "<root>" : path.join(".");
}

function isRecord(node: unknown): node is Record<string, unknown> {
  return node !== null && typeof node === "object";
}

/**
 * One position still to visit. Its path is linked to its parent's rather than
 * copied, since copying it at every level grows quadratically with depth.
 */
interface ScanPosition {
  node: unknown;
  key: string;
  parent: ScanPosition | null;
  reachable: boolean;
  /** Characters in the dotted path to here, known without building it. */
  pathLength: number;
}

/**
 * The most characters all of a schema's annotated paths may hold together.
 * Every declaration carries its full path, so a small schema annotated at each
 * of many levels describes paths that grow quadratically. Far above any real
 * tool: hundreds of annotations with thousand-character paths still fit.
 */
const MAX_TOTAL_PATH_LENGTH = 1_000_000;

/** The path of keys from the root to a position. */
function pathTo(position: ScanPosition): string[] {
  const path: string[] = [];
  let at = position;
  while (at.parent !== null) {
    path.push(at.key);
    at = at.parent;
  }
  return path.reverse();
}

/**
 * Scan a tool's `inputSchema` for `x-mcp-header` declarations and validate every
 * constraint the spec places on them. Returns the collected declarations
 * (possibly empty) on success, or the first violated constraint's reason — the
 * first `number`-typed annotation's when there is one, as the SDK reports it.
 *
 * The walk descends through `properties` at any depth (the spec's "any nesting
 * depth" clause). The static-reachability MUST is enforced structurally: every
 * position the chain MUST NOT pass through (`items`/`additionalProperties`,
 * `oneOf`/`anyOf`/`allOf`/`not`, `if`/`then`/`else`, and `$defs`/`definitions`
 * bodies) is visited too, and an `x-mcp-header` found anywhere off the
 * `properties` chain invalidates the schema — "an annotation anywhere else makes
 * the tool definition invalid". `$ref` is never followed: a property reachable
 * only through a `$ref` is therefore correctly treated as non-statically-
 * reachable (its annotation, if any, lives in the unreachable `$defs` body).
 *
 * An explicit stack, not recursion: a server chooses how deeply a schema nests,
 * and this runs while the tool is being rendered. Stopping at a bound instead
 * could miss an annotation, and with it a header the call has to carry.
 */
export function scanXMcpHeaderDeclarations(
  inputSchema: unknown,
): XMcpHeaderScan {
  const declarations: XMcpHeaderDeclaration[] = [];
  const seenLower = new Map<string, string>();
  // The SDK records a `number`-typed annotation's fault and keeps walking
  // (its server still checks those headers), then reports that fault in
  // preference to any later one. Mirrored here so the excluded tool's reason
  // matches; the declarations it also returns serve only that server check.
  let numberFault: string | undefined;

  const pending: ScanPosition[] = [
    {
      node: inputSchema,
      key: "",
      parent: null,
      reachable: true,
      pathLength: 0,
    },
  ];
  let totalPathLength = 0;

  /** Check one position, or queue its children; returns the fault found. */
  const visit = (position: ScanPosition): string | undefined => {
    const { node, reachable } = position;
    if (!isRecord(node)) return undefined;
    const schema = node;

    if (X_MCP_HEADER_KEY in schema) {
      // Before the path is built. The whole tool is refused, since keeping only
      // some declarations would send a call without headers it has to carry.
      totalPathLength += position.pathLength;
      if (totalPathLength > MAX_TOTAL_PATH_LENGTH) {
        return `the paths to its x-mcp-header properties total over ${MAX_TOTAL_PATH_LENGTH} characters, more than the Inspector reads`;
      }
      const path = pathTo(position);
      if (!reachable || path.length === 0) {
        return `${pathName(path)}: x-mcp-header is only permitted on properties statically reachable via a chain of 'properties' keys (not under items, additionalProperties, oneOf/anyOf/allOf/not, if/then/else, or $ref)`;
      }
      const raw = schema[X_MCP_HEADER_KEY];
      if (typeof raw !== "string" || raw.length === 0) {
        return `${pathName(path)}: x-mcp-header MUST be a non-empty string`;
      }
      if (!RFC9110_TOKEN.test(raw)) {
        return `${pathName(path)}: x-mcp-header '${raw}' is not a valid RFC 9110 token (no spaces, control characters or HTTP delimiters)`;
      }
      const type = typeof schema.type === "string" ? schema.type : undefined;
      if (type === undefined || !PERMITTED_X_MCP_HEADER_TYPES.has(type)) {
        const fault = `${pathName(path)}: x-mcp-header is only permitted on primitive-typed properties (string, integer, boolean); got ${type ?? "<none>"}`;
        if (type !== "number") return fault;
        numberFault ??= fault;
      }
      const lower = raw.toLowerCase();
      const prior = seenLower.get(lower);
      if (prior !== undefined) {
        return `x-mcp-header '${raw}' is not case-insensitively unique (also declared as '${prior}')`;
      }
      seenLower.set(lower, raw);
      declarations.push({ path, headerName: raw, type });
    }

    const children: ScanPosition[] = [];
    const properties = schema.properties;
    if (isRecord(properties)) {
      for (const [key, child] of Object.entries(properties)) {
        children.push({
          node: child,
          key,
          parent: position,
          reachable,
          pathLength: position.pathLength + key.length + 1,
        });
      }
    }

    for (const k of NON_REACHABLE_SUBSCHEMA_KEYWORDS) {
      const sub = schema[k];
      if (sub === undefined) continue;
      const branches = Array.isArray(sub)
        ? sub
        : isRecord(sub) && OBJECT_VALUED_SUBSCHEMA_KEYWORDS.has(k)
          ? Object.values(sub)
          : [sub];
      const key = `<${k}>`;
      for (const branch of branches) {
        children.push({
          node: branch,
          key,
          parent: position,
          reachable: false,
          pathLength: position.pathLength + key.length + 1,
        });
      }
    }

    // Reversed, so that popping visits them in the order they were declared.
    for (const child of children.reverse()) pending.push(child);
    return undefined;
  };

  let fault: string | undefined;
  while (fault === undefined && pending.length > 0) {
    fault = visit(pending.pop()!);
  }
  fault ??= numberFault;
  return fault === undefined
    ? { valid: true, declarations }
    : { valid: false, reason: numberFault ?? fault };
}

/**
 * The `=?base64?…?=` sentinel wrapping a value that cannot be sent as a plain
 * ASCII HTTP field value (SEP-2243 value-encoding rules).
 */
const BASE64_SENTINEL_PREFIX = "=?base64?";
const BASE64_SENTINEL_SUFFIX = "?=";

/**
 * Convert a primitive argument value to its string form per the spec's
 * type-conversion rules: strings pass through, booleans become lowercase
 * `'true'`/`'false'`, integers/numbers become their decimal string. Non-finite
 * numbers and integers outside the safe range are refused (returns `undefined`,
 * meaning "do not emit a header for this value"). Anything non-primitive
 * (object/array/null/undefined) also yields `undefined`.
 */
function mcpParamPrimitiveToString(value: unknown): string | undefined {
  if (typeof value === "string") return value;
  if (typeof value === "boolean") return value ? "true" : "false";
  if (typeof value === "number") {
    if (!Number.isFinite(value)) return undefined;
    if (Number.isInteger(value) && !Number.isSafeInteger(value)) {
      return undefined;
    }
    return String(value);
  }
  return undefined;
}

/**
 * `true` when `s` cannot be safely represented as a plain ASCII HTTP field
 * value (RFC 9110 §5.5): it is empty, contains a byte outside `0x20–0x7E`/`0x09`,
 * has leading/trailing whitespace (which field parsing strips), or already
 * matches the Base64 sentinel pattern (the spec's "to avoid ambiguity" rule).
 */
function needsBase64(s: string): boolean {
  if (s.length === 0) return true;
  if (
    s.startsWith(BASE64_SENTINEL_PREFIX) &&
    s.endsWith(BASE64_SENTINEL_SUFFIX)
  ) {
    return true;
  }
  if (s !== s.trim()) return true;
  for (let i = 0; i < s.length; i++) {
    // Non-null: `i` is always in bounds, so `codePointAt` returns a number.
    const c = s.codePointAt(i)!;
    if (c === 9 || (c >= 32 && c <= 126)) continue;
    return true;
  }
  return false;
}

function utf8ToBase64(s: string): string {
  const bytes = new TextEncoder().encode(s);
  let bin = "";
  for (const b of bytes) bin += String.fromCodePoint(b);
  return btoa(bin);
}

/**
 * Encode a string value as an HTTP field value per SEP-2243: a value that is
 * already a safe plain-ASCII field value passes through unchanged; anything
 * else is wrapped as `=?base64?{b64-of-utf8}?=`.
 */
function encodeMcpParamValue(value: string): string {
  return needsBase64(value)
    ? `${BASE64_SENTINEL_PREFIX}${utf8ToBase64(value)}${BASE64_SENTINEL_SUFFIX}`
    : value;
}

function valueAtPath(root: unknown, path: string[]): unknown {
  let node: unknown = root;
  for (const key of path) {
    if (node === null || typeof node !== "object") return undefined;
    node = (node as Record<string, unknown>)[key];
  }
  return node;
}

/**
 * Build the `Mcp-Param-{Name}` headers for one `tools/call` from validated
 * `x-mcp-header` declarations and the call's `arguments`. A declaration whose
 * value is `null` or absent is omitted (the spec's "client MUST omit the header"
 * rows); a value that is not a primitive of the declared kind is omitted rather
 * than emitted malformed. Faithful port of the SDK's internal helper (not part
 * of its public surface), so the headers match what a conforming client sends.
 */
export function buildMcpParamHeaders(
  declarations: XMcpHeaderDeclaration[],
  args: Record<string, unknown>,
): Record<string, string> {
  const out: Record<string, string> = {};
  for (const decl of declarations) {
    const raw = valueAtPath(args, decl.path);
    if (raw === undefined || raw === null) continue;
    const stringValue = mcpParamPrimitiveToString(raw);
    if (stringValue === undefined) continue;
    out[`${MCP_PARAM_HEADER_PREFIX}${decl.headerName}`] =
      encodeMcpParamValue(stringValue);
  }
  return out;
}

/**
 * SEP-2243 `Mcp-Param-*` headers a `tools/call` must carry for a given tool and
 * arguments. Returns `{}` when the tool declares no `x-mcp-header`, when its
 * annotations are invalid (such a tool is excluded from `tools/list`), or when
 * no declared argument has a mirrorable value. Callers attach the result to the
 * `tools/call` request headers on a modern connection.
 */
export function mcpParamHeadersForTool(
  tool: Tool,
  args: Record<string, unknown>,
): Record<string, string> {
  const scan = scanXMcpHeaderDeclarations(tool.inputSchema);
  if (!scan.valid || scan.declarations.length === 0) return {};
  return buildMcpParamHeaders(scan.declarations, args);
}

/** A tool the Inspector keeps, paired with its mirrored-header declarations. */
export interface MirroredHeaderParam {
  /** Dot-joined property path (e.g. `region` or `filter.city`). */
  path: string;
  /** The full header a conforming client sends: `Mcp-Param-{Name}`. */
  header: string;
  /** The declared header suffix. */
  headerName: string;
  /** The property's JSON Schema primitive type. */
  type: string;
}

/**
 * The mirrored-header params for a tool the Inspector kept (its annotations are
 * all valid). Returns `[]` when the tool declares no `x-mcp-header`, and — since
 * a caller only reaches here for *kept* tools — also `[]` for the (unreachable
 * for kept tools) invalid case. Each entry names the arg and the
 * `Mcp-Param-{Name}` header its value mirrors to on a `tools/call`.
 */
export function getMirroredHeaderParams(tool: Tool): MirroredHeaderParam[] {
  const scan = scanXMcpHeaderDeclarations(tool.inputSchema);
  if (!scan.valid) return [];
  return scan.declarations.map((d) => ({
    path: d.path.join("."),
    header: `${MCP_PARAM_HEADER_PREFIX}${d.headerName}`,
    headerName: d.headerName,
    type: d.type,
  }));
}
