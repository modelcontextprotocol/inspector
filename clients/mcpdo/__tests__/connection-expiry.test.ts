import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { getTestMcpServerCommand } from "@modelcontextprotocol/inspector-test-server";
import { InspectorClient } from "@inspector/core/mcp/index.js";
import type { ElicitationCreateMessage } from "@inspector/core/mcp/elicitationCreateMessage.js";
import { partialMock } from "@inspector/core/__tests__/partialMock.js";
import { ConnectionExpiry } from "../src/daemon/connection-expiry.js";
import { ConnectionRegistry } from "../src/daemon/connections.js";
import { ExpiredConnections } from "../src/daemon/expired-connections.js";
import { getDaemonExpiredPath } from "../src/daemon/paths.js";
import type { DaemonResponse, RpcResult } from "../src/daemon/protocol.js";
import { DaemonServer } from "../src/daemon/server.js";
import { isWindows } from "./helpers/platform.js";

/**
 * `connect --idle-timeout` (#3329): when a connection expires, what keeps it
 * open, and what the next caller is told. Time is faked throughout, except
 * where a real stdio server has to exit.
 */

const runMethodMock = vi.hoisted(
  (): { impl: (...args: unknown[]) => Promise<unknown> } => ({
    impl: () => Promise.reject(new Error("runMethod is not stubbed")),
  }),
);
vi.mock("@inspector/core/cli/handlers/run-method.js", () => ({
  runMethod: (...args: unknown[]) => runMethodMock.impl(...args),
}));

const IDLE = 600_000;

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

function params(name: string, idleTimeoutMs?: number) {
  return {
    name,
    serverConfig: { type: "stdio" as const, command: "server" },
    serverIdentity: "server",
    reopen: { args: [name] },
    ...(idleTimeoutMs !== undefined && { idleTimeoutMs }),
  };
}

/** A client that connects to nothing, so only time is under test. */
function stubClient() {
  vi.spyOn(InspectorClient.prototype, "connect").mockResolvedValue(undefined);
  vi.spyOn(InspectorClient.prototype, "getStatus").mockReturnValue("connected");
  return vi
    .spyOn(InspectorClient.prototype, "disconnect")
    .mockResolvedValue(undefined);
}

let dir: string;

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "mcp-expiry-"));
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  fs.rmSync(dir, { recursive: true, force: true });
});

function fakeTime() {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
}

describe("ConnectionExpiry", () => {
  it("waits for every hold, and ignores a release that comes late or twice", () => {
    fakeTime();
    const onExpire = vi.fn();
    const expiry = new ConnectionExpiry<object>(onExpire);
    const key = {};
    expiry.start(key, 100);
    const first = expiry.hold(key);
    const second = expiry.hold(key);
    first();
    first();
    expiry.touch(key);
    vi.advanceTimersByTime(1_000);
    expect(onExpire).not.toHaveBeenCalled();
    second();
    vi.advanceTimersByTime(99);
    expect(expiry.isDue(key)).toBe(false);
    vi.advanceTimersByTime(1);
    expect(onExpire).toHaveBeenCalledExactlyOnceWith(key);
    expect(expiry.isDue(key)).toBe(true);

    const late = expiry.hold(key);
    expect(expiry.isDue(key)).toBe(false);
    expiry.stop(key);
    late();
    vi.advanceTimersByTime(1_000);
    expect(onExpire).toHaveBeenCalledOnce();
  });

  it("does nothing for a connection that did not opt in", () => {
    const expiry = new ConnectionExpiry<object>(vi.fn());
    const key = {};
    expiry.touch(key);
    expiry.hold(key)();
    expiry.stop(key);
    expect(expiry.isDue(key)).toBe(false);
  });
});

