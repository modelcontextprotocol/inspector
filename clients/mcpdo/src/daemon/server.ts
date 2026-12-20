/**
 * The mcpdo daemon process's IPC server (`DaemonServer`): binds the endpoint,
 * authenticates each client, and serves the ops in protocol.ts against the
 * ConnectionRegistry it owns. It reports its release on every `ping` so a client
 * from a different release can refuse to talk to it after an upgrade.
 */

import * as fs from "node:fs";
import * as net from "node:net";
import {
  classifyError,
  CliExitCodeError,
  EXIT_CODES,
  type ErrorEnvelope,
} from "@inspector/core/cli/error-handler.js";
import {
  runMethod,
  type RunMethodOptions,
} from "@inspector/core/cli/handlers/run-method.js";
import { MCPDO_SKILL_BUDGET_HINT } from "@inspector/core/cli/handlers/skills-verify.js";
import type {
  MethodArgs,
  MethodOutcome,
} from "@inspector/core/cli/handlers/method-types.js";
import { runLoadOrFanout } from "@inspector/core/cli/handlers/load-fanout.js";
import {
  type LoadOptions,
  type LoadStop,
} from "@inspector/core/cli/handlers/load-test.js";
import {
  acceptDaemonConnection,
  removeStaleDaemonSocket,
  type ElicitationChannel,
  type HandleOutcome,
} from "./ipc-glue.js";
import { wireElicitationBridge } from "./elicitation-bridge.js";
import { parseToolArgValue } from "../connection/parse-tool-args.js";
import { isOAuthCapableServerConfig } from "@inspector/core/client/runner.js";
import {
  ElicitationParkRegistry,
  ParkingElicitationChannel,
} from "./elicitation-park.js";
import {
  assertDaemonToken,
  computeDaemonProof,
  generateDaemonToken,
  getDaemonTokenFromEnv,
  isDaemonNonce,
} from "./auth.js";
import type { InspectorClient } from "@inspector/core/mcp/index.js";
import { isTerminalStatus } from "@inspector/core/mcp/types.js";
import { terminalFailureOf } from "@inspector/core/extension/events/termination.js";
import type { InspectorClientEventMap } from "@inspector/core/mcp/inspectorClientEventTarget.js";
import type { TypedEventGeneric } from "@inspector/core/mcp/typedEventTarget.js";
import {
  assertSocketPathWithinLimit,
  ensureDaemonDir,
  getDaemonDir,
  getDaemonExpiredPath,
  getDaemonLockPath,
  getDaemonSocketPath,
  getDaemonTokenPath,
} from "./paths.js";
import type {
  ConnectParams,
  DaemonRequest,
  DaemonResponse,
  DaemonStatus,
  ElicitationPendingInfo,
  HelloParams,
  HelloResult,
  ElicitationRequestFrame,
  ElicitationRespondParams,
  ElicitationRespondResult,
  RpcParams,
  RpcResult,
  ConnectionNameParams,
  ConnectionShowResult,
  RelayedEnvelopeFields,
} from "./protocol.js";
import {
  DEFAULT_IDLE_MS,
  getLiveConnectionAuthInfo,
  ConnectionRegistry,
  type LiveConnection,
} from "./connections.js";
import { readInspectorVersionSafe } from "@inspector/core/node/version.js";

/**
 * This daemon's release, reported in every `ping` so a client from another
 * release can refuse to talk to it (#2870): a daemon outlives an upgrade
 * while it holds a connection, and its payloads are the old release's.
 */
const DAEMON_VERSION = readInspectorVersionSafe(import.meta.url);

/**
 * What every `runMethod` call from the daemon contributes on mcpdo's behalf:
 * its own remedies for a skill `--verify` left unread under the catalog
 * budget (#2633) and for a `tools/call` with no tool (#3258), rather than the
 * one-shot CLI's flags and syntax.
 */
const MCPDO_RUN_OPTIONS: RunMethodOptions = {
  skillBudgetHint: MCPDO_SKILL_BUDGET_HINT,
  // `key:=value` / `--tool-arg` values the tool's schema does not declare a
  // string parse exactly as mcpdo always parsed them (#3075).
  parseToolArgValue,
  toolNameHint:
    "Pass it as the first argument: mcpdo tools/call <tool> [key:=value …].",
};

/**
 * Terminates a `stop()` started by a caller that cannot await it (the idle
 * timer, the `daemon/stop` microtask). The daemon's stderr is its log file
 * (see `ensureDaemon`), so the failure lands where `mcpdo` quotes it from
 * rather than becoming an unhandled rejection (#3190).
 */
function reportStopFailure(err: unknown): void {
  const message = err instanceof Error ? err.message : String(err);
  process.stderr.write(`mcpdo daemon: shutdown failed: ${message}\n`);
}

/**
 * Default channel used when a caller doesn't wire a real one (in-process
 * `handle`/`handleOutcome` test call sites that predate elicitation support).
 * Immediately cancels any elicitation, matching `elicit: false` behavior —
 * these callers never advertise elicitation support to the server anyway.
 */
const autoCancelElicitationChannel: ElicitationChannel = {
  request(frame) {
    return Promise.resolve({
      id: frame.id,
      kind: "elicitation-response",
      elicitationId: frame.elicitationId,
      action: "cancel",
    });
  },
};

/**
 * Opens one extra `--load-connections` session (#2800) sharing `primary`'s
 * OAuth storage; aborting `signal` cancels the dial.
 */
type LoadClientOpener = (
  primary: InspectorClient,
  signal: AbortSignal,
) => Promise<InspectorClient>;

export type DaemonServerOptions = {
  dir?: string;
  idleMs?: number;
  /**
   * When set, every IPC request must present this token. Defaults to
   * `MCP_INSPECTOR_DAEMON_TOKEN` from the environment (private mode).
   */
  requiredToken?: string;
  /** Called when the daemon should exit (idle timeout or daemon/stop). */
  onShutdown?: () => void;
  /**
   * Grace period at shutdown for flushing buffered response bytes before
   * still-open sockets are force-destroyed (a client that stopped reading
   * must not hang `daemon stop`). Tests use a short value.
   */
  flushTimeoutMs?: number;
  /**
   * TTL for parked elicitations (parked when `RpcParams.interactive` is
   * false); defaults to {@link PARKED_ELICITATION_TTL_MS}. Tests use a short
   * value.
   */
  elicitationTtlMs?: number;
};

/**
 * NDJSON daemon (Unix socket, or a named pipe on Windows) that owns
 * {@link ConnectionRegistry}.
 */
