/**
 * Front-end IPC client for the mcpdo daemon: opens a short-lived connection,
 * verifies the daemon, sends one request and returns its result, relaying a
 * daemon-side error envelope as the CLI's own. See `callDaemon` below.
 */

import { randomUUID } from "node:crypto";
import * as net from "node:net";
import * as path from "node:path";
import {
  CliExitCodeError,
  EXIT_CODES,
} from "@inspector/core/cli/error-handler.js";
import { getDaemonTokenFromEnv, readDaemonTokenFile } from "./auth.js";
import { encodeRequest } from "./framing.js";
import {
  checkDaemonHelloLine,
  createDaemonHello,
  daemonTokenMissingError,
} from "./handshake.js";
import {
  getDaemonDir,
  getDaemonSocketPath,
  getDaemonTokenPath,
} from "./paths.js";
import { sanitizeText } from "../connection/sanitize.js";
import {
  mapJsonStrings,
  type ErrorEnvelope,
} from "@inspector/core/cli/error-handler.js";
import type {
  DaemonErrorBody,
  DaemonOp,
  DaemonRequest,
  DaemonResponse,
  ElicitationRequestFrame,
  LoadProgressFrame,
  ElicitationResponseFrame,
} from "./protocol.js";

/**
 * Default client-side deadline for one daemon request: the
 * `DaemonClientOptions.timeoutMs` default for both {@link callDaemon} and the
 * long-lived `stream` op in `stream-client.ts`.
 */
export const DEFAULT_DAEMON_TIMEOUT_MS = 60_000;

export type DaemonClientOptions = {
  socketPath?: string;
  /**
   * Daemon directory that owns `mcpdod.token`. On Windows `socketPath` is a
   * named pipe (`\\.\pipe\...`), so the token location cannot be derived
   * from the endpoint; callers using a non-default directory with an
   * explicit `socketPath` should pass it. Defaults to the socket's directory
   * for Unix socket paths, else the shared daemon directory.
   */
  dir?: string;
  /** Per-request timeout in ms. */
  /**
   * Client-side deadline for the whole request; `0` disables it. Defaults to
   * {@link DEFAULT_DAEMON_TIMEOUT_MS} (60s), which suits short control ops
   * (ping, status, list). Callers of ops
   * whose duration is governed by configured MCP timeouts the daemon already
   * enforces (`connect` honouring `--connect-timeout`, `rpc` honouring the
   * request timeout — either may validly run past 60s or be unlimited) must
   * pass `0` so the fixed local timer can't fail an op the daemon is still
   * executing. Daemon death is still detected via socket error/close.
   */
  timeoutMs?: number;
  /** IPC token; defaults to `MCP_INSPECTOR_DAEMON_TOKEN` when set. */
  token?: string;
  /**
   * Called when the in-flight `rpc` call surfaces a legacy or modern
   * non-task MRTR elicitation mid-call (dual-era support, phase 1). Omit to
   * auto-answer `{action: "cancel"}` — appropriate for non-interactive
   * callers (e.g. `--format json`, non-TTY) that shouldn't hang waiting on a
   * human. The connect timeout is cleared once the first such frame arrives,
   * so an interactive prompt isn't bounded by the original request timeout.
   */
  onElicitation?: (
    frame: ElicitationRequestFrame,
  ) => Promise<ElicitationResponseFrame>;
  /**
   * Called for each `tools/call --load` progress frame (#2838). Omit to
   * ignore them; they need no answer.
   */
  onLoadProgress?: (progress: LoadProgressFrame["progress"]) => void;
  /**
   * Abort the in-flight request (e.g. on SIGINT/SIGTERM), failing it with a
   * clear cancellation error instead of leaving the caller to kill the
   * process abruptly mid-call (mid-`tools/call`, mid-elicitation-wait, etc).
   */
  signal?: AbortSignal;
};

/**
 * Directory holding `mcpdod.token` for a request. An explicit `dir` wins; a
 * filesystem `socketPath` implies its directory (Unix sockets live next to
 * the token file); otherwise — the default endpoint, or a Windows named
 * pipe, which has no meaningful dirname — the shared daemon directory.
 */
export function daemonTokenDir(options: {
  dir?: string;
  socketPath?: string;
}): string {
  if (options.dir !== undefined) return options.dir;
  if (
    options.socketPath !== undefined &&
    !options.socketPath.startsWith("\\\\.\\pipe\\")
  ) {
    return path.dirname(options.socketPath);
  }
  return getDaemonDir();
}

