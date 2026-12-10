import { describe, it, expect, afterEach, vi } from "vitest";
import * as fs from "node:fs";

// Wrap renameSync in a pass-through vi.fn so the lock-reclaim race test can
// inject a concurrent contender in the read→rename window (ESM namespaces
// cannot be spied on directly).
vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs")>();
  return { ...actual, renameSync: vi.fn(actual.renameSync) };
});
import * as net from "node:net";
import * as os from "node:os";
import * as path from "node:path";
import { getTestMcpServerCommand } from "@modelcontextprotocol/inspector-test-server";
import { DaemonServer } from "../src/daemon/server.js";
import { callDaemon, daemonTokenDir } from "../src/daemon/client.js";
import {
  assertDaemonVersion,
  ensureDaemon,
  readLogTail,
  resolveDaemonScriptPath,
  waitForDaemonExit,
} from "../src/daemon/ensure.js";
import { spawn, spawnSync } from "node:child_process";
import { ConnectionRegistry } from "../src/daemon/connections.js";
import { CliExitCodeError } from "@inspector/core/cli/error-handler.js";
import {
  DAEMON_COMMAND_MS,
  DAEMON_TEST_MS,
  runMcp,
} from "./helpers/mcp-runner.js";
import {
  createSampleTestConfig,
  deleteConfigFile,
} from "../../cli/__tests__/helpers/fixtures.js";
import {
  expectCliSuccess,
  expectCliFailure,
} from "../../cli/__tests__/helpers/assertions.js";
import { isWindows } from "./helpers/platform.js";
import {
  daemonEndpoint,
  daemonMayBeLive,
  releaseEndpoint,
  removeDaemonDir,
  stopDaemonIn,
} from "./helpers/daemon-endpoint.js";
import { readDaemonTokenFile } from "../src/daemon/auth.js";
import {
  FAKE_DAEMON_TOKEN,
  onRequest,
  publishFakeDaemonToken,
} from "./helpers/fake-daemon.js";

