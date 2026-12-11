/**
 * `InspectorClient.findListedTool` against a real connection, in both eras: the
 * fresh, raw, paginated `tools/list` lookup the MCP Apps host uses to decide
 * whether an app may call a tool. The properties pinned here are the ones the
 * visibility gate depends on: a malformed sibling entry must not make a valid
 * tool unfindable, entries come back raw (so `_meta.ui.visibility` is read as
 * the server sent it), every page is searched, and a walk that cannot finish
 * fails rather than reporting "not found" from a partial listing.
 */

import { describe, it, expect, afterEach } from "vitest";
import {
  createServer,
  type IncomingMessage,
  type Server,
  type ServerResponse,
} from "node:http";
import { InspectorClient } from "@inspector/core/mcp/inspectorClient.js";
import { createTransportNode } from "@inspector/core/mcp/node/transport.js";
import { eraToVersionNegotiation } from "@inspector/core/mcp/types.js";

type Era = "legacy" | "modern";

/** Answers `tools/list` for a given cursor; `envelope` turns the era envelope off. */
type PageFor = (cursor: string | undefined) => {
  tools: unknown;
  nextCursor?: string;
  envelope?: boolean;
};

function startToolsServer(
  pageFor: PageFor,
  modern: boolean,
): Promise<{
  url: string;
  listCalls: () => number;
  stop: () => Promise<void>;
}> {
  let listCalls = 0;
  const handler = async (req: IncomingMessage, res: ServerResponse) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk as Buffer);
    const raw = Buffer.concat(chunks).toString();
    if (raw.length === 0) {
      res.writeHead(405).end();
      return;
    }
    const body = JSON.parse(raw) as {
      id?: unknown;
      method: string;
      params?: { cursor?: string };
    };
    if (body.id === undefined) {
      res.writeHead(202).end();
      return;
    }
    const send = (result: object, withEnvelope = true) => {
      const envelope =
        modern && withEnvelope
          ? { resultType: "complete", ttlMs: 0, cacheScope: "public" }
          : {};
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          jsonrpc: "2.0",
          id: body.id,
          result: { ...envelope, ...result },
        }),
      );
    };
    const serverInfo = { name: "find-listed-tool-server", version: "1.0.0" };
    if (body.method === "initialize") {
      send({
        protocolVersion: modern ? "2026-07-28" : "2025-06-18",
        capabilities: { tools: {} },
        serverInfo,
      });
      return;
    }
    if (body.method === "server/discover") {
      send({
        supportedVersions: ["2026-07-28"],
        capabilities: { tools: {} },
        serverInfo,
      });
      return;
    }
    if (body.method === "tools/list") {
      listCalls += 1;
      const { envelope, ...page } = pageFor(body.params?.cursor);
      send(page, envelope !== false);
      return;
    }
    send({});
  };

  const server: Server = createServer((req, res) => {
    void handler(req, res);
  });
  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      /* v8 ignore next -- listen() on a fresh server always yields an AddressInfo */
      const port = typeof address === "object" && address ? address.port : 0;
      resolve({
        url: `http://127.0.0.1:${port}/mcp`,
        listCalls: () => listCalls,
        stop: () =>
          new Promise((done) => {
            server.close(() => done());
          }),
      });
    });
  });
}

const MALFORMED = { name: "broken", inputSchema: { type: "array" } };
const MODEL_ONLY = {
  name: "model_only",
  inputSchema: { type: "object" },
  _meta: { ui: { visibility: ["model"] } },
};
const APP_TOOL = {
  name: "app_tool",
  inputSchema: { type: "object" },
  _meta: { ui: { visibility: ["app"] } },
};

/** Two pages: a malformed entry and a model-only tool, then the app tool. */
const twoPages: PageFor = (cursor) =>
  cursor === undefined
    ? { tools: [MALFORMED, MODEL_ONLY], nextCursor: "p2" }
    : { tools: [APP_TOOL] };