describe("ExpiredConnections", () => {
  const file = () => getDaemonExpiredPath(dir);
  const reopen = { args: ["a"], command: ["node", "server.js"] };

  it("carries records to the next daemon, the most recent last", () => {
    const first = new ExpiredConnections(file());
    first.load();
    first.add({ name: "a", idleTimeoutMs: 1_000 });
    first.add({ name: "b", idleTimeoutMs: 2_000 });
    first.add({ name: "a", idleTimeoutMs: 3_000, reopen });
    if (!isWindows) expect(fs.statSync(file()).mode & 0o777).toBe(0o600);

    const second = new ExpiredConnections(file());
    second.load();
    expect(second.list()).toEqual([
      { name: "b", idleTimeoutMs: 2_000 },
      { name: "a", idleTimeoutMs: 3_000, reopen },
    ]);
    second.delete("a");
    second.delete("b");
    expect(fs.existsSync(file())).toBe(false);
  });

  it("keeps a name that may hold a credential off the disk", () => {
    const expired = new ExpiredConnections(file());
    const name = "https://example.com/mcp?key=hunter2";
    expired.add({ name, idleTimeoutMs: 1_000 });
    expect(expired.get(name)).toBeDefined();
    expect(fs.existsSync(file())).toBe(false);
  });

  it.each([
    ["not JSON", "{nope"],
    ["not a list", "{}"],
    [
      "entries of another shape",
      JSON.stringify([
        null,
        { name: "a" },
        { name: "a", idleTimeoutMs: 1, reopen: { args: "x" } },
        { name: "a", idleTimeoutMs: 1, reopen: { args: [], command: [1] } },
      ]),
    ],
  ])("ignores a file that is %s", (_label, text) => {
    fs.writeFileSync(file(), text);
    const expired = new ExpiredConnections(file());
    expired.load();
    expect(expired.list()).toEqual([]);
  });

  it("still remembers when the file cannot be written", () => {
    const expired = new ExpiredConnections(path.join(dir, "missing", "file"));
    expired.add({ name: "a", idleTimeoutMs: 1_000 });
    expect(expired.get("a")).toBeDefined();
  });
});

