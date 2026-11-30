/**
 * `createTransportNode` refuses a remote server URL whose scheme no transport
 * speaks (#3070). The ad-hoc `--server-url` path is refused earlier, by the
 * config builder; this is the check a catalog or config entry reaches, so an
 * `ftp://` entry fails as a usage error rather than as `fetch failed`.
 */
import { describe, it, expect } from "vitest";
import { createTransportNode } from "@inspector/core/mcp/node/transport.js";

describe("createTransportNode URL scheme (#3070)", () => {
  it("refuses a streamable-HTTP entry with a non-http(s) scheme", () => {
    expect(() =>
      createTransportNode({ type: "streamable-http", url: "ftp://x/mcp" }),
    ).toThrow(/Unsupported server URL scheme: ftp:/);
  });

  it("refuses an SSE entry with a non-http(s) scheme", () => {
    expect(() =>
      createTransportNode({ type: "sse", url: "ws://x/sse" }),
    ).toThrow(/Unsupported server URL scheme: ws:/);
  });

  it("still builds an https transport", () => {
    expect(
      createTransportNode({
        type: "streamable-http",
        url: "https://x.example/mcp",
      }).transport,
    ).toBeDefined();
  });
});
