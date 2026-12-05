import { describe, it, expect, vi, beforeEach } from "vitest";
import { RemoteClientTransport } from "@inspector/core/mcp/remote/remoteClientTransport.js";
import {
  TabEventChannel,
  type TabSessionHandler,
} from "@inspector/core/mcp/remote/tabEventChannel.js";
import { createRemoteTransport } from "@inspector/core/mcp/remote/createRemoteTransport.js";
import type { MCPServerConfig } from "@inspector/core/mcp/types.js";

// The transport's events arriving through the tab's shared stream (#3107)
// rather than a GET /api/mcp/events of the session's own.

const config: MCPServerConfig = { type: "stdio", command: "echo" };
const baseUrl = "http://remote.example";

describe("RemoteClientTransport over a tab event channel", () => {
  let channel: TabEventChannel;
  let handler: TabSessionHandler | undefined;
  let detach: ReturnType<typeof vi.fn<() => void>>;
  let attach: ReturnType<typeof vi.fn<TabEventChannel["attachSession"]>>;
  let fetchFn: ReturnType<typeof vi.fn<typeof fetch>>;

  beforeEach(() => {
    handler = undefined;
    detach = vi.fn<() => void>();
    channel = new TabEventChannel({ baseUrl });
    attach = vi.fn<TabEventChannel["attachSession"]>(async (_sessionId, h) => {
      handler = h;
      return detach;
    });
    channel.attachSession = attach;
    fetchFn = vi.fn<typeof fetch>(async (input) => {
      const url = String(input);
      if (url.endsWith("/api/mcp/connect")) {
        return Response.json({ sessionId: "s1" });
      }
      return Response.json({ ok: true });
    });
  });

  function makeTransport(): RemoteClientTransport {
    return new RemoteClientTransport(
      { baseUrl, fetchFn, eventChannel: channel },
      config,
    );
  }

  it("attaches its session to the channel instead of opening a stream", async () => {
    const transport = makeTransport();
    await transport.start();
    expect(attach).toHaveBeenCalledWith("s1", expect.any(Object));
    expect(
      fetchFn.mock.calls.some(([url]) =>
        String(url).includes("/api/mcp/events"),
      ),
    ).toBe(false);
  });

  it("handles the session's events as its own stream's", async () => {
    const transport = makeTransport();
    const onmessage = vi.fn();
    transport.onmessage = onmessage;
    await transport.start();
    const message = { jsonrpc: "2.0", method: "notifications/x" };
    handler!.onEvent({ type: "message", data: message });
    expect(onmessage).toHaveBeenCalledWith(message, undefined);
  });

  it("closes when the channel ends the session, reporting only a real error", async () => {
    const quiet = makeTransport();
    const quietError = vi.fn();
    const quietClose = vi.fn();
    quiet.onerror = quietError;
    quiet.onclose = quietClose;
    await quiet.start();
    handler!.onEnd();
    expect(quietClose).toHaveBeenCalledTimes(1);
    expect(quietError).not.toHaveBeenCalled();
    // Events after the end are dropped.
    const onmessage = vi.fn();
    quiet.onmessage = onmessage;
    handler!.onEvent({ type: "message", data: {} });
    expect(onmessage).not.toHaveBeenCalled();

    const dropped = makeTransport();
    const onerror = vi.fn();
    const onclose = vi.fn();
    dropped.onerror = onerror;
    dropped.onclose = onclose;
    await dropped.start();
    handler!.onEnd(new Error("Tab event stream closed"));
    expect(onerror).toHaveBeenCalledWith(new Error("Tab event stream closed"));
    expect(onclose).toHaveBeenCalledTimes(1);
  });

  it("forgets the session when the attach is refused", async () => {
    attach.mockRejectedValueOnce(new Error("Session not found"));
    const transport = makeTransport();
    await expect(transport.start()).rejects.toThrow("Session not found");
    expect(transport.sessionId).toBeUndefined();
  });

  it("detaches from the channel on close, without firing onclose twice", async () => {
    const transport = makeTransport();
    const onclose = vi.fn();
    transport.onclose = onclose;
    await transport.start();
    await transport.close();
    expect(detach).toHaveBeenCalledTimes(1);
    handler!.onEnd();
    expect(onclose).toHaveBeenCalledTimes(1);
  });

  it("re-attaches on attachToSession, detaching the previous route first", async () => {
    const transport = makeTransport();
    const onclose = vi.fn();
    transport.onclose = onclose;
    await transport.start();
    await transport.attachToSession("s2");
    expect(detach).toHaveBeenCalledTimes(1);
    expect(attach).toHaveBeenLastCalledWith("s2", expect.any(Object));
    expect(onclose).not.toHaveBeenCalled();
  });

  it("is passed through by createRemoteTransport", async () => {
    const { transport } = createRemoteTransport({
      baseUrl,
      fetchFn,
      eventChannel: channel,
    })(config, {});
    await transport.start();
    expect(attach).toHaveBeenCalledTimes(1);
  });
});
