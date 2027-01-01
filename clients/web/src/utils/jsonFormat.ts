/**
 * The size bounds on pretty-printing JSON, and the one way to pretty-print an
 * already-parsed value under them.
 *
 * Two callers need the same bounds: `ContentViewer`, which starts from JSON
 * *text*, and every panel that starts from a parsed *value* and has to turn it
 * into text first. A value stringified with an indent before it reaches the
 * viewer has already paid for the expansion, so the bound has to be applied
 * here, before that step, rather than only in the viewer.
 */

/**
 * Deepest array/object nesting that will be reindented. Deeper payloads are
 * shown as they arrived, or as compact JSON when there is no original text.
 *
 * `JSON.stringify(…, null, 2)` indents every line by two spaces per level of
 * nesting, so without a bound the output grows superlinearly with depth.
 * Unlike the XML formatter's indent, `JSON.stringify`'s cannot be capped, so
 * the payload falls back to unindented text instead. 64 levels is well past real-world JSON
 * (deeply nested schemas stay in the low tens). The depth bound also keeps the
 * recursive serialization and checks within reach of the engine's stack; the
 * output size itself is bounded by {@link MAX_JSON_FORMAT_GROWTH_FACTOR}.
 */
export const MAX_JSON_FORMAT_DEPTH = 64;

/**
 * How many characters per input character reindenting may add, before
 * {@link MAX_JSON_FORMAT_GROWTH_ALLOWANCE}. Above it the payload is not
 * reindented.
 *
 * A depth bound alone keeps the output linear, but with a large constant: each
 * value gets its own line indented by up to `2 * MAX_JSON_FORMAT_DEPTH`
 * columns. So the indentation reindenting would add is predicted from the text
 * (see {@link measureJsonReformat}) and capped relative to the input. Ordinary
 * minified JSON a few levels deep grows by about two to four times when
 * pretty-printed; 8 leaves room for documents deeper than that, and keeps the
 * formatted text linear in the input (about 14 times at worst; see
 * {@link JsonReformatMeasure.growth} for what the estimate leaves out).
 */
export const MAX_JSON_FORMAT_GROWTH_FACTOR = 8;

/**
 * Characters of reindentation always allowed regardless of input size, so a
 * small document formats whatever its shape. 64 KiB of indentation is trivial
 * to render.
 */
export const MAX_JSON_FORMAT_GROWTH_ALLOWANCE = 64 * 1024;

/** What reindenting a JSON text would cost: see {@link measureJsonReformat}. */
interface JsonReformatMeasure {
  /** Deepest array/object nesting. */
  maxDepth: number;
  /**
   * Upper estimate of the structural characters `JSON.stringify(…, null, 2)`
   * adds: a newline plus two spaces per level before every element, member and
   * closing bracket, and a space after every colon. Empty containers are
   * overcounted, and whitespace already in the input is not subtracted, so for
   * structure this errs high. Two re-spellings are not counted: a lone
   * surrogate in a string is escaped (one character becomes six), and a number
   * literal in exponent form may be printed in full (`1e20` becomes 21
   * digits). Each is bounded per character of input, so with them the
   * formatted text stays within about 14 times the input plus
   * {@link MAX_JSON_FORMAT_GROWTH_ALLOWANCE}: still linear.
   */
  growth: number;
}

/**
 * Measure a JSON text for {@link reformatIsBounded}'s size bounds in a
 * single linear scan. Brackets and punctuation inside string literals (and
 * escaped quotes within them) are skipped. Used on text that has already
 * parsed, so it need not validate anything.
 */
export function measureJsonReformat(text: string): JsonReformatMeasure {
  let depth = 0;
  let maxDepth = 0;
  let growth = 0;
  let inString = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (inString) {
      if (ch === "\\") i++;
      else if (ch === '"') inString = false;
    } else if (ch === '"') {
      inString = true;
    } else if (ch === "[" || ch === "{") {
      depth++;
      if (depth > maxDepth) maxDepth = depth;
      growth += 1 + 2 * depth;
    } else if (ch === ",") {
      growth += 1 + 2 * depth;
    } else if (ch === "]" || ch === "}") {
      depth--;
      growth += 1 + 2 * depth;
    } else if (ch === ":") {
      growth += 1;
    }
  }
  return { maxDepth, growth };
}

/** Whether reindenting this JSON text stays within the size bounds. */
export function reformatIsBounded(text: string): boolean {
  const { maxDepth, growth } = measureJsonReformat(text);
  return (
    maxDepth <= MAX_JSON_FORMAT_DEPTH &&
    growth <=
      MAX_JSON_FORMAT_GROWTH_FACTOR * text.length +
        MAX_JSON_FORMAT_GROWTH_ALLOWANCE
  );
}

/**
 * Shown in place of a value {@link formatJsonValue} cannot serialize at all.
 */
export const JSON_TOO_DEEP_NOTICE =
  "This value is nested too deeply to display.";

/**
 * The error on an editor whose value {@link formatJsonValue} cannot serialize.
 * The editor is empty then, so the field has to say that a value is held and
 * block submission until it is replaced.
 */
export const JSON_TOO_DEEP_DRAFT_ERROR = `${JSON_TOO_DEEP_NOTICE} Enter a replacement to continue.`;

/** The error on a field pinned to a constant that cannot be serialized. */
export const CONST_UNSENDABLE_ERROR = "This value cannot be submitted.";

/**
 * Compact JSON for a parsed value, or `null` when it cannot be serialized.
 *
 * `JSON.stringify` recurses in most engines, so a value nested several thousand
 * levels deep overflows the stack and throws, although `JSON.parse` accepted
 * it. The depth at which that happens depends on the engine and on how much
 * stack the caller has used, so it is caught rather than predicted. Every error is treated
 * alike because engines disagree on its type (a `RangeError` in V8 and
 * JavaScriptCore, an `InternalError` in SpiderMonkey).
 */
export function compactJsonValue(value: unknown): string | null {
  try {
    // `undefined` is not JSON and serializes to `undefined`, not a string.
    return JSON.stringify(value) ?? "";
  } catch {
    return null;
  }
}

/**
 * Pretty-print an already-parsed JSON value for display, under the same bounds
 * `ContentViewer` applies to JSON text.
 *
 * Within the bounds the result is exactly `JSON.stringify(value, null, 2)`.
 * Past them it is compact JSON, so the output stays linear in the value's own
 * size. When even that overflows the stack the result is `null`, and the
 * caller shows {@link JSON_TOO_DEEP_NOTICE}. Never throws, so it is safe to
 * call while rendering a value a server controls.
 *
 * The bounds are measured on the compact text, which is linear to produce, and
 * `value` itself is what gets formatted: it is never parsed back from that
 * text, so nothing about an ordinary value changes on the way through.
 */
export function formatJsonValue(value: unknown): string | null {
  const compact = compactJsonValue(value);
  if (compact === null || compact === "" || !reformatIsBounded(compact)) {
    return compact;
  }
  return JSON.stringify(value, null, 2);
}
