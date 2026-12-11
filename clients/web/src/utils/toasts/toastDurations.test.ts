import { describe, expect, it } from "vitest";
import {
  TOAST_AUTOCLOSE_BRIEF_MS,
  TOAST_AUTOCLOSE_LONG_MS,
  TOAST_AUTOCLOSE_MEDIUM_MS,
  TOAST_AUTOCLOSE_SHORT_MS,
} from "./toastDurations";

describe("toast autoClose tiers", () => {
  it("keeps the durations the call sites used before they were named", () => {
    expect(TOAST_AUTOCLOSE_BRIEF_MS).toBe(3000);
    expect(TOAST_AUTOCLOSE_SHORT_MS).toBe(4000);
    expect(TOAST_AUTOCLOSE_MEDIUM_MS).toBe(5000);
    expect(TOAST_AUTOCLOSE_LONG_MS).toBe(6000);
  });
});
