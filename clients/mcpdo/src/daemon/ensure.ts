/**
 * Makes sure a compatible daemon is running before a command needs one: finds
 * the built `mcpdod.js`, spawns it detached when the endpoint is unreachable,
 * waits for it to become ready, and refuses a daemon from another release.
 * See the comment on `ensureDaemon` below.
 */

import { spawn } from "node:child_process";
import * as fs from "node:fs";
import * as net from "node:net";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import {
  CliExitCodeError,
  EXIT_CODES,
} from "@inspector/core/cli/error-handler.js";
import {
  generateDaemonToken,
  getDaemonTokenFromEnv,
  readDaemonTokenFile,
} from "./auth.js";
import { readInspectorVersionSafe } from "@inspector/core/node/version.js";
import { callDaemon } from "./client.js";
import {
  DAEMON_DIR_ENV,
  DAEMON_TOKEN_ENV,
  assertSocketPathWithinLimit,
  ensureDaemonDir,
  getDaemonDir,
  getDaemonLogPath,
  getDaemonSocketPath,
} from "./paths.js";

const READY_TIMEOUT_MS = 10_000;
const READY_POLL_MS = 50;

/**
 * Resolve the built daemon entry (`build/mcpdod.js`) next to this package's
 * build output. When running from source under vitest, prefer the built file
 * if present; otherwise throw a clear error.
 */
export function resolveDaemonScriptPath(): string {
  // ensure.ts lives at src/daemon/ensure.ts → ../../build/mcpdod.js
  // In the bundle, import.meta.url is whichever build/*.js chunk tsdown emitted
  // ensure into (a hashed shared chunk or an entry); every chunk is written
  // flat into build/, so prefer an explicit sibling mcpdod.js.
  const here = path.dirname(fileURLToPath(import.meta.url));
  const candidates = [
    path.resolve(here, "mcpdod.js"),
    path.resolve(here, "../mcpdod.js"),
    path.resolve(here, "../../build/mcpdod.js"),
    path.resolve(here, "../build/mcpdod.js"),
  ];
  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) return candidate;
  }
  /* v8 ignore next 6 -- only when clients/cli/build is missing; pretest always
     builds, and fs.existsSync cannot be spied in this ESM package under vitest. */
  throw new CliExitCodeError(
    EXIT_CODES.USAGE,
    `Connection daemon bundle not found (looked for mcpdod.js near ${here}). Run npm run build in clients/mcpdo.`,
    { code: "daemon_not_built" },
  );
}

async function isDaemonReachable(socketPath: string): Promise<boolean> {
  return new Promise((resolve) => {
    let settled = false;
    const socket = new net.Socket();
    const done = (ok: boolean) => {
      /* v8 ignore next -- re-entry when connect and error both fire */
      if (settled) return;
      settled = true;
      socket.removeAllListeners();
      socket.on("error", () => {});
      socket.destroy();
      resolve(ok);
    };
    socket.on("error", () => done(false));
    socket.setTimeout(500);
    socket.once("connect", () => done(true));
    /* v8 ignore next -- 500ms probe timeout; ensureDaemon usually connects faster */
    socket.once("timeout", () => done(false));
    socket.connect(socketPath);
  });
}

async function waitForDaemon(
  socketPath: string,
  token: string,
  logPath: string,
  opts?: {
    timeoutMs?: number;
    /**
     * Set only when `token` was self-generated (shared mode). Two concurrent
     * first invocations each generate a token and spawn; the pid lock lets
     * one daemon survive, and it may not be ours. Re-reading the winner's
     * published `mcpdod.token` between polls lets the losing caller finish
     * against the surviving daemon instead of timing out on auth failures.
     * Explicitly supplied / private-mode tokens never fall back — a mismatch
     * there must stay a loud failure.
     */
    rereadTokenDir?: string;
  },
): Promise<void> {
  const deadline = Date.now() + (opts?.timeoutMs ?? READY_TIMEOUT_MS);
  while (Date.now() < deadline) {
    if (await isDaemonReachable(socketPath)) {
      const effectiveToken = opts?.rereadTokenDir
        ? (readDaemonTokenFile(opts.rereadTokenDir) ?? token)
        : token;
      let pong: { version?: string } | undefined;
      try {
        pong = await callDaemon<{ version?: string }>(
          "ping",
          {},
          { socketPath, timeoutMs: 2000, token: effectiveToken },
        );
      } catch {
        // connected but not ready yet
      }
      if (pong !== undefined) {
        // The daemon that answered may not be the one this caller spawned:
        // a concurrent first invocation from another release can win the
        // lock (see `rereadTokenDir`), so check it like a reused one (#2870).
        assertDaemonVersion(pong.version, CLIENT_VERSION);
        return;
      }
    }
    await new Promise((r) => setTimeout(r, READY_POLL_MS));
  }
  const logTail = readLogTail(logPath);
  throw new CliExitCodeError(
    EXIT_CODES.UNREACHABLE,
    `Timed out waiting for connection daemon at ${socketPath}` +
      (logTail ? `\nDaemon log (${logPath}):\n${logTail}` : ""),
    { code: "daemon_start_timeout" },
  );
}

