import { describe, it, expect, afterEach } from "vitest";
import { InspectorClient } from "@inspector/core/mcp/inspectorClient.js";
import { createTransportNode } from "@inspector/core/mcp/node/transport.js";
import {
  eraToVersionNegotiation,
  type InspectorServerSettings,
  type MCPServerConfig,
} from "@inspector/core/mcp/types.js";
import {
  createTestServerHttp,
  createTestServerInfo,
  createNumberedResources,
  getTestMcpServerCommand,
  type TestServerHttp,
} from "@modelcontextprotocol/inspector-test-server";

/**
 * `InspectorClient.isNotificationStreamPending()` (#3302): whether a
 * server-initiated notification sent right now could be lost because the
 * standalone `GET` stream is not open yet. Driven through the real SDK
 * transport against a real server, since the gap is the SDK's: it sends that
 * `GET` after `initialize` without waiting for it. Only the `GET`'s answer is
 * scripted, so each test decides when, and whether, the stream opens.
 */

/** An answer to one stream `GET`, settled by the test. */
interface StreamRequest {
  /** Open the stream; returns what drops it. */
  open: () => () => void;
  /** Answer with a status and no stream. */
  answer: (status: number) => void;
  /** Fail the request outright. */
  fail: () => void;
}

describe("isNotificationStreamPending (#3302)", () => {
  let client: InspectorClient | null = null;
  let server: TestServerHttp | null = null;
  let gets: StreamRequest[] = [];

  afterEach(async () => {
    await client?.disconnect().catch(() => {});
    client = null;
    await server?.stop().catch(() => {});
    server = null;
    gets = [];
  });

  /** A fetch that parks every `GET` in `gets` and sends everything else. */
  const scriptedGets: typeof fetch = (input, init) => {
    if (init?.method !== "GET") return fetch(input, init);
    return new Promise<Response>((resolve, reject) => {
      gets.push({
        open: () => {
          let drop = (): void => {};
          const body = new ReadableStream({
            start: (controller) => {
              drop = () => controller.close();
            },
          });
          resolve(
            new Response(body, {
              headers: { "content-type": "text/event-stream" },
            }),
          );
          return drop;
        },
        // Labelled as a stream, which an error status must not pass for.
        answer: (status) =>
          resolve(
            new Response(null, {
              status,
              headers: { "content-type": "text/event-stream" },
            }),
          ),
        fail: () => reject(new TypeError("fetch failed")),
      });
    });
  };

  async function connect(
    options: {
      era?: "legacy" | "modern";
      transport?: "streamable-http" | "sse";
      settings?: Partial<InspectorServerSettings>;
    } = {},
  ): Promise<InspectorClient> {
    const { era = "legacy", transport = "streamable-http" } = options;
    server = createTestServerHttp({
      serverInfo: createTestServerInfo("stream-pending-test", "1.0.0"),
      resources: createNumberedResources(1),
      subscriptions: true,
      ...(transport === "sse" && { serverType: "sse" }),
      ...(era === "modern" && { modern: {} }),
    });
    await server.start();
    return connectTo(
      { type: transport, url: server.url },
      {
        versionNegotiation: eraToVersionNegotiation(era),
        environment: {
          transport: createTransportNode,
          // The SSE transport's own stream is a `GET` it connects on.
          ...(transport === "streamable-http" && { fetch: scriptedGets }),
        },
        ...(options.settings && {
          serverSettings: {
            headers: [],
            metadata: {},
            env: [],
            connectionTimeout: 0,
            requestTimeout: 0,
            taskTtl: 60000,
            maxFetchRequests: 1000,
            roots: [],
            ...options.settings,
          },
        }),
      },
    );
  }

  async function connectTo(
    config: MCPServerConfig,
    options: ConstructorParameters<typeof InspectorClient>[1],
  ): Promise<InspectorClient> {
    client = new InspectorClient(config, options);
    expect(client.isNotificationStreamPending()).toBe(false);
    await client.connect();
    return client;
  }

  it("is pending from connect until the stream opens, and not after disconnect", async () => {
    const connected = await connect();
    // Subscribed, and still unable to receive: the gap itself.
    await connected.subscribeToResource("test://resource_0");
    expect(connected.isNotificationStreamPending()).toBe(true);

    await expect.poll(() => gets.length).toBe(1);
    expect(connected.isNotificationStreamPending()).toBe(true);
    gets[0]!.open();
    await expect
      .poll(() => connected.isNotificationStreamPending())
      .toBe(false);

    await connected.disconnect();
    expect(connected.isNotificationStreamPending()).toBe(false);
  });

  it.each([
    ["a 405", (get: StreamRequest) => get.answer(405)],
    ["a server error", (get: StreamRequest) => get.answer(500)],
    ["a network failure", (get: StreamRequest) => get.fail()],
  ])("is settled by %s: no stream is coming", async (_name, settle) => {
    const connected = await connect();
    await expect.poll(() => gets.length).toBe(1);
    expect(connected.isNotificationStreamPending()).toBe(true);
    settle(gets[0]!);
    await expect
      .poll(() => connected.isNotificationStreamPending())
      .toBe(false);
  });

  it.each([401, 403])(
    "stays pending on a %i, which authorizing may still turn into a stream",
    async (status) => {
      const connected = await connect();
      const answered = new Promise<number | undefined>((resolve) => {
        connected.addEventListener("fetchRequest", (event) => {
          if (event.detail.method === "GET") {
            resolve(event.detail.responseStatus);
          }
        });
      });
      await expect.poll(() => gets.length).toBe(1);
      gets[0]!.answer(status);
      expect(await answered).toBe(status);
      expect(connected.isNotificationStreamPending()).toBe(true);
    },
  );

  it("is pending again while a dropped stream is being reopened", async () => {
    const connected = await connect();
    await expect.poll(() => gets.length).toBe(1);
    const drop = gets[0]!.open();
    await expect
      .poll(() => connected.isNotificationStreamPending())
      .toBe(false);
    drop();
    await expect.poll(() => connected.isNotificationStreamPending()).toBe(true);
    // The SDK reopens it by itself, after its 1 s reconnection delay.
    await expect.poll(() => gets.length, { timeout: 10_000 }).toBe(2);
    gets[1]!.open();
    await expect
      .poll(() => connected.isNotificationStreamPending())
      .toBe(false);
  });

  it("is never pending when the stream is suppressed", async () => {
    const connected = await connect({
      settings: { suppressNotificationStream: true },
    });
    expect(connected.isNotificationStreamPending()).toBe(false);
    expect(gets).toHaveLength(0);
  });

  it("is never pending on the modern era, whose subscribe waits for the server", async () => {
    const connected = await connect({ era: "modern" });
    expect(connected.getProtocolEra()).toBe("modern");
    await connected.subscribeToResource("test://resource_0");
    expect(connected.getResourceSubscriptionStreamState().status).toBe(
      "acknowledged",
    );
    expect(connected.isNotificationStreamPending()).toBe(false);
    expect(gets).toHaveLength(0);
  });

  it("is never pending over legacy SSE or stdio", async () => {
    const sse = await connect({ transport: "sse" });
    expect(sse.isNotificationStreamPending()).toBe(false);
    await sse.disconnect();

    const { command, args } = getTestMcpServerCommand();
    const stdio = await connectTo(
      { type: "stdio", command, args },
      { environment: { transport: createTransportNode } },
    );
    expect(stdio.isNotificationStreamPending()).toBe(false);
  });
});