export class DaemonServer {
  readonly registry: ConnectionRegistry;
  readonly socketPath: string;
  readonly lockPath: string;
  readonly dir: string;
  /** Not readonly: {@link start} generates one when none was supplied, so a
   * daemon listening on a socket is never tokenless — a client verifies the
   * daemon with it (see the `hello` op) and refuses a peer that has none. */
  private requiredToken: string | undefined;
  private server: net.Server | null = null;
  private readonly onShutdown: (() => void) | null;
  private stopping = false;
  /** In-flight stop, memoized so a repeated stop (e.g. a second SIGINT)
   * awaits the original cleanup instead of resolving immediately and letting
   * its caller `process.exit()` mid-teardown, stranding the socket, token,
   * and lock on disk. */
  private stopPromise: Promise<void> | null = null;
  /** In-flight handleOutcome calls; shutdown quiesces these before the
   * registry snapshot so a concurrent connect cannot register a live client
   * after disconnectAll and leak it. */
  private activeOps = 0;
  private opsIdleResolvers: (() => void)[] = [];
  /** Accepted IPC sockets. Long-lived stream sockets never end on their own,
   * so shutdown flushes and destroys them — otherwise server.close() would
   * wait forever. */
  private readonly ipcSockets = new Set<net.Socket>();
  /** Serializes `rpc` ops per client. Core cannot attribute an elicitation
   * to a specific in-flight call, so with concurrent RPCs on one connection
   * the bridge would route a prompt to the wrong caller's terminal; running
   * at most one rpc per connection at a time makes the routing exact. */
  private readonly rpcQueues = new WeakMap<InspectorClient, Promise<void>>();
  /** Parked elicitations for non-interactive callers (see elicitation-park.ts). */
  private readonly parks: ElicitationParkRegistry;

  constructor(options: DaemonServerOptions = {}) {
    this.dir = options.dir ?? getDaemonDir();
    this.socketPath = getDaemonSocketPath(this.dir);
    this.lockPath = getDaemonLockPath(this.dir);
    this.requiredToken = options.requiredToken ?? getDaemonTokenFromEnv();
    this.flushTimeoutMs =
      options.flushTimeoutMs ?? DaemonServer.FLUSH_TIMEOUT_MS;
    this.registry = new ConnectionRegistry(
      options.idleMs ?? DEFAULT_IDLE_MS,
      getDaemonExpiredPath(this.dir),
    );
    this.parks = new ElicitationParkRegistry(options.elicitationTtlMs);
    this.onShutdown = options.onShutdown ?? null;
    this.registry.setIdleHandler(() => {
      this.stop("idle").catch(reportStopFailure);
    });
  }

  async start(): Promise<void> {
    ensureDaemonDir(this.dir);
    assertSocketPathWithinLimit(this.socketPath);
    this.acquireLock();
    try {
      await removeStaleDaemonSocket(this.socketPath);
      this.registry.loadExpired();

      // Publish the IPC token (0600, inside the 0700 daemon dir) before the
      // socket exists, so a client can never connect without being able to
      // read the token it needs. See getDaemonTokenPath.
      this.requiredToken ??= generateDaemonToken();
      const tokenPath = getDaemonTokenPath(this.dir);
      // Exclusive create after removing any existing entry: writeFileSync
      // follows symlinks, and ensureDaemonDir's tightening of the parent
      // does not remove children planted while the dir was writable — a
      // planted symlink would leak the token into an attacker-readable
      // file. rmSync removes a symlink itself, never its target.
      fs.rmSync(tokenPath, { force: true });
      fs.writeFileSync(tokenPath, this.requiredToken + "\n", {
        mode: 0o600,
        flag: "wx",
      });
      try {
        fs.chmodSync(tokenPath, 0o600);
      } catch {
        // Unsupported on some platforms.
      }

      this.server = net.createServer((socket) => {
        this.ipcSockets.add(socket);
        socket.once("close", () => this.ipcSockets.delete(socket));
        acceptDaemonConnection(socket, (req, elicitation, signal) =>
          this.handleOutcome(req, elicitation, signal),
        );
      });

      await new Promise<void>((resolve, reject) => {
        this.server!.once("error", reject);
        this.server!.listen(this.socketPath, () => {
          this.server!.off("error", reject);
          resolve();
        });
      });

      // Restrict socket + lock to the creating user. Private mode also requires
      // an IPC token (see specification/v2_cli_v2.md §5.3).
      try {
        fs.chmodSync(this.socketPath, 0o600);
        fs.chmodSync(this.lockPath, 0o600);
      } catch {
        // Unsupported on some platforms (e.g. Windows named pipes).
      }

      // Connection-less spawn (e.g. ensureDaemon from tools/list with no connections)
      // must still self-reap — idle was previously only armed after disconnect.
      this.registry.armIdleTimerIfEmpty();
    } catch (error) {
      // Never leave a lock we own but no daemon behind it. The socket is only
      // unlinked by removeStaleDaemonSocket after a dead connect probe, so a
      // live daemon's socket is never touched here.
      this.releaseLock();
      throw error;
    }
  }

  stop(reason: "idle" | "stop" | "signal" = "stop"): Promise<void> {
    this.stopPromise ??= this.doStop(reason);
    return this.stopPromise;
  }

  private async doStop(reason: "idle" | "stop" | "signal"): Promise<void> {
    void reason;
    this.stopping = true;
    // Settle parked elicitations first: their held server requests must be
    // cancelled before the connections under them are torn down.
    this.parks.cancelAll();
    // Quiesce: new ops are rejected above; wait (bounded — an rpc blocked on
    // an interactive elicitation prompt must not hang shutdown forever) for
    // in-flight ops so a concurrent connect lands in the registry before the
    // disconnect snapshot below.
    await this.waitForActiveOps(DaemonServer.QUIESCE_TIMEOUT_MS);
    await this.registry.disconnectAll();
    // Flush pending response writes (e.g. daemon/stop's own {stopping:true})
    // then drop the sockets: long-lived stream sockets never end on their
    // own and would keep server.close() waiting forever.
    for (const socket of [...this.ipcSockets]) {
      socket.destroySoon();
    }
    await new Promise<void>((resolve) => {
      if (!this.server) {
        resolve();
        return;
      }
      // destroySoon() only destroys once queued bytes drain — a client that
      // stopped reading with a buffered response would keep server.close()
      // waiting forever. Bounded grace for the flush, then force-destroy
      // whatever is left.
      const force = setTimeout(() => {
        for (const socket of [...this.ipcSockets]) {
          socket.destroy();
        }
      }, this.flushTimeoutMs);
      force.unref();
      this.server.close(() => {
        clearTimeout(force);
        resolve();
      });
    });
    this.server = null;
    this.removeLockAndSocket();
    this.onShutdown?.();
  }

  /** Grace period for in-flight ops during shutdown before teardown proceeds
   * anyway. Exported for tests. */
  static readonly QUIESCE_TIMEOUT_MS = 3_000;

  /** Default shutdown flush grace before force-destroying sockets. */
  static readonly FLUSH_TIMEOUT_MS = 2_000;
  private readonly flushTimeoutMs: number;