// Every client call passes `dir` alongside `socketPath`: on Windows the
// endpoint is a named pipe, from which the client cannot derive the token's
// directory (see `daemonTokenDir` and helpers/daemon-endpoint.ts).
// Most cases here spawn a real daemon or stdio test server, and several drive
// the daemon through `runMcp` with a `DAEMON_COMMAND_MS` deadline, which the
// test budget has to sit strictly above (#2292).
describe("daemon coverage", { timeout: DAEMON_TEST_MS }, () => {
  let server: DaemonServer | undefined;
  let dir: string | undefined;
  let configPath: string | undefined;

  afterEach(async () => {
    if (server) {
      await server.stop("stop");
      server = undefined;
    }
    if (dir) {
      // Some cases spawn a real daemon process into `dir`.
      await stopDaemonIn(dir);
      await removeDaemonDir(dir);
      dir = undefined;
    }
    if (configPath) {
      deleteConfigFile(configPath);
      configPath = undefined;
    }
  });

  function freshDir(): string {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "mcp-cov-"));
    return dir;
  }

  it("handle() covers invalid connect / connections/use / unknown op", async () => {
    server = new DaemonServer({ dir: freshDir(), idleMs: 0 });
    const badConnect = await server.handle({
      id: "1",
      op: "connect",
      params: { name: "" } as never,
    });
    expect(badConnect.ok).toBe(false);
    if (!badConnect.ok) expect(badConnect.error.code).toBe("invalid_params");

    const badUse = await server.handle({
      id: "2",
      op: "connections/use",
      params: {},
    });
    expect(badUse.ok).toBe(false);

    // connections/show with no `params` at all exercises the `request.params ??
    // {}` fallback; with no active connection it still fails, same shape as
    // connections/use above.
    const badShow = await server.handle({ id: "2b", op: "connections/show" });
    expect(badShow.ok).toBe(false);

    const unknown = await server.handle({
      id: "3",
      op: "nope" as never,
    });
    expect(unknown.ok).toBe(false);
    if (!unknown.ok) expect(unknown.error.code).toBe("unknown_op");

    // CliExitCodeError without an envelope → default code "cli_error".
    const bare = new CliExitCodeError(1, "bare");
    vi.spyOn(server.registry, "list").mockImplementationOnce(() => {
      throw bare;
    });
    const listed = await server.handle({ id: "4", op: "connections/list" });
    expect(listed.ok).toBe(false);
    if (!listed.ok) expect(listed.error.code).toBe("cli_error");

    vi.spyOn(server.registry, "list").mockImplementationOnce(() => {
      throw new Error("boom");
    });
    const boom = await server.handle({ id: "5", op: "connections/list" });
    expect(boom.ok).toBe(false);
    // Non-CliExitCodeError failures go through classifyError (code "error").
    if (!boom.ok) expect(boom.error.code).toBe("error");

    vi.spyOn(server.registry, "list").mockImplementationOnce(() => {
      throw "string-throw";
    });
    const strErr = await server.handle({ id: "6", op: "connections/list" });
    expect(strErr.ok).toBe(false);

    const disc = await server.handle({
      id: "7",
      op: "disconnect",
      params: undefined,
    });
    expect(disc.ok).toBe(false);

    // Defaults constructor + stop without onShutdown + re-entrant stop.
    const plain = new DaemonServer({ dir: freshDir(), idleMs: 0 });
    await plain.start();
    await plain.stop("stop");
    await plain.stop("stop");

    // Constructor default dir/idle/onShutdown branches (isolated storage dir).
    const prev = process.env.MCP_INSPECTOR_DAEMON_DIR;
    process.env.MCP_INSPECTOR_DAEMON_DIR = freshDir();
    try {
      const defs = new DaemonServer();
      expect(defs.socketPath).toBe(
        daemonEndpoint(process.env.MCP_INSPECTOR_DAEMON_DIR!),
      );
    } finally {
      if (prev === undefined) delete process.env.MCP_INSPECTOR_DAEMON_DIR;
      else process.env.MCP_INSPECTOR_DAEMON_DIR = prev;
    }
  });

  it("rejects a second daemon while a live one holds the lock", async () => {
    const d = freshDir();
    server = new DaemonServer({ dir: d, idleMs: 0 });
    await server.start();
    const other = new DaemonServer({ dir: d, idleMs: 0 });
    await expect(other.start()).rejects.toThrow(/held by running pid/);
  });

  it("reclaims a lock left by a dead pid", async () => {
    const d = freshDir();
    // No live process can have this pid-space value in practice; write a
    // plausible-but-dead pid by spawning nothing and using an exited child.
    fs.writeFileSync(path.join(d, "mcpdod.lock"), "999999999\n");
    server = new DaemonServer({ dir: d, idleMs: 0 });
    await server.start();
    expect(fs.readFileSync(path.join(d, "mcpdod.lock"), "utf8").trim()).toBe(
      String(process.pid),
    );
  });

  it("does not delete a lock it no longer owns on stop", async () => {
    const d = freshDir();
    server = new DaemonServer({ dir: d, idleMs: 0 });
    await server.start();
    const lockPath = path.join(d, "mcpdod.lock");
    // Simulate a successor's lock at the same path (reclaim race / manual
    // operator cleanup): release must be ownership-checked.
    fs.writeFileSync(lockPath, "424242\n");
    await server.stop("stop");
    server = undefined;
    expect(fs.readFileSync(lockPath, "utf8").trim()).toBe("424242");
    fs.unlinkSync(lockPath);
  });

  it("restores a live lock created between the dead-pid read and the rename", async () => {
    const d = freshDir();
    const lockPath = path.join(d, "mcpdod.lock");
    fs.writeFileSync(lockPath, "999999999\n"); // dead pid
    const actualFs = await vi.importActual<typeof import("node:fs")>("node:fs");
    vi.mocked(fs.renameSync).mockImplementationOnce(((
      ...args: Parameters<typeof fs.renameSync>
    ) => {
      // Simulate a concurrent starter finishing its own reclaim + O_EXCL
      // create in the window between readLockPid() and renameSync().
      fs.writeFileSync(lockPath, `${process.pid}\n`);
      return actualFs.renameSync(...args);
    }) as typeof fs.renameSync);
    const contender = new DaemonServer({ dir: d, idleMs: 0 });
    await expect(contender.start()).rejects.toThrow(/held by running pid/);
    // The stolen live lock was restored at the canonical path.
    expect(fs.readFileSync(lockPath, "utf8").trim()).toBe(String(process.pid));
    expect(fs.existsSync(`${lockPath}.reclaim.${process.pid}`)).toBe(false);
  });

  it("treats a young pidless lock as held instead of stealing it", async () => {
    const d = freshDir();
    const lockPath = path.join(d, "mcpdod.lock");
    // A concurrent starter between its O_EXCL create and its pid write.
    fs.writeFileSync(lockPath, "");
    const contender = new DaemonServer({ dir: d, idleMs: 0 });
    await expect(contender.start()).rejects.toThrow(/Could not acquire/);
    // The other starter's lock survived untouched.
    expect(fs.readFileSync(lockPath, "utf8")).toBe("");
  });

  it("reclaims a pidless lock older than the write grace period", async () => {
    const d = freshDir();
    const lockPath = path.join(d, "mcpdod.lock");
    // A starter that died between create and pid write, long ago.
    fs.writeFileSync(lockPath, "");
    const past = (Date.now() - 60_000) / 1000;
    fs.utimesSync(lockPath, past, past);
    server = new DaemonServer({ dir: d, idleMs: 0 });
    await server.start();
    expect(fs.readFileSync(lockPath, "utf8").trim()).toBe(String(process.pid));
  });

  it("restores a young pidless lock renamed aside mid-reclaim", async () => {
    const d = freshDir();
    const lockPath = path.join(d, "mcpdod.lock");
    fs.writeFileSync(lockPath, "999999999\n"); // dead pid triggers the reclaim
    const actualFs = await vi.importActual<typeof import("node:fs")>("node:fs");
    vi.mocked(fs.renameSync).mockImplementationOnce(((
      ...args: Parameters<typeof fs.renameSync>
    ) => {
      actualFs.renameSync(...args);
      // Simulate the renamed-aside file really belonging to a concurrent
      // starter that created it but has not written its pid yet: empty,
      // freshly touched.
      actualFs.truncateSync(args[1] as string);
    }) as typeof fs.renameSync);
    const contender = new DaemonServer({ dir: d, idleMs: 0 });
    await expect(contender.start()).rejects.toThrow(/Could not acquire/);
    // The lock was restored at the canonical path, not stolen.
    expect(fs.existsSync(lockPath)).toBe(true);
    expect(fs.existsSync(`${lockPath}.reclaim.${process.pid}`)).toBe(false);
  });

  it("stop() force-destroys sockets whose shutdown flush never drains", async () => {
    const d = freshDir();
    server = new DaemonServer({ dir: d, idleMs: 0, flushTimeoutMs: 100 });
    await server.start();
    const client = net.connect(server.socketPath);
    await new Promise<void>((resolve) => client.on("connect", () => resolve()));
    client.pause();
    const ipcSockets = (server as unknown as { ipcSockets: Set<net.Socket> })
      .ipcSockets;
    await vi.waitFor(() => expect(ipcSockets.size).toBe(1));
    // Backpressure: buffer a payload the paused client never reads, so
    // destroySoon()'s drain never completes and server.close() would wait
    // forever without the bounded force-destroy.
    const [serverSocket] = ipcSockets;
    serverSocket!.write("x".repeat(4 * 1024 * 1024));
    const stopped = await Promise.race([
      server.stop("stop").then(() => true),
      new Promise<boolean>((r) => setTimeout(() => r(false), 5000)),
    ]);
    expect(stopped).toBe(true);
    server = undefined;
    client.destroy();
  });

  // POSIX-only: a stale endpoint is a leftover socket FILE; a named pipe
  // vanishes with its server, so Windows never has one to remove.
  it.skipIf(isWindows)("removes a stale socket before binding", async () => {
    const d = freshDir();
    const sock = daemonEndpoint(d);
    fs.writeFileSync(sock, "");
    server = new DaemonServer({ dir: d, idleMs: 0 });
    await server.start();
    expect(fs.existsSync(sock)).toBe(true);
  });

  it("daemon/stop responds then shuts down", async () => {
    const d = freshDir();
    server = new DaemonServer({ dir: d, idleMs: 0 });
    await server.start();
    const result = await callDaemon<{ stopping: boolean }>(
      "daemon/stop",
      {},
      { socketPath: server.socketPath, dir: server.dir },
    );
    expect(result.stopping).toBe(true);
    // stop() is idempotent: this awaits the shutdown daemon/stop began.
    await server.stop("stop");
    server = undefined;
  });

  it("accepts malformed NDJSON lines without crashing", async () => {
    const d = freshDir();
    server = new DaemonServer({ dir: d, idleMs: 0 });
    await server.start();
    await new Promise<void>((resolve, reject) => {
      const socket = net.createConnection(server!.socketPath);
      let data = "";
      socket.on("data", (chunk) => {
        data += String(chunk);
        if (data.includes("invalid_request")) {
          socket.on("error", () => {});
          socket.end();
          resolve();
        }
      });
      socket.on("error", reject);
      socket.write("not-json\n");
    });
  });

  it("resolves the mcpdod.token directory without deriving it from pipe paths", () => {
    // Explicit dir always wins.
    expect(daemonTokenDir({ dir: "/x", socketPath: "/y/mcpdod.sock" })).toBe(
      "/x",
    );
    // A Unix socket path implies its directory.
    expect(daemonTokenDir({ socketPath: "/y/mcpdod.sock" })).toBe("/y");
    // A Windows named pipe has no meaningful dirname: fall back to the
    // configured daemon directory, where the token is actually published.
    const prev = process.env.MCP_INSPECTOR_DAEMON_DIR;
    process.env.MCP_INSPECTOR_DAEMON_DIR = "/daemon/dir";
    try {
      expect(daemonTokenDir({ socketPath: "\\\\.\\pipe\\mcp-conn-abc" })).toBe(
        path.resolve("/daemon/dir"),
      );
      expect(daemonTokenDir({})).toBe(path.resolve("/daemon/dir"));
    } finally {
      if (prev === undefined) delete process.env.MCP_INSPECTOR_DAEMON_DIR;
      else process.env.MCP_INSPECTOR_DAEMON_DIR = prev;
    }
  });

  it("callDaemon rejects immediately on a pre-aborted signal instead of hanging", async () => {
    const d = freshDir();
    server = new DaemonServer({ dir: d, idleMs: 0 });
    await server.start();
    const ac = new AbortController();
    ac.abort();
    // timeoutMs 0 = no timer: without the pre-aborted check (AbortSignal
    // does not replay) this request would hang forever.
    await expect(
      callDaemon(
        "ping",
        {},
        {
          socketPath: server.socketPath,
          dir: server.dir,
          timeoutMs: 0,
          signal: ac.signal,
        },
      ),
    ).rejects.toThrow(/cancelled/);
  });

  it("callDaemon maps error responses and unreachable sockets", async () => {
    await expect(
      callDaemon(
        "ping",
        {},
        { socketPath: daemonEndpoint(freshDir()), dir: dir! },
      ),
    ).rejects.toThrow(CliExitCodeError);

    const d = freshDir();
    server = new DaemonServer({ dir: d, idleMs: 0 });
    await server.start();
    await expect(
      callDaemon(
        "connections/use",
        {},
        { socketPath: server.socketPath, dir: server.dir },
      ),
    ).rejects.toThrow(/requires a connection name/);
  });

  it("callDaemon reassembles a multi-byte UTF-8 character split across chunks", async () => {
    const d = freshDir();
    const sock = daemonEndpoint(d);
    const value = "héllo 👋 wörld";
    const splitter = net.createServer((socket) => {
      socket.on("error", () => {});
      onRequest(socket, (buf) => {
        const req = JSON.parse(String(buf).trim()) as { id: string };
        const payload = Buffer.from(
          JSON.stringify({ id: req.id, ok: true, result: { value } }) + "\n",
          "utf8",
        );
        // Split mid-emoji (0xf0 opens the 4-byte sequence) so the two TCP
        // chunks each carry half of one UTF-8 character.
        const mid = payload.indexOf(0xf0) + 2;
        socket.write(payload.subarray(0, mid));
        setTimeout(() => socket.write(payload.subarray(mid)), 20);
      });
    });
    await new Promise<void>((resolve) => splitter.listen(sock, resolve));
    publishFakeDaemonToken(d);
    try {
      const result = await callDaemon<{ value: string }>(
        "ping",
        {},
        { socketPath: sock, dir: d, timeoutMs: 2000 },
      );
      expect(result.value).toBe(value);
    } finally {
      splitter.close();
      releaseEndpoint(sock);
    }
  });

  it("callDaemon with an already-aborted signal rejects without dialing", async () => {
    const d = freshDir();
    const ac = new AbortController();
    ac.abort();
    // A nonexistent socket path proves no connect is attempted: dialing it
    // would fail with daemon_unreachable, not cancelled.
    await expect(
      callDaemon(
        "ping",
        {},
        {
          socketPath: daemonEndpoint(d),
          dir: d,
          signal: ac.signal,
          timeoutMs: 2000,
        },
      ),
    ).rejects.toMatchObject({ envelope: { code: "cancelled" } });
  });

  it("callDaemon rejects malformed response JSON", async () => {
    const d = freshDir();
    const sock = daemonEndpoint(d);
    const bad = net.createServer((socket) => {
      socket.on("error", () => {});
      // Past the handshake, so the malformed line is the RESPONSE.
      onRequest(socket, () => socket.write("not-json\n"));
    });
    await new Promise<void>((resolve) => bad.listen(sock, resolve));
    publishFakeDaemonToken(d);
    try {
      await expect(
        callDaemon("ping", {}, { socketPath: sock, dir: d, timeoutMs: 2000 }),
      ).rejects.toThrow(SyntaxError);
    } finally {
      bad.close();
      releaseEndpoint(sock);
    }
  });

  it("callDaemon ignores mismatched response ids then accepts a match", async () => {
    const d = freshDir();
    const sock = daemonEndpoint(d);
    const echo = net.createServer((socket) => {
      socket.on("error", () => {});
      onRequest(socket, (buf) => {
        const req = JSON.parse(String(buf).trim()) as { id: string };
        socket.write(
          JSON.stringify({ id: "other", ok: true, result: {} }) + "\n",
        );
        socket.write(
          JSON.stringify({ id: req.id, ok: true, result: { ok: true } }) + "\n",
        );
      });
    });
    await new Promise<void>((resolve) => echo.listen(sock, resolve));
    publishFakeDaemonToken(d);
    try {
      const result = await callDaemon<{ ok: boolean }>(
        "ping",
        {},
        { socketPath: sock, dir: d, timeoutMs: 2000 },
      );
      expect(result.ok).toBe(true);
    } finally {
      echo.close();
      releaseEndpoint(sock);
    }
  });

  it("callDaemon skips blank lines and defaults missing exitCode", async () => {
    const d = freshDir();
    const sock = daemonEndpoint(d);
    const echo = net.createServer((socket) => {
      socket.on("error", () => {});
      onRequest(socket, (buf) => {
        const req = JSON.parse(String(buf).trim()) as { id: string };
        socket.write("\n");
        socket.write(
          JSON.stringify({
            id: req.id,
            ok: false,
            error: { code: "usage", message: "no exit" },
          }) + "\n",
        );
      });
    });
    await new Promise<void>((resolve) => echo.listen(sock, resolve));
    publishFakeDaemonToken(d);
    try {
      await expect(
        callDaemon("ping", {}, { socketPath: sock, dir: d, timeoutMs: 2000 }),
      ).rejects.toMatchObject({ exitCode: 1 });
    } finally {
      echo.close();
      releaseEndpoint(sock);
    }
  });

  it("stop() without start and with missing lock files is safe", async () => {
    const d = freshDir();
    const orphan = new DaemonServer({ dir: d, idleMs: 0 });
    await orphan.stop("stop");

    server = new DaemonServer({ dir: d, idleMs: 0 });
    await server.start();
    releaseEndpoint(server.socketPath);
    fs.unlinkSync(path.join(d, "mcpdod.lock"));
    await server.stop("stop");
    server = undefined;
  });

  it("repeated stop() returns the same in-flight cleanup promise", async () => {
    // A second SIGINT used to see `stopping` and resolve immediately,
    // letting its caller process.exit() mid-teardown and strand the
    // socket/token/lock. Both calls must await the same cleanup.
    server = new DaemonServer({ dir: freshDir(), idleMs: 0 });
    await server.start();
    const first = server.stop("signal");
    const second = server.stop("signal");
    expect(second).toBe(first);
    await first;
    expect(fs.existsSync(server.socketPath)).toBe(false);
    expect(daemonMayBeLive(server.dir)).toBe(false);
    server = undefined;
  });

  // #3190: the idle timer and the `daemon/stop` microtask cannot await
  // stop(), so a failed teardown is written to the daemon's stderr (its log)
  // instead of becoming an unhandled rejection. Not assigned to `server`:
  // stop() memoizes the rejected promise, which afterEach would re-await.
  it.each([
    ["the idle timer", "idle"],
    ["a daemon/stop request", "daemon/stop"],
  ] as const)(
    "reports a failed stop() started by %s on stderr",
    async (_label, trigger) => {
      const failing = new DaemonServer({ dir: freshDir(), idleMs: 5 });
      vi.spyOn(failing.registry, "disconnectAll").mockRejectedValue(
        new Error("teardown boom"),
      );
      const stderr = vi
        .spyOn(process.stderr, "write")
        .mockImplementation(() => true);
      const unhandled: unknown[] = [];
      const onUnhandled = (reason: unknown) => {
        unhandled.push(reason);
      };
      process.on("unhandledRejection", onUnhandled);
      try {
        if (trigger === "idle") {
          failing.registry.armIdleTimerIfEmpty();
        } else {
          await failing.handle({ id: "1", op: "daemon/stop", params: {} });
        }
        await vi.waitFor(() =>
          expect(stderr).toHaveBeenCalledWith(
            "mcpdo daemon: shutdown failed: teardown boom\n",
          ),
        );
        // Node reports an unhandled rejection at the end of the turn.
        await new Promise((resolve) => setTimeout(resolve, 0));
        expect(unhandled).toEqual([]);
      } finally {
        process.off("unhandledRejection", onUnhandled);
        stderr.mockRestore();
      }
    },
  );

  it("rejects new ops while stopping but keeps status ops answerable", async () => {
    server = new DaemonServer({ dir: freshDir(), idleMs: 0 });
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    vi.spyOn(server.registry, "disconnectAll").mockImplementation(() => gate);
    const stopP = server.stop("stop");

    const rejected = await server.handle({ id: "q1", op: "connections/list" });
    expect(rejected.ok).toBe(false);
    if (!rejected.ok) expect(rejected.error.code).toBe("daemon_stopping");

    const status = await server.handle({ id: "q2", op: "daemon/status" });
    expect(status.ok).toBe(true);
    const pong = await server.handle({ id: "q3", op: "ping" });
    expect(pong.ok).toBe(true);

    release();
    await stopP;
    server = undefined;
  });

  it("stop() quiesces in-flight ops before disconnecting connections", async () => {
    // A connect racing shutdown used to register its client *after*
    // disconnectAll's snapshot, leaking a live child process. Shutdown now
    // waits for in-flight ops so the late registration is included.
    server = new DaemonServer({ dir: freshDir(), idleMs: 0 });
    const order: string[] = [];
    let releaseConnect!: () => void;
    const gate = new Promise<void>((resolve) => (releaseConnect = resolve));
    vi.spyOn(server.registry, "connect").mockImplementation(async () => {
      order.push("connect:start");
      await gate;
      order.push("connect:end");
      return { name: "a" } as never;
    });
    vi.spyOn(server.registry, "disconnectAll").mockImplementation(async () => {
      order.push("disconnectAll");
    });

    const opP = server.handle({
      id: "c1",
      op: "connect",
      params: {
        name: "a",
        serverConfig: { type: "stdio", command: "x" },
        serverIdentity: "x",
      } as never,
    });
    await vi.waitFor(() => expect(order).toContain("connect:start"));
    const stopP = server.stop("stop");
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(order).toEqual(["connect:start"]); // stop is waiting, not tearing down

    releaseConnect();
    await opP;
    await stopP;
    expect(order).toEqual(["connect:start", "connect:end", "disconnectAll"]);
    server = undefined;
  });

  it("callDaemon times out a hung server", async () => {
    const d = freshDir();
    const sock = daemonEndpoint(d);
    const hung = net.createServer((socket) => {
      socket.on("error", () => {});
    });
    await new Promise<void>((resolve) => hung.listen(sock, resolve));
    publishFakeDaemonToken(d);
    try {
      await expect(
        callDaemon("ping", {}, { socketPath: sock, dir: d, timeoutMs: 100 }),
      ).rejects.toThrow(/timed out/);
    } finally {
      hung.close();
      releaseEndpoint(sock);
    }
  });

  it("callDaemon with timeoutMs 0 arms no local deadline; daemon close still fails it", async () => {
    // rpc/connect callers pass 0 because the daemon enforces the configured
    // MCP timeouts; a fixed 60s local timer falsely failed long tool calls.
    const d = freshDir();
    const sock = daemonEndpoint(d);
    const sockets: net.Socket[] = [];
    const silent = net.createServer((socket) => {
      sockets.push(socket);
      socket.on("error", () => {});
    });
    await new Promise<void>((resolve) => silent.listen(sock, resolve));
    publishFakeDaemonToken(d);
    try {
      const pending = callDaemon(
        "ping",
        {},
        { socketPath: sock, dir: d, timeoutMs: 0 },
      );
      let settled = false;
      // void: observer only; the promise itself is asserted on below.
      void pending.catch(() => (settled = true)).then(() => (settled = true));
      // Longer than the "times out a hung server" test's deadline: nothing
      // fires locally.
      await new Promise((resolve) => setTimeout(resolve, 200));
      expect(settled).toBe(false);
      for (const socket of sockets) socket.destroy();
      await expect(pending).rejects.toThrow(/closed the connection/);
    } finally {
      silent.close();
      releaseEndpoint(sock);
    }
  });

  it("connections/use and reconnect replace an existing connection", async () => {
    const { command, args } = getTestMcpServerCommand();
    const registry = new ConnectionRegistry(0);
    await registry.connect({
      name: "s",
      serverConfig: { type: "stdio", command, args },
      serverIdentity: "s",
    });
    await registry.connect({
      name: "s",
      serverConfig: { type: "stdio", command, args },
      serverIdentity: "s-again",
    });
    expect(registry.use("s").serverIdentity).toBe("s-again");
    expect(() => registry.resolve("missing", false)).toThrow(/isn't connected/);
    await registry.disconnectAll();
  });

  it("idle handler fires after last disconnect when idleMs > 0", async () => {
    const registry = new ConnectionRegistry(20);
    let idle = false;
    registry.setIdleHandler(() => {
      idle = true;
    });
    const { command, args } = getTestMcpServerCommand();
    await registry.connect({
      name: "s",
      serverConfig: { type: "stdio", command, args },
      serverIdentity: "s",
    });
    await registry.disconnect("s", false);
    await vi.waitFor(() => expect(idle).toBe(true));
    expect(registry.idleRemainingMs()).toBeNull();
  });

  it("covers touch/auth/oauth-setup/disconnect-swallow/reconnect-before-idle", async () => {
    const { command, args } = getTestMcpServerCommand();
    const registry = new ConnectionRegistry(0);
    registry.touch("missing");

    await registry.connect({
      name: "s",
      serverConfig: { type: "stdio", command, args },
      serverIdentity: "s",
    });
    const connection = registry.resolve("s", false);
    vi.spyOn(connection.client, "disconnect").mockRejectedValueOnce(
      new Error("teardown boom"),
    );
    await expect(registry.disconnect("s", false)).resolves.toEqual({
      name: "s",
    });
    expect(registry.getMruName()).toBeNull();

    const { AuthRecoveryRequiredError } =
      await import("@inspector/core/auth/challenge.js");
    const { InspectorClient } = await import("@inspector/core/mcp/index.js");
    vi.spyOn(InspectorClient.prototype, "connect").mockRejectedValueOnce(
      new AuthRecoveryRequiredError(new URL("https://as.example/authorize"), {
        reason: "unauthorized",
      }),
    );
    await expect(
      registry.connect({
        name: "auth",
        serverConfig: { type: "stdio", command, args },
        serverIdentity: "auth",
      }),
    ).rejects.toMatchObject({ exitCode: 3 });

    // SDK token-exchange failure (empty redirectUrl / stale store) must surface
    // as auth_required so the front-end can re-prompt — not a hard ErrorEnvelope.
    vi.spyOn(InspectorClient.prototype, "connect").mockRejectedValueOnce(
      new Error(
        "Either provider.prepareTokenRequest() or authorizationCode is required",
      ),
    );
    await expect(
      registry.connect({
        name: "reauth",
        serverConfig: {
          type: "streamable-http",
          url: "https://example.com/mcp",
        },
        serverIdentity: "reauth",
      }),
    ).rejects.toMatchObject({
      exitCode: 3,
      envelope: { code: "auth_required" },
    });

    await expect(
      registry.connect({
        name: "http",
        serverConfig: {
          type: "streamable-http",
          url: "http://127.0.0.1:1/mcp",
        },
        serverIdentity: "http",
      }),
    ).rejects.toThrow();

    const idleReg = new ConnectionRegistry(80);
    const onIdle = vi.fn();
    idleReg.setIdleHandler(onIdle);
    await idleReg.connect({
      name: "a",
      serverConfig: { type: "stdio", command, args },
      serverIdentity: "a",
    });
    await idleReg.disconnect("a", false);
    await idleReg.connect({
      name: "b",
      serverConfig: { type: "stdio", command, args },
      serverIdentity: "b",
    });
    // A non-event: outlast the 80ms idle window, then assert it never fired.
    await new Promise((r) => setTimeout(r, 100));
    expect(onIdle).not.toHaveBeenCalled();
    await idleReg.disconnectAll();
  });

  it("ensureDaemon reuses a running daemon and resolveDaemonScriptPath finds build", async () => {
    const d = freshDir();
    server = new DaemonServer({ dir: d, idleMs: 0 });
    await server.start();
    const ensured = await ensureDaemon({
      dir: d,
      daemonScript: resolveDaemonScriptPath(),
    });
    expect(ensured.spawned).toBe(false);
    expect(ensured.socketPath).toBe(server.socketPath);
  });

  it("ensureDaemon auto-spawns when no daemon is present", async () => {
    const d = freshDir();
    const ensured = await ensureDaemon({
      dir: d,
      daemonScript: resolveDaemonScriptPath(),
    });
    expect(ensured.spawned).toBe(true);
    await callDaemon(
      "daemon/stop",
      {},
      { socketPath: ensured.socketPath, dir: d },
    );
    // afterEach's stopDaemonIn waits for the spawned process to exit.
  });

  it("ping and daemon/status report stopping during shutdown", async () => {
    const d = freshDir();
    const srv = new DaemonServer({ dir: d, idleMs: 0 });
    await srv.start();
    // start() generated and published a token; stop() removes the file.
    const token = readDaemonTokenFile(d);
    const before = await srv.handle({ id: "p1", op: "ping", token });
    expect(before).toMatchObject({ ok: true, result: { stopping: false } });
    await srv.stop("stop");
    // Ping never fails — a stopping (or just-stopped in-process) daemon
    // still answers, flagged so ensureDaemon knows to wait it out.
    const after = await srv.handle({ id: "p2", op: "ping", token });
    expect(after).toMatchObject({
      ok: true,
      result: { pong: true, stopping: true },
    });
    const status = await srv.handle({
      id: "s1",
      op: "daemon/status",
      token,
    });
    expect(status).toMatchObject({ ok: true, result: { stopping: true } });
  });

  it("waitForDaemonExit resolves for a dead pid and times out on a live one", async () => {
    const dead = spawnSync(process.execPath, ["-e", ""]);
    expect(dead.pid).toBeGreaterThan(0);
    await waitForDaemonExit(dead.pid, "/nonexistent.sock", 2000, 10);
    await expect(
      waitForDaemonExit(process.pid, "/nonexistent.sock", 150, 25),
    ).rejects.toMatchObject({ envelope: { code: "daemon_stopping" } });
  });

  it("waitForDaemonExit falls back to socket reachability without a pid", async () => {
    const d = freshDir();
    await waitForDaemonExit(undefined, daemonEndpoint(d), 500, 10);
  });

  it("ensureDaemon waits out a stopping daemon and spawns a fresh one", async () => {
    const d = freshDir();
    const sock = daemonEndpoint(d);
    // The "old daemon": a process that takes a moment to exit, and a socket
    // that answers ping with stopping:true (as the real dispatch does).
    const oldDaemon = spawn(
      process.execPath,
      ["-e", "setTimeout(()=>{},800)"],
      {
        stdio: "ignore",
      },
    );
    const stoppingSocket = net.createServer((socket) => {
      socket.on("error", () => {});
      onRequest(socket, (buf) => {
        const req = JSON.parse(String(buf).trim()) as { id: string };
        socket.write(
          JSON.stringify({
            id: req.id,
            ok: true,
            result: { pong: true, pid: oldDaemon.pid, stopping: true },
          }) + "\n",
        );
      });
    });
    await new Promise<void>((r) => stoppingSocket.listen(sock, r));
    publishFakeDaemonToken(d);
    // Mid-shutdown the socket goes away before the process does — the gap
    // where spawning too early would die on the still-held lock.
    setTimeout(() => {
      stoppingSocket.close();
      releaseEndpoint(sock);
    }, 200);
    try {
      const ensured = await ensureDaemon({
        dir: d,
        daemonScript: resolveDaemonScriptPath(),
      });
      expect(ensured.spawned).toBe(true);
      await callDaemon(
        "daemon/stop",
        {},
        { socketPath: ensured.socketPath, dir: d },
      );
      // afterEach's stopDaemonIn waits for the spawned process to exit.
    } finally {
      oldDaemon.kill();
    }
  });

  describe("daemon from another release (#2870)", () => {
    it("assertDaemonVersion accepts a match and refuses anything else", () => {
      expect(() => assertDaemonVersion("2.14.0", "2.14.0")).not.toThrow();
      // An install that cannot read its own version has nothing to compare.
      expect(() => assertDaemonVersion("2.13.0", undefined)).not.toThrow();
      expect(() => assertDaemonVersion("2.13.0", "2.14.0")).toThrow(
        expect.objectContaining({
          envelope: expect.objectContaining({
            code: "daemon_version_mismatch",
          }),
          message:
            "The running connection daemon is from mcpdo 2.13.0, but this is mcpdo 2.14.0. Run `mcpdo daemon stop` (its open connections will close), then re-run the command.",
        }),
      );
      // A daemon that reports no version predates the check.
      expect(() => assertDaemonVersion(undefined, "2.14.0")).toThrow(
        "The running connection daemon is from an older mcpdo release, but this is mcpdo 2.14.0.",
      );
    });

    it("the daemon reports its own release in ping", async () => {
      const srv = new DaemonServer({ dir: freshDir(), idleMs: 0 });
      const pong = await srv.handle({ id: "v1", op: "ping" });
      const root = JSON.parse(
        fs.readFileSync(
          new URL("../../../package.json", import.meta.url),
          "utf8",
        ),
      ) as { version: string };
      expect(pong).toMatchObject({
        ok: true,
        result: { pong: true, version: root.version },
      });
    });

    /** A socket that answers every ping with `result` and nothing else. */
    async function fakeDaemon(sock: string, result: Record<string, unknown>) {
      const server = net.createServer((socket) => {
        socket.on("error", () => {});
        onRequest(socket, (buf) => {
          const req = JSON.parse(String(buf).trim()) as { id: string };
          socket.write(JSON.stringify({ id: req.id, ok: true, result }) + "\n");
        });
      });
      await new Promise<void>((r) => server.listen(sock, r));
      return server;
    }

    it.each([
      ["another release", { version: "0.0.1" }, "mcpdo 0.0.1"],
      ["no version at all", {}, "an older mcpdo release"],
    ])(
      "ensureDaemon refuses a running daemon reporting %s",
      async (_label, extra, named) => {
        const d = freshDir();
        const sock = daemonEndpoint(d);
        const old = await fakeDaemon(sock, {
          pong: true,
          pid: process.pid,
          stopping: false,
          ...extra,
        });
        try {
          await expect(
            ensureDaemon({ dir: d, token: FAKE_DAEMON_TOKEN }),
          ).rejects.toMatchObject({
            envelope: { code: "daemon_version_mismatch" },
            message: expect.stringContaining(named),
          });
        } finally {
          old.close();
        }
      },
    );

    it("ensureDaemon refuses a daemon from another release that answers its readiness ping", async () => {
      // The daemon that comes up need not be the one this caller spawned: a
      // concurrent first invocation from another release can win the lock.
      // This "daemon" binds the socket and reports another release.
      const d = freshDir();
      const sock = daemonEndpoint(d);
      const script = path.join(d, "other-release-daemon.mjs");
      fs.writeFileSync(
        script,
        [
          'import * as net from "node:net";',
          'import { createHmac } from "node:crypto";',
          // It holds the token ensureDaemon handed its child, so it passes
          // the hello (same MAC as computeDaemonProof) and is then refused
          // on its version alone.
          "const token = process.env.MCP_INSPECTOR_DAEMON_TOKEN;",
          "const server = net.createServer((socket) => {",
          '  socket.on("error", () => {});',
          '  socket.once("data", (helloBuf) => {',
          "    const hello = JSON.parse(String(helloBuf).trim());",
          '    socket.once("data", (buf) => {',
          "      const req = JSON.parse(String(buf).trim());",
          '      socket.write(JSON.stringify({ id: req.id, ok: true, result: { pong: true, pid: process.pid, stopping: false, version: "0.0.1" } }) + "\\n");',
          "    });",
          '    const proof = createHmac("sha256", token).update("mcpdo-daemon-proof-v1\\0").update(hello.params.nonce).digest("hex");',
          '    socket.write(JSON.stringify({ id: hello.id, ok: true, result: { proof } }) + "\\n");',
          "  });",
          "});",
          `server.listen(${JSON.stringify(sock)});`,
          "setTimeout(() => process.exit(0), 3000);",
          "",
        ].join("\n"),
      );
      await expect(
        ensureDaemon({ dir: d, daemonScript: script, readyTimeoutMs: 2500 }),
      ).rejects.toMatchObject({
        envelope: { code: "daemon_version_mismatch" },
        message: expect.stringContaining("mcpdo 0.0.1"),
      });
    });

    it("ensureDaemon reuses a running daemon of the same release", async () => {
      const d = freshDir();
      const sock = daemonEndpoint(d);
      const root = JSON.parse(
        fs.readFileSync(
          new URL("../../../package.json", import.meta.url),
          "utf8",
        ),
      ) as { version: string };
      const same = await fakeDaemon(sock, {
        pong: true,
        pid: process.pid,
        stopping: false,
        version: root.version,
      });
      try {
        await expect(
          ensureDaemon({ dir: d, token: FAKE_DAEMON_TOKEN }),
        ).resolves.toEqual({
          socketPath: sock,
          spawned: false,
        });
      } finally {
        same.close();
      }
    });
  });

  it("start-timeout error quotes the daemon's stderr log", async () => {
    const d = freshDir();
    // A "daemon" that logs a failure and dies without ever binding a socket
    // — the silent-death case the 0600 log exists to explain.
    const script = path.join(d, "dying-daemon.js");
    fs.writeFileSync(
      script,
      'console.error("boom: could not start"); setTimeout(() => {}, 3000);\n',
    );
    await expect(
      ensureDaemon({ dir: d, daemonScript: script, readyTimeoutMs: 700 }),
    ).rejects.toMatchObject({
      envelope: { code: "daemon_start_timeout" },
      message: expect.stringContaining("boom: could not start"),
    });
  });

  it("start-timeout error stays clean when the daemon logged nothing", async () => {
    const d = freshDir();
    const script = path.join(d, "silent-daemon.js");
    fs.writeFileSync(script, "setTimeout(() => {}, 3000);\n");
    await expect(
      ensureDaemon({ dir: d, daemonScript: script, readyTimeoutMs: 700 }),
    ).rejects.toMatchObject({
      envelope: { code: "daemon_start_timeout" },
      message: expect.not.stringContaining("Daemon log"),
    });
  });

  it("readLogTail returns the last lines and empty string when unreadable", () => {
    const d = freshDir();
    const logPath = path.join(d, "mcpdod.log");
    const lines = Array.from({ length: 15 }, (_, i) => `line-${i}`);
    fs.writeFileSync(logPath, lines.join("\n") + "\n");
    const tail = readLogTail(logPath);
    expect(tail.split("\n")).toHaveLength(10);
    expect(tail).toContain("line-14");
    expect(tail).not.toContain("line-4\n");
    expect(readLogTail(path.join(d, "missing.log"))).toBe("");
  });

  it("ensureDaemon fails loudly when a live listener rejects ping (no takeover)", async () => {
    // Regression test for the daemon-takeover hole: a socket that ACCEPTS
    // connections is owned by a live process. ensureDaemon must never unlink
    // it and install a replacement daemon — it must surface the ping failure.
    const d = freshDir();
    const sock = daemonEndpoint(d);
    const occupant = net.createServer((socket) => {
      socket.on("error", () => {});
      socket.end();
    });
    await new Promise<void>((resolve) => occupant.listen(sock, resolve));
    publishFakeDaemonToken(d);
    try {
      await expect(
        ensureDaemon({ dir: d, daemonScript: resolveDaemonScriptPath() }),
      ).rejects.toThrow(/closed the connection during 'ping'/);
      // The occupant's socket must still be in place, untouched.
      expect(fs.existsSync(sock)).toBe(true);
    } finally {
      occupant.close();
    }
  });

  it("ensureDaemon fails loudly on a token mismatch (wrong token is not a stale socket)", async () => {
    const d = freshDir();
    server = new DaemonServer({ dir: d, idleMs: 0, requiredToken: "good" });
    await server.start();
    await expect(
      ensureDaemon({
        dir: d,
        daemonScript: resolveDaemonScriptPath(),
        token: "wrong",
      }),
      // The daemon's proof is keyed by "good", so a client holding "wrong"
      // refuses it before sending its token or the ping.
    ).rejects.toMatchObject({ envelope: { code: "daemon_unverified" } });
    // The live daemon keeps its socket and still serves the right token.
    const pong = await callDaemon(
      "ping",
      {},
      {
        socketPath: server.socketPath,
        dir: d,
        token: "good",
      },
    );
    expect(pong).toBeDefined();
  });

  it("connection-less start arms idle and self-reaps", async () => {
    const d = freshDir();
    let shut = false;
    server = new DaemonServer({
      dir: d,
      idleMs: 40,
      onShutdown: () => {
        shut = true;
      },
    });
    await server.start();
    // ensureDaemon from tools/list with no connections must not leak forever.
    expect(server.registry.idleRemainingMs()).not.toBeNull();
    await vi.waitFor(() => expect(shut).toBe(true));
    server = undefined;
  });

  it("connect failure for a dead stdio command is surfaced and re-arms idle", async () => {
    const registry = new ConnectionRegistry(5_000);
    let idle = false;
    registry.setIdleHandler(() => {
      idle = true;
    });
    await expect(
      registry.connect({
        name: "dead",
        serverConfig: {
          type: "stdio",
          command: path.join(os.tmpdir(), "no-such-mcp-server-binary"),
          args: [],
        },
        serverIdentity: "dead",
      }),
    ).rejects.toThrow();
    expect(registry.idleRemainingMs()).not.toBeNull();
    expect(idle).toBe(false);
  });

  it("re-arms idle when createConnectionClient fails before client.connect", async () => {
    const registry = new ConnectionRegistry(5_000);
    registry.setIdleHandler(() => {});
    const prev = process.env.MCP_OAUTH_CALLBACK_URL;
    process.env.MCP_OAUTH_CALLBACK_URL = "https://example.com/oauth/callback";
    try {
      await expect(
        registry.connect({
          name: "http",
          serverConfig: {
            type: "streamable-http",
            url: "http://127.0.0.1:1/mcp",
          },
          serverIdentity: "http",
        }),
      ).rejects.toThrow(/http scheme|callback URL/i);
      expect(registry.idleRemainingMs()).not.toBeNull();
    } finally {
      if (prev === undefined) delete process.env.MCP_OAUTH_CALLBACK_URL;
      else process.env.MCP_OAUTH_CALLBACK_URL = prev;
    }
  });

  it("callDaemon fails immediately when the peer closes without a response", async () => {
    const d = freshDir();
    const sock = daemonEndpoint(d);
    const peer = net.createServer((socket) => {
      socket.on("error", () => {});
      // Accept then FIN with no NDJSON reply.
      socket.end();
    });
    await new Promise<void>((resolve) => peer.listen(sock, resolve));
    publishFakeDaemonToken(d);
    try {
      await expect(
        callDaemon("ping", {}, { socketPath: sock, dir: d, timeoutMs: 60_000 }),
      ).rejects.toMatchObject({
        envelope: { code: "daemon_unreachable" },
      });
    } finally {
      peer.close();
      releaseEndpoint(sock);
    }
  });

  it("connections/use via handle and blank IPC lines", async () => {
    const d = freshDir();
    server = new DaemonServer({ dir: d, idleMs: 60_000 });
    await server.start();
    const { command, args } = getTestMcpServerCommand();
    await callDaemon(
      "connect",
      {
        name: "s",
        serverConfig: { type: "stdio", command, args },
        serverIdentity: "s",
      },
      { socketPath: server.socketPath, dir: server.dir, timeoutMs: 15000 },
    );
    const token = readDaemonTokenFile(d);
    const used = await server.handle({
      id: "u",
      token,
      op: "connections/use",
      params: { name: "s" },
    });
    expect(used.ok).toBe(true);
    expect(server.registry.idleRemainingMs()).toBeNull();

    // connections/show over the same live connection — exercises the full case
    // body (serverInfo/protocolVersion/protocolEra/capabilities lookups)
    // in-process, where coverage instrumentation can see it.
    const shown = await server.handle({
      id: "s2",
      token,
      op: "connections/show",
      params: { name: "s" },
    });
    expect(shown.ok).toBe(true);
    if (shown.ok) {
      const result = shown.result as { protocolVersion?: string };
      expect(result.protocolVersion).toBeTruthy();
    }

    await new Promise<void>((resolve, reject) => {
      const socket = new net.Socket();
      socket.on("error", reject);
      socket.connect(server!.socketPath, () => {
        socket.write("\n\n");
        socket.end();
        resolve();
      });
    });

    await callDaemon(
      "disconnect",
      { name: "s" },
      { socketPath: server.socketPath, dir: server.dir },
    );
    // Idle timer armed — remaining countdown is positive and ≤ configured idleMs.
    const remaining = server.registry.idleRemainingMs();
    expect(remaining).not.toBeNull();
    expect(remaining!).toBeLessThanOrEqual(60_000);
    expect(remaining!).toBeGreaterThan(0);
  });
});