/**
 * The IPC token for a request: explicit option, then the environment (private
 * mode / spawner), then the token the daemon published in its directory (see
 * getDaemonTokenPath). The directory is only derived from `socketPath` when
 * that is a filesystem path — dirname of a Windows named pipe is the pipe
 * namespace, not the daemon dir.
 *
 * `token` is undefined when there is none. The caller then still connects —
 * so "nothing is listening" keeps reporting `daemon_unreachable` — but fails
 * with {@link daemonTokenMissingError} the moment the connection opens,
 * having written nothing: without a token the peer cannot be verified (see
 * `handshake.ts`).
 */
export function resolveDaemonToken(options: DaemonClientOptions): {
  token: string | undefined;
  tokenPath: string;
} {
  const dir = daemonTokenDir(options);
  return {
    token: options.token ?? getDaemonTokenFromEnv() ?? readDaemonTokenFile(dir),
    tokenPath: getDaemonTokenPath(dir),
  };
}

/**
 * The envelope a daemon error is rebuilt into on this side: its `code` plus
 * whatever structured fields the daemon relayed (#2772), so the connection
 * CLI's JSON error matches the one-shot CLI's. `retryAfter`, the OAuth
 * fields and `jsonRpcData` are the servers' own text, so they are sanitized
 * like the message.
 */
export function relayedEnvelope(
  error: DaemonErrorBody,
): Partial<ErrorEnvelope> {
  return {
    code: error.code,
    ...(error.status !== undefined && { status: error.status }),
    ...(error.method !== undefined && { method: error.method }),
    ...(error.retryAfter !== undefined && {
      retryAfter: sanitizeText(error.retryAfter),
    }),
    ...(error.retryAfterMs !== undefined && {
      retryAfterMs: error.retryAfterMs,
    }),
    // Authorization-server text, so sanitized like `retryAfter` (#2842).
    ...(error.oauthError !== undefined && {
      oauthError: sanitizeText(error.oauthError),
    }),
    ...(error.oauthErrorDescription !== undefined && {
      oauthErrorDescription: sanitizeText(error.oauthErrorDescription),
    }),
    // A JSON-RPC error response's (#3070); its data is server-chosen JSON, so
    // every string in it is sanitized too.
    ...(typeof error.jsonRpcCode === "number" && {
      jsonRpcCode: error.jsonRpcCode,
    }),
    ...(error.jsonRpcData !== undefined && {
      jsonRpcData: mapJsonStrings(error.jsonRpcData, sanitizeText),
    }),
  };
}

/**
 * The caller-side error for a daemon's `ok: false` response — the shared
 * tail of {@link callDaemon} and `streamDaemon` (#3203). Daemon error text can
 * embed server-supplied strings, so the message is sanitized before it
 * reaches a terminal via the shared error handler.
 */
export function relayedDaemonError(error: DaemonErrorBody): CliExitCodeError {
  return new CliExitCodeError(
    error.exitCode ?? EXIT_CODES.USAGE,
    sanitizeText(error.message),
    relayedEnvelope(error),
  );
}

/**
 * The error for a socket that could not reach the daemon at all (nothing
 * listening, permission refused) — shared by both clients (#3203).
 */
export function daemonUnreachableError(
  socketPath: string,
  err: Error,
): CliExitCodeError {
  return new CliExitCodeError(
    EXIT_CODES.UNREACHABLE,
    `Cannot reach connection daemon at ${socketPath}: ${err.message}`,
    { code: "daemon_unreachable" },
  );
}

/**
 * Short-lived NDJSON client for one request/response against the daemon.
 */
