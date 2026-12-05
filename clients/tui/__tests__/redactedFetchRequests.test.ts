import { describe, it, expect } from "vitest";
import type { FetchRequestEntry } from "@inspector/core/mcp/index.js";
import {
  redactedFetchRequest,
  redactedFetchRequests,
} from "../src/utils/redactedFetchRequests.js";

const entry = (id: string): FetchRequestEntry => ({
  id,
  timestamp: new Date(0),
  method: "POST",
  url: "https://as.example/token",
  requestHeaders: { Authorization: "Bearer live", Accept: "*/*" },
  category: "auth",
});

describe("redactedFetchRequests (#3077)", () => {
  it("redacts every entry, leaving the recorded ones untouched", () => {
    const recorded = [entry("a"), entry("b")];
    const shown = redactedFetchRequests(recorded);
    expect(shown.map((e) => e.requestHeaders.Authorization)).toEqual([
      "[REDACTED]",
      "[REDACTED]",
    ]);
    expect(shown[0]!.requestHeaders.Accept).toBe("*/*");
    expect(recorded[0]!.requestHeaders.Authorization).toBe("Bearer live");
  });

  it("reuses the redacted copy of an unchanged entry and recomputes a replaced one", () => {
    const a = entry("a");
    const first = redactedFetchRequest(a);
    expect(redactedFetchRequest(a)).toBe(first);
    // The log replaces an entry when it updates one, so a new object misses.
    const updated = { ...a, responseBody: "ok" };
    const second = redactedFetchRequest(updated);
    expect(second).not.toBe(first);
    expect(second.responseBody).toBe("ok");
  });
});