/** Last few lines of the daemon's stderr log — the only trace of a spawn
 * that died before binding its socket. Best-effort. Exported for tests. */
export function readLogTail(logPath: string, maxLines = 10): string {
  try {
    const text = fs.readFileSync(logPath, "utf8");
    return text.trimEnd().split("\n").slice(-maxLines).join("\n");
  } catch {
    return "";
  }
}

/** How long ensureDaemon waits for a stopping daemon to finish exiting. */
export const STOPPING_EXIT_TIMEOUT_MS = 10_000;
const STOPPING_POLL_MS = 100;

/** Signal-0 liveness probe; EPERM means alive but not ours. */
function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

/**
 * Wait for a shutting-down daemon to actually exit. Keyed on the process
 * (which holds the daemon lock until it dies), not the socket — the socket
 * closes earlier in shutdown, and spawning in that gap would die on the
 * still-held lock. Falls back to socket reachability when the ping predates
 * the `pid` field. Exported for tests.
 */
export async function waitForDaemonExit(
  pid: number | undefined,
  socketPath: string,
  timeoutMs = STOPPING_EXIT_TIMEOUT_MS,
  pollMs = STOPPING_POLL_MS,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const gone =
      pid !== undefined
        ? !pidAlive(pid)
        : !(await isDaemonReachable(socketPath));
    if (gone) return;
    if (Date.now() >= deadline) {
      throw new CliExitCodeError(
        EXIT_CODES.UNREACHABLE,
        "Connection daemon is shutting down but did not exit in time; retry shortly.",
        { code: "daemon_stopping" },
      );
    }
    await new Promise((r) => setTimeout(r, pollMs));
  }
}

/** This mcpdo's release, compared against the running daemon's (#2870). */
const CLIENT_VERSION = readInspectorVersionSafe(import.meta.url);

/**
 * Refuse a running daemon from another release (#2870).
 *
 * A daemon idles out only once it holds no connection, so it survives an
 * upgrade and keeps serving the old release's code; the new client then
 * misreads its payloads somewhere downstream (2.13.0's `--load` summary
 * crashed 2.14.0's formatter). A daemon that reports no version predates
 * this check, so it is from an older release too. Restarting it here would
 * close the user's open connections unasked, so the error says how instead —
 * `daemon stop` and `daemon status` call the daemon directly, not through
 * {@link ensureDaemon}, so they still work against it. Exported for tests.
 */
export function assertDaemonVersion(
  daemonVersion: string | undefined,
  clientVersion: string | undefined,
): void {
  // An install whose own version cannot be read has nothing to compare.
  if (clientVersion === undefined || daemonVersion === clientVersion) return;
  const running =
    daemonVersion === undefined
      ? "an older mcpdo release"
      : `mcpdo ${daemonVersion}`;
  throw new CliExitCodeError(
    EXIT_CODES.UNREACHABLE,
    `The running connection daemon is from ${running}, but this is mcpdo ${clientVersion}. Run \`mcpdo daemon stop\` (its open connections will close), then re-run the command.`,
    { code: "daemon_version_mismatch" },
  );
}

/**
 * Ensure a connection daemon is running for the current {@link getDaemonDir}.
 * Auto-spawns a detached Node process when the socket is not reachable.
 *
 * When `MCP_INSPECTOR_DAEMON_TOKEN` is set (private mode), the child inherits
 * that token; otherwise a fresh token is generated for the child. Either way
 * every IPC call must present it (clients that didn't spawn the daemon read
 * it from the published `mcpdod.token` file).
 */
