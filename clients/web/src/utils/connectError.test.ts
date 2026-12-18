import { describe, expect, it } from "vitest";
import { UnsupportedProtocolVersionError } from "@modelcontextprotocol/client";
import { connectErrorOf } from "./connectError";

describe("connectErrorOf", () => {
  it("carries the era mismatch with the message it explains", () => {
    const refusal = new UnsupportedProtocolVersionError({
      supported: ["2026-07-28"],
      requested: "2025-11-25",
    });
    expect(connectErrorOf(refusal, "legacy")).toEqual({
      message: refusal.message,
      eraMismatch: {
        configuredEra: "legacy",
        supported: ["2026-07-28"],
        suggestedEras: ["modern", "auto"],
      },
    });
  });

  it("has no mismatch for any other failure", () => {
    expect(connectErrorOf("boom", "legacy")).toEqual({
      message: "boom",
      eraMismatch: undefined,
    });
  });
});