  private waitForActiveOps(timeoutMs: number): Promise<void> {
    if (this.activeOps === 0) return Promise.resolve();
    return new Promise((resolve) => {
      const timer = setTimeout(resolve, timeoutMs);
      timer.unref?.();
      this.opsIdleResolvers.push(() => {
        clearTimeout(timer);
        resolve();
      });
    });
  }

  status(): DaemonStatus {
    return {
      pid: process.pid,
      socketPath: this.socketPath,
      connections: this.registry.list(),
      idleMs: this.registry.idleRemainingMs(),
      stopping: this.stopping,
    };
  }

  /** Handle one request; returns the response body (used by in-process tests). */
  async handle(
    request: DaemonRequest,
    elicitation: ElicitationChannel = autoCancelElicitationChannel,
    signal?: AbortSignal,
  ): Promise<DaemonResponse> {
    return (await this.handleOutcome(request, elicitation, signal)).response;
  }

  /** Full handle including optional stream starter (socket accept path). */
  async handleOutcome(
    request: DaemonRequest,
    elicitation: ElicitationChannel = autoCancelElicitationChannel,
    signal?: AbortSignal,
  ): Promise<HandleOutcome> {
    try {
      // `hello` is the one op answered without the token: it is how a client
      // that has not yet sent its token checks this daemon holds it.
      if (request.op === "hello") return this.hello(request);
      assertDaemonToken(this.requiredToken, request.token);
      this.activeOps++;
      try {
        return await this.dispatch(request, elicitation, signal);
      } finally {
        this.activeOps--;
        if (this.activeOps === 0) {
          for (const resolve of this.opsIdleResolvers.splice(0)) resolve();
        }
      }
    } catch (error) {
      if (error instanceof CliExitCodeError) {
        return {
          response: {
            id: request.id,
            ok: false,
            error: {
              code: error.envelope?.code ?? "cli_error",
              message: error.message,
              exitCode: error.exitCode,
              ...relayedEnvelopeFields(error.envelope),
            },
          },
        };
      }
      // Match one-shot CLI exit codes (e.g. unreachable → 4, not always 1).
      const { exitCode, envelope } = classifyError(error);
      return {
        response: {
          id: request.id,
          ok: false,
          error: {
            code: envelope.code,
            message: envelope.message,
            exitCode,
            ...relayedEnvelopeFields(envelope),
          },
        },
      };
    }
  }

  /**
   * Prove possession of the IPC token for one connection: HMAC over the
   * client's fresh nonce (see `computeDaemonProof`). Reveals nothing about the
   * token, needs no auth, and is answered while stopping too, so a client can
   * always verify the daemon before it sends anything sensitive.
   */
  private hello(request: DaemonRequest): HandleOutcome {
    const nonce = (request.params as Partial<HelloParams> | undefined)?.nonce;
    if (!isDaemonNonce(nonce)) {
      throw new CliExitCodeError(
        EXIT_CODES.USAGE,
        "Invalid daemon hello: expected a 64-character hex nonce.",
        { code: "invalid_request" },
      );
    }
    if (this.requiredToken === undefined) {
      // Only an in-process daemon that was never started (tests) lacks one.
      throw new CliExitCodeError(
        EXIT_CODES.USAGE,
        "This connection daemon has no IPC token to prove.",
        { code: "daemon_auth_failed" },
      );
    }
    const result: HelloResult = {
      proof: computeDaemonProof(this.requiredToken, nonce),
    };
    return { response: { id: request.id, ok: true, result } };
  }

  private async dispatch(
    request: DaemonRequest,
    elicitation: ElicitationChannel,
    signal?: AbortSignal,
  ): Promise<HandleOutcome> {
    // Once shutdown starts, new work is rejected: an op accepted here could
    // otherwise register a live client after disconnectAll's snapshot.
    // Status-style ops stay answerable; a repeated daemon/stop joins the
    // in-flight stop via the memoized promise.
    if (
      this.stopping &&
      request.op !== "ping" &&
      request.op !== "daemon/status" &&
      request.op !== "daemon/stop"
    ) {
      throw new CliExitCodeError(
        EXIT_CODES.UNREACHABLE,
        "Connection daemon is shutting down.",
        { code: "daemon_stopping" },
      );
    }
    switch (request.op) {
      case "ping":
        return {
          response: {
            id: request.id,
            ok: true,
            // `stopping` lets ensureDaemon treat a shutting-down daemon as
            // "about to be gone" (wait for exit, respawn) instead of alive —
            // ping itself always succeeds so status checks never fail.
            result: {
              pong: true,
              pid: process.pid,
              stopping: this.stopping,
              version: DAEMON_VERSION,
            },
          },
        };
      case "connect": {
        const params = request.params as ConnectParams;
        if (!params?.name || !params.serverConfig || !params.serverIdentity) {
          throw new CliExitCodeError(
            EXIT_CODES.USAGE,
            "connect requires name, serverConfig, and serverIdentity",
            { code: "invalid_params" },
          );
        }
        // A replacing connect tears down any previous connection under this
        // name; a call parked on it can never be answered — settle it now.
        this.parks.cancelForConnection(params.name);
        return {
          response: {
            id: request.id,
            ok: true,
            result: await this.registry.connect(params, signal),
          },
        };
      }
      case "disconnect": {
        const params = (request.params ?? {}) as ConnectionNameParams;
        const result = await this.registry.disconnect(
          params.name,
          params.requireExplicit,
        );
        // The connection is gone; a call parked on it can never be answered.
        this.parks.cancelForConnection(result.name);
        return {
          response: { id: request.id, ok: true, result },
        };
      }
      case "connections/list":
        return {
          response: {
            id: request.id,
            ok: true,
            result: {
              connections: await this.registry.annotateAuthProgress(
                this.registry.list(),
              ),
            },
          },
        };
      case "connections/use": {
        const params = (request.params ?? {}) as ConnectionNameParams;
        if (!params.name) {
          throw new CliExitCodeError(
            EXIT_CODES.USAGE,
            "connections/use requires a connection name",
            { code: "invalid_params" },
          );
        }
        return {
          response: {
            id: request.id,
            ok: true,
            result: (
              await this.registry.annotateAuthProgress([
                this.registry.use(params.name),
              ])
            )[0],
          },
        };
      }
      case "connections/show": {
        const params = (request.params ?? {}) as ConnectionNameParams;
        let connection = this.registry.connectionFor(
          params.name,
          params.requireExplicit,
        );
        // Recomputed live from disk (not the connect-time cache and not the
        // client's memory-cached storage): `show` reports the *current*
        // persisted auth state, so an auth/clear, auth/ema-logout, or a
        // web-client re-auth since connect is reflected here.
        let auth = await getLiveConnectionAuthInfo(connection);
        if (connection.pendingAuth === true && auth?.authorized === true) {
          // The out-of-band sign-in completed (tokens are on disk) but no op
          // has revived the entry yet. `connect` tells callers to poll here
          // ("completes automatically after sign-in — check with
          // `connections/show`"), so make that true: run the same revive the
          // first op would, instead of reporting "pending" forever.
          try {
            await this.registry.liveClientFor(
              params.name,
              params.requireExplicit,
            );
          } catch {
            // Revive failed (server unreachable, tokens rejected mid-flight,
            // raced disconnect). Keep show read-only-honest: fall through to
            // the snapshot — the entry stays pending and a later op retries.
          }
          // Re-resolve: a successful revive replaced the client and cleared
          // pendingAuth; a raced disconnect removed the entry (thrown here
          // as the usual unknown-connection error).
          connection = this.registry.connectionFor(
            params.name,
            params.requireExplicit,
          );
          auth = await getLiveConnectionAuthInfo(connection);
        }
        const client = connection.client;
        const result: ConnectionShowResult = {
          name: connection.name,
          serverIdentity: connection.serverIdentity,
          connectedAt: connection.connectedAt,
          lastAccessedAt: connection.lastAccessedAt,
          isMru: true,
          serverInfo: client.getServerInfo(),
          protocolVersion: client.getProtocolVersion(),
          protocolEra: client.getProtocolEra(),
          ...(auth && { auth }),
          ...(connection.pendingAuth && { pendingAuth: true }),
          ...(connection.idleTimeoutMs !== undefined && {
            idleTimeoutMs: connection.idleTimeoutMs,
          }),
          // While sign-in is still in flight, surface the authorize URL so a
          // poller can relay it. Lives on the result (un-redacted), not the
          // error envelope (which would strip its query string). Absent once
          // the helper completes or dies — `pendingAuthUrlFor` checks liveness.
          ...(connection.pendingAuth &&
            (() => {
              const authUrl = this.registry.pendingAuthUrlFor(connection);
              return authUrl ? { authUrl } : {};
            })()),
          capabilities: client.getCapabilities(),
          instructions: client.getInstructions(),
          supportedVersions: client.getDiscoverResult()?.supportedVersions,
          transport: isTerminalStatus(client.getStatus())
            ? "dormant"
            : client.getStatus() === "connecting"
              ? "connecting"
              : "live",
        };
        return {
          response: { id: request.id, ok: true, result },
        };
      }
      case "daemon/status": {
        const status = this.status();
        status.connections = await this.registry.annotateAuthProgress(
          status.connections,
        );
        return {
          response: { id: request.id, ok: true, result: status },
        };
      }
      case "daemon/stop":
        queueMicrotask(() => {
          // A microtask cannot await. doStop waits for in-flight ops and drains
          // queued writes, so the stop reply still goes out.
          this.stop("stop").catch(reportStopFailure);
        });
        return {
          response: { id: request.id, ok: true, result: { stopping: true } },
        };
      case "rpc":
        return {
          response: {
            id: request.id,
            ok: true,
            result: await this.runRpc(
              request.id,
              request.params as RpcParams,
              elicitation,
              signal,
            ),
          },
        };
      case "stream":
        return this.openStream(request.id, request.params as RpcParams);
      case "elicitation/respond":
        return {
          response: {
            id: request.id,
            ok: true,
            result: await this.respondElicitation(
              request.params as ElicitationRespondParams,
            ),
          },
        };
      default:
        throw new CliExitCodeError(
          EXIT_CODES.USAGE,
          `Unknown daemon op: ${(request as DaemonRequest).op}`,
          { code: "unknown_op" },
        );
    }
  }

