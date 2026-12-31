/**
 * The response size limit (`core/mcp/node/responseSizeCap.ts`): which bound
 * each kind of response gets, and the real SDK transports reached through
 * `createTransportNode` over real HTTP, which is what proves the wiring and
 * that compressed bodies are counted by what they expand to. In this project for
 * its Node environment: happy-dom replaces `fetch` and `Response`.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  createServer,
  type IncomingMessage,
  type Server,
  type ServerResponse,
} from "node:http";
import type { AddressInfo } from "node:net";
import { gzipSync } from "node:zlib";
import type { JSONRPCMessage } from "@modelcontextprotocol/client";
import {
  MAX_ERROR_BODY_BYTES,
  ResponseTooLargeError,
  createResponseSizeCapFetch,
  limitWholeBody,
} from "@inspector/core/mcp/node/responseSizeCap.js";
import { SseLineTooLongError } from "@inspector/core/mcp/node/sseLineCap.js";
import { createTransportNode } from "@inspector/core/mcp/node/transport.js";
import { AuthChallengeError } from "@inspector/core/auth/challenge.js";
import type { InspectorServerSettings } from "@inspector/core/mcp/types.js";
import { EMPTY_SETTINGS } from "../../../../utils/serverSettingsDefaults";

const MIB = 1024 * 1024;
const URL_ = "https://mcp.example.com/mcp";
const encoder = new TextEncoder();

const POST_REQUEST: RequestInit = {
  method: "POST",
  body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
};

/** A body of `chunks` that records how much was pulled and any cancel. */
function source(
  chunks: string[],
  { cancel }: { cancel?: () => Promise<void> } = {},
) {
  const state = { pulled: 0, cancelled: false };
  const stream = new ReadableStream<Uint8Array>(
    {
      pull(controller) {
        const chunk = chunks[state.pulled];
        if (chunk === undefined) {
          controller.close();
          return;
        }
        state.pulled++;
        controller.enqueue(encoder.encode(chunk));
      },
      cancel() {
        state.cancelled = true;
        return cancel?.();
      },
    },
    { highWaterMark: 0 },
  );
  return { stream, state };
}

const capped = (
  response: Response,
  init: RequestInit = POST_REQUEST,
  options: Parameters<typeof createResponseSizeCapFetch>[1] = { maxBytes: 16 },
) => createResponseSizeCapFetch(async () => response, options)(URL_, init);

const failure = (work: Promise<unknown>): Promise<unknown> =>
  work.then(
    () => undefined,
    (err: unknown) => err,
  );

describe("a successful body that is read whole", () => {
  it("passes one of exactly the limit and keeps its metadata", async () => {
    const original = new Response("a".repeat(16), {
      status: 201,
      statusText: "Created",
      headers: [
        ["x-a", "1"],
        ["set-cookie", "a=1"],
        ["set-cookie", "b=2"],
      ],
    });
    Object.defineProperty(original, "url", { value: `${URL_}?final` });
    Object.defineProperty(original, "redirected", { value: true });
    const res = await capped(original);
    expect(res.status).toBe(201);
    expect(res.statusText).toBe("Created");
    expect(res.headers.get("x-a")).toBe("1");
    expect(res.headers.getSetCookie()).toEqual(["a=1", "b=2"]);
    expect(res.url).toBe(`${URL_}?final`);
    expect(res.redirected).toBe(true);
    expect(res.type).toBe(original.type);
    expect(await res.text()).toBe("a".repeat(16));
  });

  it("fails the read one byte past the limit and releases the connection", async () => {
    const { stream, state } = source(["a".repeat(16), "b", "never read"]);
    const res = await capped(new Response(stream));
    const err = await failure(res.json());
    expect(err).toBeInstanceOf(ResponseTooLargeError);
    expect((err as ResponseTooLargeError).limitBytes).toBe(16);
    expect(state).toEqual({ pulled: 2, cancelled: true });
  });

  it("names the limit and every way to raise it", async () => {
    const res = await capped(
      new Response("a".repeat(2 * MIB + 1)),
      POST_REQUEST,
      { maxBytes: 2 * MIB },
    );
    await expect(res.text()).rejects.toThrow(
      /2 MB limit.*Max Response Size.*--max-response-size.*maxResponseSizeMb/,
    );
  });

  it("does not wait for an upstream cancel that never settles", async () => {
    const { stream } = source(["a".repeat(17)], {
      cancel: () => new Promise(() => {}),
    });
    const res = await capped(new Response(stream));
    await expect(res.text()).rejects.toBeInstanceOf(ResponseTooLargeError);
    const unread = await capped(
      new Response(
        source(["a"], { cancel: () => new Promise(() => {}) }).stream,
      ),
    );
    await unread.body!.cancel();
  });

  it("swallows an upstream cancel that rejects", async () => {
    const { stream } = source(["a".repeat(17)], {
      cancel: () => Promise.reject(new Error("already gone")),
    });
    const res = await capped(new Response(stream));
    await expect(res.text()).rejects.toBeInstanceOf(ResponseTooLargeError);
  });

  it("passes on a failure of the upstream itself", async () => {
    const reset = new Error("connection reset");
    const res = await capped(
      new Response(
        new ReadableStream({
          pull(controller) {
            controller.error(reset);
          },
        }),
      ),
    );
    await expect(res.text()).rejects.toBe(reset);
  });

  it("reads nothing until the body is read", async () => {
    const { stream, state } = source(["a"]);
    const res = await capped(new Response(stream));
    await new Promise((resolve) => setImmediate(resolve));
    expect(state.pulled).toBe(0);
    await res.body!.cancel();
    expect(state).toEqual({ pulled: 0, cancelled: true });
  });

  it("returns a bodiless response as it is", async () => {
    const original = new Response(null, { status: 204 });
    expect(await capped(original)).toBe(original);
  });

  it("applies the default limit when given none", async () => {
    const res = await createResponseSizeCapFetch(
      async () => new Response(new Uint8Array(16 * MIB + 1)),
    )(URL_, POST_REQUEST);
    await expect(res.arrayBuffer()).rejects.toThrow("16 MB limit");
  });
});

