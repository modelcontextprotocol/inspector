import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  TabEventChannel,
  TAB_STARVED_AFTER_MS,
  TAB_STREAM_RETRY_MS,
} from "@inspector/core/mcp/remote/tabEventChannel.js";
import {
  TAB_ATTACH_PATH,
  TAB_DETACH_PATH,
  TAB_PING_PATH,
  TAB_STREAM_PATH,
} from "@inspector/core/mcp/remote/tabStream.js";

/** A held-open SSE response the test writes frames into. */
class FakeStream {
  private controller!: ReadableStreamDefaultController<Uint8Array>;
  readonly response: Response;
  constructor() {
    this.response = new Response(
      new ReadableStream<Uint8Array>({
        start: (controller) => {
          this.controller = controller;
        },
      }),
      { headers: { "content-type": "text/event-stream" } },
    );
  }
  frame(event: string, data: unknown): void {
    this.controller.enqueue(
      new TextEncoder().encode(
        `event: ${event}\ndata: ${typeof data === "string" ? data : JSON.stringify(data)}\n\n`,
      ),
    );
  }
  end(): void {
    this.controller.close();
  }
  fail(): void {
    this.controller.error(new Error("reset"));
  }
}

/** Let the stream reader and the promise chains behind it run. */
const flush = () => vi.advanceTimersByTimeAsync(0);

