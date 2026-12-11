/**
 * prefixedFailure (#3155): the shared rethrow behind InspectorClient's
 * "Failed to …" wrappers. The CLI classifies a ProtocolError only at the top
 * level, so a server's rejection must stay one under the prefix, while any
 * other failure stays a plain Error.
 */
import { describe, it, expect } from "vitest";
import {
  ProtocolError,
  ResourceNotFoundError,
  SdkError,
  SdkErrorCode,
} from "@modelcontextprotocol/client";
import { prefixedFailure } from "@inspector/core/mcp/prefixedFailure.js";

describe("prefixedFailure (#3155)", () => {
  it("keeps a server's JSON-RPC rejection a ProtocolError with its code and data", () => {
    const original = new ProtocolError(-32602, "bad completion arg", {
      field: "who",
    });
    const thrown = prefixedFailure(
      "Failed to get completions: bad completion arg",
      original,
    );
    expect(ProtocolError.isInstance(thrown)).toBe(true);
    expect(thrown).toMatchObject({
      code: -32602,
      data: { field: "who" },
      message: "Failed to get completions: bad completion arg",
      cause: original,
    });
  });

  it("keeps a branded subclass branded", () => {
    const thrown = prefixedFailure(
      "Failed to get completions: nope",
      new ResourceNotFoundError("x://nope"),
    );
    expect(ResourceNotFoundError.isInstance(thrown)).toBe(true);
    expect(thrown.message).toBe("Failed to get completions: nope");
  });

  it("wraps any other failure in a plain Error", () => {
    const closed = new SdkError(SdkErrorCode.ConnectionClosed, "closed");
    const thrown = prefixedFailure("Failed to get completions: closed", closed);
    expect(ProtocolError.isInstance(thrown)).toBe(false);
    expect(SdkError.isInstance(thrown)).toBe(false);
    expect(thrown.message).toBe("Failed to get completions: closed");
    expect(thrown.cause).toBe(closed);
  });
});