describe("InspectorClient.findListedTool", () => {
  let client: InspectorClient | null = null;
  let stop: (() => Promise<void>) | null = null;

  afterEach(async () => {
    try {
      await client?.disconnect();
    } catch {
      // Teardown only.
    }
    client = null;
    await stop?.();
    stop = null;
  });

  async function connect(pageFor: PageFor, era: Era) {
    const server = await startToolsServer(pageFor, era === "modern");
    stop = server.stop;
    client = new InspectorClient(
      { type: "streamable-http", url: server.url },
      {
        environment: { transport: createTransportNode },
        versionNegotiation: eraToVersionNegotiation(era),
      },
    );
    await client.connect();
    return { connected: client, listCalls: server.listCalls };
  }

  it("throws when not connected", async () => {
    const idle = new InspectorClient(
      { type: "streamable-http", url: "http://127.0.0.1:1/mcp" },
      { environment: { transport: createTransportNode } },
    );
    await expect(idle.findListedTool("x")).rejects.toThrow(/not connected/i);
  });

  it("throws when the SDK client is absent", async () => {
    const idle = new InspectorClient(
      { type: "streamable-http", url: "http://127.0.0.1:1/mcp" },
      { environment: { transport: createTransportNode } },
    );
    // Same technique as the other uninitialized-client guards: the field is
    // private and only ever null before construction finishes, so it is
    // nulled directly to reach the guard.
    (idle as unknown as { client: unknown }).client = null;
    await expect(idle.findListedTool("x")).rejects.toThrow(
      /Client is not connected/,
    );
  });

  describe.each<Era>(["legacy", "modern"])("%s era", (era) => {
    it("finds a tool on a later page despite a malformed sibling, raw", async () => {
      const { connected } = await connect(twoPages, era);
      await expect(connected.findListedTool("app_tool")).resolves.toEqual(
        APP_TOOL,
      );
      await expect(connected.findListedTool("model_only")).resolves.toEqual(
        MODEL_ONLY,
      );
      // The malformed entry itself is still found, as the server listed it.
      await expect(connected.findListedTool("broken")).resolves.toEqual(
        MALFORMED,
      );
    });

    it("returns undefined for a name no page lists, after walking every page", async () => {
      const { connected, listCalls } = await connect(twoPages, era);
      const before = listCalls();
      await expect(
        connected.findListedTool("missing"),
      ).resolves.toBeUndefined();
      expect(listCalls() - before).toBe(2);
    });

    it("lists fresh on every lookup", async () => {
      let visibility = ["app"];
      const { connected } = await connect(
        () => ({
          tools: [
            {
              name: "t",
              inputSchema: { type: "object" },
              _meta: { ui: { visibility } },
            },
          ],
        }),
        era,
      );
      await expect(connected.findListedTool("t")).resolves.toMatchObject({
        _meta: { ui: { visibility: ["app"] } },
      });
      visibility = ["model"];
      await expect(connected.findListedTool("t")).resolves.toMatchObject({
        _meta: { ui: { visibility: ["model"] } },
      });
    });

    it("stops at a repeated cursor and reports not found", async () => {
      const { connected } = await connect(
        () => ({ tools: [MODEL_ONLY], nextCursor: "same" }),
        era,
      );
      await expect(
        connected.findListedTool("missing"),
      ).resolves.toBeUndefined();
    });

    it("throws rather than reporting not found when pagination never ends", async () => {
      const { connected } = await connect(
        (cursor) => ({
          tools: [],
          nextCursor: `c${Number((cursor ?? "c0").slice(1)) + 1}`,
        }),
        era,
      );
      await expect(connected.findListedTool("missing")).rejects.toThrow(
        /exceeded \d+ pages/,
      );
    });

    it("throws when a page's tools member is not a list", async () => {
      const { connected } = await connect(() => ({ tools: "nope" }), era);
      await expect(connected.findListedTool("t")).rejects.toThrow();
    });
  });

  it("modern: throws when a page lacks the era envelope", async () => {
    const { connected } = await connect(
      () => ({ tools: [APP_TOOL], envelope: false }),
      "modern",
    );
    await expect(connected.findListedTool("app_tool")).rejects.toThrow(
      /modern result envelope/,
    );
  });

  it("rejects when the request's signal is already aborted", async () => {
    const { connected } = await connect(twoPages, "legacy");
    const controller = new AbortController();
    controller.abort();
    await expect(
      connected.findListedTool("app_tool", controller.signal),
    ).rejects.toThrow();
  });
});
