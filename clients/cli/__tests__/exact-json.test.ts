/**
 * Unit tests for `parseJsonExact` (core/cli/utils/exact-json.ts), the
 * rounding-refusing `JSON.parse` the one-shot CLI and mcpdo share for their
 * JSON-typed flags (#3068). Lives here because `clients/cli` gates
 * `core/cli/` coverage.
 */
import { describe, it, expect } from "vitest";
import {
  ImpreciseJsonIntegerError,
  parseJsonExact,
  parseJsonOrString,
} from "@inspector/core/cli/utils/exact-json.js";

function keyOf(text: string): string | undefined {
  try {
    parseJsonExact(text);
  } catch (e) {
    if (e instanceof ImpreciseJsonIntegerError) return e.key;
    throw e;
  }
  return undefined;
}

describe("parseJsonExact", () => {
  it.each([
    ["0"],
    ["-0"],
    ["42"],
    ["9007199254740991"],
    ["-9007199254740991"],
    // 2^53 is not a *safe* integer, but it is exactly representable.
    ["9007199254740992"],
    // Past 2^53, still sent digit for digit.
    ["1000000000000000000"],
    // Past 1e21, where the wire form switches to exponent notation.
    ["100000000000000000000000"],
    ["-100000000000000000000000"],
    ["1.5"],
    ['"12345678901234567890"'],
    ["true"],
    ["null"],
  ])("parses %s exactly as JSON.parse does", (text) => {
    expect(parseJsonExact(text)).toEqual(JSON.parse(text));
  });

  it.each([
    // Not integer literals: a fraction or an exponent asks for a double.
    ["12345678901234567890.0"],
    ["1234567890123456789e1"],
    ["0.1"],
  ])("leaves the non-integer literal %s alone", (text) => {
    expect(parseJsonExact(text)).toBe(JSON.parse(text));
  });

  it("leaves an overflow to Infinity for the finite-number checks", () => {
    expect(parseJsonExact("1e400")).toBe(Infinity);
    expect(parseJsonExact("9".repeat(400))).toBe(Infinity);
  });

  it.each([
    ["12345678901234567890", ""],
    ["-12345678901234567890", ""],
    ["9007199254740993", ""],
    // Exactly representable as a double, but serialized as its shortest
    // round-trip form (1000000000000000100), which a server parsing integers
    // exactly reads as a different number.
    ["1000000000000000128", ""],
    ["18446744073709551616", ""],
    ["123456789012345678901234", ""],
    ['{"id":12345678901234567890}', "id"],
    ['{"a":{"b":[1,9007199254740993]}}', "1"],
  ])("rejects %s, reporting key %j", (text, key) => {
    expect(keyOf(text)).toBe(key);
  });

  it("names the key and never the value in its message", () => {
    expect(() => parseJsonExact('{"id":12345678901234567890}')).toThrow(
      /^the integer at "id" is too large to send exactly/,
    );
    expect(() => parseJsonExact("12345678901234567890")).toThrow(
      /^the integer is too large/,
    );
    try {
      parseJsonExact('{"id":12345678901234567890}');
    } catch (e) {
      expect(String(e)).not.toContain("1234567890");
      expect((e as Error).name).toBe("ImpreciseJsonIntegerError");
    }
  });

  it.each([
    ["9007199254740992"],
    ["1000000000000000000"],
    ["100000000000000000000000"],
  ])("sends the accepted %s as the same integer on the wire", (text) => {
    // `JSON.stringify` is what the transports write. Compare as integers
    // because a token past 1e21 is written in exponent notation.
    const wire = JSON.stringify(parseJsonExact(text));
    const match = /^(\d+)(?:\.(\d+))?(?:e\+(\d+))?$/.exec(wire)!;
    const [, whole, fraction = "", exponent = "0"] = match;
    expect(
      BigInt(`${whole}${fraction}`) *
        10n ** BigInt(Number(exponent) - fraction.length),
    ).toBe(BigInt(text));
  });

  it("still throws a SyntaxError for malformed JSON", () => {
    expect(() => parseJsonExact("{not json}")).toThrow(SyntaxError);
  });
});

describe("parseJsonOrString", () => {
  it("parses JSON and keeps non-JSON text as the literal string", () => {
    expect(parseJsonOrString('{"a":1}', "x")).toEqual({ a: 1 });
    expect(parseJsonOrString("hello world", "x")).toBe("hello world");
  });

  it("turns an inexact integer into a usage error naming the label", () => {
    expect(() =>
      parseJsonOrString("12345678901234567890", 'value for "id"'),
    ).toThrow(/^Invalid value for "id": the integer is too large/);
  });

  it("propagates a non-syntax failure instead of sending the text as a string", () => {
    // The reviver walk recurses, so nesting this deep overflows the stack
    // even though a plain JSON.parse accepts it.
    const deep = "[".repeat(200_000) + "]".repeat(200_000);
    expect(() => parseJsonOrString(deep, "x")).toThrow(RangeError);
  });
});