describe("TabEventChannel", () => {
  let streams: FakeStream[];
  let pings: Array<(res: Response) => void>;
  let attach: ReturnType<typeof vi.fn<typeof fetch>>;
  let detachRequest: ReturnType<typeof vi.fn<typeof fetch>>;
  let fetchFn: ReturnType<typeof vi.fn<typeof fetch>>;

  beforeEach(() => {
    vi.useFakeTimers();
    streams = [];
    pings = [];
    attach = vi.fn<typeof fetch>(async () => Response.json({ ok: true }));
    detachRequest = vi.fn<typeof fetch>(async () =>
      Response.json({ ok: true }),
    );
    fetchFn = vi.fn<typeof fetch>(async (input, init) => {
      const url = String(input);
      if (url.endsWith(TAB_STREAM_PATH)) {
        const stream = new FakeStream();
        streams.push(stream);
        init?.signal?.addEventListener("abort", () => stream.fail());
        return stream.response;
      }
      if (url.endsWith(TAB_PING_PATH)) {
        return new Promise<Response>((resolve) => pings.push(resolve));
      }
      if (url.endsWith(TAB_ATTACH_PATH)) return attach(input, init);
      if (url.endsWith(TAB_DETACH_PATH)) return detachRequest(input, init);
      throw new Error(`unexpected ${url}`);
    });
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  function makeChannel(authToken?: string): TabEventChannel {
    return new TabEventChannel({ baseUrl: "http://h", authToken, fetchFn });
  }

  async function started(channel: TabEventChannel, tabId = "tab-1") {
    channel.start();
    await flush();
    streams.at(-1)!.frame("hello", { tabId });
    await flush();
  }

  it("opens one stream with the auth header, and starts only once", async () => {
    const channel = makeChannel("tok");
    channel.start();
    channel.start();
    await flush();
    expect(streams).toHaveLength(1);
    expect(fetchFn.mock.calls[0]![0]).toBe(`http://h${TAB_STREAM_PATH}`);
    expect(fetchFn.mock.calls[0]![1]!.headers).toEqual({
      "x-mcp-remote-auth": "Bearer tok",
    });
    channel.stop();
  });

  it("refreshes the server list on hello and on every change frame", async () => {
    const channel = makeChannel();
    const onChange = vi.fn();
    const off = channel.onServersChange(onChange);
    await started(channel);
    expect(onChange).toHaveBeenCalledTimes(1);
    streams[0]!.frame("servers", { type: "change" });
    await flush();
    expect(onChange).toHaveBeenCalledTimes(2);
    off();
    streams[0]!.frame("servers", { type: "change" });
    await flush();
    expect(onChange).toHaveBeenCalledTimes(2);
    channel.stop();
  });

  it("hands webhook frames over as their data, and skips frames that are not JSON", async () => {
    const channel = makeChannel();
    const onWebhook = vi.fn();
    const off = channel.onWebhook(onWebhook);
    await started(channel);
    streams[0]!.frame("webhook", { type: "delivery" });
    streams[0]!.frame("webhook", "not json");
    streams[0]!.frame("unknown", { a: 1 });
    await flush();
    expect(onWebhook).toHaveBeenCalledTimes(1);
    expect(onWebhook).toHaveBeenCalledWith(
      JSON.stringify({ type: "delivery" }),
    );
    off();
    channel.stop();
  });

  it("attaches a session once the tab id is known and routes its events", async () => {
    const channel = makeChannel("tok");
    const onEvent = vi.fn();
    const onEnd = vi.fn();
    // Attaching starts the channel and waits for the hello.
    const attaching = channel.attachSession("s1", { onEvent, onEnd });
    await flush();
    streams[0]!.frame("hello", { tabId: "tab-1" });
    await flush();
    const detach = await attaching;
    expect(attach).toHaveBeenCalledWith(`http://h${TAB_ATTACH_PATH}`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "x-mcp-remote-auth": "Bearer tok",
      },
      body: JSON.stringify({ tabId: "tab-1", sessionId: "s1" }),
    });

    streams[0]!.frame("mcp", { sessionId: "s1", event: { type: "x" } });
    streams[0]!.frame("mcp", { sessionId: "other", event: { type: "y" } });
    await flush();
    expect(onEvent).toHaveBeenCalledTimes(1);
    expect(onEvent).toHaveBeenCalledWith({ type: "x" });

    detach();
    // The backend takes the session off the stream too, once.
    expect(detachRequest).toHaveBeenCalledWith(`http://h${TAB_DETACH_PATH}`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "x-mcp-remote-auth": "Bearer tok",
      },
      body: JSON.stringify({ tabId: "tab-1", sessionId: "s1" }),
    });
    detach();
    expect(detachRequest).toHaveBeenCalledTimes(1);
    streams[0]!.frame("mcp", { sessionId: "s1", event: { type: "z" } });
    await flush();
    expect(onEvent).toHaveBeenCalledTimes(1);
    expect(onEnd).not.toHaveBeenCalled();
    channel.stop();
  });

  it("does not ask the backend to detach a session it already ended, and survives a failed detach", async () => {
    const channel = makeChannel();
    await started(channel);
    const ended = await channel.attachSession("s1", {
      onEvent: vi.fn(),
      onEnd: vi.fn(),
    });
    streams[0]!.frame("session_end", { sessionId: "s1" });
    await flush();
    ended();
    expect(detachRequest).not.toHaveBeenCalled();

    const detach = await channel.attachSession("s2", {
      onEvent: vi.fn(),
      onEnd: vi.fn(),
    });
    detachRequest.mockRejectedValueOnce(new Error("offline"));
    detach();
    await flush();
    expect(detachRequest).toHaveBeenCalledTimes(1);
    channel.stop();
  });

  it("ends a session on its session_end frame, without an error", async () => {
    const channel = makeChannel();
    await started(channel);
    const onEnd = vi.fn();
    await channel.attachSession("s1", { onEvent: vi.fn(), onEnd });
    streams[0]!.frame("session_end", { sessionId: "s1" });
    streams[0]!.frame("session_end", { sessionId: "s1" });
    await flush();
    expect(onEnd).toHaveBeenCalledTimes(1);
    expect(onEnd).toHaveBeenCalledWith();
    channel.stop();
  });

  it("rejects an attach the backend refuses, or cannot be sent", async () => {
    const channel = makeChannel();
    await started(channel);
    attach.mockResolvedValueOnce(new Response("gone", { status: 404 }));
    await expect(
      channel.attachSession("s1", { onEvent: vi.fn(), onEnd: vi.fn() }),
    ).rejects.toThrow("Remote events stream failed (404): gone");
    attach.mockRejectedValueOnce(new Error("offline"));
    const onEvent = vi.fn();
    await expect(
      channel.attachSession("s1", { onEvent, onEnd: vi.fn() }),
    ).rejects.toThrow("offline");
    streams[0]!.frame("mcp", { sessionId: "s1", event: {} });
    await flush();
    expect(onEvent).not.toHaveBeenCalled();
    channel.stop();
  });

  it("ends every session with an error when the stream drops, then reopens", async () => {
    const channel = makeChannel();
    const onChange = vi.fn();
    channel.onServersChange(onChange);
    await started(channel);
    const onEnd = vi.fn();
    await channel.attachSession("s1", { onEvent: vi.fn(), onEnd });
    streams[0]!.end();
    await flush();
    expect(onEnd).toHaveBeenCalledWith(new Error("Tab event stream closed"));
    expect(streams).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(TAB_STREAM_RETRY_MS);
    expect(streams).toHaveLength(2);
    streams[1]!.frame("hello", { tabId: "tab-2" });
    await flush();
    // The reopened stream may have missed a change.
    expect(onChange).toHaveBeenCalledTimes(2);
    channel.stop();
  });

  it("ends every session and still reopens when one session's onEnd throws (#3190)", async () => {
    const consoleError = vi
      .spyOn(console, "error")
      .mockImplementation(() => {});
    try {
      const channel = makeChannel();
      await started(channel);
      await channel.attachSession("s1", {
        onEvent: vi.fn(),
        onEnd: () => {
          throw new Error("onEnd boom");
        },
      });
      const onEnd = vi.fn();
      await channel.attachSession("s2", { onEvent: vi.fn(), onEnd });
      streams[0]!.end();
      await flush();
      expect(onEnd).toHaveBeenCalledWith(new Error("Tab event stream closed"));
      expect(consoleError).toHaveBeenCalledWith(
        "Tab event channel listener threw:",
        new Error("onEnd boom"),
      );
      await vi.advanceTimersByTimeAsync(TAB_STREAM_RETRY_MS);
      expect(streams).toHaveLength(2);
      channel.stop();
    } finally {
      consoleError.mockRestore();
    }
  });

  it("fails an attach that was waiting on a stream that never said hello", async () => {
    const channel = makeChannel();
    const attaching = channel.attachSession("s1", {
      onEvent: vi.fn(),
      onEnd: vi.fn(),
    });
    await flush();
    streams[0]!.fail();
    await expect(attaching).rejects.toThrow("Tab event stream closed");
    channel.stop();
  });

  it("reopens after a stream the backend refused", async () => {
    fetchFn.mockResolvedValueOnce(new Response(null, { status: 401 }));
    const channel = makeChannel();
    channel.start();
    await flush();
    await vi.advanceTimersByTimeAsync(TAB_STREAM_RETRY_MS);
    expect(streams).toHaveLength(1);
    channel.stop();
  });

  it("stops reopening once stopped", async () => {
    const channel = makeChannel();
    await started(channel);
    streams[0]!.end();
    await flush();
    channel.stop();
    await vi.advanceTimersByTimeAsync(TAB_STREAM_RETRY_MS * 2);
    expect(streams).toHaveLength(1);
  });

  it("does not reopen when stopped while a retry is pending", async () => {
    const channel = makeChannel();
    await started(channel);
    channel.stop();
    await flush();
    await vi.advanceTimersByTimeAsync(TAB_STREAM_RETRY_MS * 2);
    expect(streams).toHaveLength(1);
  });

  it("ignores the end of a stream a restart replaced", async () => {
    const channel = makeChannel();
    channel.start();
    await flush();
    // Restarted before the first stream's end has been processed.
    channel.stop();
    channel.start();
    await flush();
    streams[1]!.frame("hello", { tabId: "tab-2" });
    await flush();
    const onEnd = vi.fn();
    await channel.attachSession("s1", { onEvent: vi.fn(), onEnd });
    await vi.advanceTimersByTimeAsync(TAB_STREAM_RETRY_MS * 2);
    // The old stream's end neither ended the new stream's session nor
    // queued a third stream beside it.
    expect(onEnd).not.toHaveBeenCalled();
    expect(streams).toHaveLength(2);
    expect(attach).toHaveBeenCalledTimes(1);
    expect(JSON.parse(String(attach.mock.calls[0]![1]!.body))).toEqual({
      tabId: "tab-2",
      sessionId: "s1",
    });
    channel.stop();
  });

  describe("starvation", () => {
    it("is not starved when the hello and the probe come back in time", async () => {
      const channel = makeChannel();
      const onStarved = vi.fn();
      channel.onStarvedChange(onStarved);
      await started(channel);
      pings.shift()!(new Response(null, { status: 204 }));
      await vi.advanceTimersByTimeAsync(TAB_STARVED_AFTER_MS * 2);
      expect(channel.isStarved()).toBe(false);
      expect(onStarved).not.toHaveBeenCalled();
      channel.stop();
    });

    it("reports a tab whose stream never gets a connection, and clears when it does", async () => {
      const channel = makeChannel();
      const onStarved = vi.fn();
      const off = channel.onStarvedChange(onStarved);
      channel.start();
      await vi.advanceTimersByTimeAsync(TAB_STARVED_AFTER_MS);
      expect(channel.isStarved()).toBe(true);
      expect(onStarved).toHaveBeenLastCalledWith(true);
      streams[0]!.frame("hello", { tabId: "tab-1" });
      await flush();
      expect(channel.isStarved()).toBe(false);
      expect(onStarved).toHaveBeenLastCalledWith(false);
      off();
      channel.stop();
    });

    it("reports a tab whose requests queue after the stream opened", async () => {
      const channel = makeChannel();
      await started(channel);
      await vi.advanceTimersByTimeAsync(TAB_STARVED_AFTER_MS);
      expect(channel.isStarved()).toBe(true);
      // Another probe while starved changes nothing until both settle.
      channel.probe();
      await vi.advanceTimersByTimeAsync(TAB_STARVED_AFTER_MS);
      pings.shift()!(new Response(null, { status: 204 }));
      await flush();
      expect(channel.isStarved()).toBe(true);
      pings.shift()!(new Response(null, { status: 204 }));
      await flush();
      expect(channel.isStarved()).toBe(false);
      channel.stop();
    });

    it("isolates a throwing starved listener from the others and from the probe chain (#3190)", async () => {
      const consoleError = vi
        .spyOn(console, "error")
        .mockImplementation(() => {});
      const unhandled: unknown[] = [];
      const onUnhandled = (reason: unknown) => {
        unhandled.push(reason);
      };
      process.on("unhandledRejection", onUnhandled);
      try {
        const channel = makeChannel();
        channel.onStarvedChange(() => {
          throw new Error("listener boom");
        });
        const onStarved = vi.fn();
        channel.onStarvedChange(onStarved);
        await started(channel);
        await vi.advanceTimersByTimeAsync(TAB_STARVED_AFTER_MS);
        expect(onStarved).toHaveBeenLastCalledWith(true);
        // The clearing notification runs in timed()'s `finally`.
        pings.shift()!(new Response(null, { status: 204 }));
        await flush();
        expect(onStarved).toHaveBeenLastCalledWith(false);
        expect(consoleError).toHaveBeenCalledWith(
          "Tab event channel listener threw:",
          new Error("listener boom"),
        );
        channel.stop();
        await vi.advanceTimersByTimeAsync(0);
        expect(unhandled).toEqual([]);
      } finally {
        process.off("unhandledRejection", onUnhandled);
        consoleError.mockRestore();
      }
    });

    it("counts a failed probe as answered", async () => {
      const channel = makeChannel();
      await started(channel);
      fetchFn.mockRejectedValueOnce(new Error("offline"));
      channel.probe();
      await flush();
      pings.shift()!(new Response(null, { status: 204 }));
      await vi.advanceTimersByTimeAsync(TAB_STARVED_AFTER_MS * 2);
      expect(channel.isStarved()).toBe(false);
      channel.stop();
    });
  });
});