  private async runRpc(
    requestId: string,
    params: RpcParams,
    elicitation: ElicitationChannel,
    signal?: AbortSignal,
  ): Promise<RpcResult> {
    if (!params?.method) {
      throw new CliExitCodeError(EXIT_CODES.USAGE, "rpc requires a method", {
        code: "invalid_params",
      });
    }
    // Two independent reads of `interactive`, and they differ in the ABSENT
    // case on purpose:
    //   - Parking is opt-in. Park only when the caller *explicitly* says it is
    //     non-interactive (`interactive === false`); an absent field must NOT
    //     park (matching the pre-rename `parkElicitations`-absent default), or
    //     a caller that never announced itself would have its elicitations
    //     silently parked and hang.
    //   - Message audience defaults the other way: absent ⇒ agent-facing. The
    //     raw `params.interactive` (boolean | undefined) is threaded to
    //     `liveClientFor`, and `authRequiredError` treats only `=== true` as a
    //     human — so absent falls to the agent-tuned wording.
    if (params.load !== undefined && params.method !== "tools/call") {
      throw new CliExitCodeError(
        EXIT_CODES.USAGE,
        "--load requires tools/call",
        { code: "invalid_params" },
      );
    }
    // A load run never parks: its elicitations are declined, not relayed
    // (see runLoadOnClient).
    const park = params.interactive === false && params.load === undefined;
    // Resolved before the client is revived: the hold has to cover the revive
    // and the wait in the queue, and parking needs the connection itself.
    const connection = this.registry.connectionFor(
      params.name,
      params.requireExplicit,
    );
    const release = this.registry.hold(connection);
    try {
      return await this.queueRpc(
        connection,
        requestId,
        params,
        park,
        elicitation,
        signal,
      );
    } finally {
      release();
    }
  }

  /** {@link runRpc} once its connection is resolved and held. */
  private async queueRpc(
    connection: LiveConnection,
    requestId: string,
    params: RpcParams,
    park: boolean,
    elicitation: ElicitationChannel,
    signal?: AbortSignal,
  ): Promise<RpcResult> {
    // Resolved in the same synchronous step as the primary client below
    // (`liveClientFor` resolves before its first await), so the extra
    // sessions dial the server the primary is on even if the default
    // connection changes while this run waits in the queue (#2800).
    const openLoadClient =
      params.load !== undefined
        ? this.loadConnectionOpener(params, params.load)
        : undefined;
    const client = await this.registry.liveClientFor(
      params.name,
      params.requireExplicit,
      params.interactive,
    );
    const previous = this.rpcQueues.get(client) ?? Promise.resolve();
    const run = previous.then(() => {
      // The caller hung up while this call sat queued behind another op —
      // don't run work on behalf of a socket that can't receive the result.
      if (signal?.aborted) {
        throw new CliExitCodeError(
          EXIT_CODES.UNREACHABLE,
          "The caller disconnected before this command could run.",
          { code: "caller_gone" },
        );
      }
      if (params.load !== undefined) {
        return this.runLoadOnClient(
          client,
          requestId,
          params,
          params.load,
          openLoadClient,
          elicitation,
          signal,
        );
      }
      return park
        ? this.runRpcParked(client, connection, requestId, params)
        : this.runRpcOnClient(client, requestId, params, elicitation, signal);
    });
    // Keep the queue alive past failures; each caller still sees its own
    // error through `run`.
    this.rpcQueues.set(
      client,
      run.then(
        () => undefined,
        () => undefined,
      ),
    );
    return run;
  }

