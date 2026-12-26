import { describe, it, expect } from "vitest";
import {
  isServerCardSource,
  normalizeServerCardSource,
  reservedServerCardUrl,
} from "@inspector/core/extension/server-card/source.js";

describe("ServerCardSource (#3376)", () => {
  it.each([
    [{ kind: "url", cardUrl: "https://x.test/mcp/server-card" }],
    [
      {
        kind: "inline",
        catalogUrl: "https://x.test/.well-known/ai-catalog.json",
        identifier: "urn:air:x.test:mcp:weather",
      },
    ],
  ])("accepts %j", (source) => {
    expect(isServerCardSource(source)).toBe(true);
  });

  it.each([
    [null],
    ["https://x.test"],
    [[]],
    [{ kind: "url" }],
    [{ kind: "url", cardUrl: "" }],
    [{ kind: "inline", catalogUrl: "https://x.test/c.json" }],
    [{ kind: "inline", catalogUrl: 1, identifier: "a" }],
    [{ kind: "file", cardUrl: "https://x.test" }],
  ])("rejects %j", (value) => {
    expect(isServerCardSource(value)).toBe(false);
  });

  it("keeps only the fields of the source's kind", () => {
    const url = { kind: "url", cardUrl: "https://x.test/c", extra: 1 } as const;
    expect(normalizeServerCardSource(url)).toEqual({
      kind: "url",
      cardUrl: "https://x.test/c",
    });
    const inline = {
      kind: "inline",
      catalogUrl: "https://x.test/c.json",
      identifier: "a",
      cardUrl: "stray",
    } as const;
    expect(normalizeServerCardSource(inline)).toEqual({
      kind: "inline",
      catalogUrl: "https://x.test/c.json",
      identifier: "a",
    });
  });

  it.each([
    ["https://x.test/mcp", "https://x.test/mcp/server-card"],
    ["https://x.test/mcp/", "https://x.test/mcp/server-card"],
    ["https://x.test", "https://x.test/server-card"],
    [
      "http://localhost:3000/mcp?token=s3cret#frag",
      "http://localhost:3000/mcp/server-card",
    ],
  ])("puts the reserved card location for %s at %s", (endpoint, card) => {
    expect(reservedServerCardUrl(endpoint)).toBe(card);
  });

  it("throws on a non-URL", () => {
    expect(() => reservedServerCardUrl("not a url")).toThrow(TypeError);
  });
});