describe("Content-Length", () => {
  const declaring = (length: string, encoding?: string) => {
    const src = source(["tiny"]);
    const response = new Response(src.stream, {
      headers: {
        "content-length": length,
        ...(encoding && { "content-encoding": encoding }),
      },
    });
    return { ...src, response };
  };

  it.each([undefined, "identity"])(
    "refuses an oversized one without reading (encoding %s)",
    async (encoding) => {
      const { response, state } = declaring("17", encoding);
      const res = await capped(response);
      // The status and headers survive; only the read fails.
      expect(res.status).toBe(200);
      expect(res.headers.get("content-length")).toBe("17");
      await expect(res.text()).rejects.toBeInstanceOf(ResponseTooLargeError);
      expect(state).toEqual({ pulled: 0, cancelled: true });
    },
  );

  it.each([
    ["17", "gzip"], // the compressed size, not the size of the body
    ["16", undefined],
    ["nonsense", undefined],
  ])("reads the body for %s (encoding %s)", async (length, encoding) => {
    const { response } = declaring(length, encoding);
    expect(await (await capped(response)).text()).toBe("tiny");
  });

  it("does not trust an understated one", async () => {
    const res = await capped(
      new Response(source(["a".repeat(17)]).stream, {
        headers: { "content-length": "4" },
      }),
    );
    await expect(res.text()).rejects.toBeInstanceOf(ResponseTooLargeError);
  });

  it("swallows a rejecting cancel of the refused body", async () => {
    const { stream } = source(["tiny"], {
      cancel: () => Promise.reject(new Error("already gone")),
    });
    const res = await capped(
      new Response(stream, { headers: { "content-length": "17" } }),
    );
    await expect(res.text()).rejects.toBeInstanceOf(ResponseTooLargeError);
  });
});

describe("an error status", () => {
  it("keeps the status and headers and cuts the body at the configured limit", async () => {
    const { stream, state } = source(["a".repeat(10), "b".repeat(10), "c"]);
    const res = await capped(
      new Response(stream, {
        status: 401,
        headers: { "www-authenticate": "Bearer", "content-length": "21" },
      }),
    );
    expect(res.status).toBe(401);
    expect(res.headers.get("www-authenticate")).toBe("Bearer");
    const text = await res.text();
    expect(text.startsWith("a".repeat(10) + "b".repeat(6) + "\n")).toBe(true);
    expect(text).toContain("[truncated");
    expect(state).toEqual({ pulled: 2, cancelled: true });
  });

  it("is cut at 4 MB when the configured limit is higher", async () => {
    const res = limitWholeBody(
      new Response(new Uint8Array(MAX_ERROR_BODY_BYTES + 1), { status: 500 }),
      64 * MIB,
      "",
    );
    const bytes = (await res.arrayBuffer()).byteLength;
    expect(bytes).toBeGreaterThan(MAX_ERROR_BODY_BYTES);
    expect(bytes).toBeLessThan(MAX_ERROR_BODY_BYTES + 200);
  });

  it("delivers a small body unchanged, even one labelled as a stream", async () => {
    const res = await capped(
      new Response("denied", {
        status: 403,
        headers: { "content-type": "text/event-stream" },
      }),
      { headers: { accept: "text/event-stream" } },
    );
    expect(await res.text()).toBe("denied");
  });
});