  /**
   * {@link runMethod} on a live connection's client. A mid-session auth
   * challenge has no terminal here to sign in on, so it is rewritten into an
   * error that says what to run (#3258); every other failure passes through.
   * One that ends an `events/stream` later gets the same message (#3293).
   */
  private async runMethodOn(
    client: InspectorClient,
    methodArgs: Parameters<typeof runMethod>[1],
  ): Promise<MethodOutcome> {
    try {
      return await runMethod(client, methodArgs, {
        ...MCPDO_RUN_OPTIONS,
        describeAuthError: (error) =>
          this.registry.midSessionAuthError(client, error)?.message,
      });
    } catch (error) {
      throw this.registry.midSessionAuthError(client, error) ?? error;
    }
  }

  private async runRpcOnClient(
    client: InspectorClient,
    requestId: string,
    params: RpcParams,
    elicitation: ElicitationChannel,
    signal?: AbortSignal,
  ): Promise<RpcResult> {
    const methodArgs = stripConnectionFields(params);
    this.assertNoParkedCall(client);
    // Backstop against the silent-empty class: `runMethod`'s list states
    // return `[]` without error when the client isn't connected, which would
    // render as "Tools (0)" for a connection that actually dropped. The
    // resolve above revived a dead client, but a drop can still land between
    // that and here (e.g. while queued behind a long op) — fail honestly and
    // let a retry revive it.
    if (isTerminalStatus(client.getStatus())) {
      throw new CliExitCodeError(
        EXIT_CODES.UNREACHABLE,
        "The connection dropped before this command could run; re-run the command to reconnect.",
        { code: "connection_stale" },
      );
    }
    const unwire = wireElicitationBridge(client, elicitation, requestId);
    // When the caller's socket closes mid-call, cancel the in-flight request so
    // the per-client rpc queue isn't wedged behind work nobody is waiting for.
    // Two mechanisms, because a tool call and a plain read cancel differently:
    //   - `cancelToolCall()` runs the MCP cancellation flow for a tool call (it
    //     sends `notifications/cancelled` with a reason) — a no-op otherwise.
    //   - the ambient request signal (#1783) covers *every other* method. A
    //     `resources/read`, a `prompts/get`, any `*/list` the server never
    //     answers would otherwise hold the queue slot forever, wedging the whole
    //     connection for all later commands until a reconnect. Making the
    //     caller's signal the client's ambient request signal threads it into
    //     that request's options, so a caller disconnect aborts it and the slot
    //     frees.
    const onAbort = () => {
      client.cancelToolCall();
    };
    signal?.addEventListener("abort", onAbort, { once: true });
    const clearAmbientSignal = client.setAmbientRequestSignal(signal);
    let outcome;
    try {
      outcome = await this.runMethodOn(client, methodArgs);
    } finally {
      clearAmbientSignal();
      signal?.removeEventListener("abort", onAbort);
      unwire();
    }
    return toRpcResult(outcome, params.method);
  }

  /**
   * `tools/call --load` (#2744): the shared load engine, run here against the
   * daemon's live connection so the front-end makes one round trip for the
   * whole run instead of one per call. It runs inside the per-client rpc
   * queue like any other op, so later commands on this connection wait for
   * it to finish.
   */
  private async runLoadOnClient(
    client: InspectorClient,
    requestId: string,
    params: RpcParams,
    load: LoadOptions,
    openLoadClient: LoadClientOpener | undefined,
    channel: ElicitationChannel,
    signal?: AbortSignal,
  ): Promise<RpcResult> {
    const methodArgs = stripConnectionFields(params);
    this.assertNoParkedCall(client);
    if (isTerminalStatus(client.getStatus())) {
      throw new CliExitCodeError(
        EXIT_CODES.UNREACHABLE,
        "The connection dropped before this command could run; re-run the command to reconnect.",
        { code: "connection_stale" },
      );
    }
    // Many calls share one bridge subscriber, so an elicitation could not be
    // routed back to the call that raised it, and nobody is at the stream to
    // answer one mid-run anyway: cancel each, as the in-process default does.
    const unwire = wireElicitationBridge(
      client,
      autoCancelElicitationChannel,
      requestId,
    );
    // Ends the run early. The caller hanging up is one reason; the connection
    // dropping is the other — every further call would fail at once, turning
    // the rest of the window into a loop of instant failures that holds the
    // queue for nothing. The summary still reports what completed.
    const stop = new AbortController();
    // The in-flight requests get a signal of their own, aborted alongside
    // `stop` but never with the LoadStop: the SDK turns an abort reason into
    // its rejection message (and the cancellation it sends) with `String()`,
    // so a plain-object reason was tallied as "[object Object]" (#2866).
    const abortRequests = new AbortController();
    const onCallerGone = () => {
      stop.abort();
      abortRequests.abort();
    };
    signal?.addEventListener("abort", onCallerGone, { once: true });
    const onStatus = (
      event: TypedEventGeneric<InspectorClientEventMap, "statusChange">,
    ) => {
      if (!isTerminalStatus(event.detail)) return;
      // Named, so the summary says why it stopped (#2835) rather than
      // reading as an interrupt.
      const lost: LoadStop = {
        reason: "connection_lost",
        detail: `the connection went ${event.detail}`,
      };
      stop.abort(lost);
      abortRequests.abort(
        new DOMException(`load run stopped: ${lost.detail}`, "AbortError"),
      );
    };
    client.addEventListener("statusChange", onStatus);
    // In-flight calls abort with the run, not only new ones (#1783).
    const clearAmbientSignal = client.setAmbientRequestSignal(
      abortRequests.signal,
    );
    // Extra sessions this run opened (#2800). The engine disconnects each in
    // its own `finally`; this releases what the daemon set up around them.
    // A `--load-churn` run (#2912) opens one per session, so each is let go
    // as soon as the engine has closed it, not only when the run ends.
    const extras = new Map<InspectorClient, () => void>();
    try {
      // Progress (#2838) goes back over the caller's socket as one-way
      // frames, ahead of the summary.
      const notify = channel.notify?.bind(channel);
      const summary = await runLoadOrFanout(client, methodArgs, load, {
        signal: stop.signal,
        parseToolArgValue,
        ...(load.progressMs !== undefined &&
          notify && {
            progress: {
              everyMs: load.progressMs,
              emit: (progress) =>
                notify({ id: requestId, kind: "load-progress", progress }),
            },
          }),
        ...(openLoadClient && {
          openConnection: async () => {
            // The run's signal reaches the dial too, so a stalled handshake
            // does not hold the queue past Ctrl-C or a dropped primary.
            const extra = await openLoadClient(client, abortRequests.signal);
            // The same treatment as the primary: the caller hanging up
            // aborts the extras' in-flight calls too, and their elicitations
            // are cancelled rather than left pending with nobody to answer.
            const clearExtraSignal = extra.setAmbientRequestSignal(
              abortRequests.signal,
            );
            const unwireExtra = wireElicitationBridge(
              extra,
              autoCancelElicitationChannel,
              requestId,
            );
            extras.set(extra, () => {
              unwireExtra();
              clearExtraSignal();
              this.registry.releaseLoadClient(extra);
            });
            return extra;
          },
          onConnectionClosed: (closed) => {
            extras.get(closed)?.();
            extras.delete(closed);
          },
        }),
      });
      return { kind: "load", summary };
    } finally {
      for (const release of extras.values()) release();
      clearAmbientSignal();
      client.removeEventListener("statusChange", onStatus);
      signal?.removeEventListener("abort", onCallerGone);
      unwire();
    }
  }

