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
    // An exact power of two far past 2^53.
    ["18446744073709551616"],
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

  it("still throws a SyntaxError for malformed JSON", () => {
    expect(() => parseJsonExact("{not json}")).toThrow(SyntaxError);
  });
});
