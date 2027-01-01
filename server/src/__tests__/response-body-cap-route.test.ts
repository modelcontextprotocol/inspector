/**
 * Runtime check that the proxy bounds every upstream body the SDK reads whole.
 *
 * proxy-response.test.ts covers the cap itself. This file connects the real
 * proxy to an upstream that sends more than the cap and then idles without
 * ending the response, so a path that stops applying the cap fails here by
 * timing out. The amounts are bounded, so a regression cannot exhaust the test
 * worker.
 *
 * index.ts starts listening on import, so the proxy is configured through
 * environment variables before a dynamic import.
 */

import http from "node:http";
import type { AddressInfo } from "node:net";
import { gzipSync } from "node:zlib";
import { describe, it, expect, vi, beforeAll, afterAll } from "vitest";

import {
  MAX_PROXY_RESPONSE_BYTES,
  MAX_TRANSPORT_RESPONSE_BYTES,
  TRUNCATED_BODY_NOTE,
} from "../proxy-response.js";

const PROXY_TOKEN = "proxy-token-for-test-91ac";
// The default allowed origin when CLIENT_PORT and ALLOWED_ORIGINS are unset.
const ALLOWED_ORIGIN = "http://localhost:6274";
const CHUNK = Buffer.alloc(64 * 1024, "x");
const TEST_TIMEOUT_MS = 30_000;
const WAIT_TIMEOUT_MS = 20_000;
const LIMIT_ERROR = `Upstream response body exceeds the ${MAX_TRANSPORT_RESPONSE_BYTES}-byte limit`;

async function listen(server: http.Server): Promise<number> {
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return (server.address() as AddressInfo).port;
}

async function freePort(): Promise<number> {
  const probe = http.createServer();
  const port = await listen(probe);
  await new Promise<void>((resolve) => probe.close(() => resolve()));
  return port;
}

