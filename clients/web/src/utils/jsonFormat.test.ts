import { describe, it, expect } from "vitest";
import {
  formatJsonValue,
  measureJsonReformat,
  MAX_JSON_FORMAT_DEPTH,
  MAX_JSON_FORMAT_GROWTH_ALLOWANCE,
  MAX_JSON_FORMAT_GROWTH_FACTOR,
} from "./jsonFormat";
import {
  nestedObject,
  OVERFLOW_DEPTH,
  unserializableValue,
} from "../test/fixtures/nestedJson";

/** `rows` numbers inside `depth` nested arrays: shallow enough, but wide. */
function wideNested(depth: number, rows: number): unknown {
  let value: unknown = Array.from({ length: rows }, () => 0);
  for (let i = 1; i < depth; i++) value = [value];
  return value;
}

describe("measureJsonReformat", () => {
  it("reports the deepest array and object nesting", () => {
    expect(measureJsonReformat('{"a":[{"b":[]}]}').maxDepth).toBe(4);
    expect(measureJsonReformat("42").maxDepth).toBe(0);
  });

  it("ignores punctuation inside strings, including after escaped quotes", () => {
    expect(measureJsonReformat('["[[{,:", "\\"[[{,:", "\\\\"]')).toEqual(
      measureJsonReformat('["", "", ""]'),
    );
  });

  it.each([
    '{"a":1,"b":[1,2,{"c":"d"}],"e":{"f":[[]],"g":{}}}',
    "[" + '{"id":1,"tags":["x","y"],"meta":{"k":null}},'.repeat(50) + "0]",
    "[".repeat(40) + "0,1,2" + "]".repeat(40),
  ])(
    "never under-predicts the structural characters reindenting adds (%#)",
    (text) => {
      const added =
        JSON.stringify(JSON.parse(text), null, 2).length - text.length;
      expect(measureJsonReformat(text).growth).toBeGreaterThanOrEqual(added);
    },
  );
});

describe("formatJsonValue", () => {
  it.each([
    ["an object", { a: 1, b: [1, 2, { c: "d" }], e: {}, f: [] }],
    ["an array", [1, "x", null, true]],
    ["a string", 'quo"te\n'],
    ["a number", 42],
    ["null", null],
    ["false", false],
    // Values that would differ if the compact text were parsed back.
    ["negative zero", { n: -0 }],
    ["an integer past the safe range", JSON.parse('{"n":9007199254740993}')],
    ["a member with no JSON form", { a: undefined, b: 1 }],
    ["an own __proto__ key", JSON.parse('{"__proto__":{"a":1},"b":2}')],
    ["a lone surrogate", { s: "\ud800" }],
  ])("matches JSON.stringify with an indent for %s", (_name, value) => {
    expect(formatJsonValue(value)).toBe(JSON.stringify(value, null, 2));
  });

  it("is empty for undefined, which JSON cannot express", () => {
    expect(formatJsonValue(undefined)).toBe("");
  });

  it("indents a large ordinary value", () => {
    const value = Array.from({ length: 5_000 }, (_, id) => ({
      id,
      tags: ["a", "b"],
      meta: { ok: true },
    }));
    expect(JSON.stringify(value).length).toBeGreaterThan(
      MAX_JSON_FORMAT_GROWTH_ALLOWANCE,
    );
    expect(formatJsonValue(value)).toBe(JSON.stringify(value, null, 2));
  });

  it("indents at the depth limit and is compact one level past it", () => {
    const at = nestedObject(MAX_JSON_FORMAT_DEPTH);
    const past = nestedObject(MAX_JSON_FORMAT_DEPTH + 1);
    expect(formatJsonValue(at)).toBe(JSON.stringify(at, null, 2));
    expect(formatJsonValue(past)).toBe(JSON.stringify(past));
  });

  it("indents just under the growth cap and is compact just over it", () => {
    const depth = 20;
    const overCap = (rows: number) => {
      const text = JSON.stringify(wideNested(depth, rows));
      return (
        measureJsonReformat(text).growth >
        MAX_JSON_FORMAT_GROWTH_FACTOR * text.length +
          MAX_JSON_FORMAT_GROWTH_ALLOWANCE
      );
    };
    let rows = 1;
    while (!overCap(rows)) rows++;
    const under = wideNested(depth, rows - 1);
    const over = wideNested(depth, rows);
    expect(formatJsonValue(under)).toBe(JSON.stringify(under, null, 2));
    expect(formatJsonValue(over)).toBe(JSON.stringify(over));
  });

  it("keeps the output of a deep value linear in its size", () => {
    for (const depth of [100, 500, 1_000]) {
      const value = nestedObject(depth);
      expect(formatJsonValue(value)).toHaveLength(JSON.stringify(value).length);
    }
  });

  it("does not throw at a depth where indenting overflows the stack", () => {
    const value = nestedObject(OVERFLOW_DEPTH);
    expect(() => JSON.stringify(value, null, 2)).toThrow(RangeError);
    // Compact where the engine can serialize it at all, `null` where it cannot.
    const text = formatJsonValue(value);
    if (text !== null) expect(text).not.toContain("\n");
  });

  it("returns null rather than throwing when serializing fails", () => {
    expect(formatJsonValue(unserializableValue())).toBeNull();
  });
});
