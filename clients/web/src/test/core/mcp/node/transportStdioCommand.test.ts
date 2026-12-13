/**
 * `createTransportNode` refuses a stdio entry with no command (#3273), so a
 * remote entry that a config file left without a `type` fails with the fix
 * rather than with the spawn's own argument error.
 */
import { describe, it, expect } from "vitest";
import { createTransportNode } from "@inspector/core/mcp/node/transport.js";
import { normalizeServerType } from "@inspector/core/mcp/serverList.js";

describe("createTransportNode stdio command (#3273)", () => {
  it("refuses a url-only entry that normalized to stdio", () => {
    expect(() =>
      createTransportNode(
        normalizeServerType({ url: "https://x.example/mcp" }),
      ),
    ).toThrow(/Set its "type" to "streamable-http" or "sse"/);
  });

  it("still builds a stdio transport for an entry with a command", () => {
    expect(
      createTransportNode({ type: "stdio", command: "node" }).transport,
    ).toBeDefined();
  });
});
