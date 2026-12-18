/**
 * A refused SSE connect rejects with the auth challenge itself (#3292), and
 * only with one that belongs to the failure being reported.
 */
import { describe, it, expect, vi, afterEach } from "vitest";
import { SseError } from "@modelcontextprotocol/client";
import { AuthChallengeError } from "@inspector/core/auth/challenge.js";
import { createTransportNode } from "@inspector/core/mcp/node/transport.js";

const URL_UNDER_TEST = "https://mcp.example/sse";

function refusal(): Response {
  return new Response("no", {
    status: 401,
    headers: { "WWW-Authenticate": 'Bearer error="invalid_token"' },
  });
}

/** An SSE stream that announces its endpoint, then ends if `ends` is set. */
function openStream(ends = false): Response {
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(
        new TextEncoder().encode("event: endpoint\ndata: /sse?sessionId=1\n\n"),
      );
      if (ends) controller.close();
    },
  });
  return new Response(body, {
    headers: { "content-type": "text/event-stream" },
  });
}

function transportOver(fetchFn: typeof fetch) {
  const { transport } = createTransportNode(
    { type: "sse", url: URL_UNDER_TEST },
    { fetchFn, interceptAuthChallenges: true },
  );
  const onclose = vi.fn();
  const onerror = vi.fn();
  transport.onclose = onclose;
  transport.onerror = onerror;
  return { transport, onclose, onerror };
}

async function startFailure(transport: {
  start: () => Promise<void>;
}): Promise<unknown> {
  return transport.start().then(
    () => {
      throw new Error("start() succeeded");
    },
    (err: unknown) => err,
  );
}

describe("ChallengeAwareSSEClientTransport", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("rejects start() with the challenge the server sent", async () => {
    const { transport } = transportOver(async () => refusal());
    const err = await startFailure(transport);
    expect(err).toBeInstanceOf(AuthChallengeError);
    expect((err as AuthChallengeError).status).toBe(401);
    expect((err as AuthChallengeError).authChallenge.reason).toBe(
      "invalid_token",
    );
  });

  it("does not re-send the refused token, or report a close, after a challenge", async () => {
    vi.useFakeTimers();
    const fetchFn = vi.fn(async () => refusal());
    const { transport, onclose } = transportOver(fetchFn);
    await startFailure(transport);
    // Well past the EventSource's 3s reconnect interval.
    await vi.advanceTimersByTimeAsync(10_000);
    expect(fetchFn).toHaveBeenCalledTimes(1);
    expect(onclose).not.toHaveBeenCalled();

    // The handler is back for the owner's own close.
    await transport.close();
    expect(onclose).toHaveBeenCalledTimes(1);
  });

  it.each([
    {
      failure: "a refused connection",
      fetchFn: async () => {
        throw new TypeError("connection refused");
      },
      message: "connection refused",
    },
    {
      // #2515: a bare 403 is a denial, not a challenge.
      failure: "a bare 403",
      fetchFn: async () => new Response("no", { status: 403 }),
      message: "403",
    },
  ])("leaves $failure as the SDK reports it", async ({ fetchFn, message }) => {
    const { transport } = transportOver(fetchFn);
    const err = await startFailure(transport);
    expect(err).toBeInstanceOf(SseError);
    expect((err as Error).message).toContain(message);
    await transport.close();
  });

  it("does not carry a stream's challenge into a later, unrelated rejection", async () => {
    vi.useFakeTimers();
    // Connects, drops, is challenged on the reconnect, then goes down.
    const answers = [
      () => openStream(true),
      refusal,
      () => {
        throw new TypeError("connection refused");
      },
    ];
    const fetchFn = vi.fn(async () => answers.shift()!());
    const { transport, onerror } = transportOver(fetchFn);
    await transport.start();
    await vi.advanceTimersByTimeAsync(3_500);
    expect(fetchFn).toHaveBeenCalledTimes(2);

    // Already started: not an SseError, so it is never the challenge's.
    const restarted = await startFailure(transport);
    expect((restarted as Error).message).toContain("already started");

    await vi.advanceTimersByTimeAsync(3_000);
    expect(fetchFn).toHaveBeenCalledTimes(3);
    expect((onerror.mock.lastCall?.[0] as Error).message).toContain(
      "connection refused",
    );
    await transport.close();
  });

  it("starts normally on an accepted token", async () => {
    const { transport, onerror } = transportOver(async () => openStream());
    await expect(transport.start()).resolves.toBeUndefined();
    expect(onerror).not.toHaveBeenCalled();
    await transport.close();
  });
});
