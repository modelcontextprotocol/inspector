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
import { createServer as createTcpServer, type AddressInfo } from "node:net";
import { setFlagsFromString } from "node:v8";
import { runInNewContext } from "node:vm";
import { gzipSync } from "node:zlib";
import { getRequestListener } from "@hono/node-server";
import type { JSONRPCMessage } from "@modelcontextprotocol/client";
import { createMcpHandler, McpServer } from "@modelcontextprotocol/server";
import {
  MAX_ERROR_BODY_BYTES,
  createResponseSizeCapFetch,
  limitWholeBody,
} from "@inspector/core/mcp/node/responseSizeCap.js";
import {
  ResponseTooLargeError,
  oversizedReply,
  oversizedReplyError,
} from "@inspector/core/mcp/responseSize.js";
import { UnansweredRequests } from "@inspector/core/mcp/node/oversizedReplies.js";
import { SseLineTooLongError } from "@inspector/core/mcp/node/sseLineCap.js";
import { createRemoteTransport } from "@inspector/core/mcp/remote/createRemoteTransport.js";
import { createRemoteApp } from "@inspector/core/mcp/remote/node/server.js";
import { createTransportNode } from "@inspector/core/mcp/node/transport.js";
import { InspectorClient } from "@inspector/core/mcp/inspectorClient.js";
import { MessageLogState } from "@inspector/core/mcp/state/messageLogState.js";
import { AuthChallengeError } from "@inspector/core/auth/challenge.js";
import {
  eraToVersionNegotiation,
  type InspectorServerSettings,
} from "@inspector/core/mcp/types.js";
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

