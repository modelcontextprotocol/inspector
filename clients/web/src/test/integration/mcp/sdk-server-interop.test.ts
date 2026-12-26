import { describe, it, expect, afterEach } from "vitest";
import type { AddressInfo } from "node:net";
import { serve, type ServerType } from "@hono/node-server";
import {
  createMcpHandler,
  McpServer,
  MissingRequiredClientCapabilityError,
  type McpHttpHandler,
} from "@modelcontextprotocol/server";
import { z } from "zod/v4";
import { InspectorClient } from "@inspector/core/mcp/inspectorClient.js";
import { createTransportNode } from "@inspector/core/mcp/node/transport.js";
import {
  eraToVersionNegotiation,
  MODERN_PROTOCOL_VERSION,
  type FetchRequestEntry,
} from "@inspector/core/mcp/types.js";
import type { EventType } from "@inspector/core/extension/events/schemas.js";

/**
 * The Inspector against a modern server built directly on the SDK's own
 * `createMcpHandler` (#3337).
 *
 * The Events fixture (`test-servers/src/events.ts`) answers `events/*` from
 * Express middleware, so those requests never reach `createMcpHandler` and its
 * suites say nothing about the routing-header check the SDK itself applies
 * since 2.6.0: a named `events/*` request without `Mcp-Name` is refused with
 * `400` / `-32020` before any handler runs. Here the handlers are registered on
 * a plain `McpServer`, so reaching one proves the header got past that check.
 */

/** Not a safe plain header value, so it crosses in the Base64 sentinel form. */
const EVENT_NAME = "café.ordered";
const EVENT: EventType = {
  name: EVENT_NAME,
  delivery: ["poll", "push", "webhook"],
  inputSchema: { type: "object" },
};
const CALLBACK_URL = "https://hooks.example.com/mcp";

const EVENT_RESULTS: Record<string, Record<string, unknown>> = {
  "events/poll": {
    events: [],
    cursor: "c1",
    hasMore: false,
    truncated: false,
    nextPollMs: 1000,
  },
  "events/stream": {},
  "events/subscribe": {
    id: "sub_1",
    refreshBefore: null,
    cursor: "c1",
    truncated: false,
  },
  "events/unsubscribe": {},
};

describe("a server built on the SDK's createMcpHandler (#3337)", () => {
  let client: InspectorClient | undefined;
  let handler: McpHttpHandler | undefined;
  let httpServer: ServerType | undefined;
  /** `events/*` methods that reached a handler, in order. */
  let handled: string[] = [];

  afterEach(async () => {
    await client?.disconnect();
    client = undefined;
    await handler?.close();
    handler = undefined;
    const listening = httpServer;
    httpServer = undefined;
    if (listening) {
      await new Promise<void>((resolve) => listening.close(() => resolve()));
    }
    handled = [];
  });

  function buildServer(): McpServer {
    const server = new McpServer(
      { name: "sdk-interop", version: "1.0.0" },
      {
        capabilities: {
          extensions: { "io.modelcontextprotocol/events": {} },
        },
      },
    );
    for (const [method, result] of Object.entries(EVENT_RESULTS)) {
      server.server.setRequestHandler(
        method,
        { params: z.looseObject({}), result: z.looseObject({}) },
        async () => {
          handled.push(method);
          return result;
        },
      );
    }
    server.registerTool("needs_sampling", {}, async () => {
      throw new MissingRequiredClientCapabilityError({
        requiredCapabilities: { sampling: {} },
      });
    });
    return server;
  }

  async function start(): Promise<string> {
    const mcp = createMcpHandler(buildServer);
    handler = mcp;
    return await new Promise<string>((resolve) => {
      httpServer = serve(
        {
          fetch: (request) => mcp.fetch(request),
          port: 0,
          hostname: "127.0.0.1",
        },
        (info: AddressInfo) => resolve(`http://127.0.0.1:${info.port}/mcp`),
      );
    });
  }

  async function connect(url: string): Promise<{
    connected: InspectorClient;
    requests: FetchRequestEntry[];
  }> {
    const connected = new InspectorClient(
      { type: "streamable-http", url },
      {
        environment: { transport: createTransportNode },
        versionNegotiation: eraToVersionNegotiation("modern"),
      },
    );
    client = connected;
    const requests: FetchRequestEntry[] = [];
    connected.addEventListener("fetchRequest", (e) => requests.push(e.detail));
    await connected.connect();
    expect(connected.getProtocolEra()).toBe("modern");
    return { connected, requests };
  }

  async function tool(connected: InspectorClient, name: string) {
    const { tools } = await connected.listAllTools();
    const found = tools.find((t) => t.name === name);
    if (!found) throw new Error(`tool ${name} not listed`);
    return found;
  }

  it("refuses a named events/* request that has no Mcp-Name", async () => {
    const url = await start();
    const response = await fetch(url, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        "mcp-protocol-version": MODERN_PROTOCOL_VERSION,
        "mcp-method": "events/poll",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "events/poll",
        params: {
          name: EVENT_NAME,
          _meta: {
            "io.modelcontextprotocol/protocolVersion": MODERN_PROTOCOL_VERSION,
            "io.modelcontextprotocol/clientInfo": { name: "t", version: "1" },
            "io.modelcontextprotocol/clientCapabilities": {},
          },
        },
      }),
    });
    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({ error: { code: -32020 } });
    expect(handled).toEqual([]);
  });

  it("accepts every named events/* request the Inspector sends", async () => {
    const { connected, requests } = await connect(await start());

    await connected.pollEvents(EVENT);
    await connected.streamEvents(EVENT);
    await connected.subscribeEvents(EVENT, {
      delivery: {
        mode: "webhook",
        url: CALLBACK_URL,
        secret: "whsec_dGVzdA==",
      },
    });
    await connected.unsubscribeEvents(EVENT, {
      delivery: { url: CALLBACK_URL },
    });

    expect(handled).toEqual(Object.keys(EVENT_RESULTS));
    const encoded = `=?base64?${Buffer.from(EVENT_NAME).toString("base64")}?=`;
    const sent = requests
      .filter((r) =>
        (r.requestHeaders["mcp-method"] ?? "").startsWith("events/"),
      )
      .map((r) => [
        r.requestHeaders["mcp-method"],
        r.requestHeaders["mcp-name"],
      ]);
    expect(sent).toEqual(handled.map((method) => [method, encoded]));
  });

  // Until SDK 2.6.0 the server folded this throw into an `isError` tool result.
  it("rejects a tool call that needs an undeclared capability with -32021", async () => {
    const { connected } = await connect(await start());
    await expect(
      connected.callTool(await tool(connected, "needs_sampling"), {}),
    ).rejects.toMatchObject({
      code: -32021,
      message: expect.stringContaining("sampling"),
      data: { requiredCapabilities: { sampling: {} } },
    });
  });
});
