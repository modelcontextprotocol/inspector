import { describe, it, expect } from "vitest";
import {
  assertServerUrlScheme,
  assertStdioCommand,
  getOAuthServerUrl,
  getServerType,
  isOAuthCapableServerType,
} from "@inspector/core/mcp/config.js";
import type { StdioServerConfig } from "@inspector/core/mcp/types.js";

describe("isOAuthCapableServerType", () => {
  it("returns true for remote HTTP transports", () => {
    expect(isOAuthCapableServerType("sse")).toBe(true);
    expect(isOAuthCapableServerType("streamable-http")).toBe(true);
  });

  it("returns false for stdio", () => {
    expect(isOAuthCapableServerType("stdio")).toBe(false);
  });

  it("aligns with getServerType for configs without an explicit type", () => {
    const type = getServerType({ type: "stdio", command: "node" });
    expect(isOAuthCapableServerType(type)).toBe(false);
  });
});

describe("getOAuthServerUrl", () => {
  it("returns the MCP URL for HTTP transports", () => {
    expect(
      getOAuthServerUrl({
        type: "streamable-http",
        url: "https://mcp.example.com/mcp",
      }),
    ).toBe("https://mcp.example.com/mcp");
    expect(
      getOAuthServerUrl({ type: "sse", url: "https://mcp.example.com/sse" }),
    ).toBe("https://mcp.example.com/sse");
  });

  it("returns undefined for stdio", () => {
    expect(
      getOAuthServerUrl({ type: "stdio", command: "node", args: [] }),
    ).toBeUndefined();
  });
});

describe("assertServerUrlScheme (#3070)", () => {
  it("accepts http and https URLs", () => {
    expect(() => assertServerUrlScheme("http://localhost/mcp")).not.toThrow();
    expect(() => assertServerUrlScheme("HTTPS://x.example/mcp")).not.toThrow();
  });

  it("refuses another scheme, naming the scheme but not the URL", () => {
    expect(() => assertServerUrlScheme("ftp://x/mcp?token=SECRET")).toThrow(
      "Unsupported server URL scheme: ftp:. Use an http:// or https:// URL.",
    );
  });

  it("leaves a URL that does not parse to the caller", () => {
    expect(() => assertServerUrlScheme("not a url")).not.toThrow();
  });
});

describe("assertStdioCommand (#3273)", () => {
  it("accepts an entry with a command", () => {
    expect(() => assertStdioCommand({ command: "node" })).not.toThrow();
  });

  it.each([{}, { command: "" }, { command: 42 }])(
    "refuses an entry with no usable command: %j",
    (entry) => {
      expect(() => assertStdioCommand(entry as StdioServerConfig)).toThrow(
        'Server entry is configured as stdio but has no "command" to run.',
      );
    },
  );

  it("names the type to set on a url entry, without repeating the url", () => {
    const entry = { command: "", url: "https://x.example/mcp?token=SECRET" };
    let message = "";
    try {
      assertStdioCommand(entry);
    } catch (err) {
      message = err instanceof Error ? err.message : String(err);
    }
    expect(message).toContain('"streamable-http" or "sse"');
    expect(message).not.toContain("SECRET");
  });
});