export async function callDaemon<T = unknown>(
  op: DaemonOp,
  params?: DaemonRequest["params"],
  options: DaemonClientOptions = {},
): Promise<T> {
  const socketPath = options.socketPath ?? getDaemonSocketPath();
  const timeoutMs = options.timeoutMs ?? DEFAULT_DAEMON_TIMEOUT_MS;
  const id = randomUUID();
  const { token, tokenPath } = resolveDaemonToken(options);
  const request: DaemonRequest = { id, op, params, token };
  // The token and the request go out only after the peer proves it holds
  // the token (see handshake.ts).
  const hello = createDaemonHello();

  return new Promise<T>((resolve, reject) => {
    let settled = false;
    let verified = false;
    let buffer = "";
    let queue: Promise<void> = Promise.resolve();
    // `let` so settle() can clearTimeout before the assignment if connect fails
    // synchronously (prefer-const would put `timer` in the TDZ for that race).
    let timer: ReturnType<typeof setTimeout> | undefined;
    const socket = new net.Socket();
    // Decode at the socket: a multi-byte UTF-8 character split across TCP
    // chunks must be reassembled by the stream's StringDecoder, not mangled
    // into U+FFFD by a per-chunk String() conversion.
    socket.setEncoding("utf8");

    function settle(fn: () => void) {
      /* v8 ignore next -- settle() no-op when already settled (connect/timeout race) */
      if (settled) return;
      settled = true;
      if (timer !== undefined) clearTimeout(timer);
      options.signal?.removeEventListener("abort", onAbort);
      socket.removeAllListeners();
      socket.on("error", () => {});
      fn();
    }

    function onAbort() {
      fail(
        new CliExitCodeError(EXIT_CODES.USAGE, `'${op}' cancelled.`, {
          code: "cancelled",
        }),
      );
    }

    function fail(error: unknown) {
      settle(() => {
        socket.destroy();
        reject(error);
      });
    }

    function succeed(value: T) {
      settle(() => {
        socket.end();
        resolve(value);
      });
    }

    function handleLine(line: string): Promise<void> {
      const trimmed = line.trim();
      if (!trimmed) return Promise.resolve();
      if (!verified) {
        const error = checkDaemonHelloLine(trimmed, hello, token, socketPath);
        if (error) {
          fail(error);
        } else {
          verified = true;
          socket.write(encodeRequest(request));
        }
        return Promise.resolve();
      }
      let parsed: DaemonResponse | ElicitationRequestFrame | LoadProgressFrame;
      try {
        parsed = JSON.parse(trimmed) as
          | DaemonResponse
          | ElicitationRequestFrame
          | LoadProgressFrame;
      } catch (error) {
        fail(error);
        return Promise.resolve();
      }
      if (
        parsed !== null &&
        typeof parsed === "object" &&
        "kind" in parsed &&
        parsed.kind === "elicitation-request"
      ) {
        return handleElicitationRequest(parsed as ElicitationRequestFrame);
      }
      if (
        parsed !== null &&
        typeof parsed === "object" &&
        "kind" in parsed &&
        parsed.kind === "load-progress"
      ) {
        const frame = parsed as LoadProgressFrame;
        if (frame.id === id) options.onLoadProgress?.(frame.progress);
        return Promise.resolve();
      }
      handleResponse(parsed as DaemonResponse);
      return Promise.resolve();
    }

    async function handleElicitationRequest(
      frame: ElicitationRequestFrame,
    ): Promise<void> {
      if (frame.id !== id) return;
      // A human (or a multi-round MRTR exchange) answering this shouldn't be
      // bounded by the original fixed request timeout.
      if (timer !== undefined) {
        clearTimeout(timer);
        timer = undefined;
      }
      const answer = options.onElicitation
        ? await options.onElicitation(frame)
        : ({
            id: frame.id,
            kind: "elicitation-response",
            elicitationId: frame.elicitationId,
            action: "cancel",
          } satisfies ElicitationResponseFrame);
      if (settled || socket.destroyed) return;
      socket.write(JSON.stringify(answer) + "\n");
    }

    function handleResponse(response: DaemonResponse) {
      if (response.id !== id && response.id !== "?") {
        return;
      }
      if (!response.ok) {
        fail(relayedDaemonError(response.error));
        return;
      }
      succeed(response.result as T);
    }

    socket.on("error", (err) => {
      fail(daemonUnreachableError(socketPath, err));
    });

    // Clean FIN with no response must not sit until timeoutMs (mirrors
    // streamDaemon's close guard).
    socket.on("close", () => {
      if (!settled) {
        fail(
          new CliExitCodeError(
            EXIT_CODES.UNREACHABLE,
            `Connection daemon closed the connection during '${op}'`,
            { code: "daemon_unreachable" },
          ),
        );
      }
    });

    timer =
      timeoutMs > 0
        ? setTimeout(() => {
            fail(
              new CliExitCodeError(
                EXIT_CODES.UNREACHABLE,
                `Daemon request '${op}' timed out after ${timeoutMs}ms`,
                { code: "daemon_timeout" },
              ),
            );
          }, timeoutMs)
        : undefined;

    // AbortSignal does not replay: a signal that aborted before this point
    // (e.g. SIGINT during ensureDaemon) would never fire the listener, and
    // with timeoutMs 0 the request would hang forever. Check first.
    if (options.signal?.aborted) {
      onAbort();
    } else {
      options.signal?.addEventListener("abort", onAbort, { once: true });
    }

    socket.once("connect", () => {
      if (token === undefined) {
        fail(daemonTokenMissingError(tokenPath));
        return;
      }
      socket.write(hello.line);
    });

    socket.on("data", (chunk) => {
      buffer += String(chunk);
      let idx: number;
      while ((idx = buffer.indexOf("\n")) >= 0) {
        const line = buffer.slice(0, idx);
        buffer = buffer.slice(idx + 1);
        // Sequential so an awaited onElicitation prompt fully settles (and
        // its answer is written) before the next buffered line is handled.
        queue = queue
          .then(() => handleLine(line))
          .catch((error) => fail(error));
      }
    });

    // A pre-aborted signal settles above via onAbort() and destroys the
    // socket; connect() would silently un-destroy it and leak a live socket
    // that pins the event loop.
    if (!settled) socket.connect(socketPath);
  });
}