describe("an idle connection", () => {
  it("expires alone, and the next caller is told so", async () => {
    const disconnect = stubClient();
    fakeTime();
    const registry = new ConnectionRegistry(0);
    await registry.connect(params("forever"));
    await registry.connect(params("idle", IDLE));
    expect(registry.list().map((c) => [c.name, c.idleTimeoutMs])).toEqual([
      ["forever", undefined],
      ["idle", IDLE],
    ]);

    // Using another connection does not extend this one, nor does looking.
    await vi.advanceTimersByTimeAsync(IDLE - 1);
    registry.use("forever");
    registry.list();
    expect(registry.connectionCount()).toBe(2);
    await vi.advanceTimersByTimeAsync(1);
    expect(registry.list().map((c) => c.name)).toEqual(["forever"]);
    expect(disconnect).toHaveBeenCalledOnce();

    expect(() => registry.resolve("idle", true)).toThrow(
      expect.objectContaining({
        message: expect.stringMatching(
          /'idle' expired: it was closed after 10m without a command[^]*\n {2}mcpdo connect idle$/,
        ),
        envelope: expect.objectContaining({ code: "connection_expired" }),
      }),
    );

    await vi.advanceTimersByTimeAsync(10 * IDLE);
    expect(registry.connectionCount()).toBe(1);
    await registry.connect(params("idle"));
    expect(registry.resolve("idle", true).name).toBe("idle");
    await registry.disconnect("idle", true);
    expect(() => registry.resolve("idle", true)).toThrow(/isn't connected/);
  });

  it("is not replaced as the default by another open connection", async () => {
    stubClient();
    fakeTime();
    const registry = new ConnectionRegistry(0);
    await registry.connect(params("other"));
    await registry.connect(params("idle", IDLE));
    await vi.advanceTimersByTimeAsync(IDLE);
    expect(() => registry.resolve(undefined, false)).toThrow(
      /'idle' expired[^]*name it with @name/,
    );
    registry.use("other");
    expect(registry.resolve(undefined, false).name).toBe("other");
  });

  it("starts over when used", async () => {
    stubClient();
    fakeTime();
    const registry = new ConnectionRegistry(0);
    await registry.connect(params("idle", IDLE));
    await vi.advanceTimersByTimeAsync(IDLE - 1);
    expect(registry.use("idle").idleTimeoutMs).toBe(IDLE);
    await vi.advanceTimersByTimeAsync(IDLE - 1);
    expect(registry.connectionCount()).toBe(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(registry.connectionCount()).toBe(0);
  });

  it("leaves a connection that replaced it alone", async () => {
    stubClient();
    fakeTime();
    const registry = new ConnectionRegistry(0);
    await registry.connect(params("idle", IDLE));
    await vi.advanceTimersByTimeAsync(IDLE - 1);
    await registry.connect(params("idle", IDLE));
    await vi.advanceTimersByTimeAsync(IDLE - 1);
    expect(registry.connectionCount()).toBe(1);
  });

  it("is kept when a command arrives just as it expires", async () => {
    stubClient();
    fakeTime();
    const registry = new ConnectionRegistry(0);
    await registry.connect(params("idle", IDLE));
    // Synchronous, so the expiry has fired but not yet taken the name lock.
    vi.advanceTimersByTime(IDLE);
    const release = registry.hold(registry.clientFor("idle", true));
    await vi.advanceTimersByTimeAsync(IDLE);
    expect(registry.connectionCount()).toBe(1);
    release();
    await vi.advanceTimersByTimeAsync(IDLE);
    expect(registry.connectionCount()).toBe(0);
  });

  it("is held while it is being revived", async () => {
    stubClient();
    fakeTime();
    const registry = new ConnectionRegistry(0);
    await registry.connect(params("idle", IDLE));
    const dial = deferred<undefined>();
    vi.mocked(InspectorClient.prototype.connect).mockReturnValue(dial.promise);
    vi.mocked(InspectorClient.prototype.getStatus).mockReturnValue(
      "disconnected",
    );
    const revived = registry.liveClientFor("idle", true);
    await vi.advanceTimersByTimeAsync(2 * IDLE);
    dial.resolve(undefined);
    await revived;
    await vi.advanceTimersByTimeAsync(IDLE - 1);
    expect(registry.connectionCount()).toBe(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(registry.connectionCount()).toBe(0);
  });

  it("is held while revived for a call made before it replaced another", async () => {
    stubClient();
    fakeTime();
    vi.mocked(InspectorClient.prototype.getStatus).mockReturnValue(
      "disconnected",
    );
    const registry = new ConnectionRegistry(0);
    await registry.connect(params("idle", IDLE));
    const replacing = registry.connect(params("idle", IDLE));
    const revived = registry.liveClientFor("idle", true);
    const dial = deferred<undefined>();
    await replacing;
    vi.mocked(InspectorClient.prototype.connect).mockReturnValue(dial.promise);
    await vi.advanceTimersByTimeAsync(2 * IDLE);
    dial.resolve(undefined);
    await revived;
    await vi.advanceTimersByTimeAsync(IDLE - 1);
    expect(registry.connectionCount()).toBe(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(registry.connectionCount()).toBe(0);
  });

  it("lets the daemon's own idle timer take over once it was the last", async () => {
    stubClient();
    fakeTime();
    const registry = new ConnectionRegistry(60_000);
    const onIdle = vi.fn();
    registry.setIdleHandler(onIdle);
    await registry.connect(params("idle", IDLE));
    await vi.advanceTimersByTimeAsync(IDLE);
    expect(registry.idleRemainingMs()).toBe(60_000);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(onIdle).toHaveBeenCalledOnce();
  });

  it("is reported by the daemon that replaces the one it expired under", async () => {
    stubClient();
    fakeTime();
    const file = getDaemonExpiredPath(dir);
    const before = new ConnectionRegistry(0, file);
    await before.connect(params("idle", IDLE));
    await vi.advanceTimersByTimeAsync(IDLE);

    const after = new ConnectionRegistry(0, file);
    after.loadExpired();
    const told = /'idle' expired[^]*\n {2}mcpdo connect idle$/;
    expect(() => after.resolve("idle", true)).toThrow(told);
    expect(() => after.resolve(undefined, false)).toThrow(told);
  });

  it("is still the default for the next daemon only if it was one", async () => {
    stubClient();
    fakeTime();
    const file = getDaemonExpiredPath(dir);
    const before = new ConnectionRegistry(0, file);
    await before.connect(params("later", 2 * IDLE));
    await before.connect(params("default", IDLE));
    await vi.advanceTimersByTimeAsync(2 * IDLE);
    expect(before.connectionCount()).toBe(0);

    const after = new ConnectionRegistry(0, file);
    after.loadExpired();
    for (const registry of [before, after]) {
      expect(() => registry.resolve(undefined, false)).toThrow(
        /'default' expired/,
      );
    }
  });

  it("is no default for the next daemon once another connection was", async () => {
    stubClient();
    fakeTime();
    const file = getDaemonExpiredPath(dir);
    const before = new ConnectionRegistry(0, file);
    await before.connect(params("other"));
    await before.connect(params("idle", IDLE));
    await vi.advanceTimersByTimeAsync(IDLE);
    before.use("other");
    await before.disconnect("other", true);

    const after = new ConnectionRegistry(0, file);
    after.loadExpired();
    for (const registry of [before, after]) {
      expect(() => registry.resolve(undefined, false)).toThrow(
        /No open connections/,
      );
      expect(() => registry.resolve("idle", true)).toThrow(/'idle' expired/);
    }
  });

  it("takes its stdio server process with it", async () => {
    const { command, args } = getTestMcpServerCommand();
    const pidFile = path.join(dir, "pid");
    const script = `import fs from "node:fs"; fs.writeFileSync(${JSON.stringify(pidFile)}, String(process.pid));`;
    const registry = new ConnectionRegistry(0);
    await registry.connect({
      ...params("idle", 50),
      serverConfig: {
        type: "stdio",
        command,
        args: [
          "--import",
          `data:text/javascript,${encodeURIComponent(script)}`,
          ...args,
        ],
      },
    });
    const pid = Number(fs.readFileSync(pidFile, "utf8"));
    expect(pid).toBeGreaterThan(0);
    await vi.waitFor(
      () => {
        expect(registry.connectionCount()).toBe(0);
        expect(() => process.kill(pid, 0)).toThrow(/ESRCH/);
      },
      { timeout: 10_000 },
    );
  });
});

describe("a connection in use", () => {
  let server: DaemonServer;

  beforeEach(async () => {
    stubClient();
    fakeTime();
    server = new DaemonServer({ dir, idleMs: 0, elicitationTtlMs: 5 * IDLE });
    await server.registry.connect(params("idle", IDLE));
  });

  afterEach(async () => {
    await server.registry.disconnectAll();
  });

  const open = () => server.registry.connectionCount() === 1;

  async function expectExpiresAfterInterval() {
    await vi.advanceTimersByTimeAsync(IDLE - 1);
    expect(open()).toBe(true);
    await vi.advanceTimersByTimeAsync(1);
    expect(open()).toBe(false);
  }

  function rpc(interactive: boolean) {
    return server.handle({
      id: "r",
      op: "rpc",
      params: { name: "idle", method: "tools/call", interactive },
    });
  }

  function respond(elicitationId: string) {
    return server.handle({
      id: "e",
      op: "elicitation/respond",
      params: { elicitationId, action: "accept", content: {} },
    });
  }

  it("stays open while calls run or wait in the queue", async () => {
    const calls = [deferred<unknown>(), deferred<unknown>()];
    const started: number[] = [];
    runMethodMock.impl = () => {
      started.push(started.length);
      return calls[started.length - 1]!.promise;
    };
    const first = rpc(true);
    const second = rpc(true);
    await vi.advanceTimersByTimeAsync(3 * IDLE);
    expect(started).toEqual([0]);
    expect(open()).toBe(true);

    calls[0]!.resolve({ kind: "result", result: {} });
    await first;
    await vi.advanceTimersByTimeAsync(3 * IDLE);
    expect(started).toEqual([0, 1]);
    expect(open()).toBe(true);

    calls[1]!.resolve({ kind: "result", result: {} });
    await second;
    await expectExpiresAfterInterval();
    expect(await rpc(true)).toMatchObject({
      ok: false,
      error: { code: "connection_expired" },
    });
  });

  it("stays open for a call that a replacing connect overtook", async () => {
    vi.mocked(InspectorClient.prototype.getStatus).mockReturnValue(
      "disconnected",
    );
    const call = deferred<unknown>();
    runMethodMock.impl = () => call.promise;
    // Queued on the name first, so the call below revives onto its client.
    const replacing = server.registry.connect(params("idle", IDLE));
    const running = rpc(true);
    vi.mocked(InspectorClient.prototype.getStatus).mockReturnValue("connected");
    await replacing;
    await vi.advanceTimersByTimeAsync(3 * IDLE);
    expect(open()).toBe(true);
    call.resolve({ kind: "result", result: {} });
    expect(await running).toMatchObject({ ok: true });
    await expectExpiresAfterInterval();
  });

  it("starts its interval after a call that failed", async () => {
    runMethodMock.impl = () => Promise.reject(new Error("boom"));
    expect(await rpc(true)).toMatchObject({ ok: false });
    await expectExpiresAfterInterval();
  });

  /** Make the running call elicit, and return what its caller is answered. */
  async function park(): Promise<string> {
    const answered = deferred<void>();
    runMethodMock.impl = async (client) => {
      const message = partialMock<ElicitationCreateMessage>({
        id: "elicit-1",
        origin: "server-request",
        request: {
          method: "elicitation/create",
          params: {
            message: "Pick",
            requestedSchema: { type: "object", properties: {} },
          },
        },
        respond: async () => answered.resolve(),
        cancel: () => answered.resolve(),
      });
      (client as InspectorClient).dispatchTypedEvent(
        "newPendingElicitation",
        message,
      );
      await answered.promise;
      return { kind: "result", result: {} };
    };
    const response: DaemonResponse = await rpc(false);
    const result = (response as { result: RpcResult }).result;
    if (result.kind !== "elicitation-pending") throw new Error("not parked");
    return result.elicitation.elicitationId;
  }

  it("stays open while an elicitation awaits its answer", async () => {
    const id = await park();
    await vi.advanceTimersByTimeAsync(3 * IDLE);
    expect(open()).toBe(true);
    expect(await respond(id)).toMatchObject({ ok: true });
    await expectExpiresAfterInterval();
  });

  it("starts its interval when an unanswered elicitation is given up on", async () => {
    await park();
    await vi.advanceTimersByTimeAsync(5 * IDLE);
    expect(open()).toBe(true);
    await expectExpiresAfterInterval();
  });

  it("stays open while a stream is open on it", async () => {
    const stopProducer = vi.fn();
    runMethodMock.impl = async () => ({
      kind: "stream",
      label: "logging/tail",
      start: () => stopProducer,
    });
    const outcome = await server.handleOutcome({
      id: "s",
      op: "stream",
      params: { name: "idle", method: "logging/tail" },
    });
    const stop = outcome.startStream!(vi.fn(), vi.fn());
    await vi.advanceTimersByTimeAsync(3 * IDLE);
    expect(open()).toBe(true);
    stop();
    expect(stopProducer).toHaveBeenCalledOnce();
    await expectExpiresAfterInterval();
  });

  it("is let go by a stream that fails to start", async () => {
    runMethodMock.impl = async () => ({
      kind: "stream",
      label: "events/stream",
      start: () => {
        throw new Error("boom");
      },
    });
    const outcome = await server.handleOutcome({
      id: "s",
      op: "stream",
      params: { name: "idle", method: "events/stream" },
    });
    expect(() => outcome.startStream!(vi.fn(), vi.fn())).toThrow("boom");
    await expectExpiresAfterInterval();
  });

  it("is let go by a stream that never opens", async () => {
    runMethodMock.impl = () => Promise.reject(new Error("boom"));
    const response = await server.handle({
      id: "s",
      op: "stream",
      params: { name: "idle", method: "logging/tail" },
    });
    expect(response.ok).toBe(false);
    await expectExpiresAfterInterval();
  });

  it("reports its idle timeout in connections/show", async () => {
    expect(
      await server.handle({
        id: "c",
        op: "connections/show",
        params: { name: "idle" },
      }),
    ).toMatchObject({ ok: true, result: { idleTimeoutMs: IDLE } });
  });
});
