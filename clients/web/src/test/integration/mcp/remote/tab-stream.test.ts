/**
 * #3107 — the per-tab event stream: one held-open response per browser tab
 * carrying the server-list changes, webhook deliveries and every attached
 * MCP session's events, so a tab costs one of the browser's six per-host
 * connections instead of up to three.
 *
 * Driven in-process through `app.request` (a streaming body flows through it,
 * as `webhook-routes.test.ts` relies on), against real stdio children where a
 * session is involved. Waits are on frames arriving, never on a fixed sleep.
 */

import { createHmac } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  createRemoteApp,
  SSE_KEEPALIVE_MS,
} from "@inspector/core/mcp/remote/node/server.js";
import { WEBHOOK_RECEIVER_PATH } from "@inspector/core/mcp/remote/constants.js";
import { parseSSE } from "@inspector/core/mcp/remote/remoteClientTransport.js";
import {
  TAB_ATTACH_PATH,
  TAB_DETACH_PATH,
  TAB_PING_PATH,
  TAB_STREAM_PATH,
} from "@inspector/core/mcp/remote/tabStream.js";
import { InMemorySecretStore } from "@inspector/core/auth/node/secret-store.js";
import type { MCPServerConfig } from "@inspector/core/mcp/types.js";

const RECEIVER = "http://localhost:6274/webhooks/events";
const SECRET = `whsec_${Buffer.from("k".repeat(32)).toString("base64")}`;

/** A long-lived stdio child that announces its pid on stderr. */
const LONG_LIVED: MCPServerConfig = {
  type: "stdio",
  command: process.execPath,
  args: [
    "-e",
    "process.stderr.write('pid=' + process.pid + '\\n'); setInterval(() => {}, 1000);",
  ],
};

/** A child that dies at once: the crash-on-startup path. */
const CRASHING: MCPServerConfig = {
  type: "stdio",
  command: process.execPath,
  args: ["-e", "process.stderr.write('boom\\n'); process.exit(3);"],
};

type Remote = ReturnType<typeof createRemoteApp>;

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

function makeRemote(
  options: Partial<Parameters<typeof createRemoteApp>[0]> = {},
): Remote {
  const remote = createRemoteApp({
    dangerouslyOmitAuth: true,
    initialConfig: { defaultEnvironment: {} },
    secretStore: new InMemorySecretStore(),
    initialServers: { mcpServers: {} },
    ...options,
  });
  cleanups.push(() => remote.close());
  return remote;
}

const post = (path: string, body: unknown) =>
  new Request(`http://test${path}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: typeof body === "string" ? body : JSON.stringify(body),
  });

interface Frame {
  event: string;
  data: unknown;
}

/** Open a tab stream and read its frames; resolves after the hello. */
async function openTab(remote: Remote): Promise<{
  tabId: string;
  next: (event?: string) => Promise<Frame>;
  close: () => void;
}> {
  const controller = new AbortController();
  const res = await remote.app.request(
    new Request(`http://test${TAB_STREAM_PATH}`, { signal: controller.signal }),
  );
  expect(res.headers.get("content-type")).toMatch(/text\/event-stream/);
  const reader = res.body!.getReader();
  const frames = parseSSE(reader);
  const close = (): void => {
    controller.abort();
    void reader.cancel().catch(() => {});
  };
  cleanups.push(close);
  /** The next frame, skipping any whose event is not `event`. */
  const next = async (event?: string): Promise<Frame> => {
    for (;;) {
      const { value, done } = await frames.next();
      if (done) throw new Error("tab stream ended");
      if (event === undefined || value.event === event) {
        return { event: value.event, data: JSON.parse(value.data) };
      }
    }
  };
  const hello = await next();
  expect(hello.event).toBe("hello");
  return { tabId: (hello.data as { tabId: string }).tabId, next, close };
}