async function waitForProxy(port: number): Promise<void> {
  const deadline = Date.now() + 5_000;
  while (Date.now() < deadline) {
    try {
      await fetch(`http://127.0.0.1:${port}/health`);
      return;
    } catch {
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
  }
  throw new Error(`proxy did not start listening on port ${port}`);
}

// Writes `total` bytes, honoring backpressure, then leaves the response open.
function writeAndIdle(res: http.ServerResponse, total: number): void {
  let remaining = total;
  const pump = () => {
    while (remaining > 0) {
      const piece = CHUNK.subarray(0, Math.min(CHUNK.length, remaining));
      remaining -= piece.length;
      if (!res.write(piece)) {
        res.once("drain", pump);
        return;
      }
    }
  };
  pump();
}

const INITIALIZE = {
  jsonrpc: "2.0",
  id: 1,
  method: "initialize",
  params: {
    protocolVersion: "2025-06-18",
    capabilities: {},
    clientInfo: { name: "test", version: "0.0.0" },
  },
};

function initializeResult(filler: string): string {
  return JSON.stringify({
    jsonrpc: "2.0",
    id: INITIALIZE.id,
    result: {
      protocolVersion: "2025-06-18",
      capabilities: {},
      serverInfo: { name: "upstream", version: "0.0.0" },
      instructions: filler,
    },
  });
}

describe("upstream response body cap", () => {
  // Paths whose oversize response the proxy has torn down.
  const closed = new Set<string>();

  const upstream = http.createServer((req, res) => {
    const path = (req.url ?? "").split("?")[0];
    req.resume();
    if (path === "/sse" && req.method === "GET") {
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.write("event: endpoint\ndata: /sse-post\n\n");
      return;
    }
    res.on("close", () => closed.add(path));
    const over = (
      status: number,
      headers: http.OutgoingHttpHeaders,
      cap: number,
    ) => {
      res.writeHead(status, headers);
      writeAndIdle(res, cap + 1024 * 1024);
    };
    switch (path) {
      case "/json":
        return over(
          200,
          { "content-type": "application/json" },
          MAX_TRANSPORT_RESPONSE_BYTES,
        );
      case "/json-mentions-sse":
        return over(
          200,
          { "content-type": "application/json; x=text/event-stream" },
          MAX_TRANSPORT_RESPONSE_BYTES,
        );
      case "/gzip":
        // A few kilobytes on the wire, over the cap once decompressed.
        res.writeHead(200, {
          "content-type": "application/json",
          "content-encoding": "gzip",
        });
        res.end(
          gzipSync(initializeResult("x".repeat(MAX_TRANSPORT_RESPONSE_BYTES))),
        );
        return;
      case "/large-ok":
        res.writeHead(200, { "content-type": "application/json" });
        res.end(initializeResult("x".repeat(8 * 1024 * 1024)));
        return;
      case "/401":
        return over(
          401,
          {
            "content-type": "text/plain",
            "www-authenticate": 'Bearer realm="upstream"',
          },
          MAX_PROXY_RESPONSE_BYTES,
        );
      default:
        // /500 and /sse-post
        return over(
          500,
          { "content-type": "text/plain" },
          MAX_PROXY_RESPONSE_BYTES,
        );
    }
  });
  let upstreamPort = 0;
  let proxyPort = 0;

  beforeAll(async () => {
    upstreamPort = await listen(upstream);
    proxyPort = await freePort();
    vi.stubEnv("SERVER_PORT", String(proxyPort));
    vi.stubEnv("HOST", "127.0.0.1");
    vi.stubEnv("MCP_PROXY_AUTH_TOKEN", PROXY_TOKEN);
    vi.spyOn(console, "log").mockImplementation(() => {});
    vi.spyOn(console, "error").mockImplementation(() => {});
    vi.resetModules();
    await import("../index.js");
    await waitForProxy(proxyPort);
  });

  afterAll(async () => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    upstream.closeAllConnections();
    await new Promise<void>((resolve) => upstream.close(() => resolve()));
  });

  const proxyHeaders = {
    origin: ALLOWED_ORIGIN,
    "x-mcp-proxy-auth": `Bearer ${PROXY_TOKEN}`,
  };

  function initializeThrough(path: string): Promise<Response> {
    const target = new URL(`http://127.0.0.1:${proxyPort}/mcp`);
    target.searchParams.set("transportType", "streamable-http");
    target.searchParams.set("url", `http://127.0.0.1:${upstreamPort}${path}`);
    return fetch(target, {
      method: "POST",
      headers: {
        ...proxyHeaders,
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
      },
      body: JSON.stringify(INITIALIZE),
      signal: AbortSignal.timeout(WAIT_TIMEOUT_MS),
    });
  }

  it.each(["/json", "/json-mentions-sse", "/gzip"])(
    "fails a streamable-http JSON reply over the cap: %s",
    async (path) => {
      const response = await initializeThrough(path);
      expect(await response.text()).toContain(LIMIT_ERROR);
      await vi.waitFor(() => expect(closed.has(path)).toBe(true));
    },
    TEST_TIMEOUT_MS,
  );

  it(
    "passes a large streamable-http JSON reply that is under the cap",
    async () => {
      const text = await (await initializeThrough("/large-ok")).text();
      expect(text.length).toBeGreaterThan(8 * 1024 * 1024);
      expect(text).toContain('"serverInfo"');
    },
    TEST_TIMEOUT_MS,
  );

  it(
    "truncates a streamable-http error body and keeps its status",
    async () => {
      const text = await (await initializeThrough("/500")).text();
      expect(text).toContain(JSON.stringify(TRUNCATED_BODY_NOTE).slice(1, -1));
      expect(text).toContain('"httpStatus":500');
      expect(text.length).toBeLessThan(MAX_PROXY_RESPONSE_BYTES * 3);
      await vi.waitFor(() => expect(closed.has("/500")).toBe(true));
    },
    TEST_TIMEOUT_MS,
  );

  it(
    "keeps the challenge of a 401 whose body is over the cap",
    async () => {
      const text = await (await initializeThrough("/401")).text();
      expect(text).toContain('Bearer realm=\\"upstream\\"');
      expect(text).toContain(
        `Upstream response body exceeds the ${MAX_PROXY_RESPONSE_BYTES}-byte limit`,
      );
      await vi.waitFor(() => expect(closed.has("/401")).toBe(true));
    },
    TEST_TIMEOUT_MS,
  );

  it(
    "truncates the error body of an sse-transport POST",
    async () => {
      const controller = new AbortController();
      const target = new URL(`http://127.0.0.1:${proxyPort}/sse`);
      target.searchParams.set("transportType", "sse");
      target.searchParams.set("url", `http://127.0.0.1:${upstreamPort}/sse`);
      try {
        const stream = await fetch(target, {
          headers: proxyHeaders,
          signal: controller.signal,
        });
        const reader = stream.body!.getReader();
        const decoder = new TextDecoder();
        let received = "";
        const readUntil = async (pattern: RegExp) => {
          for (;;) {
            const match = pattern.exec(received);
            if (match) return match;
            const { done, value } = await reader.read();
            if (done) throw new Error("the proxy's event stream ended early");
            received += decoder.decode(value, { stream: true });
          }
        };
        const [, endpoint] = await readUntil(/data: (\/message\S+)/);
        await fetch(`http://127.0.0.1:${proxyPort}${endpoint}`, {
          method: "POST",
          headers: { ...proxyHeaders, "content-type": "application/json" },
          body: JSON.stringify(INITIALIZE),
        });
        await readUntil(/response body truncated by the proxy/);
        await vi.waitFor(() => expect(closed.has("/sse-post")).toBe(true));
      } finally {
        controller.abort();
      }
    },
    TEST_TIMEOUT_MS,
  );
});
