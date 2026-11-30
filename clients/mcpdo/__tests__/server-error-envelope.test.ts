import { describe, it, expect, afterEach, vi } from "vitest";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { ProtocolError } from "@modelcontextprotocol/client";
import { EXIT_CODES } from "@inspector/core/cli/error-handler.js";
import { DaemonServer } from "../src/daemon/server.js";
import { relayedEnvelope } from "../src/daemon/client.js";
import type { DaemonErrorBody } from "../src/daemon/protocol.js";
import { relayedHelperError } from "../src/connection/auth-helper.js";
import { removeDaemonDir } from "./helpers/daemon-endpoint.js";

/**
 * A server's JSON-RPC error response across mcpdo's daemon socket (#3070).
 * The envelope is built by the shared `core/cli/error-handler.ts`; these
 * tests cover the hops, where its `jsonRpcCode` / `jsonRpcData` would
 * otherwise be dropped and `mcpdo prompts/get nope` would lose the server's
 * error code.
 */
describe("mcpdo server_error envelope", () => {
  let dir: string | undefined;
  let server: DaemonServer | undefined;

  afterEach(async () => {
    vi.restoreAllMocks();
    if (server) {
      await server.stop("stop");
      server = undefined;
    }
    if (dir) {
      await removeDaemonDir(dir);
      dir = undefined;
    }
  });

  it("relays a JSON-RPC error's code and data on the daemon error body", async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "mcpdo-rpcerr-"));
    server = new DaemonServer({ dir, idleMs: 0 });
    vi.spyOn(server.registry, "list").mockImplementationOnce(() => {
      throw new ProtocolError(-32602, "Prompt nope not found", {
        name: "nope",
      });
    });
    const response = await server.handle({ id: "1", op: "connections/list" });
    expect(response.ok).toBe(false);
    if (response.ok) return;
    expect(response.error).toEqual({
      code: "server_error",
      message: "Prompt nope not found",
      exitCode: EXIT_CODES.TOOL_ERROR,
      jsonRpcCode: -32602,
      jsonRpcData: { name: "nope" },
    });
  });
});

describe("relayedEnvelope JSON-RPC fields", () => {
  it("rebuilds the JSON-RPC fields on the client, sanitizing the data's strings", () => {
    expect(
      relayedEnvelope({
        code: "server_error",
        message: "m",
        jsonRpcCode: -32601,
        jsonRpcData: { detail: "nope\u001b[2J", list: ["a\u001b"] },
      }),
    ).toEqual({
      code: "server_error",
      jsonRpcCode: -32601,
      jsonRpcData: { detail: "nope␛[2J", list: ["a␛"] },
    });
  });

  it("drops a jsonRpcCode that is not a number", () => {
    // Decoded off the socket, as the client receives it: the declared type is
    // a claim about the wire, and the wrong type is what is under test.
    const body: DaemonErrorBody = JSON.parse(
      '{"code":"server_error","message":"m","jsonRpcCode":"-1"}',
    );
    expect(relayedEnvelope(body)).toEqual({ code: "server_error" });
  });
});

describe("relayedHelperError JSON-RPC fields", () => {
  it("keeps a numeric jsonRpcCode and sanitizes jsonRpcData", () => {
    const error = relayedHelperError(
      {
        event: "error",
        message: "x",
        exitCode: EXIT_CODES.TOOL_ERROR,
        envelope: {
          code: "server_error",
          jsonRpcCode: -32603,
          jsonRpcData: ["boom\u001b"],
        },
      },
      "x",
    );
    expect(error?.envelope).toEqual({
      code: "server_error",
      jsonRpcCode: -32603,
      jsonRpcData: ["boom␛"],
    });
  });
});
