/**
 * `JSON.parse` that refuses to round an integer (#3068), shared by the
 * one-shot CLI and mcpdo for every flag whose value is parsed as JSON:
 * `--tool-arg`, `--tool-args-json`, `--metadata`, `--tool-metadata`, and
 * mcpdo's positional `key:=value` / inline-JSON tool arguments.
 *
 * `JSON.parse` turns every number token into an IEEE-754 double, so an
 * integer past ±2^53 — a Snowflake ID, an int64 key, a nanosecond timestamp —
 * is silently rounded: `12345678901234567890` reaches the server as
 * `12345678901234567000`, and the call succeeds against the wrong record.
 * Rejecting it is better than sending a different value, the same position
 * the CLI already takes for `1e400` (which overflows to `Infinity`).
 *
 * The check uses the reviver's `context.source` (JSON.parse source text
 * access, available on every Node in the `engines` floor): a number token
 * written as a plain integer literal must convert back to exactly the same
 * integer. Only integer literals are checked. A decimal like `0.1` never has
 * an exact binary form, so a fraction or an exponent is the user asking for a
 * double, and is left alone; an overflow to `Infinity` is left to the
 * callers' existing finite-number checks.
 *
 * The error names the innermost key the reviver reports, never the value:
 * these values can carry credentials and the message lands in stderr and CI
 * logs. Callers prefix it with the flag or pair the value came from.
 */

const INTEGER_LITERAL = /^-?(?:0|[1-9]\d*)$/;

/** Thrown by {@link parseJsonExact} for an integer a double cannot hold. */
export class ImpreciseJsonIntegerError extends Error {
  /**
   * The reviver key holding the integer: a property name, an array index,
   * or `""` when the whole text is the number.
   */
  readonly key: string;

  constructor(key: string) {
    super(
      `${key === "" ? "the integer" : `the integer at "${key}"`} is too large ` +
        "to send exactly as a JSON number (beyond ±2^53 it would be silently " +
        "rounded); quote it to send it as a string.",
    );
    this.name = "ImpreciseJsonIntegerError";
    this.key = key;
  }
}

/** The third reviver argument (JSON.parse source text access). */
type ReviverContext = { source?: string };

function rejectImpreciseInteger(
  key: string,
  value: unknown,
  context?: ReviverContext,
): unknown {
  if (typeof value !== "number" || !Number.isFinite(value)) return value;
  /* v8 ignore next -- the `engines` floor (Node 22+) always passes a primitive's source text */
  const source = context?.source ?? "";
  if (INTEGER_LITERAL.test(source) && BigInt(source) !== BigInt(value)) {
    throw new ImpreciseJsonIntegerError(key);
  }
  return value;
}

/**
 * Parse `text` as JSON exactly as `JSON.parse` does, except that an integer
 * literal which does not survive conversion to a double throws
 * {@link ImpreciseJsonIntegerError}. Malformed JSON still throws the usual
 * `SyntaxError`, so a caller that falls back to the raw string on a parse
 * failure must tell the two apart.
 */
export function parseJsonExact(text: string): unknown {
  return JSON.parse(text, rejectImpreciseInteger);
}