  /**
   * The extra-session opener for a `--load-connections` run (#2800) or a
   * `--load-churn` run (#2912), bound
   * to the connection's server config as resolved now, or `undefined` for a
   * single-session run. Checked before the run is queued: over stdio every
   * session would spawn its own server process, testing N isolated servers
   * rather than one server under N sessions, so it is refused exactly as the
   * one-shot CLI refuses it (#2746).
   */
  private loadConnectionOpener(
    params: RpcParams,
    load: LoadOptions,
  ): LoadClientOpener | undefined {
    const churn = load.churn !== undefined;
    const fanout = load.fanout !== undefined && load.fanout.subscribers > 1;
    if (
      !churn &&
      !fanout &&
      (load.connections === undefined || load.connections <= 1)
    ) {
      return undefined;
    }
    const connection = this.registry.connectionFor(
      params.name,
      params.requireExplicit,
    );
    if (!isOAuthCapableServerConfig(connection.serverConfig)) {
      throw new CliExitCodeError(
        EXIT_CODES.USAGE,
        churn
          ? "--load-churn requires an HTTP or SSE connection; over stdio each session would spawn its own server process."
          : fanout
            ? "--load-subscribers above 1 requires an HTTP or SSE connection; over stdio each session would spawn its own server process."
            : "--load-connections above 1 requires an HTTP or SSE connection; over stdio each session would spawn its own server process.",
        { code: "load_flag_conflict" },
      );
    }
    const target = {
      serverConfig: connection.serverConfig,
      ...(connection.serverSettings && {
        serverSettings: connection.serverSettings,
      }),
    };
    return (primary, signal) =>
      this.registry.openLoadClient(target, primary, signal);
  }

  /**
   * A connection with a parked call must not accept new rpcs: the bridge
   * routes elicitations to its oldest subscriber, so a second in-flight call
   * would have its elicitations misdelivered to the parked exchange.
   */
  private assertNoParkedCall(client: InspectorClient): void {
    const parked = this.parks.forClient(client);
    if (parked) {
      throw new CliExitCodeError(
        EXIT_CODES.USAGE,
        `A server elicitation is pending on this connection; answer it first: elicitation/respond ${parked.info.elicitationId} (or --cancel).`,
        { code: "elicitation_pending" },
      );
    }
  }

  /**
   * `rpc` from a non-interactive caller (`RpcParams.interactive` false): run
   * the call racing its completion against the first elicitation. Completion
   * first → ordinary result. Elicitation first → park the still-running call
   * and return `elicitation-pending`; `elicitation/respond` picks it up from
   * there.
   */
  private async runRpcParked(
    client: InspectorClient,
    connection: LiveConnection,
    requestId: string,
    params: RpcParams,
  ): Promise<RpcResult> {
    const methodArgs = stripConnectionFields(params);
    this.assertNoParkedCall(client);
    if (isTerminalStatus(client.getStatus())) {
      throw new CliExitCodeError(
        EXIT_CODES.UNREACHABLE,
        "The connection dropped before this command could run; re-run the command to reconnect.",
        { code: "connection_stale" },
      );
    }
    const channel = new ParkingElicitationChannel();
    const unwire = wireElicitationBridge(client, channel, requestId);
    const outcome: Promise<RpcResult> = (async () => {
      try {
        return toRpcResult(
          await this.runMethodOn(client, methodArgs),
          params.method,
        );
      } finally {
        unwire();
      }
    })();
    const first = await raceCallOrElicitation(outcome, channel);
    if (first.kind === "settled") return first.result;
    if (first.kind === "failed") throw first.error;
    // Parked: the call keeps running with nothing here awaiting it — the
    // eventual settle is picked up by elicitation/respond, or discarded on
    // expiry/teardown. The swallow keeps a discarded failure from becoming
    // an unhandled rejection.
    outcome.catch(() => {});
    const entry = this.parks.add({
      client,
      channel,
      outcome,
      unwire,
      // Cancel the whole call on expiry/teardown, not just its elicitation, so
      // an abandoned tool call can't emit a second prompt that misroutes to a
      // later rpc on this connection (see ParkedCall.cancelCall). Same lever
      // runRpcOnClient uses on caller disconnect.
      cancelCall: () => {
        client.cancelToolCall();
      },
      release: this.registry.hold(connection),
      info: pendingInfo(first.frame, connection.name, {
        method: params.method,
        toolName: params.toolName,
      }),
    });
    return { kind: "elicitation-pending", elicitation: entry.info };
  }

  /**
   * Answer a parked elicitation and pick up what the resumed call does
   * next: its final result, its failure, or another elicitation round
   * (re-parked under a fresh id).
   */
  private async respondElicitation(
    params: ElicitationRespondParams,
  ): Promise<ElicitationRespondResult> {
    if (!params?.elicitationId || typeof params.elicitationId !== "string") {
      throw new CliExitCodeError(
        EXIT_CODES.USAGE,
        "elicitation/respond requires an elicitationId",
        { code: "invalid_params" },
      );
    }
    const action = params.action;
    if (action !== "accept" && action !== "decline" && action !== "cancel") {
      throw new CliExitCodeError(
        EXIT_CODES.USAGE,
        "elicitation/respond action must be accept, decline, or cancel",
        { code: "invalid_params" },
      );
    }
    const entry = this.parks.take(params.elicitationId);
    try {
      if (entry.info.mode === "url") {
        if (action === "decline") {
          // Mirrors the interactive prompt: URL mode has no decline — the
          // user either reports completion (--done) or cancels.
          throw new CliExitCodeError(
            EXIT_CODES.USAGE,
            "A URL elicitation can't be declined — use --done once the linked interaction is finished, or --cancel.",
            { code: "invalid_params" },
          );
        }
        if (params.content !== undefined) {
          throw new CliExitCodeError(
            EXIT_CODES.USAGE,
            "A URL elicitation takes no field values — use --done once the linked interaction is finished.",
            { code: "invalid_params" },
          );
        }
      }
      if (params.content !== undefined && action !== "accept") {
        throw new CliExitCodeError(
          EXIT_CODES.USAGE,
          "Field values are only valid when accepting (omit --decline/--cancel).",
          { code: "invalid_params" },
        );
      }
    } catch (error) {
      // Validation failed after the claim — put the entry back so a
      // corrected respond can still answer it.
      this.parks.rearm(entry, entry.info);
      throw error;
    }
    entry.channel.answer({
      id: entry.channel.pendingFrame()?.id ?? "",
      kind: "elicitation-response",
      elicitationId: entry.info.elicitationId,
      action,
      ...(action === "accept" && entry.info.mode === "form"
        ? { content: params.content ?? {} }
        : {}),
    });
    const { method, toolName, connection } = entry.info;
    const next = await raceCallOrElicitation(entry.outcome, entry.channel);
    if (next.kind === "elicited") {
      const info = this.parks.rearm(
        entry,
        pendingInfo(next.frame, connection, { method, toolName }),
      );
      return {
        method,
        ...(toolName !== undefined && { toolName }),
        outcome: { kind: "elicitation-pending", elicitation: info },
      };
    }
    this.parks.finish(entry);
    if (next.kind === "failed") throw next.error;
    return {
      method,
      ...(toolName !== undefined && { toolName }),
      outcome: next.result,
    };
  }

