import { describe, it, expect, afterEach } from "vitest";
import {
  createServer,
  type IncomingMessage,
  type Server,
  type ServerResponse,
} from "node:http";
import type { AddressInfo } from "node:net";
import { runCli } from "./helpers/cli-runner.js";

/**
 * A Streamable HTTP server that answers the standalone `GET` with an error
 * status (#3422). It advertises `logging`, and holds its `logging/setLevel`
 * answer until the `GET` has been refused, so the refusal always lands while
 * `connect()` is still awaiting that call: the window the bug needed.
 */

interface RpcMessage {
  id?: number;
  method: string;
  params?: { arguments?: { text?: string } };
}

const REFUSAL_LANDS_MS = 50;

let server: Server | null = null;

function resultFor(message: RpcMessage): unknown {
  switch (message.method) {
    case "initialize":
      return {
        protocolVersion: "2025-03-26",
        capabilities: { logging: {}, tools: {} },
        serverInfo: { name: "no-stream", version: "1.0.0" },
      };
    case "tools/list":
      return {
        tools: [
          {
            name: "echo",
            inputSchema: {
              type: "object",
              properties: { text: { type: "string" } },
            },
          },
        ],
      };
    case "tools/call":
      return {
        content: [{ type: "text", text: message.params?.arguments?.text }],
      };
    default:
      return {};
  }
}

async function startServer(
  getStatus: number,
): Promise<{ url: string; methods: string[] }> {
  const methods: string[] = [];
  let refused: () => void = () => {};
  const getRefused = new Promise<void>((resolve) => {
    refused = resolve;
  });

  const answer = async (req: IncomingMessage, res: ServerResponse) => {
    if (req.method !== "POST") {
      res.writeHead(req.method === "GET" ? getStatus : 405).end();
      if (req.method === "GET") refused();
      return;
    }
    let body = "";
    for await (const chunk of req) body += String(chunk);
    const message = JSON.parse(body) as RpcMessage;
    methods.push(message.method);
    if (message.id === undefined) {
      res.writeHead(202).end();
      return;
    }
    if (message.method === "server/discover") {
      res.writeHead(400).end();
      return;
    }
    if (message.method === "logging/setLevel") {
      await getRefused;
      // The refusal is on the wire; let the client read it first.
      await new Promise((resolve) => setTimeout(resolve, REFUSAL_LANDS_MS));
    }
    res.writeHead(200, { "content-type": "application/json" });
    res.end(
      JSON.stringify({
        jsonrpc: "2.0",
        id: message.id,
        result: resultFor(message),
      }),
    );
  };

  const started = createServer((req, res) => {
    answer(req, res).catch((error: unknown) => {
      res.destroy(error instanceof Error ? error : undefined);
    });
  });
  server = started;
  await new Promise<void>((resolve) => started.listen(0, "127.0.0.1", resolve));
  const { port } = started.address() as AddressInfo;
  return { url: `http://127.0.0.1:${port}/mcp`, methods };
}

afterEach(async () => {
  const running = server;
  server = null;
  if (running) await new Promise((resolve) => running.close(resolve));
});

describe("a server that refuses the notification stream (#3422)", () => {
  it.each([400, 404, 405, 500])(
    "lists and calls tools when the GET is answered %i",
    async (status) => {
      const { url, methods } = await startServer(status);

      const list = await runCli([url, "--method", "tools/list"]);
      expect(list.stderr).toBe("");
      expect(list.exitCode).toBe(0);
      expect(
        (JSON.parse(list.stdout) as { tools: { name: string }[] }).tools.map(
          (tool) => tool.name,
        ),
      ).toEqual(["echo"]);
      expect(methods).toContain("logging/setLevel");

      const call = await runCli([
        url,
        "--method",
        "tools/call",
        "--tool-name",
        "echo",
        "--tool-arg",
        "text=hi",
      ]);
      expect(call.exitCode).toBe(0);
      expect(JSON.parse(call.stdout)).toEqual({
        content: [{ type: "text", text: "hi" }],
      });
    },
  );
});
