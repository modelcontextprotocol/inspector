import { describe, it, expect } from "vitest";
import { isActionableCardTarget } from "./cardTarget";

describe("isActionableCardTarget", () => {
  it.each([
    "https://example.com/mcp",
    "http://localhost:3260/mcp",
    "http://127.0.0.1:3260/server-card",
    "http://[::1]:3260/mcp",
    "example.com",
    "example.com:8443",
    "https://example.com/.well-known/ai-catalog.json",
  ])("accepts %s for both actions", (input) => {
    expect(isActionableCardTarget(input, "fetch")).toBe(true);
    expect(isActionableCardTarget(input, "check")).toBe(true);
  });

  it.each([
    "http://devbox:8080/mcp",
    "https://exa",
    "https://example.com./server-card",
    "example.com.",
  ])(
    "accepts %s, an explicit URL or a dotted host, for both actions",
    (input) => {
      expect(isActionableCardTarget(input, "fetch")).toBe(true);
      expect(isActionableCardTarget(input, "check")).toBe(true);
    },
  );

  it.each(["", "   ", "a", "devbox", "example.c", "ftp://example.com/x"])(
    "refuses %j for both actions",
    (input) => {
      expect(isActionableCardTarget(input, "fetch")).toBe(false);
      expect(isActionableCardTarget(input, "check")).toBe(false);
    },
  );

  it("accepts a schemeless host/path for Fetch only, as the parsers do", () => {
    expect(isActionableCardTarget("example.com/mcp", "fetch")).toBe(true);
    expect(isActionableCardTarget("example.com/mcp", "check")).toBe(false);
  });
});
