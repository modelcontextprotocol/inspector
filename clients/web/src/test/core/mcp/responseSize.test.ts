/** `maxResponseSizeMb`'s range check and resolution (`core/mcp/responseSize.ts`). */
import { describe, it, expect } from "vitest";
import {
  DEFAULT_MAX_RESPONSE_SIZE_MB,
  MAX_RESPONSE_SIZE_MB_CEILING,
  isMaxResponseSizeMb,
  resolveMaxResponseBytes,
} from "@inspector/core/mcp/responseSize.js";

const MIB = 1024 * 1024;

describe("isMaxResponseSizeMb", () => {
  it.each([1, DEFAULT_MAX_RESPONSE_SIZE_MB, MAX_RESPONSE_SIZE_MB_CEILING])(
    "accepts %s",
    (value) => expect(isMaxResponseSizeMb(value)).toBe(true),
  );

  it.each([
    0,
    -1,
    1.5,
    MAX_RESPONSE_SIZE_MB_CEILING + 1,
    NaN,
    Infinity,
    "16",
    null,
    undefined,
  ])("refuses %s", (value) => expect(isMaxResponseSizeMb(value)).toBe(false));
});

describe("resolveMaxResponseBytes", () => {
  it("counts the setting in MB of 1024 * 1024 bytes", () => {
    expect(resolveMaxResponseBytes({ maxResponseSizeMb: 2 })).toBe(2 * MIB);
  });

  it("defaults to 16 MB when absent", () => {
    expect(resolveMaxResponseBytes(undefined)).toBe(16 * MIB);
    expect(resolveMaxResponseBytes({})).toBe(16 * MIB);
  });

  it.each([0, -1, 1.5, 100_000, Infinity])(
    "never turns the limit off for an unusable %s",
    (maxResponseSizeMb) =>
      expect(resolveMaxResponseBytes({ maxResponseSizeMb })).toBe(16 * MIB),
  );
});