describe("event streams", () => {
  /** Several events that each fit in 16 bytes and together do not. */
  const EVENTS = "data: 1\n\n".repeat(10);
  const sse = (body = EVENTS, status = 200, type = "text/event-stream") =>
    new Response(body, { status, headers: { "content-type": type } });

  it.each([
    ["a GET that asked for one", { headers: { accept: "text/event-stream" } }],
    ["a POST carrying a request", POST_REQUEST],
    [
      "a POST carrying a batch with a request",
      {
        method: "POST",
        body: JSON.stringify([{ method: "n" }, { method: "r", id: 0 }]),
      },
    ],
  ] as Array<[string, RequestInit]>)(
    "limits each event, not the total, on %s",
    async (_name, init) => {
      const res = await capped(
        sse(EVENTS, 200, "Text/Event-Stream; charset=utf-8"),
        init,
      );
      expect(await res.text()).toBe(EVENTS);
      const long = await capped(sse("data: " + "a".repeat(40)), init);
      const err = await failure(long.text());
      expect(err).toBeInstanceOf(SseLineTooLongError);
      expect(String(err)).toContain("--max-response-size");
    },
  );

  it("limits a mislabelled standalone GET as the stream the SDK parses it as", async () => {
    const viaRequest = await createResponseSizeCapFetch(
      async () => sse(EVENTS, 200, "application/json"),
      { maxBytes: 16 },
    )(new Request(URL_, { headers: { accept: "text/event-stream" } }));
    expect(await viaRequest.text()).toBe(EVENTS);
  });

  // The SDK reads each of these to the end instead of parsing it.
  it.each([
    ["a 202", sse(EVENTS, 202), POST_REQUEST, {}],
    [
      "the answer to a notification",
      sse(),
      { method: "POST", body: JSON.stringify({ method: "n" }) },
      {},
    ],
    ["a POST with no readable message", sse(), { method: "POST" }, {}],
    ["a POST that is not JSON", sse(), { method: "POST", body: "a=1" }, {}],
    [
      "a POST that is not a message",
      sse(),
      { method: "POST", body: "[null]" },
      {},
    ],
    ["a DELETE", sse(), { method: "DELETE" }, {}],
    ["a GET that did not ask for one", sse(), {}, {}],
    [
      "a type that only starts like one",
      sse(EVENTS, 200, "text/event-streams"),
      POST_REQUEST,
      {},
    ],
    [
      "a POST with no type",
      new Response(encoder.encode(EVENTS)),
      POST_REQUEST,
      {},
    ],
    [
      "a legacy SSE message POST",
      sse(),
      POST_REQUEST,
      { postRepliesStream: false },
    ],
  ] as Array<
    [
      string,
      Response,
      RequestInit,
      Parameters<typeof createResponseSizeCapFetch>[1],
    ]
  >)("limits the total of %s", async (_name, response, init, options) => {
    const res = await capped(response, init, { maxBytes: 16, ...options });
    await expect(res.text()).rejects.toBeInstanceOf(ResponseTooLargeError);
  });
});

