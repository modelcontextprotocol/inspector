/**
 * `--max-response-size` and the stored `maxResponseSizeMb` it overrides, run
 * against a server whose `tools/list` reply is a little over 1 MB.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { parseMaxResponseSize } from "@inspector/core/cli/handlers/max-response-size.js";
import { EXIT_CODES, UsageError } from "@inspector/core/cli/exit-codes.js";
import { oversizedReply } from "@inspector/core/mcp/responseSize.js";
import { runCli } from "./helpers/cli-runner.js";
import { expectCliFailure, expectCliSuccess } from "./helpers/assertions.js";

describe("parseMaxResponseSize", () => {
  it.each([
    ["1", 1],
    [" 100 ", 100],
    ["256", 256],
  ])("accepts %j", (value, mb) => {
    expect(parseMaxResponseSize(value)).toBe(mb);
  });

  it.each(["", "  ", "0", "-1", "257", "1.5", "1e2", "0x10", "16MB", "big"])(
    "refuses %j as a usage error",
    (value) => {
      expect(() => parseMaxResponseSize(value)).toThrow(UsageError);
      expect(() => parseMaxResponseSize(value)).toThrow(
        "--max-response-size must be a whole number of MB from 1 to 256",
      );
    },
  );
});

describe("--max-response-size", () => {
  let server: Server;
  let url: string;
  let dir: string;

  beforeAll(async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "cli-max-response-size-"));
    server = createServer((req, res) => {
      let body = "";
      req.setEncoding("utf8");
      req.on("data", (chunk: string) => (body += chunk));
      req.on("end", () => {
        if (req.method !== "POST") {
          res.writeHead(405).end();
          return;
        }
        const message = JSON.parse(body) as { id?: number; method: string };
        if (message.id === undefined) {
          res.writeHead(202).end();
          return;
        }
        if (req.url === "/look-alike" && message.method === "tools/list") {
          // What the Inspector would report, but sent by the server.
          const error = oversizedReply(message.id, 1024 * 1024);
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify(error));
          return;
        }
        const result =
          message.method === "initialize"
            ? {
                protocolVersion: "2025-06-18",
                capabilities: { tools: {} },
                serverInfo: { name: "large", version: "1" },
              }
            : {
                tools: [
                  {
                    name: "large",
                    description: "a".repeat(1024 * 1024),
                    inputSchema: { type: "object" },
                  },
                ],
              };
        const text = JSON.stringify({ jsonrpc: "2.0", id: message.id, result });
        const asEvent = req.url === "/events";
        res.writeHead(200, {
          "content-type": asEvent ? "text/event-stream" : "application/json",
        });
        res.end(asEvent ? `data: ${text}\n\n` : text);
      });
    });
    await new Promise<void>((resolve) =>
      server.listen(0, "127.0.0.1", resolve),
    );
    url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/mcp`;
  });

  afterAll(async () => {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(dir, { recursive: true, force: true });
  });

  const list = (...args: string[]) =>
    runCli([...args, "--method", "tools/list", "--format", "json"]);

  const envelopeOf = (result: { stderr: string }) =>
    (
      JSON.parse(result.stderr.trim().split("\n").at(-1)!) as {
        error: Record<string, unknown>;
      }
    ).error;

  /** The Inspector's limit, not an answer from the server. */
  function expectOverLimit(result: {
    exitCode: number | null;
    stderr: string;
  }) {
    expect(result.exitCode).toBe(1);
    const envelope = envelopeOf(result);
    expect(envelope.code).toBe("error");
    expect(envelope).not.toHaveProperty("jsonRpcCode");
    expect(envelope.message).toContain("1 MB limit");
    expect(envelope.message).toContain("--max-response-size <mb>");
  }

  /** A config file whose one server stores `maxResponseSizeMb`. */
  function configWith(maxResponseSizeMb: number): string {
    const file = path.join(dir, `limit-${maxResponseSizeMb}.json`);
    fs.writeFileSync(
      file,
      JSON.stringify({
        mcpServers: { large: { type: "http", url, maxResponseSizeMb } },
      }),
    );
    return file;
  }

  it("bounds an ad-hoc server, which otherwise gets the default", async () => {
    expectCliSuccess(await list(url, "--transport", "http"));
    const result = await list(
      url,
      "--transport",
      "http",
      "--max-response-size",
      "1",
    );
    expectOverLimit(result);
  });

  it("names the limit for a reply sent as an event too, without a timeout", async () => {
    const events = url.replace("/mcp", "/events");
    expectCliSuccess(await list(events, "--transport", "http"));
    const result = await list(
      ...[events, "--transport", "http", "--max-response-size", "1"],
    );
    expectOverLimit(result);
  });

  it("reports a server's look-alike error as the server's", async () => {
    const result = await list(
      ...[url.replace("/mcp", "/look-alike"), "--transport", "http"],
    );
    expect(result.exitCode).toBe(EXIT_CODES.TOOL_ERROR);
    expect(envelopeOf(result)).toMatchObject({
      code: "server_error",
      jsonRpcCode: -32603,
    });
  });

  it("honours the stored limit and overrides it in either direction", async () => {
    const low = configWith(1);
    const refused = await list("--config", low);
    expectCliFailure(refused);
    expect(refused.stderr).toContain("1 MB limit");
    expectCliSuccess(await list("--config", low, "--max-response-size", "2"));

    const high = configWith(2);
    expectCliSuccess(await list("--config", high));
    expectCliFailure(await list("--config", high, "--max-response-size", "1"));
  });
});