export async function ensureDaemon(options?: {
  dir?: string;
  daemonScript?: string;
  token?: string;
  /** Startup wait override (tests exercise the timeout path). */
  readyTimeoutMs?: number;
}): Promise<{ socketPath: string; spawned: boolean }> {
  const dir = options?.dir ?? getDaemonDir();
  let token = options?.token ?? getDaemonTokenFromEnv();
  ensureDaemonDir(dir);
  const socketPath = getDaemonSocketPath(dir);
  // Fail here with an actionable error rather than letting the daemon's
  // listen() die over sun_path limits with only a generic start timeout.
  assertSocketPathWithinLimit(socketPath);

  if (await isDaemonReachable(socketPath)) {
    // Something accepted the connection, so a live daemon owns this socket.
    // Any ping failure here (daemon_auth_failed, timeout, protocol error)
    // must fail loudly: unlinking and respawning would let a caller with the
    // wrong token (or none) silently replace a live private daemon and
    // orphan its connections. Only a socket nothing is listening on — the
    // unreachable path below — is stale, and the spawned daemon itself
    // removes it after a connect probe (removeStaleDaemonSocket).
    //
    // That ping is also where the daemon is verified: callDaemon sends
    // nothing — not the token, not the ping — until the peer proves it holds
    // the token, and refuses outright when no token can be found (a daemon
    // that shut down removed it; whatever holds the endpoint now is not
    // ours). See handshake.ts.
    token ??= readDaemonTokenFile(dir);
    const pong = await callDaemon<{
      pong: boolean;
      pid?: number;
      stopping?: boolean;
      version?: string;
    }>("ping", {}, { socketPath, dir, timeoutMs: 2000, token });
    if (pong?.stopping !== true) {
      assertDaemonVersion(pong?.version, CLIENT_VERSION);
      return { socketPath, spawned: false };
    }
    // The daemon answered but is shutting down; it would reject real work
    // with daemon_stopping, and a respawn now would die on its still-held
    // lock. To the caller the daemon is simply "up": wait for the old
    // process to finish exiting, then fall through and spawn a fresh one.
    await waitForDaemonExit(pong.pid, socketPath);
  }

  // Every daemon requires a token; generate one for the child when the
  // caller/environment didn't supply one. The daemon republishes it to
  // mcpdod.token (0600) so unrelated clients can still connect.
  const tokenWasGenerated = token === undefined;
  token ??= generateDaemonToken();
  const script = options?.daemonScript ?? resolveDaemonScriptPath();
  const childEnv: NodeJS.ProcessEnv = {
    ...process.env,
    // Pin the socket directory explicitly so parent and child agree even when
    // MCP_STORAGE_DIR is unset (default ~/.mcp-inspector).
    [DAEMON_DIR_ENV]: dir,
    [DAEMON_TOKEN_ENV]: token,
  };

  // Detached + stdio "ignore" made every startup failure invisible. Capture
  // stderr in a 0600 log the start-timeout error can quote.
  const logPath = getDaemonLogPath(dir);
  let stderrTarget: number | "ignore" = "ignore";
  try {
    // Recreate exclusively: append-open follows symlinks and applies the mode
    // only on create, so a pre-existing mcpdod.log could stay group/other-
    // readable or redirect daemon stderr to a planted target. The parent dir
    // was just tightened to 0700; removing the entry closes the window for
    // children planted before that.
    fs.rmSync(logPath, { force: true });
    stderrTarget = fs.openSync(logPath, "ax", 0o600);
    /* v8 ignore next 3 -- log capture is best-effort; openSync on a freshly
       ensured 0700 dir cannot be made to fail portably in tests. */
  } catch {
    // The daemon still runs without a log.
  }

  const child = spawn(process.execPath, [script], {
    detached: true,
    stdio: ["ignore", "ignore", stderrTarget],
    env: childEnv,
  });
  child.unref();
  /* v8 ignore next -- "ignore" only when the best-effort openSync failed */
  if (typeof stderrTarget === "number") {
    fs.closeSync(stderrTarget);
  }

  await waitForDaemon(socketPath, token, logPath, {
    timeoutMs: options?.readyTimeoutMs,
    rereadTokenDir: tokenWasGenerated ? dir : undefined,
  });
  return { socketPath, spawned: true };
}
