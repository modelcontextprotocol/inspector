import { describe, it, expect, afterAll } from "vitest";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { runCli } from "./helpers/cli-runner.js";
import {
  createArgsPrompt,
  createTestServerHttp,
  createTestServerInfo,
  getTestMcpServerCommand,
  type TestServerHttp,
} from "@modelcontextprotocol/inspector-test-server";
import { ProtocolError } from "@modelcontextprotocol/client";
import { InspectorClient } from "@inspector/core/mcp/index.js";
import { createTransportNode } from "@inspector/core/mcp/node/transport.js";
import { eraToVersionNegotiation } from "@inspector/core/mcp/types.js";
import {
  classifyError,
  EXIT_CODES,
} from "@inspector/core/cli/error-handler.js";

/**
 * The failure classes #3070 split out of the catch-all, end to end through the
 * CLI: each used to exit `1` (the usage code) or `4` (retryable), which left a
 * CI job unable to tell a misconfigured job from a server that said no, a
 * server that never came up, or a network fault worth retrying.
 */

type Envelope = {
  error: { code: string; message: string; jsonRpcCode?: number };
};

function envelopeOf(stderr: string): Envelope {
  const lines = stderr.trim().split("\n");
  return JSON.parse(lines[lines.length - 1]!) as Envelope;
}

describe("CLI failure classes (#3070)", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "cli-3070-"));
  afterAll(() => fs.rmSync(dir, { recursive: true, force: true }));

  it("exits 5 with server_error and the JSON-RPC code for an unknown prompt", async () => {
    const { command, args } = getTestMcpServerCommand();
    const result = await runCli([
      command,
      ...args,
      "--cli",
      "--method",
      "prompts/get",
      "--prompt-name",
      "no_such_prompt",
    ]);
    expect(result.exitCode).toBe(5);
    const { error } = envelopeOf(result.stderr);
    expect(error.code).toBe("server_error");
    expect(error.jsonRpcCode).toBe(-32602);
  });

  it("exits 14 with server_exited for a stdio command that does not exist", async () => {
    const result = await runCli([
      "inspector-no-such-binary-3070",
      "--cli",
      "--method",
      "tools/list",
    ]);
    expect(result.exitCode).toBe(14);
    expect(envelopeOf(result.stderr).error.code).toBe("server_exited");
  });

  it("exits 14 with server_exited for a stdio server that exits on startup", async () => {
    // A script file rather than `node -e`: `-e` is the CLI's own env flag.
    const script = path.join(dir, "exit3.mjs");
    fs.writeFileSync(script, "process.exit(3);\n");
    const result = await runCli([
      process.execPath,
      script,
      "--cli",
      "--quiet",
      "--method",
      "tools/list",
    ]);
    expect(result.exitCode).toBe(14);
    expect(envelopeOf(result.stderr).error.code).toBe("server_exited");
  });

  it("refuses an unsupported URL scheme as a usage error, not as unreachable", async () => {
    const result = await runCli([
      "--cli",
      "--server-url",
      "ftp://x/mcp",
      "--method",
      "tools/list",
    ]);
    expect(result.exitCode).toBe(1);
    const { error } = envelopeOf(result.stderr);
    expect(error.code).toBe("error");
    expect(error.message).toMatch(/Unsupported server URL scheme: ftp:/);
  });
});

describe("subscribe rejection reaches the envelope (#3095)", () => {
  const URI = "test://refused";

  /** A server that declares subscriptions and refuses every subscribe. */
  async function refusingServer(code: number): Promise<TestServerHttp> {
    const server = createTestServerHttp({
      serverInfo: createTestServerInfo("subscribe-refusal", "1.0.0"),
      subscriptions: true,
      resources: [{ uri: URI, name: "refused", text: "v" }],
      onResourceSubscribe: () => {
        throw new ProtocolError(code, "subscription refused", { uri: URI });
      },
    });
    await server.start();
    return server;
  }

  // The one-shot CLI has no resources/subscribe method (it is a stream, which
  // mcpdo serves), so this drives the same InspectorClient call mcpdo makes
  // against a real server and classifies its rejection the way both CLIs do.
  // The Inspector used to wrap the reply in a plain Error, which hid the
  // ProtocolError from the classifier and exited 1, the usage code.
  for (const code of [-32601, -32602]) {
    it(`classifies a ${code} reply to resources/subscribe as server_error, exit 5`, async () => {
      const server = await refusingServer(code);
      const client = new InspectorClient(
        { type: "streamable-http", url: server.url },
        {
          environment: { transport: createTransportNode },
          versionNegotiation: eraToVersionNegotiation("legacy"),
        },
      );
      try {
        await client.connect();
        const rejection = await client.subscribeToResource(URI).then(
          () => undefined,
          (error: unknown) => error,
        );
        const { exitCode, envelope } = classifyError(rejection);
        expect(exitCode).toBe(EXIT_CODES.TOOL_ERROR);
        expect(envelope).toMatchObject({
          code: "server_error",
          jsonRpcCode: code,
          jsonRpcData: { uri: URI },
        });
        expect(envelope.message).toMatch(
          /^Failed to subscribe to resource: .*subscription refused/,
        );
      } finally {
        await client.disconnect().catch(() => {});
        await server.stop();
      }
    });
  }
});

describe("completion rejection reaches the envelope (#3155)", () => {
  // mcpdo's prompts/complete reaches the server through
  // InspectorClient.getCompletions, which used to wrap a server's rejection in
  // a plain Error: the CLI then exited 1 as a generic `error` with no
  // jsonRpcCode. This drives the same call against a real server whose
  // completion handler refuses, and classifies it the way both CLIs do.
  it("classifies a -32602 reply to completion/complete as server_error, exit 5", async () => {
    const server = createTestServerHttp({
      serverInfo: createTestServerInfo("completion-refusal", "1.0.0"),
      prompts: [
        createArgsPrompt({
          city: () => {
            throw new ProtocolError(-32602, "bad completion arg", {
              field: "city",
            });
          },
        }),
      ],
    });
    await server.start();
    const client = new InspectorClient(
      { type: "streamable-http", url: server.url },
      {
        environment: { transport: createTransportNode },
        versionNegotiation: eraToVersionNegotiation("legacy"),
      },
    );
    try {
      await client.connect();
      const rejection = await client
        .getCompletions(
          { type: "ref/prompt", name: "args_prompt" },
          "city",
          "a",
        )
        .then(
          () => undefined,
          (error: unknown) => error,
        );
      const { exitCode, envelope } = classifyError(rejection);
      expect(exitCode).toBe(EXIT_CODES.TOOL_ERROR);
      expect(envelope).toMatchObject({
        code: "server_error",
        jsonRpcCode: -32602,
        jsonRpcData: { field: "city" },
      });
      expect(envelope.message).toMatch(
        /^Failed to get completions: .*bad completion arg/,
      );
    } finally {
      await client.disconnect().catch(() => {});
      await server.stop();
    }
  });
});
