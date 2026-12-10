/**
 * Terminal-output sanitization for server-controlled text (security).
 *
 * Shared by both CLIs (#2838): mcpdo's human formatter, and the one-shot
 * CLI's readable `--load` summary, which prints tool-error text and thrown
 * messages a server controls.
 *
 * Every string a server sends (tool results, descriptions, resource text,
 * elicitation messages, URIs) reaches the user's terminal through the human
 * formatter. Raw C0/C1 control bytes in that text are attacker-controlled
 * terminal commands: OSC 52 writes the clipboard, OSC 0 spoofs the window
 * title, CSI moves/erases earlier output, and a BEL/ESC inside a URI breaks
 * out of an OSC 8 hyperlink wrapper.
 *
 * Two shapes of output, two tools:
 *
 * - JSON (every `--format json` envelope, the one-shot CLI's pretty-printed
 *   text-mode result, NDJSON lines, the stderr error envelope) goes through
 *   {@link stringifySafe}. `JSON.stringify` alone is NOT enough: it escapes C0
 *   controls but writes C1 controls (U+0080–U+009F, including the 8-bit CSI
 *   U+009B and OSC U+009D) literally, and terminals that honor C1 act on
 *   them. `stringifySafe` escapes those too, as standard
 *   `\uXXXX` sequences, so the parsed value is unchanged.
 * - Human text (`--format text` formatters, stderr summaries and warnings)
 *   goes through {@link sanitizeText} / {@link sanitizeDeep}, which replace
 *   every control character except `\n` and `\t` with a visible stand-in
 *   before any styling (so the CLI's own ANSI styling, added afterwards, is
 *   unaffected).
 *
 * Replacements: C0 → Unicode Control Pictures (␀…␟, e.g. ESC → ␛),
 * DEL → ␡, C1 (0x80–0x9F, includes 8-bit CSI/OSC) → ␡-style `\u{9b}` text.
 */

const CONTROL_CHARS =
  // C0 minus \t (0x09) and \n (0x0A), plus DEL and the C1 range.
  // eslint-disable-next-line no-control-regex -- matching control characters is the point
  /[\u0000-\u0008\u000B-\u001F\u007F-\u009F]/g;

function visibleControl(ch: string): string {
  const code = ch.codePointAt(0)!;
  if (code <= 0x1f) return String.fromCodePoint(0x2400 + code);
  if (code === 0x7f) return "\u2421"; // ␡
  return `\\u{${code.toString(16)}}`; // C1: no control picture exists
}

/** Replace terminal control characters (except `\n`/`\t`) with visible text. */
export function sanitizeText(value: string): string {
  return value.replace(CONTROL_CHARS, visibleControl);
}

const C1_CONTROLS = /[\u0080-\u009F]/g;

function jsonEscape(ch: string): string {
  return `\\u${ch.charCodeAt(0).toString(16).padStart(4, "0")}`;
}

/**
 * `JSON.stringify`, made terminal-safe: C1 controls (U+0080–U+009F), which
 * `JSON.stringify` leaves raw, are written as `\uXXXX` escapes. C0 controls
 * are already escaped by `JSON.stringify` itself. Every C1 character in the
 * serialized text sits inside a JSON string (the structural characters are
 * ASCII), so the escape is valid there and `JSON.parse` of the result yields a
 * value identical to `value`.
 *
 * A value `JSON.stringify` cannot represent at the top level (`undefined`, a
 * function) comes back as the text `undefined`, which is what the
 * `JSON.stringify(…) + "\n"` this replaces wrote for it, so no caller's output
 * changes beyond the escapes.
 */
export function stringifySafe(value: unknown, space?: number): string {
  // The lib typing says `string`; the runtime returns `undefined` here.
  const json: string | undefined = JSON.stringify(value, null, space);
  return json === undefined
    ? "undefined"
    : json.replace(C1_CONTROLS, jsonEscape);
}

/**
 * Deep-sanitize every string in a payload (values AND object keys) ahead of
 * human formatting. Input is JSON-shaped data (daemon responses are
 * JSON-parsed), so plain objects/arrays/primitives are the whole universe.
 */
export function sanitizeDeep<T>(value: T): T {
  if (typeof value === "string") return sanitizeText(value) as T;
  if (Array.isArray(value)) return value.map((v) => sanitizeDeep(v)) as T;
  if (value !== null && typeof value === "object") {
    // Null prototype: a JSON key named "__proto__" must become an own
    // property, not invoke the inherited prototype setter (which would
    // silently drop the field from formatted output).
    const out: Record<string, unknown> = Object.create(null) as Record<
      string,
      unknown
    >;
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      out[sanitizeText(k)] = sanitizeDeep(v);
    }
    return out as T;
  }
  return value;
}

/**
 * Schemes a server-supplied URI may be rendered as an OSC 8 hyperlink.
 * A hyperlink is an invitation for the user to invoke the local handler for
 * the scheme, so an untrusted MCP server only gets the web ones: `file:`,
 * custom protocol handlers, `javascript:` and the rest render as plain text.
 */
const SAFE_LINK_SCHEMES = new Set(["https:", "http:"]);

/** True when `uri` parses and its scheme is on the OSC 8 allowlist. */
export function isSafeLinkTarget(uri: string): boolean {
  try {
    return SAFE_LINK_SCHEMES.has(new URL(uri).protocol);
  } catch {
    return false;
  }
}
