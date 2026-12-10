/**
 * Type `key=value` tool arguments by the tool's `inputSchema` (#3075), shared
 * by the one-shot CLI (`--tool-arg`) and mcpdo (`--tool-arg` and `key:=value`
 * positionals).
 *
 * Both clients used to `JSON.parse` every value as it came off the command
 * line, before anything had connected. That is right for `count=1` and wrong
 * for `zip=10001`: a tool declaring `zip` a string rejected the number, and a
 * version `1.10` reached the server as `1.1`. Nothing on the command line says
 * which was meant, but the tool's schema does, and both clients already list
 * the tools to resolve `--tool-name` before calling one. So the clients now
 * keep each value as raw text ({@link collectToolArgText}), and
 * {@link coerceToolArgText} types it once the tool is in hand:
 *
 * - a property declared `type: "string"` keeps the text verbatim. It never
 *   reaches the JSON parser, so nothing that parser rounds or rejects
 *   (`1.10`, `9007199254740993`, `1e400`) can touch it. One exception keeps
 *   the old spelling working: text that is a whole JSON string literal
 *   (`zip='"10001"'`, `message=""`) is unquoted, as it always was — that was
 *   the documented way to force a string, and it still means one;
 * - `number` / `integer` / `boolean` / `object` / `array` go through the
 *   client's own JSON parse, as before, and a result of the wrong type is a
 *   usage error naming the key, rather than a value the server rejects later;
 * - a key the schema does not declare, or one whose type is a union (a `type`
 *   array, `anyOf`, `oneOf`, no `type` at all), keeps the old behaviour: the
 *   client's JSON parse, with no type check.
 *
 * `--tool-args-json` and an inline JSON object positional are not text pairs
 * and never come here: they stay verbatim, as #2171 kept raw JSON in the web
 * client from being retyped by the schema.
 */
import type { JsonValue } from "../../mcp/index.js";
import { isSerializableJson } from "../../json/jsonUtils.js";
import { CliExitCodeError, EXIT_CODES, UsageError } from "../exit-codes.js";

/**
 * The JSON half of a client's `key=value` parser: text in, typed value out.
 * Each client passes its own, so the JSON path stays the one the client has
 * always used for these flags. Throwing is how it refuses a value.
 */
export type ToolArgValueParser = (key: string, raw: string) => JsonValue;

/**
 * The parser {@link coerceToolArgText}'s callers fall back to when a client
 * passes none: what both clients' `key=value` parsers do — `JSON.parse`, the
 * text itself when it is not JSON, and a refusal for a number JSON cannot
 * represent (`1e400` would otherwise be sent as `null`).
 */
export const parseToolArgJson: ToolArgValueParser = (key, raw) => {
  let value: JsonValue;
  try {
    value = JSON.parse(raw) as JsonValue;
  } catch {
    return raw;
  }
  if (!isSerializableJson(value)) {
    throw new UsageError(
      `Invalid value for "${key}": numbers must be finite (a literal like 1e400 overflows to Infinity and cannot be sent).`,
    );
  }
  return value;
};

/** The single types a schema can pin a property to and still be typed here. */
export type ToolArgType =
  | "string"
  | "number"
  | "integer"
  | "boolean"
  | "object"
  | "array";

const TYPED: ReadonlySet<string> = new Set<ToolArgType>([
  "string",
  "number",
  "integer",
  "boolean",
  "object",
  "array",
]);

/**
 * The commander collector for a raw `key=value` tool argument: splits at the
 * first `=` and keeps the value exactly as typed, for
 * {@link coerceToolArgText} to type once the tool is known. Rejects exactly
 * what the clients' JSON-parsing `key=value` parsers reject — a missing key or
 * a missing `=` — with the same message. `k=` is the empty string (#3069).
 */
export function collectToolArgText(
  pair: string,
  previous: Record<string, string> = {},
): Record<string, string> {
  const eq = pair.indexOf("=");
  if (eq <= 0) {
    throw new UsageError(
      `Invalid parameter format: ${pair}. Use key=value format.`,
    );
  }
  return { ...previous, [pair.slice(0, eq)]: pair.slice(eq + 1) };
}

/**
 * The type `inputSchema` pins `key` to, or `undefined` when it pins none this
 * module types by: an undeclared key, a `type` array or `anyOf` / `oneOf`
 * union, a schema with no `type`, or `type: "null"`.
 */