// Drives the daemon through `runMcp` with a `DAEMON_COMMAND_MS` deadline,
// which the test budget has to sit strictly above (#2292).
describe("mcp connection coverage", { timeout: DAEMON_TEST_MS }, () => {
  let configPath: string | undefined;
  let storageDir: string | undefined;

  afterEach(async () => {
    if (storageDir) {
      await stopDaemonIn(storageDir);
      await removeDaemonDir(storageDir);
      storageDir = undefined;
    }
    if (configPath) {
      deleteConfigFile(configPath);
      configPath = undefined;
    }
  });

  function env(): Record<string, string> {
    storageDir = fs.mkdtempSync(path.join(os.tmpdir(), "mcp-sess-cov-"));
    return {
      MCP_STORAGE_DIR: storageDir,
      MCP_INSPECTOR_DAEMON_DIR: storageDir,
      MCP_ALLOW_DEFAULT_CONNECTION: "1",
    };
  }

  it("covers connections/use, daemon status, @connection connect, and stop no-op", async () => {
    configPath = createSampleTestConfig();
    const e = env();

    const stopIdle = await runMcp(["daemon", "stop", "--format", "json"], {
      env: e,
    });
    expectCliSuccess(stopIdle);
    expect(stopIdle.stdout).toContain("not running");

    const connected = await runMcp(
      [
        "connect",
        "@alpha",
        "test-stdio",
        "--config",
        configPath,
        "--format",
        "json",
      ],
      { env: e, timeout: DAEMON_COMMAND_MS },
    );
    expectCliSuccess(connected);
    expect(JSON.parse(connected.stdout).name).toBe("alpha");

    const used = await runMcp(
      ["connections/use", "@alpha", "--format", "text"],
      {
        env: e,
      },
    );
    expectCliSuccess(used);
    expect(used.stdout).toContain("alpha");

    const status = await runMcp(["daemon", "status"], { env: e });
    expectCliSuccess(status);

    const listed = await runMcp(["connections/list"], { env: e });
    expectCliSuccess(listed);

    const viaServer = await runMcp(
      [
        "connect",
        "--server",
        "test-stdio",
        "--config",
        configPath,
        "--connection",
        "via-flag",
        "--format",
        "json",
      ],
      { env: e, timeout: DAEMON_COMMAND_MS },
    );
    expectCliSuccess(viaServer);

    const stopped = await runMcp(["daemon", "stop", "--format", "json"], {
      env: e,
    });
    expectCliSuccess(stopped);
    expect(stopped.stdout).toContain("stopping");
  });

  it("rejects connect with no target and invalid --format", async () => {
    const e = env();
    const missing = await runMcp(["connect"], { env: e });
    expectCliFailure(missing);

    const badFormat = await runMcp(["servers/list", "--format", "xml"], {
      env: e,
    });
    expectCliFailure(badFormat);

    const badTransport = await runMcp(["connect", "x", "--transport", "ftp"], {
      env: e,
    });
    expectCliFailure(badTransport);

    const badTimeout = await runMcp(
      ["connect", "x", "--connect-timeout", "-1"],
      { env: e },
    );
    expectCliFailure(badTimeout);

    // A blank value (an unset shell variable) is a usage error, not 0 = no
    // timeout (#3072).
    const blankTimeout = await runMcp(
      ["connect", "x", "--connect-timeout", ""],
      { env: e },
    );
    expectCliFailure(blankTimeout);
    expect(blankTimeout.stderr).toContain("non-negative number");

    const emptyUse = await runMcp(["connections/use", ""], { env: e });
    expectCliFailure(emptyUse);
  });

  it("connects an ad-hoc stdio target", async () => {
    const { command, args } = getTestMcpServerCommand();
    const e = env();
    // Multi-token positional target → ad-hoc (not a catalog entry name).
    const result = await runMcp(
      [
        "connect",
        "--connection",
        "adhoc",
        "--transport",
        "stdio",
        "--format",
        "json",
        command,
        ...args,
      ],
      { env: e, timeout: DAEMON_COMMAND_MS },
    );
    expectCliSuccess(result);
    expect(JSON.parse(result.stdout).name).toBe("adhoc");
  });

  it("treats a URL positional as ad-hoc", async () => {
    const e = env();
    const result = await runMcp(
      [
        "connect",
        "http://127.0.0.1:9/mcp",
        "--connection",
        "url",
        "--connect-timeout",
        "100",
        "--format",
        "json",
      ],
      { env: e, timeout: 10000 },
    );
    // Connection should fail (nothing listening) but the ad-hoc URL path ran.
    expectCliFailure(result);
  });

  it("names --connect-timeout, not Server Settings, when connect times out (#2615)", async () => {
    // Accept the TCP connection and never answer, so the handshake hangs
    // until the connect-time timeout fires.
    const sockets = new Set<net.Socket>();
    const listener = net.createServer((socket) => {
      sockets.add(socket);
    });
    await new Promise<void>((resolve) =>
      listener.listen(0, "127.0.0.1", resolve),
    );
    const { port } = listener.address() as net.AddressInfo;
    try {
      const result = await runMcp(
        [
          "connect",
          `http://127.0.0.1:${port}/mcp`,
          "--connection",
          "hang",
          "--connect-timeout",
          "200",
          "--format",
          "json",
        ],
        { env: env(), timeout: 10000 },
      );
      expectCliFailure(result);
      expect(result.stderr).toContain("Connection timed out after 200 ms.");
      expect(result.stderr).toContain("--connect-timeout <ms>");
      expect(result.stderr).not.toContain("Server Settings");
    } finally {
      for (const socket of sockets) socket.destroy();
      await new Promise<void>((resolve) => listener.close(() => resolve()));
    }
  });

  it("requires explicit connection in non-interactive mode without opt-in", async () => {
    configPath = createSampleTestConfig();
    storageDir = fs.mkdtempSync(path.join(os.tmpdir(), "mcp-sess-ci-"));
    const e = {
      MCP_STORAGE_DIR: storageDir,
      MCP_INSPECTOR_DAEMON_DIR: storageDir,
      // no MCP_ALLOW_DEFAULT_CONNECTION
    };
    const connected = await runMcp(
      ["connect", "test-stdio", "--config", configPath, "--format", "json"],
      { env: e, timeout: DAEMON_COMMAND_MS },
    );
    expectCliSuccess(connected);

    // Force requireExplicit by stubbing isTTY false is default in vitest forks.
    const disc = await runMcp(["disconnect", "--format", "json"], { env: e });
    expectCliFailure(disc);
    expect(disc.stderr).toMatch(/Explicit|--connection|non-interactive/i);

    await runMcp(["disconnect", "--connection", "test-stdio"], { env: e });
  });
});
