/**
 * Tests for the shared `isRecord` guard (`core/json/isRecord.ts`, #3145): the
 * one definition the former private copies across core, mcpdo and web now
 * import, so its semantics are pinned here once.
 */
import { describe, expect, it } from "vitest";
import { isRecord } from "@inspector/core/json/isRecord.js";

describe("isRecord", () => {
  it("accepts plain and class-built objects", () => {
    expect(isRecord({})).toBe(true);
    expect(isRecord({ a: 1 })).toBe(true);
    expect(isRecord(new Date())).toBe(true);
  });

  it("rejects null, arrays and primitives", () => {
    for (const value of [null, undefined, [], [1], "x", 1, true, () => {}]) {
      expect(isRecord(value)).toBe(false);
    }
  });
});
