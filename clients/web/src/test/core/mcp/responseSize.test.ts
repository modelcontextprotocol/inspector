/** `maxResponseSizeMb`'s range check and resolution (`core/mcp/responseSize.ts`). */
import { describe, it, expect } from "vitest";
import { ProtocolError } from "@modelcontextprotocol/client";
import {
  DEFAULT_MAX_RESPONSE_SIZE_MB,
  MAX_RESPONSE_SIZE_MB_CEILING,
  ResponseTooLargeError,
  isMaxResponseSizeMb,
  oversizedReply,
  oversizedReplyError,
  resolveMaxResponseBytes,
} from "@inspector/core/mcp/responseSize.js";

const MIB = 1024 * 1024;

describe("isMaxResponseSizeMb", () => {
  it.each([1, DEFAULT_MAX_RESPONSE_SIZE_MB, MAX_RESPONSE_SIZE_MB_CEILING])(
    "accepts %s",
    (value) => expect(isMaxResponseSizeMb(value)).toBe(true),
  );

  it.each([
    0,
    -1,
    1.5,
    MAX_RESPONSE_SIZE_MB_CEILING + 1,
    NaN,
    Infinity,
    "16",
    null,
    undefined,
  ])("refuses %s", (value) => expect(isMaxResponseSizeMb(value)).toBe(false));
});

describe("resolveMaxResponseBytes", () => {
  it("counts the setting in MB of 1024 * 1024 bytes", () => {
    expect(resolveMaxResponseBytes({ maxResponseSizeMb: 2 })).toBe(2 * MIB);
  });

  it("defaults to 16 MB when absent", () => {
    expect(resolveMaxResponseBytes(undefined)).toBe(16 * MIB);
    expect(resolveMaxResponseBytes({})).toBe(16 * MIB);
  });

  it.each([0, -1, 1.5, 100_000, Infinity])(
    "never turns the limit off for an unusable %s",
    (maxResponseSizeMb) =>
      expect(resolveMaxResponseBytes({ maxResponseSizeMb })).toBe(16 * MIB),
  );
});

describe("oversizedReplyError", () => {
  const reply = oversizedReply(7, MIB);

  it("recognizes the reply and the SDK's rejection made from it", () => {
    const { code, message, data } = reply.error;
    const rejection = ProtocolError.fromError(code, message, data);
    for (const value of [reply, rejection]) {
      const error = oversizedReplyError(value);
      expect(error).toBeInstanceOf(ResponseTooLargeError);
      expect(error).toMatchObject({ limitBytes: MIB, message });
    }
  });

  it.each([
    ["a reply with the same content", JSON.parse(JSON.stringify(reply))],
    ["an error with no data", new ProtocolError(-32603, "x")],
    ["a result", { jsonrpc: "2.0", id: 7, result: {} }],
    ["no object at all", "x"],
  ])("does not recognize %s", (_name, value) => {
    expect(oversizedReplyError(value)).toBeUndefined();
  });
});
