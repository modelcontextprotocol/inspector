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
 * written as a plain integer literal must reach the wire as exactly the same
 * integer. "The wire" is what `JSON.stringify` writes, which is the double's
 * *shortest* round-trip form, not its exact value. `1000000000000000128` is
 * exactly a double but is sent as `1000000000000000100`, and a server that
 * parses integers exactly reads a different ID. So the comparison is between
 * the source digits and the integer the serialized token denotes. Only
 * integer literals are checked. A decimal like `0.1` never has
 * an exact binary form, so a fraction or an exponent is the user asking for a
 * double, and is left alone; an overflow to `Infinity` is left to the
 * callers' existing finite-number checks.
 *
 * The error names the innermost key the reviver reports, never the value:
 * these values can carry credentials and the message lands in stderr and CI
 * logs. Callers prefix it with the flag or pair the value came from.
 */

import { UsageError } from "../exit-codes.js";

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

/** `JSON.stringify` of an integer-valued double: digits, or `d.ddde+NN`. */
const SERIALIZED_INTEGER = /^(-?)(\d+)(?:\.(\d+))?(?:e\+(\d+))?$/;

/**
 * The integer that `JSON.stringify(value)` denotes, for an integer-valued
 * finite double. Past 1e21 the token is in exponent form (`1.2345e+25`), so
 * it is rebuilt from mantissa and exponent rather than read with `BigInt`.
 */
function serializedInteger(value: number): bigint {
  const match = SERIALIZED_INTEGER.exec(JSON.stringify(value));
  /* v8 ignore next 3 -- an integer-valued finite double always serializes in one of the two forms */
  if (match === null) {
    throw new Error("unreachable: unexpected number serialization");
  }
  const [, sign, whole, fraction = "", exponent = "0"] = match;
  const scale = BigInt(Number(exponent) - fraction.length);
  return BigInt(`${sign}${whole}${fraction}`) * 10n ** scale;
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
  if (
    INTEGER_LITERAL.test(source) &&
    BigInt(source) !== serializedInteger(value)
  ) {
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

/**
 * The `key=value` flavour: parse `text` with {@link parseJsonExact}, or keep
 * it as the literal string when it is not JSON at all (a bare word, which is
 * plainly what the user meant). Only a `SyntaxError` takes that fallback.
 * An integer a double would round is a usage error, `Invalid <label>: …`,
 * which names whatever `label` names and never the value. Any other failure
 * propagates. The reviver walk recurses, unlike a plain `JSON.parse`, so very
 * deep nesting throws `RangeError`, and sending that valid JSON as a string
 * would be a different value as surely as rounding it.
 */
export function parseJsonOrString(text: string, label: string): unknown {
  try {
    return parseJsonExact(text);
  } catch (e) {
    if (e instanceof SyntaxError) return text;
    if (e instanceof ImpreciseJsonIntegerError) {
      throw new UsageError(`Invalid ${label}: ${e.message}`, { cause: e });
    }
    throw e;
  }
}
