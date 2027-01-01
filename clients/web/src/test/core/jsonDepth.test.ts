import { describe, it, expect } from "vitest";
import { exceedsMaxDepth } from "@inspector/core/json/jsonDepth.js";
import { MAX_DEPTH } from "@inspector/core/json/localRefs.js";
import { nestedObject, OVERFLOW_DEPTH } from "../fixtures/nestedJson";

describe("exceedsMaxDepth", () => {
  it("counts nested containers, not the value they hold", () => {
    expect(exceedsMaxDepth("text")).toBe(false);
    expect(exceedsMaxDepth(null)).toBe(false);
    expect(exceedsMaxDepth(nestedObject(MAX_DEPTH))).toBe(false);
    expect(exceedsMaxDepth(nestedObject(MAX_DEPTH + 1))).toBe(true);
    expect(exceedsMaxDepth([1, nestedObject(MAX_DEPTH)])).toBe(true);
  });

  it("is safe on a value deep enough to overflow a full walk", () => {
    expect(exceedsMaxDepth(nestedObject(OVERFLOW_DEPTH))).toBe(true);
  });
});