  private async openStream(
    id: string,
    params: RpcParams,
  ): Promise<HandleOutcome> {
    if (!params?.method) {
      throw new CliExitCodeError(EXIT_CODES.USAGE, "stream requires a method", {
        code: "invalid_params",
      });
    }
    const connection = this.registry.connectionFor(
      params.name,
      params.requireExplicit,
    );
    // Held until the stream stops, or here if it never opens.
    const release = this.registry.hold(connection);
    try {
      return await this.openHeldStream(id, params, release);
    } catch (error) {
      release();
      throw error;
    }
  }

  /** {@link openStream} once its connection is held; `release` lets go. */
  private async openHeldStream(
    id: string,
    params: RpcParams,
    release: () => void,
  ): Promise<HandleOutcome> {
    const client = await this.registry.liveClientFor(
      params.name,
      params.requireExplicit,
      params.interactive,
    );
    const methodArgs = stripConnectionFields(params);
    const outcome = await this.runMethodOn(client, methodArgs);
    if (outcome.kind !== "stream") {
      throw new CliExitCodeError(
        EXIT_CODES.USAGE,
        `Method '${params.method}' is not a stream; use the rpc op.`,
        { code: "use_rpc_op" },
      );
    }
    return {
      response: {
        id,
        ok: true,
        result: { streaming: true, label: outcome.label },
      },
      startStream: (write, end) => {
        // Tie the stream to its connection's lifecycle: when the named
        // connection reaches a terminal state (mcpdo disconnect, a
        // connections/use replacement, or a transport failure), end the
        // stream instead of leaving the caller attached to a stale client
        // until Ctrl-C or daemon idle shutdown.
        const onStatus = (
          event: TypedEventGeneric<InspectorClientEventMap, "statusChange">,
        ) => {
          // The `error` event that follows says whether to wait (below).
          if (event.detail === "error" && outcome.isAwaitingServer?.()) return;
          if (isTerminalStatus(event.detail)) end();
        };
        // A refused token is an `error` status too, but a stream whose own
        // request may be the one refused still has its last line to write, and
        // then ends itself (#3293). Any other error ends it here.
        const onError = (
          event: TypedEventGeneric<InspectorClientEventMap, "error">,
        ) => {
          if (outcome.isAwaitingServer?.() && !terminalFailureOf(event.detail))
            end();
        };
        client.addEventListener("statusChange", onStatus);
        client.addEventListener("error", onError);
        // `end` lets a stream finish on its own (an `events/stream` the
        // server terminated), the same way a terminal connection status does.
        const stop = outcome.start(write, end);
        // Terminal status is persistent state, not just an event: a
        // disconnect completing between runMethod() and the listener
        // install above would never fire statusChange again, leaving the
        // stream open against a dead client. Checking the current status
        // after installing the listener closes both sides of that race.
        if (isTerminalStatus(client.getStatus())) end();
        return () => {
          release();
          client.removeEventListener("statusChange", onStatus);
          client.removeEventListener("error", onError);
          stop();
        };
      },
    };
  }

  /**
   * `mcpdod.lock` is a real lock, not bookkeeping: `O_EXCL`-create it with
   * our pid, and refuse to start while another *live* daemon holds it. A
   * lock left by a dead pid is reclaimed atomically: the stale file is
   * `rename`d aside first, so exactly one contender wins the reclaim and a
   * concurrent starter's freshly-created lock can never be deleted by the
   * read-pid → unlink window of another. If the renamed-aside file turns out
   * to hold a *live* pid (created between our read and the rename), it is
   * restored with a create-only `link` — ownership-preserving, same inode.
   * A lock with *no* pid is only stale once it outlives
   * {@link LOCK_WRITE_GRACE_MS}: younger than that, it belongs to a starter
   * that has created the file but not yet written its pid, so it is treated
   * as held (and restored if already renamed aside) rather than stolen.
   */
  private acquireLock(): void {
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        const fd = fs.openSync(this.lockPath, "wx", 0o600);
        fs.writeSync(fd, `${process.pid}\n`);
        fs.closeSync(fd);
        return;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
        const holder = this.readLockPid();
        if (holder !== undefined && isPidAlive(holder)) {
          throw new Error(
            `Connection daemon lock ${this.lockPath} is held by running pid ${holder}. ` +
              `Use \`mcpdo daemon stop\`, or remove the file if that pid is not an mcpdo daemon.`,
            { cause: error },
          );
        }
        if (
          holder === undefined &&
          lockFileAgeMs(this.lockPath) < LOCK_WRITE_GRACE_MS
        ) {
          // Empty (or unparsable) but young: a concurrent starter is between
          // its O_EXCL create and its pid write. Stealing it here would let
          // both daemons win — treat it as held and retry after a beat. Only
          // a lock still empty past the grace period (a starter that died
          // mid-create) is stale.
          sleepSync(LOCK_RETRY_DELAY_MS);
          continue;
        }
        const claimed = `${this.lockPath}.reclaim.${process.pid}`;
        try {
          fs.renameSync(this.lockPath, claimed);
        } catch {
          // Another contender renamed it first; retry the O_EXCL create.
          continue;
        }
        const claimedPid = this.readPidFile(claimed);
        if (
          (claimedPid !== undefined && isPidAlive(claimedPid)) ||
          (claimedPid === undefined &&
            lockFileAgeMs(claimed) < LOCK_WRITE_GRACE_MS)
        ) {
          // We renamed away a lock that a concurrent starter created between
          // our dead-pid read and the rename — either it already holds a
          // live pid, or it is still empty inside the pid-write grace
          // period (the starter's fd targets this same inode, so its write
          // still lands after the restore). Put it back without breaking
          // that starter's ownership: link() re-creates the path for the
          // same inode and fails (EEXIST) rather than overwriting.
          try {
            fs.linkSync(claimed, this.lockPath);
          } catch {
            // A third contender created a new lock meanwhile; the retry's
            // O_EXCL create / live-pid check decides.
          }
          try {
            fs.unlinkSync(claimed);
          } catch {
            // best-effort temp cleanup
          }
          if (claimedPid === undefined) {
            sleepSync(LOCK_RETRY_DELAY_MS);
            continue;
          }
          throw new Error(
            `Connection daemon lock ${this.lockPath} is held by running pid ${claimedPid}. ` +
              `Use \`mcpdo daemon stop\`, or remove the file if that pid is not an mcpdo daemon.`,
            { cause: error },
          );
        }
        try {
          fs.unlinkSync(claimed);
        } catch {
          // best-effort temp cleanup
        }
      }
    }
    throw new Error(
      `Could not acquire connection daemon lock ${this.lockPath}`,
    );
  }

  private readLockPid(): number | undefined {
    return this.readPidFile(this.lockPath);
  }

  private readPidFile(filePath: string): number | undefined {
    try {
      const pid = Number.parseInt(fs.readFileSync(filePath, "utf8").trim(), 10);
      return Number.isInteger(pid) && pid > 0 ? pid : undefined;
    } catch {
      return undefined;
    }
  }

  private releaseLock(): void {
    // Only release a lock this process still owns: after a reclaim race or
    // an operator's manual cleanup, the path may hold a successor's lock.
    if (this.readLockPid() !== process.pid) return;
    try {
      fs.unlinkSync(this.lockPath);
    } catch {
      // absent is fine
    }
  }

  private removeLockAndSocket(): void {
    try {
      fs.unlinkSync(this.socketPath);
    } catch {
      // absent is fine
    }
    try {
      fs.unlinkSync(getDaemonTokenPath(this.dir));
    } catch {
      // absent is fine
    }
    this.releaseLock();
  }
}