describe("what the Response constructor refuses", () => {
  const POST = { method: "POST", body: "{}" };

  it.each([
    ["999 Denied", 999, "Denied"],
    ["500 Erreur \u2014 \u65e5\u672c", 500, undefined],
    ["200 \u65e5\u672c", 200, undefined],
  ])("still delivers a status line of %s", async (line, status, reason) => {
    const server = createTcpServer((socket) => {
      socket.on("error", () => {});
      socket.once("data", () =>
        socket.end(
          `HTTP/1.1 ${line}\r\nContent-Length: 4\r\nConnection: close\r\n\r\noops`,
        ),
      );
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    try {
      const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/`;
      const bare = await fetch(url, POST);
      await bare.text();
      const res = await createResponseSizeCapFetch(fetch)(url, POST);
      expect(res.status).toBe(status);
      expect(res.statusText).toBe(reason ?? bare.statusText);
      expect(res.ok).toBe(status === 200);
      expect(res.url).toBe(url);
      expect(await res.text()).toBe("oops");
    } finally {
      await new Promise((r) => server.close(r));
    }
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

  it("limits each event of a legacy SSE stream, by eventsource's own test", async () => {
    const legacy = { maxBytes: 16, postRepliesStream: false };
    const get = { headers: { accept: "text/event-stream" } };
    const accepted = await capped(
      sse(EVENTS, 200, "text/event-stream; charset=utf-8"),
      get,
      legacy,
    );
    expect(await accepted.text()).toBe(EVENTS);
    for (const refused of [
      sse(EVENTS, 201),
      sse(EVENTS, 200, "Text/Event-Stream"),
      sse(EVENTS, 200, "application/x-ndjson"),
      new Response(encoder.encode(EVENTS)),
    ]) {
      const res = await capped(refused, get, legacy);
      await expect(res.text()).rejects.toBeInstanceOf(ResponseTooLargeError);
    }
  });

  // The SDK reads each of these to the end instead of parsing it.
  it.each([
    ...[
      "; charset=utf-8, text/event-stream",
      ";a,b",
      ", text/event-stream",
    ].map((rest) => [
      `a type with a comma (${rest})`,
      sse(EVENTS, 200, `text/event-stream${rest}`),
      POST_REQUEST,
      {},
    ]),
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

  function create(
    config: Parameters<typeof createTransportNode>[0],
    extra: Partial<InspectorServerSettings> = {},
    options: Parameters<typeof createTransportNode>[1] = {},
  ) {
    const { transport } = createTransportNode(config, {
      settings: settings(extra),
      ...options,
    });
    const messages: unknown[] = [];
    const errors: Error[] = [];
    transport.onmessage = (message) => messages.push(message);
    transport.onerror = (error) => errors.push(error);
    return { transport, messages, errors };
  }

  async function open(
    extra: Partial<InspectorServerSettings> = {},
    options: Parameters<typeof createTransportNode>[1] = {},
  ) {
    const opened = create({ type: "streamable-http", url }, extra, options);
    await opened.transport.start();
    return opened;
  }

  /** Small events without end, or until `mb` have gone out. */
  function flood(res: ServerResponse, mb = Infinity) {
    const chunk = "data: x\n\n".repeat(8192);
    const state = { sent: 0, closed: false };
    res.on("close", () => (state.closed = true));
    const write = () => {
      while (!state.closed && state.sent < mb * MIB) {
        state.sent += chunk.length;
        if (!res.write(chunk)) {
          res.once("drain", write);
          return;
        }
      }
      res.end();
    };
    write();
    return state;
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
    const bodies: string[] = [];
    const low = await open(
      { maxResponseSizeMb: 1 },
      { onFetchResponseBody: (_id, body) => bodies.push(body) },
    );
    await low.transport.send(REQUEST);
    // The request is answered with the error; the connection is not failed,
    // and the log records nothing the server did not send.
    await vi.waitFor(() => expect(low.messages).toHaveLength(1));
    expect(low.messages[0]).toMatchObject({
      id: 1,
      error: { message: expect.stringContaining("1 MB limit") },
    });
    expect(oversizedReplyError(low.messages[0])).toBeInstanceOf(
      ResponseTooLargeError,
    );
    expect(low.errors).toEqual([]);
    expect(bodies.join()).not.toContain("over-limit");
    const high = await open({ maxResponseSizeMb: 3 });
    await high.transport.send(REQUEST);
    await vi.waitFor(() => expect(high.messages).toHaveLength(1));
  });

  it("sends no second reply for a request that already has one", async () => {
    let ended = false;
    handler = (_req, res) => {
      res.on("close", () => (ended = true));
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.end(`data: ${reply(0)}\n\ndata: ${reply(2)}\n\n`);
    };
    const { transport, messages, errors } = await open({
      maxResponseSizeMb: 1,
    });
    await transport.send(REQUEST);
    await vi.waitFor(() => expect(ended).toBe(true));
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(messages).toEqual([JSON.parse(reply(0))]);
    expect(errors).toEqual([]);
  });

  it("does not ask again for a resumable reply that was over the limit", async () => {
    let requests = 0;
    handler = (_req, res) => {
      requests++;
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.write("id: 1\nretry: 1\ndata:\n\n");
      res.end(`id: 2\ndata: ${reply(2)}\n\n`);
    };
    const { transport, messages, errors } = await open({
      maxResponseSizeMb: 1,
    });
    await transport.send(REQUEST);
    await vi.waitFor(() => expect(messages).toHaveLength(1));
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(requests).toBe(1);
    expect(errors).toEqual([]);
  });

  it("reports an over-limit event in the reply to a batch as a stream error", async () => {
    handler = (_req, res) => {
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.end(`data: ${reply(2)}\n\n`);
    };
    const { transport, messages, errors } = await open({
      maxResponseSizeMb: 1,
    });
    const batch = [REQUEST, { ...REQUEST, id: 2 }];
    await (
      transport as unknown as { send(m: typeof batch): Promise<void> }
    ).send(batch);
    await vi.waitFor(() => expect(errors).toHaveLength(1));
    expect(String(errors[0])).toContain(`${MIB}-byte`);
    expect(messages).toEqual([]);
  });

  it("limits a reply whose type the SDK rejects for its comma", async () => {
    let sent = { sent: 0, closed: false };
    handler = (_req, res) => {
      res.writeHead(200, [
        ...["content-type", "text/event-stream; charset=utf-8"],
        ...["content-type", "text/event-stream"],
      ]);
      sent = flood(res);
    };
    const { transport } = await open({ maxResponseSizeMb: 1 });
    await expect(transport.send(REQUEST)).rejects.toThrow(
      "Unexpected content type",
    );
    await vi.waitFor(() => expect(sent.closed).toBe(true));
  });

  it("keeps a body that is not read straight away through a garbage collection", async () => {
    setFlagsFromString("--expose_gc");
    const gc = runInNewContext("gc") as () => void;
    handler = (_req, res) => {
      res.writeHead(200, { "content-type": "application/json" });
      res.write("a");
      setTimeout(() => res.end("b"), 20);
    };
    const res = await createResponseSizeCapFetch(fetch)(url, POST_REQUEST);
    for (let i = 0; i < 5; i++) {
      await new Promise((resolve) => setTimeout(resolve, 10));
      gc();
    }
    expect(await res.text()).toBe("ab");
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

  // The last case is a server that sends exactly what the Inspector would.
  it.each([
    ["an over-limit JSON reply", "application/json", false, false],
    ["an over-limit event", "text/event-stream", false, false],
    ["a server's look-alike error", "text/event-stream", true, false],
    ["an over-limit event, in the browser", "text/event-stream", false, true],
    ["a look-alike error, in the browser", "text/event-stream", true, true],
  ])(
    "fails only the call, not the connection, for %s",
    async (_name, type, lookAlike, inBrowser) => {
      const { app, authToken } = createRemoteApp({
        initialConfig: { defaultEnvironment: {} },
      });
      const browserTransport = createRemoteTransport({
        baseUrl: "http://backend",
        authToken,
        // The backend's own handler, without a socket in between.
        fetchFn: async (input, init) => app.fetch(new Request(input, init)),
      });
      const methods: string[] = [];
      server.removeAllListeners("request");
      server.on("request", (req: IncomingMessage, res: ServerResponse) => {
        let body = "";
        req.on("data", (chunk) => (body += chunk));
        req.on("end", () => {
          if (req.method !== "POST") {
            res.writeHead(405).end();
            return;
          }
          const { id, method } = JSON.parse(body) as {
            id?: number;
            method: string;
          };
          methods.push(method);
          if (id === undefined) {
            res.writeHead(202).end();
            return;
          }
          const results: Record<string, unknown> = {
            initialize: {
              protocolVersion: "2025-06-18",
              capabilities: { tools: {} },
              serverInfo: { name: "x", version: "1" },
            },
            "tools/list": {
              tools: [{ name: "big", inputSchema: { type: "object" } }],
            },
            "tools/call": {
              content: [{ type: "text", text: "a".repeat(2 * MIB) }],
            },
          };
          const text = JSON.stringify(
            lookAlike && method === "tools/call"
              ? oversizedReply(id, MIB)
              : { jsonrpc: "2.0", id, result: results[method] ?? {} },
          );
          res.writeHead(200, { "content-type": type });
          res.end(type === "application/json" ? text : `data: ${text}\n\n`);
        });
      });
      const client = new InspectorClient(
        { type: "streamable-http", url },
        {
          environment: {
            transport: inBrowser ? browserTransport : createTransportNode,
          },
          serverSettings: settings({ maxResponseSizeMb: 1 }),
        },
      );
      const log = new MessageLogState(client);
      await client.connect();
      try {
        const { tools } = await client.listTools();
        const err = await failure(client.callTool(tools[0]!, {}));
        expect(String(err)).toContain("--max-response-size");
        expect(err instanceof ResponseTooLargeError).toBe(!lookAlike);
        // The log shows a response only when the server sent one.
        const entry = log
          .getMessages()
          .find(
            (m) => "method" in m.message && m.message.method === "tools/call",
          );
        expect(entry?.response !== undefined).toBe(lookAlike);
        expect(entry?.clientError).toEqual(
          lookAlike ? undefined : expect.stringContaining("1 MB limit"),
        );
        expect(
          log.getMessages().filter((m) => m.direction === "response"),
        ).toEqual([]);
        expect(client.getStatus()).toBe("connected");
        expect((await client.listTools()).tools).toHaveLength(1);
        expect(methods.filter((m) => m === "initialize")).toHaveLength(1);
      } finally {
        await client.disconnect();
      }
    },
  );

  // Negotiating an era has the SDK start the transport under a handler of its
  // own before the real one is set.
  describe("when an era is negotiated", () => {
    const BIG = "a".repeat(2 * MIB);

    /** A server that knows only the legacy era, on either HTTP transport. */
    function serveLegacy() {
      const results: Record<string, unknown> = {
        initialize: {
          protocolVersion: "2025-06-18",
          capabilities: { tools: {}, resources: {} },
          serverInfo: { name: "x", version: "1" },
        },
        "tools/list": {
          tools: [{ name: "big", inputSchema: { type: "object" } }],
        },
        "tools/call": { content: [{ type: "text", text: BIG }] },
        "resources/read": { contents: [{ uri: "x://big", text: BIG }] },
      };
      let stream: ServerResponse | undefined;
      server.on("request", (req: IncomingMessage, res: ServerResponse) => {
        let body = "";
        req.on("data", (chunk) => (body += chunk));
        req.on("end", () => {
          const sse = req.url !== "/mcp";
          if (req.method === "GET" && sse) {
            stream = res;
            res.writeHead(200, { "content-type": "text/event-stream" });
            res.write("event: endpoint\ndata: /messages\n\n");
            return;
          }
          const { id, method } = JSON.parse(body || "{}") as {
            id?: number;
            method?: string;
          };
          if (method === undefined) {
            res.writeHead(405).end();
            return;
          }
          if (id === undefined) {
            res.writeHead(202).end();
            return;
          }
          const event = `data: ${JSON.stringify({
            jsonrpc: "2.0",
            id,
            ...(results[method]
              ? { result: results[method] }
              : { error: { code: -32601, message: "Method not found" } }),
          })}\n\n`;
          if (sse) {
            res.writeHead(202).end();
            stream!.write(event);
          } else {
            res.writeHead(200, { "content-type": "text/event-stream" });
            res.end(event);
          }
        });
      });
    }

    /** The SDK's own server, which answers in the modern era. */
    function serveModern() {
      const handler = createMcpHandler(
        () => {
          const mcp = new McpServer({ name: "x", version: "1" });
          mcp.registerTool("big", {}, () => ({
            content: [{ type: "text", text: BIG }],
          }));
          mcp.registerResource("big", "x://big", {}, () => ({
            contents: [{ uri: "x://big", text: BIG }],
          }));
          return mcp;
        },
        { responseMode: "sse" },
      );
      server.on(
        "request",
        getRequestListener((req) => handler.fetch(req)),
      );
    }

    it.each([
      ["auto", "legacy", "streamable-http", serveLegacy],
      ["auto", "legacy", "sse", serveLegacy],
      ["auto", "modern", "streamable-http", serveModern],
      ["modern", "modern", "streamable-http", serveModern],
    ] as const)(
      "fails the call with the limit in era %s, negotiated as %s, on %s",
      async (configured, negotiated, type, serveEra) => {
        server.removeAllListeners("request");
        serveEra();
        const client = new InspectorClient(
          { type, url: type === "sse" ? url.replace("/mcp", "/sse") : url },
          {
            environment: { transport: createTransportNode },
            serverSettings: settings({ maxResponseSizeMb: 1 }),
            versionNegotiation: eraToVersionNegotiation(configured),
          },
        );
        // Read off the events: the log is emptied when the stream is lost.
        const methods = new Map<unknown, string>();
        const failed: unknown[] = [];
        const errorReplies: unknown[] = [];
        client.addEventListener("message", ({ detail: { message } }) => {
          if ("method" in message && "id" in message) {
            methods.set(message.id, message.method);
          } else if ("error" in message && message.error.code === -32603) {
            errorReplies.push(message);
          }
        });
        client.addEventListener("requestFailed", ({ detail }) =>
          failed.push(methods.get(detail.id)),
        );
        await client.connect();
        try {
          expect(client.getProtocolEra()).toBe(negotiated);
          const { tools } = await client.listTools();
          const err = await failure(client.callTool(tools[0]!, {}));
          expect(err).toBeInstanceOf(ResponseTooLargeError);
          // Only the call failed, and the server is not said to have answered.
          expect(failed).toEqual(["tools/call"]);
          expect(errorReplies).toEqual([]);
          // Over legacy SSE the stream is gone with the event.
          if (type === "sse") return;
          // In the modern era the call above bypasses the SDK; this does not.
          expect(await failure(client.readResource("x://big"))).toBeInstanceOf(
            ResponseTooLargeError,
          );
          expect((await client.listTools()).tools).toHaveLength(1);
          expect(client.getStatus()).toBe("connected");
        } finally {
          await client.disconnect();
        }
      },
    );
  });

  it("intercepts whichever handler is set, once, and drops nothing it was not told to", async () => {
    json(reply(0));
    const { transport, messages } = await open();
    const probed: unknown[] = [];
    const saved = transport.onmessage;
    transport.onmessage = (message) => probed.push(message);
    await transport.send(REQUEST);
    expect([probed.length, messages.length]).toEqual([1, 0]);
    transport.onmessage = undefined;
    expect(transport.onmessage).toBeUndefined();
    await transport.send(REQUEST);
    transport.onmessage = saved;
    // Put back as it was, not wrapped again.
    expect(transport.onmessage).toBe(saved);
    await transport.send(REQUEST);
    expect([probed.length, messages.length]).toEqual([1, 1]);
  });

  it("stops waiting for a request when its signal is aborted", async () => {
    const unanswered = new UnansweredRequests();
    const abort = new AbortController();
    await unanswered.sending(REQUEST, async () => {}, abort.signal);
    await unanswered.sending({ ...REQUEST, id: 2 }, async () => {});
    abort.abort();
    expect(unanswered.takeAll()).toEqual([2]);
  });

  describe("legacy SSE", () => {
    let stream: ServerResponse | undefined;
    let onPost: (res: ServerResponse) => void;

    beforeEach(() => {
      stream = undefined;
      onPost = (res) => res.writeHead(202).end();
      handler = (req, res) => {
        if (req.method === "POST") {
          onPost(res);
          return;
        }
        stream = res;
        res.writeHead(200, { "content-type": "text/event-stream" });
        res.write("event: endpoint\ndata: /messages\n\n");
      };
    });

    const connect = async (
      extra: Partial<InspectorServerSettings> = {},
      eventSourceInit?: { fetch: typeof fetch },
    ) => {
      const opened = create(
        { type: "sse", url, ...(eventSourceInit && { eventSourceInit }) },
        extra,
      );
      await opened.transport.start();
      return opened;
    };

    it.each([
      ["its default fetch", undefined],
      ["a caller's own fetch", { fetch }],
    ])(
      "fails what is unanswered when an event is over the limit, on %s",
      async (_name, eventSourceInit) => {
        const { transport, messages, errors } = await connect(
          { maxResponseSizeMb: 1 },
          eventSourceInit,
        );
        await transport.send(REQUEST);
        await transport.send({ ...REQUEST, id: 2 });
        await transport.send({ jsonrpc: "2.0", method: "notifications/x" });
        stream!.write(`data: ${reply(0)}\n\n`);
        await vi.waitFor(() => expect(messages).toHaveLength(1));
        stream!.write(`data: ${reply(2).replace('"id":1', '"id":2')}\n\n`);
        await vi.waitFor(() => expect(messages).toHaveLength(2));
        // Request 1 had its reply, so only 2 is failed.
        expect(messages[1]).toMatchObject({
          id: 2,
          error: { message: expect.stringContaining("1 MB limit") },
        });
        expect(oversizedReplyError(messages[1])).toBeDefined();
        await vi.waitFor(() =>
          expect(errors.map(String).join()).toContain(`${MIB}-byte`),
        );
        await transport.close();
      },
    );

    it("does not fail a request that was cancelled", async () => {
      const { transport, messages, errors } = await connect({
        maxResponseSizeMb: 1,
      });
      await transport.send(REQUEST);
      await transport.send({
        jsonrpc: "2.0",
        method: "notifications/cancelled",
        params: { requestId: 1 },
      });
      stream!.write(`data: ${"a".repeat(2 * MIB)}`);
      await vi.waitFor(() => expect(errors).toHaveLength(1));
      expect(messages).toEqual([]);
      await transport.close();
    });

    it("does not fail a request whose own POST already failed", async () => {
      const { transport, messages, errors } = await connect({
        maxResponseSizeMb: 1,
      });
      onPost = (res) => res.writeHead(500).end();
      await expect(transport.send(REQUEST)).rejects.toThrow("HTTP 500");
      await expect(
        transport.send({ jsonrpc: "2.0", method: "notifications/x" }),
      ).rejects.toThrow("HTTP 500");
      stream!.write(`data: ${"a".repeat(2 * MIB)}`);
      await vi.waitFor(() => expect(errors).toHaveLength(3));
      expect(messages).toEqual([]);
      await transport.close();
    });

    it("limits the whole answer to a message POST, however it is labelled", async () => {
      let sent = { sent: 0, closed: false };
      onPost = (res) => {
        res.writeHead(200, { "content-type": "text/event-stream" });
        sent = flood(res);
      };
      const { transport } = await connect({ maxResponseSizeMb: 1 });
      // The SDK reads it to the end and discards it: only the limit ends it.
      await transport.send(REQUEST);
      await vi.waitFor(() => expect(sent.closed).toBe(true));
      await transport.close();
    });

    it.each([
      ["a wrong type", 200, "application/x-ndjson"],
      ["a wrong status", 201, "text/event-stream"],
    ])(
      "stops a stream refused for %s that the Network log is copying",
      async (_name, status, type) => {
        let sent = { sent: 0, closed: false };
        handler = (_req, res) => {
          res.writeHead(status, { "content-type": type });
          sent = flood(res);
        };
        const { transport } = create(
          { type: "sse", url },
          { maxResponseSizeMb: 1 },
          { onFetchRequest: () => {}, onFetchStreamUpdate: () => {} },
        );
        await expect(transport.start()).rejects.toThrow("SSE error");
        // Before any close(): the limit alone ends it.
        await vi.waitFor(() => expect(sent.closed).toBe(true));
      },
    );

    it("releases a refused stream on close, before it reaches the limit", async () => {
      let closed = false;
      handler = (_req, res) => {
        res.on("close", () => (closed = true));
        res.writeHead(200, { "content-type": "application/x-ndjson" });
        res.write("{}\n");
      };
      const { transport } = create(
        { type: "sse", url },
        {},
        { onFetchRequest: () => {}, onFetchStreamUpdate: () => {} },
      );
      await expect(transport.start()).rejects.toThrow("SSE error");
      expect(closed).toBe(false);
      await transport.close();
      await vi.waitFor(() => expect(closed).toBe(true));
    });

    it("lets an error body reach the Network log after close, then releases it", async () => {
      let finish = () => {};
      handler = (_req, res) => {
        res.writeHead(500, { "content-type": "text/plain" });
        res.write("the ");
        finish = () => res.end("reason");
      };
      const bodies: string[] = [];
      const { transport } = create(
        { type: "sse", url },
        {},
        {
          onFetchRequest: () => {},
          onFetchResponseBody: (_id, body) => bodies.push(body),
        },
      );
      await expect(transport.start()).rejects.toThrow("SSE error");
      await transport.close();
      finish();
      await vi.waitFor(() => expect(bodies).toEqual(["the reason"]));
    });

    it("releases an error body that never ends after a grace period", async () => {
      let closed = false;
      handler = (_req, res) => {
        res.on("close", () => (closed = true));
        res.writeHead(500, { "content-type": "text/plain" });
        res.write("the ");
      };
      const { transport } = create(
        { type: "sse", url },
        {},
        { onFetchRequest: () => {}, onFetchResponseBody: () => {} },
      );
      await expect(transport.start()).rejects.toThrow("SSE error");
      vi.useFakeTimers({ toFake: ["setTimeout"] });
      try {
        await transport.close();
        vi.advanceTimersByTime(2_000);
      } finally {
        vi.useRealTimers();
      }
      await vi.waitFor(() => expect(closed).toBe(true));
    });

    it("closes before it was started", async () => {
      const { transport } = create({ type: "sse", url });
      await expect(transport.close()).resolves.toBeUndefined();
    });
  });
});