export function declaredToolArgType(
  inputSchema: unknown,
  key: string,
): ToolArgType | undefined {
  if (!isRecord(inputSchema)) return undefined;
  const properties = inputSchema.properties;
  if (!isRecord(properties) || !Object.hasOwn(properties, key)) {
    return undefined;
  }
  const property = properties[key];
  if (!isRecord(property)) return undefined;
  const type = property.type;
  return typeof type === "string" && TYPED.has(type)
    ? (type as ToolArgType)
    : undefined;
}

/** What {@link coerceToolArgText} takes beyond the text and the schema. */
export type CoerceToolArgOptions = {
  /**
   * Text this returns true for skips the type check (it is still parsed).
   * `--load` passes its placeholder test, so `page={{rand:1-50}}` reaches the
   * template engine — which makes a number of it per call — instead of being
   * refused for not parsing as an integer. It is asked about the raw text
   * and, when that parses to a string, the decoded string too, since a JSON
   * escape (`"{{rand:1\u002d50}}"`) only spells a placeholder once decoded.
   */
  skipTypeCheck?: (raw: string) => boolean;
};

/**
 * Type every raw `key=value` argument in `text` against `inputSchema`; see the
 * module comment for the rules. Errors name the key but never the value,
 * which can carry a credential and lands in stderr and CI logs.
 */
export function coerceToolArgText(
  text: Record<string, string>,
  inputSchema: unknown,
  parseValue: ToolArgValueParser,
  options: CoerceToolArgOptions = {},
): Record<string, JsonValue> {
  // Null prototype: a "__proto__" key must stay an ordinary own property, as
  // the clients' parsers keep it, not hit the {} prototype setter and vanish.
  const out: Record<string, JsonValue> = Object.create(null);
  for (const [key, raw] of Object.entries(text)) {
    const type = declaredToolArgType(inputSchema, key);
    if (type === "string") {
      out[key] = unquoteJsonString(raw);
      continue;
    }
    let value: JsonValue;
    try {
      value = parseValue(key, raw);
    } catch (e) {
      throw new CliExitCodeError(
        EXIT_CODES.USAGE,
        e instanceof Error ? e.message : String(e),
        { code: "usage" },
      );
    }
    if (
      type !== undefined &&
      !skipsTypeCheck(options, raw, value) &&
      !matchesType(value, type)
    ) {
      throw new CliExitCodeError(
        EXIT_CODES.USAGE,
        `Invalid value for tool argument "${key}": the tool's inputSchema declares it ${article(type)} ${type}, and the value does not parse as one.`,
        { code: "usage" },
      );
    }
    out[key] = value;
  }
  return out;
}

function skipsTypeCheck(
  options: CoerceToolArgOptions,
  raw: string,
  value: JsonValue,
): boolean {
  const skip = options.skipTypeCheck;
  if (!skip) return false;
  return skip(raw) || (typeof value === "string" && skip(value));
}

/**
 * The text itself, or — when the whole text is one JSON string literal — the
 * string it spells, which is what `key='"…"'` has always sent.
 */
function unquoteJsonString(raw: string): string {
  // Delimiters are checked on a trimmed copy because `JSON.parse` ignores
  // surrounding whitespace, so `zip= "10001" ` always sent `10001`.
  const trimmed = raw.trim();
  if (
    trimmed.length < 2 ||
    !trimmed.startsWith('"') ||
    !trimmed.endsWith('"')
  ) {
    return raw;
  }
  try {
    const parsed: unknown = JSON.parse(trimmed);
    return typeof parsed === "string" ? parsed : raw;
  } catch {
    return raw;
  }
}

function matchesType(
  value: JsonValue,
  type: Exclude<ToolArgType, "string">,
): boolean {
  switch (type) {
    case "number":
      return typeof value === "number";
    case "integer":
      return Number.isInteger(value);
    case "boolean":
      return typeof value === "boolean";
    case "array":
      return Array.isArray(value);
    case "object":
      return isRecord(value);
  }
}

function article(type: ToolArgType): string {
  return type === "integer" || type === "object" || type === "array"
    ? "an"
    : "a";
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/**
 * `args.toolArg` with `args.toolArgText` typed against `inputSchema` by
 * {@link coerceToolArgText} and merged over it — what `tools/call` and
 * `--load` send once they have looked the tool up.
 */
export function typedToolArgs(
  args: {
    toolArg?: Record<string, JsonValue>;
    toolArgText?: Record<string, string>;
  },
  inputSchema: unknown,
  parseValue: ToolArgValueParser = parseToolArgJson,
  options?: CoerceToolArgOptions,
): Record<string, JsonValue> {
  if (!args.toolArgText) return args.toolArg ?? {};
  return {
    ...args.toolArg,
    ...coerceToolArgText(args.toolArgText, inputSchema, parseValue, options),
  };
}