/**
 * The envelope fields a failed request relays to the caller beyond `code` and
 * `message` (#2772). Without them the connection CLI's envelope lost `status`
 * and a 429's structured retry timing on the socket, leaving a script to
 * scrape the prose message.
 */
function relayedEnvelopeFields(
  envelope: Partial<ErrorEnvelope> | undefined,
): RelayedEnvelopeFields {
  return {
    ...(envelope?.status !== undefined && { status: envelope.status }),
    ...(envelope?.method !== undefined && { method: envelope.method }),
    ...(envelope?.retryAfter !== undefined && {
      retryAfter: envelope.retryAfter,
    }),
    ...(envelope?.retryAfterMs !== undefined && {
      retryAfterMs: envelope.retryAfterMs,
    }),
    ...(envelope?.oauthError !== undefined && {
      oauthError: envelope.oauthError,
    }),
    ...(envelope?.oauthErrorDescription !== undefined && {
      oauthErrorDescription: envelope.oauthErrorDescription,
    }),
    ...(envelope?.jsonRpcCode !== undefined && {
      jsonRpcCode: envelope.jsonRpcCode,
    }),
    ...(envelope?.jsonRpcData !== undefined && {
      jsonRpcData: envelope.jsonRpcData,
    }),
  };
}

/** `kill(pid, 0)` liveness probe; EPERM means alive but not ours. */
function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

/**
 * How long a pidless `mcpdod.lock` is presumed to belong to a concurrent
 * starter that is between its O_EXCL create and its pid write, rather than
 * to a starter that died mid-create. Generous against a stalled writer while
 * still reclaiming a genuinely abandoned empty lock promptly.
 */
const LOCK_WRITE_GRACE_MS = 2000;

/** Backoff between lock-acquisition retries while inside the grace period. */
const LOCK_RETRY_DELAY_MS = 100;

/** Age of `filePath` since last write; missing/unstattable counts as stale. */
function lockFileAgeMs(filePath: string): number {
  try {
    return Date.now() - fs.statSync(filePath).mtimeMs;
  } catch {
    return Number.POSITIVE_INFINITY;
  }
}

/** Synchronous sleep — acquireLock() runs in the sync startup path. */
function sleepSync(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

function stripConnectionFields(
  params: RpcParams,
): MethodArgs & { method: string } {
  // `format` is a frontend-only output concern; forwarding it would make
  // runMethod's `format === "json"` branch collect app info (an extra
  // resources/read) whose result the frontend discards. `interactive` is
  // daemon routing (elicitation parking, message audience), not a method
  // argument. `load` is consumed by runLoadOnClient, never by runMethod.
  const { name, requireExplicit, format, interactive, load, method, ...rest } =
    params;
  void name;
  void requireExplicit;
  void format;
  void interactive;
  void load;
  return { method, ...rest };
}

/** Convert a `runMethod` outcome into the serializable `rpc` result. */
function toRpcResult(
  outcome: Awaited<ReturnType<typeof runMethod>>,
  method: string,
): RpcResult {
  if (outcome.kind === "stream") {
    throw new CliExitCodeError(
      EXIT_CODES.USAGE,
      `Method '${method}' is a stream; use the stream op.`,
      { code: "use_stream_op" },
    );
  }
  if (outcome.kind === "ndjson") {
    return {
      kind: "ndjson",
      lines: outcome.lines,
      summary: outcome.summary,
      exitCode: outcome.exitCode,
    };
  }
  return {
    kind: "result",
    result: outcome.result,
    appInfo: outcome.appInfo,
  };
}

/** Project one elicitation frame into the caller-facing pending payload. */
function pendingInfo(
  frame: ElicitationRequestFrame,
  connectionName: string,
  call: { method: string; toolName?: string },
): Omit<ElicitationPendingInfo, "expiresAt"> {
  return {
    elicitationId: frame.elicitationId,
    connection: connectionName,
    method: call.method,
    ...(call.toolName !== undefined && { toolName: call.toolName }),
    mode: frame.mode,
    message: frame.message,
    ...(frame.requestedSchema !== undefined && {
      requestedSchema: frame.requestedSchema,
    }),
    ...(frame.url !== undefined && { url: frame.url }),
    origin: frame.origin,
  };
}

type CallOrElicitation =
  | { kind: "settled"; result: RpcResult }
  | { kind: "failed"; error: unknown }
  | { kind: "elicited"; frame: ElicitationRequestFrame };

/**
 * Race a (possibly parked) call's completion against its next elicitation.
 * Both parking sites — the original `rpc` and each `elicitation/respond`
 * round — end in exactly this decision.
 */
function raceCallOrElicitation(
  outcome: Promise<RpcResult>,
  channel: ParkingElicitationChannel,
): Promise<CallOrElicitation> {
  return Promise.race([
    outcome.then(
      (result): CallOrElicitation => ({ kind: "settled", result }),
      (error): CallOrElicitation => ({ kind: "failed", error }),
    ),
    channel
      .waitForElicitation()
      .then((frame): CallOrElicitation => ({ kind: "elicited", frame })),
  ]);
}