async function connect(remote: Remote, config: MCPServerConfig) {
  const res = await remote.app.request(post("/api/mcp/connect", { config }));
  expect(res.status).toBe(200);
  return ((await res.json()) as { sessionId: string }).sessionId;
}

async function attach(remote: Remote, tabId: string, sessionId: string) {
  return remote.app.request(post(TAB_ATTACH_PATH, { tabId, sessionId }));
}

/** Whether the backend still knows the session (404 once forgotten). */
async function sendStatus(remote: Remote, sessionId: string) {
  const res = await remote.app.request(
    post("/api/mcp/send", {
      sessionId,
      message: { jsonrpc: "2.0", method: "notifications/initialized" },
    }),
  );
  return res.status;
}

describe("GET /api/tab/stream + POST /api/tab/attach (#3107)", () => {
  it("answers the starvation probe", async () => {
    const res = await makeRemote().app.request(
      new Request(`http://test${TAB_PING_PATH}`),
    );
    expect(res.status).toBe(204);
  });

  it("gives each tab its own id", async () => {
    const remote = makeRemote();
    const a = await openTab(remote);
    const b = await openTab(remote);
    expect(a.tabId).toEqual(expect.any(String));
    expect(a.tabId).not.toBe(b.tabId);
  });

  it("routes an attached session's events onto the tab", async () => {
    const remote = makeRemote();
    const tab = await openTab(remote);
    const sessionId = await connect(remote, LONG_LIVED);
    cleanups.push(async () => {
      await remote.app.request(post("/api/mcp/disconnect", { sessionId }));
    });
    expect((await attach(remote, tab.tabId, sessionId)).status).toBe(200);

    for (;;) {
      const frame = await tab.next("mcp");
      const { sessionId: id, event } = frame.data as {
        sessionId: string;
        event: { type: string; data: { message?: string } };
      };
      expect(id).toBe(sessionId);
      if (event.type === "stdio_log" && /pid=\d+/.test(event.data.message!)) {
        break;
      }
    }
  });

  it("ends a terminated session on the tab after its reason, and keeps the tab open", async () => {
    const remote = makeRemote();
    const tab = await openTab(remote);
    const sessionId = await connect(remote, LONG_LIVED);
    await attach(remote, tab.tabId, sessionId);

    const deleted = await remote.app.request(
      new Request(`http://test/api/mcp/sessions/${sessionId}`, {
        method: "DELETE",
      }),
    );
    expect(deleted.status).toBe(200);
    let sawReason = false;
    for (;;) {
      const frame = await tab.next();
      if (frame.event === "mcp") {
        const { event } = frame.data as { event: { type: string } };
        if (event.type === "transport_error") sawReason = true;
      }
      if (frame.event === "session_end") {
        expect(frame.data).toEqual({ sessionId });
        break;
      }
    }
    expect(sawReason).toBe(true);
    // The tab outlives the session: another one can still be attached.
    const second = await connect(remote, LONG_LIVED);
    cleanups.push(async () => {
      await remote.app.request(
        post("/api/mcp/disconnect", { sessionId: second }),
      );
    });
    expect((await attach(remote, tab.tabId, second)).status).toBe(200);
  });

  it("ends a session whose child crashed on startup, and forgets it", async () => {
    const remote = makeRemote();
    const tab = await openTab(remote);
    const sessionId = await connect(remote, CRASHING);
    // Let the child die before the attach, as a slow events GET would.
    await expect
      .poll(async () => {
        const list = await remote.app.request(
          new Request("http://test/api/mcp/sessions"),
        );
        const body = (await list.json()) as {
          sessions: Array<{ sessionId: string; transportDead: boolean }>;
        };
        return body.sessions.find((s) => s.sessionId === sessionId)
          ?.transportDead;
      })
      .toBe(true);

    expect((await attach(remote, tab.tabId, sessionId)).status).toBe(200);
    const end = await tab.next("session_end");
    expect(end.data).toEqual({ sessionId });
    expect(await sendStatus(remote, sessionId)).toBe(404);
  });

  it("reaps an attached session once its tab goes away (#2824)", async () => {
    const remote = makeRemote({ sessionDetachGraceMs: 50 });
    const tab = await openTab(remote);
    const sessionId = await connect(remote, LONG_LIVED);
    await attach(remote, tab.tabId, sessionId);
    await tab.next("mcp");
    tab.close();
    await expect
      .poll(() => sendStatus(remote, sessionId), { timeout: 10_000 })
      .toBe(404);
  });

  it("re-routes a session attached a second time, ending neither", async () => {
    const remote = makeRemote();
    const tab = await openTab(remote);
    const sessionId = await connect(remote, LONG_LIVED);
    cleanups.push(async () => {
      await remote.app.request(post("/api/mcp/disconnect", { sessionId }));
    });
    expect((await attach(remote, tab.tabId, sessionId)).status).toBe(200);
    expect((await attach(remote, tab.tabId, sessionId)).status).toBe(200);
    expect(await sendStatus(remote, sessionId)).not.toBe(404);
  });

  it("ends a disconnected session's route while the tab stays open", async () => {
    const remote = makeRemote();
    const tab = await openTab(remote);
    for (let i = 0; i < 2; i++) {
      const sessionId = await connect(remote, LONG_LIVED);
      expect((await attach(remote, tab.tabId, sessionId)).status).toBe(200);
      await remote.app.request(post("/api/mcp/disconnect", { sessionId }));
      // The route is released on disconnect, not kept until the tab closes.
      const end = await tab.next("session_end");
      expect(end.data).toEqual({ sessionId });
    }
  });

  it("reaps a session detached from a tab that stays open, and keeps the others", async () => {
    const remote = makeRemote({ sessionDetachGraceMs: 50 });
    const tab = await openTab(remote);
    const first = await connect(remote, LONG_LIVED);
    const second = await connect(remote, LONG_LIVED);
    cleanups.push(async () => {
      await remote.app.request(
        post("/api/mcp/disconnect", { sessionId: second }),
      );
    });
    await attach(remote, tab.tabId, first);
    await attach(remote, tab.tabId, second);
    const res = await remote.app.request(
      post(TAB_DETACH_PATH, { tabId: tab.tabId, sessionId: first }),
    );
    expect(res.status).toBe(200);
    await expect
      .poll(() => sendStatus(remote, first), { timeout: 10_000 })
      .toBe(404);
    expect(await sendStatus(remote, second)).not.toBe(404);
  });

  it.each([
    ["is not JSON", "{", 400],
    ["lacks a tabId", { sessionId: "s" }, 400],
    ["names an unknown tab", { tabId: "nope", sessionId: "s" }, 200],
  ])("answers a detach that %s", async (_name, body, status) => {
    const res = await makeRemote().app.request(post(TAB_DETACH_PATH, body));
    expect(res.status).toBe(status);
  });

  it("ignores a detach for a session the tab does not carry", async () => {
    const remote = makeRemote();
    const tab = await openTab(remote);
    const res = await remote.app.request(
      post(TAB_DETACH_PATH, { tabId: tab.tabId, sessionId: "nope" }),
    );
    expect(res.status).toBe(200);
  });

  it("does not reap a session disconnected before its tab closed", async () => {
    const remote = makeRemote({ sessionDetachGraceMs: 50 });
    const tab = await openTab(remote);
    const sessionId = await connect(remote, LONG_LIVED);
    await attach(remote, tab.tabId, sessionId);
    await remote.app.request(post("/api/mcp/disconnect", { sessionId }));
    tab.close();
    expect(await sendStatus(remote, sessionId)).toBe(404);
  });

  it.each([
    ["is not JSON", "{", 400],
    ["lacks a sessionId", { tabId: "t" }, 400],
    ["names an unknown tab", { tabId: "nope", sessionId: "s" }, 404],
  ])("refuses an attach that %s", async (_name, body, status) => {
    const res = await makeRemote().app.request(post(TAB_ATTACH_PATH, body));
    expect(res.status).toBe(status);
  });

  it("refuses an attach naming an unknown session", async () => {
    const remote = makeRemote();
    const tab = await openTab(remote);
    const res = await attach(remote, tab.tabId, "nope");
    expect(res.status).toBe(404);
  });

  it("refuses an attach for a tab that has closed", async () => {
    const remote = makeRemote();
    const tab = await openTab(remote);
    tab.close();
    await expect
      .poll(async () => (await attach(remote, tab.tabId, "s")).status)
      .toBe(404);
  });

  it("keeps an idle tab's stream busy with comments until it closes (#3331)", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    cleanups.push(() => {
      vi.useRealTimers();
    });
    const controller = new AbortController();
    const res = await makeRemote().app.request(
      new Request(`http://test${TAB_STREAM_PATH}`, {
        signal: controller.signal,
      }),
    );
    const reader = res.body!.getReader();
    const readText = async () =>
      new TextDecoder().decode((await reader.read()).value);
    expect(await readText()).toMatch(/^event: hello\n/);

    for (let i = 0; i < 3; i++) {
      vi.advanceTimersByTime(SSE_KEEPALIVE_MS);
      expect(await readText()).toBe(": keepalive\n\n");
    }

    await reader.cancel();
    controller.abort();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("carries mcp.json changes made on disk", async () => {
    const dir = mkdtempSync(join(tmpdir(), "inspector-tab-stream-"));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
    const configPath = join(dir, "mcp.json");
    writeFileSync(configPath, JSON.stringify({ mcpServers: {} }));
    const remote = makeRemote({
      mcpConfigPath: configPath,
      initialServers: undefined,
    });
    const tab = await openTab(remote);
    // chokidar becomes ready asynchronously after the subscription, so keep
    // editing the file until the watcher reports one of the edits.
    const changed = tab.next("servers");
    let edits = 0;
    const editor = setInterval(() => {
      edits += 1;
      writeFileSync(
        configPath,
        JSON.stringify({ mcpServers: { [`s${edits}`]: { command: "echo" } } }),
      );
    }, 200);
    cleanups.push(() => clearInterval(editor));
    const change = await changed;
    expect(change.data).toEqual({ type: "change" });
  });

  it("carries verified webhook deliveries", async () => {
    const remote = makeRemote({
      allowedOrigins: ["http://127.0.0.1:6274"],
      webhookReceiverUrl: RECEIVER,
    });
    const registered = await remote.app.request(
      post("/api/events/webhook/secrets", {
        secret: SECRET,
        subscriptionId: "sub_1",
      }),
    );
    expect(registered.status).toBe(204);
    const tab = await openTab(remote);
    // A tab is always reading; the delivery is acknowledged once it is taken.
    const delivered = tab.next("webhook");

    const body = JSON.stringify({
      eventId: "e1",
      name: "incident.created",
      timestamp: "2026-11-30T12:00:00Z",
      data: {},
    });
    const ts = String(Math.floor(Date.now() / 1000));
    const key = Buffer.from(SECRET.slice(6), "base64");
    const signature = createHmac("sha256", key)
      .update(`msg_1.${ts}.${body}`)
      .digest("base64");
    const posted = await remote.webhookReceiverApp!.fetch(
      new Request(`http://tunnel.example${WEBHOOK_RECEIVER_PATH}`, {
        method: "POST",
        headers: {
          "webhook-id": "msg_1",
          "webhook-timestamp": ts,
          "webhook-signature": `v1,${signature}`,
          "x-mcp-subscription-id": "sub_1",
        },
        body,
      }),
    );
    expect(posted.status).toBe(204);
    const delivery = await delivered;
    expect(delivery.data).toMatchObject({
      type: "delivery",
      subscriptionId: "sub_1",
    });
  });
});