describe("createTransportNode", () => {
  let server: Server;
  let url: string;
  let handler: (req: IncomingMessage, res: ServerResponse) => void;

  beforeEach(async () => {
    server = createServer((req, res) => {
      req.resume();
      req.on("end", () => handler(req, res));
    });
    await new Promise<void>((resolve) =>
      server.listen(0, "127.0.0.1", resolve),
    );
    url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/mcp`;
  });

  afterEach(async () => {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  });

  const REQUEST: JSONRPCMessage = {
    jsonrpc: "2.0",
    id: 1,
    method: "tools/list",
  };

  /** A valid reply of about `mb` MB. */
  const reply = (mb: number) =>
    JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      result: { text: "a".repeat(mb * MIB) },
    });

  const settings = (
    extra: Partial<InspectorServerSettings>,
  ): InspectorServerSettings => ({ ...EMPTY_SETTINGS, ...extra });

  async function open(
    extra: Partial<InspectorServerSettings> = {},
    options: Parameters<typeof createTransportNode>[1] = {},
  ) {
    const { transport } = createTransportNode(
      { type: "streamable-http", url },
      { settings: settings(extra), ...options },
    );
    const messages: unknown[] = [];
    const errors: Error[] = [];
    transport.onmessage = (message) => messages.push(message);
    transport.onerror = (error) => errors.push(error);
    await transport.start();
    return { transport, messages, errors };
  }

  const json = (body: string | Buffer, headers = {}) => {
    handler = (_req, res) => {
      res.writeHead(200, { "content-type": "application/json", ...headers });
      res.end(body);
    };
  };

  it("fails a JSON reply over the configured limit, and accepts it under a raised one", async () => {
    json(reply(2));
    const low = await open({ maxResponseSizeMb: 1 });
    await expect(low.transport.send(REQUEST)).rejects.toThrow("1 MB limit");
    expect(low.messages).toEqual([]);
    const high = await open({ maxResponseSizeMb: 3 });
    await high.transport.send(REQUEST);
    expect(high.messages).toHaveLength(1);
  });

  it("counts a compressed reply by what it expands to", async () => {
    const small = gzipSync(reply(2));
    expect(small.byteLength).toBeLessThan(MIB / 100);
    json(small, { "content-encoding": "gzip" });
    const { transport } = await open({ maxResponseSizeMb: 1 });
    await expect(transport.send(REQUEST)).rejects.toThrow("1 MB limit");
    const { transport: roomy, messages } = await open();
    await roomy.send(REQUEST);
    expect(messages).toHaveLength(1);
  });

  it("applies the same limit to a result sent as an event", async () => {
    handler = (_req, res) => {
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.end(`data: ${reply(2)}\n\n`);
    };
    const low = await open({ maxResponseSizeMb: 1 });
    await low.transport.send(REQUEST);
    await vi.waitFor(() =>
      expect(low.errors.map(String).join()).toContain(`${MIB}-byte`),
    );
    expect(low.messages).toEqual([]);
    const high = await open({ maxResponseSizeMb: 3 });
    await high.transport.send(REQUEST);
    await vi.waitFor(() => expect(high.messages).toHaveLength(1));
  });

  it("falls back to the default for an unusable stored limit", async () => {
    json(reply(2));
    const { transport, messages } = await open({ maxResponseSizeMb: 0 });
    await transport.send(REQUEST);
    expect(messages).toHaveLength(1);
    json(reply(17));
    await expect(transport.send(REQUEST)).rejects.toThrow("16 MB limit");
  });

  it("reports the status of an error with an oversized body", async () => {
    handler = (_req, res) => {
      res.writeHead(500);
      res.end("a".repeat(2 * MIB));
    };
    const { transport } = await open({ maxResponseSizeMb: 1 });
    const err = await failure(transport.send(REQUEST));
    expect(err).toMatchObject({ data: { status: 500 } });
    expect(String(err).length).toBeLessThan(MIB + 500);
    expect(String(err)).toContain("[truncated");
  });

  it("still turns a 401 with an oversized body into its challenge", async () => {
    handler = (_req, res) => {
      res.writeHead(401, { "www-authenticate": 'Bearer scope="mcp"' });
      res.end("a".repeat(2 * MIB));
    };
    const { transport } = await open(
      { maxResponseSizeMb: 1 },
      { interceptAuthChallenges: true },
    );
    expect(await failure(transport.send(REQUEST))).toBeInstanceOf(
      AuthChallengeError,
    );
  });

  it("still hands a DPoP nonce challenge up with its nonce", async () => {
    handler = (_req, res) => {
      res.writeHead(401, {
        "www-authenticate": 'DPoP error="use_dpop_nonce"',
        "dpop-nonce": "n-1",
      });
      res.end("a".repeat(2 * MIB));
    };
    const res = await createResponseSizeCapFetch(fetch, { maxBytes: MIB })(
      url,
      { method: "POST", body: JSON.stringify(REQUEST) },
    );
    expect(res.status).toBe(401);
    expect(res.headers.get("dpop-nonce")).toBe("n-1");
  });

  it("still fills the cookie jar from a limited JSON reply", async () => {
    const cookies: Array<string | undefined> = [];
    handler = (req, res) => {
      cookies.push(req.headers.cookie);
      res.writeHead(200, {
        "content-type": "application/json",
        "set-cookie": ["a=1; Path=/", "b=2; Path=/"],
      });
      res.end(reply(0));
    };
    const { transport } = await open({ cookieJar: true });
    await transport.send(REQUEST);
    await transport.send(REQUEST);
    expect(cookies).toEqual([undefined, "a=1; b=2"]);
  });
});
