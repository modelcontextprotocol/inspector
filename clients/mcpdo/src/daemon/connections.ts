/**
 * The daemon's registry of live MCP connections (`ConnectionRegistry`) and the
 * helpers it uses to open, name and inspect them. It also arms the idle timer
 * that shuts the daemon down once the last connection has gone, so a
 * background daemon does not outlive its use, and closes a connection whose
 * own `--idle-timeout` ran out (see connection-expiry.ts).
 */

import { InspectorClient } from "@inspector/core/mcp/index.js";
import type { InspectorClientEnvironment } from "@inspector/core/mcp/types.js";
import {
  DEFAULT_ELICIT_CAPABILITY,
  eraToVersionNegotiation,
  isTerminalStatus,
  type ElicitCapabilityMode,
  type InspectorClientOptions,
  type InspectorServerSettings,
  type MCPServerConfig,
} from "@inspector/core/mcp/types.js";
import {
  createGuardedFetch,
  createProxyFetch,
  createTransportNode,
} from "@inspector/core/mcp/node/index.js";
import {
  buildOAuthConnectionState,
  ConsoleNavigation,
  hasPersistedOAuthServerState,
  isServerOAuthConfigured,
  MutableRedirectUrlProvider,
  protocolFromOAuthConfig,
} from "@inspector/core/auth/index.js";
import {
  AccessTokenRejectedError,
  findNestedAuthError,
} from "@inspector/core/auth/challenge.js";
import type { OAuthConnectionState } from "@inspector/core/auth/types.js";
import { NodeOAuthStorage } from "@inspector/core/auth/node/index.js";
import { resetNodeOAuthStorageCache } from "@inspector/core/auth/node/storage-node.js";
import {
  DEFAULT_RUNNER_OAUTH_CALLBACK_URL,
  formatRunnerOAuthRedirectUrl,
  parseRunnerOAuthCallbackUrl,
} from "@inspector/core/auth/node/runner-oauth-callback.js";
import {
  buildRunnerClientAuthOptions,
  isOAuthCapableServerConfig,
  loadRunnerClientConfig,
} from "@inspector/core/client/runner.js";
import { readInspectorVersion } from "@inspector/core/node/version.js";
import { CLI_CONNECTION_TIMEOUT_REMEDY } from "@inspector/core/cli/handlers/connect-timeout.js";
import { cleanRoots } from "@inspector/core/mcp/serverList.js";
import {
  AuthRecoveryRequiredError,
  isUnauthorizedError,
} from "@inspector/core/auth/index.js";
import { isEmaClientNotConfiguredError } from "@inspector/core/auth/ema/clientConfigError.js";
import { readLivePendingAuthMarker } from "../connection/auth-helper.js";
import {
  formatReconnectCommand,
  redactUrls,
  type ReopenRecord,
} from "../connection/reconnect-command.js";
import {
  CliExitCodeError,
  EXIT_CODES,
} from "@inspector/core/cli/error-handler.js";
import { formatIdleTimeout } from "../connection/idle-timeout.js";
import { ConnectionExpiry } from "./connection-expiry.js";
import { ExpiredConnections } from "./expired-connections.js";
import type {
  DisconnectResult,
  ConnectionAuthInfo,
  ConnectionInfo,
  ConnectParams,
} from "./protocol.js";

const CONNECTION_CLIENT_NAME = "inspector-cli";

/** Default idle timeout after the last connection disconnects (~60s). */
export const DEFAULT_IDLE_MS = 60_000;

type LiveConnection = {
  name: string;
  serverIdentity: string;
  connectedAt: number;
  lastAccessedAt: number;
  client: InspectorClient;
  /** Retained for `connections/show`'s live auth recompute. */
  serverConfig: MCPServerConfig;
  serverSettings?: InspectorServerSettings;
  /** Connect-time snapshot (see {@link ConnectionInfo.auth}). */
  auth?: ConnectionAuthInfo;
  /**
   * Auth-pending intent entry (see {@link ConnectionInfo.pendingAuth}):
   * registered with a never-connected client while the detached auth helper
   * completes sign-in out of band. Cleared by the first successful revive.
   */
  pendingAuth?: boolean;
  /** See {@link ConnectParams.idleTimeoutMs}. */
  idleTimeoutMs?: number;
};

/**
 * In-memory registry of live MCP connections owned by the daemon.
 */
export class ConnectionRegistry {
  private readonly connections = new Map<string, LiveConnection>();
  /**
   * How each name was last opened, for {@link reconnectCommand}. Kept apart
   * from {@link connections} and not cleared on disconnect, so "isn't
   * connected" can still name the right command.
   */
  private readonly reopenRecords = new Map<string, ReopenRecord | undefined>();
  private mruName: string | null = null;
  private idleTimer: ReturnType<typeof setTimeout> | null = null;
  /** Absolute deadline for idle shutdown while the timer is armed. */
  private idleDeadline: number | null = null;
  private onIdle: (() => void) | null = null;
  private readonly idleMs: number;
  private readonly expiry = new ConnectionExpiry<LiveConnection>(
    (connection) => {
      // void: a timer cannot await; `expire` ends in `safeDisconnect`, which
      // swallows a failed transport close.
      void this.expire(connection);
    },
  );
  private readonly expired: ExpiredConnections;

  /** `expiredPath` is where expired connections are recorded across daemons. */
  constructor(idleMs: number = DEFAULT_IDLE_MS, expiredPath?: string) {
    this.idleMs = idleMs;
    this.expired = new ExpiredConnections(expiredPath);
  }

  /** Pick up the connections that expired under an earlier daemon (#3329). */
  loadExpired(): void {
    this.expired.load();
    for (const { name, reopen, wasDefault } of this.expired.list()) {
      this.reopenRecords.set(name, reopen);
      // Still the default, as it was under the daemon that closed it: a
      // command that names none hears of the expiry instead of "No open
      // connections".
      if (wasDefault === true) this.mruName = name;
    }
  }

  /**
   * Keep the connection `client` belongs to from idling out until the returned
   * function is called. Keyed by the client an operation is about to use, not
   * by the name it asked for: a replacing connect may have run ahead of it.
   */
  hold(client: InspectorClient): () => void {
    const connection = this.connectionOf(client);
    return connection ? this.expiry.hold(connection) : () => {};
  }

  /** The registered connection running on `client`, if it still is one. */
  private connectionOf(client: InspectorClient): LiveConnection | undefined {
    return [...this.connections.values()].find(
      (candidate) => candidate.client === client,
    );
  }

  /** `connection`'s idle interval ran out: close it as a disconnect would. */
  private async expire(connection: LiveConnection): Promise<void> {
    const { name, idleTimeoutMs } = connection;
    await this.withNameLock(name, async () => {
      // An operation may have started, or a disconnect or replacing connect
      // finished, while this waited for the lock.
      if (idleTimeoutMs === undefined || !this.expiry.isDue(connection)) return;
      const reopen = this.reopenRecords.get(name);
      const wasMru = this.mruName === name;
      const closing = this.disconnectLocked(name);
      // Not promoted to another connection, as a disconnect would: a command
      // that names none would silently go to a different server.
      if (wasMru) this.mruName = name;
      this.expired.add({
        name,
        idleTimeoutMs,
        ...(reopen && { reopen }),
        ...(wasMru && { wasDefault: true }),
      });
      await closing;
    });
  }

  /** Register a callback invoked when the idle timer fires with no connections. */
  setIdleHandler(handler: (() => void) | null): void {
    this.onIdle = handler;
  }

  /**
   * Per-name serialization for connect/disconnect. Both hold `connections`
   * state across awaits; two simultaneous connects for the same
   * previously-unused name would otherwise both pass the reconnect check and
   * race through `connections.set`, leaving the loser's live client
   * untracked and undisconnectable.
   */
  private readonly nameLocks = new Map<string, Promise<void>>();

  /**
   * Set by {@link disconnectAll} (daemon shutdown). A connect that was
   * in-flight when the shutdown snapshot was taken — e.g. one that outlived
   * the bounded quiesce grace — must not register a live client afterwards:
   * nothing would ever disconnect it once the daemon exits.
   */
  private closed = false;

  /**
   * Extra `--load-connections` sessions (#2800) currently open. They belong
   * to the load run that opened them, which closes them when it ends, and are
   * never entered in {@link connections}: `connections/list` does not show
   * them and idle accounting does not count them (a run only happens on a
   * registered connection, which already holds the idle timer off). They are
   * tracked here only so that a daemon shutdown mid-run closes them too.
   */
  private readonly loadClients = new Set<InspectorClient>();

  private async withNameLock<T>(
    name: string,
    fn: () => Promise<T>,
  ): Promise<T> {
    const prev = this.nameLocks.get(name) ?? Promise.resolve();
    let release!: () => void;
    const current = new Promise<void>((resolve) => (release = resolve));
    this.nameLocks.set(name, current);
    await prev;
    try {
      return await fn();
    } finally {
      release();
      if (this.nameLocks.get(name) === current) this.nameLocks.delete(name);
    }
  }

  /**
   * Connects currently in flight (past {@link connectLocked} entry, not yet
   * registered or failed). The idle timer must not fire while one is
   * pending: a *different* name's failed connect (or a disconnect) would
   * otherwise re-arm the timer and stop the daemon under a valid connect
   * still awaiting `client.connect()`.
   */
  private pendingConnects = 0;

  /**
   * Arm the idle shutdown timer when there are no connections and no
   * connects in flight. Called at daemon start so a spawn that never
   * connects still self-reaps, and after a failed connect/disconnect that
   * left the registry empty.
   */
  armIdleTimerIfEmpty(): void {
    if (this.closed) return;
    if (this.connections.size === 0 && this.pendingConnects === 0) {
      this.armIdleTimer();
    }
  }

  list(): ConnectionInfo[] {
    return [...this.connections.values()]
      .map((s) => ({
        name: s.name,
        serverIdentity: s.serverIdentity,
        connectedAt: s.connectedAt,
        lastAccessedAt: s.lastAccessedAt,
        isMru: s.name === this.mruName,
        protocolEra: s.client.getProtocolEra(),
        ...(s.auth && { auth: s.auth }),
        ...(s.pendingAuth && { pendingAuth: true }),
        ...(s.idleTimeoutMs !== undefined && {
          idleTimeoutMs: s.idleTimeoutMs,
        }),
      }))
      .sort((a, b) => b.lastAccessedAt - a.lastAccessedAt);
  }

  /**
   * Annotate pending-auth entries whose out-of-band sign-in has completed:
   * a disk check only (no dial, no MRU touch), setting
   * {@link ConnectionInfo.pendingAuthSignedIn} and refreshing `auth` to the
   * live disk state so the echo isn't the contradictory "pending +
   * authorized: false". Used by the read-only echoes (`connections/list`,
   * `connections/use`, `daemon/status`); `connections/show` goes further and
   * revives (see the show handler).
   */
  async annotateAuthProgress(
    infos: ConnectionInfo[],
  ): Promise<ConnectionInfo[]> {
    for (const info of infos) {
      if (info.pendingAuth !== true) continue;
      const connection = this.connections.get(String(info.name));
      if (!connection) continue;
      const auth = await getLiveConnectionAuthInfo(connection);
      if (auth?.authorized === true) {
        info.pendingAuthSignedIn = true;
        info.auth = auth;
      }
    }
    return infos;
  }

  /** Change the default; one that had expired stops being it for good. */
  private setMru(name: string | null): void {
    this.mruName = name;
    this.expired.clearDefault();
  }

  getMruName(): string | null {
    return this.mruName;
  }

  connectionCount(): number {
    return this.connections.size;
  }

  /**
   * Resolve a connection by explicit name or MRU. Throws {@link CliExitCodeError}
   * when missing / ambiguous under CI rules.
   */
  resolve(
    name: string | undefined,
    requireExplicit: boolean | undefined,
  ): LiveConnection {
    const implicit = !name;
    if (!name) {
      if (requireExplicit) {
        throw new CliExitCodeError(
          EXIT_CODES.USAGE,
          "Explicit --connection / @name is required in non-interactive mode.",
          { code: "connection_required" },
        );
      }
      if (!this.mruName) {
        throw new CliExitCodeError(
          EXIT_CODES.USAGE,
          "No open connections. Connect first (e.g. mcpdo servers/list, mcpdo connect <entry>).",
          { code: "no_connection" },
        );
      }
      name = this.mruName;
    }
    const connection = this.connections.get(name);
    const expired = connection ? undefined : this.expired.get(name);
    if (expired) {
      throw new CliExitCodeError(
        EXIT_CODES.USAGE,
        `Connection '${redactUrls(name)}' expired: it was closed after ` +
          `${formatIdleTimeout(expired.idleTimeoutMs)} without a command (--idle-timeout). ` +
          (implicit && this.connections.size > 0
            ? "It was the default; to use another open connection, name it with @name. "
            : "") +
          `Reconnecting starts a new session, so restore any server state you ` +
          `still need. To reconnect, run:\n${this.reconnectCommand(name)}`,
        { code: "connection_expired" },
      );
    }
    if (!connection) {
      throw new CliExitCodeError(
        EXIT_CODES.USAGE,
        `Connection '${redactUrls(name)}' isn't connected. Before using it you must connect using:\n${this.reconnectCommand(name)}`,
        { code: "connection_not_found" },
      );
    }
    return connection;
  }

  /**
   * The `mcpdo connect` command line that reopens connection `name`. Every
   * message that tells the user to reconnect gets it here.
   */
  private reconnectCommand(
    name: string,
    options?: { relogin?: boolean },
  ): string {
    return formatReconnectCommand(name, this.reopenRecords.get(name), options);
  }

  touch(name: string): void {
    const connection = this.connections.get(name);
    if (!connection) return;
    connection.lastAccessedAt = Date.now();
    this.setMru(name);
    this.clearIdleTimer();
    this.expiry.touch(connection);
  }

  /**
   * Resolve a connection for an RPC/stream/show, touch MRU, and return the
   * live connection (name/serverIdentity/timestamps plus the client).
   */
  connectionFor(
    name: string | undefined,
    requireExplicit: boolean | undefined,
  ): LiveConnection {
    const connection = this.resolve(name, requireExplicit);
    this.touch(connection.name);
    return connection;
  }

  /**
   * Resolve a connection for an RPC/stream, touch MRU, and return its client.
   */
  clientFor(
    name: string | undefined,
    requireExplicit: boolean | undefined,
  ): InspectorClient {
    return this.connectionFor(name, requireExplicit).client;
  }

  /**
   * Like {@link clientFor}, but guarantees the returned client's transport is
   * live, transparently re-dialing when it has settled into a terminal state.
   *
   * The registry entry represents user intent — "I connected; it's mine until
   * I disconnect" — while the `InspectorClient` inside it is a disposable
   * transport artifact. A long-held connection's transport can die without any
   * user action (the server expires its session, drops the SSE stream, or a
   * stdio child exits), so ops resolve their client through here and the dead
   * client is replaced with a freshly dialed one on demand. Stored credentials
   * (refresh token → new access token) make the revive silent; the user is
   * only involved when re-auth genuinely needs them (`auth_required`, e.g. a
   * missing/expired refresh token). No background retry loop: a connection
   * nobody is using costs nothing, matching increasingly session-less servers.
   *
   * On revive failure the registry entry is kept — the intent persists, and
   * the next op simply tries again.
   */
  async liveClientFor(
    name: string | undefined,
    requireExplicit: boolean | undefined,
    interactive?: boolean,
  ): Promise<InspectorClient> {
    const connection = this.connectionFor(name, requireExplicit);
    if (!isTerminalStatus(connection.client.getStatus())) {
      return connection.client;
    }
    return this.withNameLock(connection.name, () =>
      this.reviveLocked(connection.name, interactive),
    );
  }

  private async reviveLocked(
    name: string,
    interactive?: boolean,
  ): Promise<InspectorClient> {
    this.assertOpen();
    // Re-resolve under the lock: a disconnect or replacing connect queued
    // ahead of this revive changes what the name means (or removes it).
    const connection = this.resolve(name, true);
    if (!isTerminalStatus(connection.client.getStatus())) {
      // A queued sibling op already revived it.
      return connection.client;
    }
    const release = this.expiry.hold(connection);
    try {
      return await this.redial(connection, interactive);
    } finally {
      release();
    }
  }

  /** Replace a dead client with a freshly dialed one, in place. */
  private async redial(
    connection: LiveConnection,
    interactive?: boolean,
  ): Promise<InspectorClient> {
    const dead = connection.client;
    let client: InspectorClient;
    try {
      client = await this.dial(connection);
    } catch (error) {
      if (
        error instanceof CliExitCodeError &&
        error.envelope?.code === "auth_required"
      ) {
        throw this.authRequiredError(connection, interactive, error);
      }
      throw error;
    }
    // Free the dead client's resources (child process reaping, timers);
    // best-effort, its transport is already gone.
    await safeDisconnect(dead);
    if (this.closed) {
      // Shutdown ran while dialing; disconnectAll's snapshot already passed
      // this entry, so registering the fresh client would leak it past exit.
      await safeDisconnect(client);
      this.assertOpen();
    }
    connection.client = client;
    connection.lastAccessedAt = Date.now();
    // A successful revive is the completion of any out-of-band sign-in.
    delete connection.pendingAuth;
    // Refresh the auth snapshot `connections/list`/`use` report — the revive
    // may have rotated tokens.
    const auth = await getConnectionAuthInfo(client);
    if (auth) {
      connection.auth = auth;
    } else {
      delete connection.auth;
    }
    return client;
  }

  /**
   * The live authorize URL for a pending connection, or undefined. Keyed by
   * the server URL (the OAuth marker key — see auth-helper.ts
   * `obtainPendingAuthUrl`); stdio configs have no URL to key on and so never
   * carry one. "Live" means the detached auth helper is still running and the
   * marker is unexpired (see `readLivePendingAuthMarker`): a completed or
   * crashed sign-in returns undefined, which is the discriminator between a
   * sign-in still in flight and a genuine credential lapse.
   */
  pendingAuthUrlFor(connection: LiveConnection): string | undefined {
    const cfg = connection.serverConfig;
    if (!("url" in cfg) || typeof cfg.url !== "string" || cfg.url === "") {
      return undefined;
    }
    return readLivePendingAuthMarker(cfg.url)?.url;
  }

  /**
   * Compose the `auth_required` error a failed silent revive raises, picking
   * the message by *why* it failed and *who* is reading it:
   *
   * - **Sign-in still pending** (`pendingAuth` + a live auth-helper marker):
   *   the out-of-band flow the user was handed hasn't completed. The sign-in
   *   URL is NOT embedded here — `connect` is the one reliable place it
   *   surfaces with the right turn discipline (paste-as-last, end-turn), and
   *   `connections/show @name` re-displays it the same way. So this error only
   *   names the command to run; it never relays the URL itself, which keeps
   *   the relay in one place instead of smeared across every RPC. An agent
   *   (non-interactive) is told, as the message's last line, to run
   *   `connections/show @name` if it needs to show the link again; a human
   *   reads it from `connect` / `connections/show` and gets a terse pointer.
   * - **Credentials lapsed** (no pending flow in flight): the stored tokens
   *   could not be refreshed — re-run `mcpdo connect`. Unchanged wording.
   */
  private authRequiredError(
    connection: LiveConnection,
    interactive: boolean | undefined,
    cause: CliExitCodeError,
  ): CliExitCodeError {
    const name = connection.name;
    // A live sign-in marker is what distinguishes "flow in flight" from
    // "credentials lapsed"; we branch on its presence but no longer relay the
    // URL out of this error (connect / connections/show own that).
    const signInInFlight =
      connection.pendingAuth === true &&
      this.pendingAuthUrlFor(connection) !== undefined;
    if (signInInFlight) {
      const message =
        interactive === true
          ? `Connection '${name}' sign-in is still pending. To see details, run:\n  mcpdo connections/show @${name}`
          : `Connection '${name}' is not authenticated yet — sign-in is still pending; ` +
            `the user must finish signing in. To display the sign-in link again ` +
            `if you need it, run:\n  mcpdo connections/show @${name}`;
      return new CliExitCodeError(EXIT_CODES.AUTH_REQUIRED, message, {
        code: "auth_required",
      });
    }
    // Silent revive is out of credentials with nothing in flight; only now
    // does the user need to act. The front-end `connect` command runs the
    // interactive flow.
    return new CliExitCodeError(
      EXIT_CODES.AUTH_REQUIRED,
      `Connection '${redactUrls(name)}' needs re-authentication — stored credentials could not be refreshed ` +
        `(${cause.message}). To sign in again, run:\n${this.reconnectCommand(name)}`,
      { code: "auth_required" },
    );
  }

  /**
   * The error to report when a live connection's server challenged a request
   * for authorization the daemon cannot run, or `undefined` when `error` is
   * something else (#3258). Core's own message (`Interactive auth recovery
   * required`) names neither what is missing nor what to do about it.
   *
   * - **The token lacks a scope** (`insufficient_scope`): its own code, since
   *   signing in again with the same `oauth.scopes` would not fix it.
   * - **The token was refused** and could not be refreshed: `auth_required`,
   *   as when a revive runs out of credentials.
   *
   * Both remedies go through `mcpdo connect`, which replaces this connection
   * and re-reads the stored tokens. Retrying the op instead is not enough: a
   * client left `connected` by the challenge keeps the tokens it has.
   */
  midSessionAuthError(
    client: InspectorClient,
    error: unknown,
  ): CliExitCodeError | undefined {
    const authError = findNestedAuthError(error);
    // A refused enterprise token keeps its own error (#3256): it already says
    // what is wrong, and no reconnect would fix it.
    if (!authError || authError instanceof AccessTokenRejectedError) {
      return undefined;
    }
    const connection = this.connectionOf(client);
    // Disconnected or replaced while the call ran: there is no name to give.
    if (!connection) return undefined;
    const { name } = connection;
    const challenge = authError.authChallenge;
    const status = challenge.raw?.httpStatus;
    if (challenge.reason !== "insufficient_scope") {
      return new CliExitCodeError(
        EXIT_CODES.AUTH_REQUIRED,
        `Connection '${redactUrls(name)}' needs re-authentication — the server refused its ` +
          `credentials (${challenge.message ?? challenge.reason}). To sign in ` +
          `again, run:\n${this.reconnectCommand(name)}`,
        { code: "auth_required", ...(status !== undefined && { status }) },
      );
    }
    const missing = challenge.requiredScopes ?? [];
    // The connection's scopes plus the missing ones. Not every path computes
    // it; without it the missing scopes are to be added, never substituted,
    // since a replacement would drop the scopes the connection already needs.
    const wanted = challenge.authorizationScopes ?? [];
    const need =
      missing.length === 0
        ? "OAuth scopes the server did not name"
        : `${missing.length === 1 ? "scope" : "scopes"}: ${missing.join(", ")}`;
    const setting =
      wanted.length === 0
        ? `Add ${missing.length === 1 ? "it" : "them"} to oauth.scopes in`
        : `Set oauth.scopes to "${wanted.join(" ")}" in`;
    return new CliExitCodeError(
      EXIT_CODES.AUTH_REQUIRED,
      `This operation needs additional ${need}. ${setting} the server's ` +
        `catalog entry, then run:\n${this.reconnectCommand(name, { relogin: true })}`,
      {
        code: "insufficient_scope",
        ...(status !== undefined && { status }),
      },
    );
  }

  /**
   * Build a client for a server config and connect it, using whatever
   * credentials are on disk (silent: interactive login runs in the front-end,
   * never here). Shared by first connect and revive. Auth failures — including
   * SDK token-exchange mistakes that mean "needs a full re-auth" — map to an
   * `auth_required` envelope; every failure path tears the client down.
   */
  private async dial(
    params: {
      serverConfig: MCPServerConfig;
      serverSettings?: InspectorServerSettings;
    },
    signal?: AbortSignal,
    shareOAuthWith?: InspectorClient,
  ): Promise<InspectorClient> {
    // Front-end authorize / auth/clear write oauth.json in another process.
    // Drop the daemon's cached store so this dial re-reads disk — except for
    // a session that shares a live client's storage (see openLoadClient),
    // which must see that client's tokens, not a fresh snapshot of the disk.
    if (!shareOAuthWith) resetNodeOAuthStorageCache();

    const client = await createConnectionClient(
      params.serverConfig,
      params.serverSettings,
      shareOAuthWith && clientOAuthStorage.get(shareOAuthWith),
    );

    try {
      // Race the connect against caller hang-up: when the requesting
      // socket closes mid-dial (Ctrl-C, frontend crash) the daemon must
      // not keep the attempt alive — with `--connect-timeout 0` it would
      // otherwise pin `pendingConnects` (blocking idle shutdown) or
      // register a connection the user cancelled. On abort the shared
      // catch below tears the client down, which also cancels the
      // still-in-flight connect.
      await withAbort(() => client.connect(), signal, connectCancelledError);
    } catch (error) {
      await safeDisconnect(client);
      if (isConnectionAuthRequiredError(error)) {
        throw new CliExitCodeError(
          EXIT_CODES.AUTH_REQUIRED,
          error instanceof Error ? error.message : String(error),
          { code: "auth_required" },
        );
      }
      throw error;
    }
    return client;
  }

  /**
   * Open one extra session for a `--load-connections` run (#2800): a fresh
   * client built from a connection's stored server config and settings
   * (captured by the caller when it resolved the primary), dialed the way a
   * revive dials — stored credentials only, so an extra never starts an
   * interactive sign-in mid-run. Aborting `signal` cancels a dial still in
   * progress.
   *
   * The extra shares `primary`'s OAuth storage rather than a fresh one. That
   * storage is load-once and memory-authoritative, so separate instances
   * would each hold their own token snapshot: a refresh-token rotation in
   * one session would leave its siblings, and the primary after the run,
   * holding a token the authorization server has already invalidated. The caller owns the returned client and must hand it to
   * {@link releaseLoadClient} once it has disconnected it. A failed dial
   * leaves nothing behind.
   */
  async openLoadClient(
    target: {
      serverConfig: MCPServerConfig;
      serverSettings?: InspectorServerSettings;
    },
    primary: InspectorClient,
    signal?: AbortSignal,
  ): Promise<InspectorClient> {
    this.assertOpen();
    const client = await this.dial(target, signal, primary);
    if (this.closed) {
      // Shutdown ran while dialing, past the point where it closes these.
      await safeDisconnect(client);
      this.assertOpen();
    }
    this.loadClients.add(client);
    return client;
  }

  /** Stop tracking an extra session its load run has closed. */
  releaseLoadClient(client: InspectorClient): void {
    this.loadClients.delete(client);
  }

  use(name: string): ConnectionInfo {
    const connection = this.resolve(name, true);
    this.touch(connection.name);
    return {
      name: connection.name,
      serverIdentity: connection.serverIdentity,
      connectedAt: connection.connectedAt,
      lastAccessedAt: connection.lastAccessedAt,
      isMru: true,
      protocolEra: connection.client.getProtocolEra(),
      ...(connection.auth && { auth: connection.auth }),
      ...(connection.pendingAuth && { pendingAuth: true }),
      ...(connection.idleTimeoutMs !== undefined && {
        idleTimeoutMs: connection.idleTimeoutMs,
      }),
    };
  }

  async connect(
    params: ConnectParams,
    signal?: AbortSignal,
  ): Promise<ConnectionInfo> {
    return this.withNameLock(params.name, () =>
      this.connectLocked(params, signal),
    );
  }

  private async connectLocked(
    params: ConnectParams,
    signal?: AbortSignal,
  ): Promise<ConnectionInfo> {
    this.assertOpen();
    this.clearIdleTimer();
    this.pendingConnects++;

    try {
      // Caller may already be gone (e.g. Ctrl-C while queued on the name
      // lock); don't start dialing on behalf of nobody.
      if (signal?.aborted) throw connectCancelledError();

      if (this.connections.has(params.name)) {
        // Reconnect: tear down the previous client first.
        await this.disconnectLocked(params.name);
      }

      let client: InspectorClient;
      let pendingAuth = false;
      try {
        client = await this.dial(params, signal);
      } catch (error) {
        if (
          !params.pendingOnAuthRequired ||
          !(error instanceof CliExitCodeError) ||
          error.envelope?.code !== "auth_required"
        ) {
          throw error;
        }
        // Sign-in is completing out of band (detached auth helper).
        // Register the intent anyway with a never-connected client: its
        // status is "disconnected" (terminal), so the first op after tokens
        // land goes through liveClientFor → revive and dials with the fresh
        // credentials — the entry self-completes on use.
        client = await createConnectionClient(
          params.serverConfig,
          params.serverSettings,
        );
        pendingAuth = true;
      }

      const now = Date.now();
      // Pending entries snapshot as unauthorized OAuth: the whole point is
      // that tokens aren't in storage yet.
      const auth: ConnectionAuthInfo | undefined = pendingAuth
        ? { method: "oauth", authorized: false }
        : await getConnectionAuthInfo(client);
      if (this.closed) {
        // Shutdown proceeded past its bounded quiesce grace while this
        // connect was still in flight; the disconnectAll snapshot has already
        // run, so registering now would leak a live transport/child process
        // past daemon exit. Tear the fresh client down instead.
        await safeDisconnect(client);
        this.assertOpen();
      }
      if (signal?.aborted) {
        // Caller hung up after the connect completed but before
        // registration; keeping the client would leak a live connection
        // nobody asked to retain.
        await safeDisconnect(client);
        throw connectCancelledError();
      }
      const { idleTimeoutMs } = params;
      const connection: LiveConnection = {
        name: params.name,
        serverIdentity: params.serverIdentity,
        connectedAt: now,
        lastAccessedAt: now,
        client,
        serverConfig: params.serverConfig,
        ...(params.serverSettings && { serverSettings: params.serverSettings }),
        ...(auth && { auth }),
        ...(pendingAuth && { pendingAuth: true }),
        ...(idleTimeoutMs !== undefined && { idleTimeoutMs }),
      };
      this.connections.set(params.name, connection);
      if (idleTimeoutMs !== undefined) {
        this.expiry.start(connection, idleTimeoutMs);
      }
      this.reopenRecords.set(params.name, params.reopen);
      this.expired.delete(params.name);
      this.setMru(params.name);

      return {
        name: params.name,
        serverIdentity: params.serverIdentity,
        connectedAt: now,
        lastAccessedAt: now,
        isMru: true,
        protocolEra: client.getProtocolEra(),
        ...(auth && { auth }),
        ...(pendingAuth && { pendingAuth: true }),
        ...(idleTimeoutMs !== undefined && { idleTimeoutMs }),
      };
    } finally {
      this.pendingConnects--;
      // Re-arm on any exit. On success the registered connection makes this
      // a no-op; on failure (createConnectionClient, reconnect disconnect,
      // client.connect, …) it restores self-reaping — but only once no other
      // connect is still in flight.
      this.armIdleTimerIfEmpty();
    }
  }

  async disconnect(
    name: string | undefined,
    requireExplicit: boolean | undefined,
  ): Promise<DisconnectResult> {
    const connectionName = this.resolve(name, requireExplicit).name;
    return this.withNameLock(connectionName, () =>
      this.disconnectLocked(connectionName),
    );
  }

  private async disconnectLocked(
    connectionName: string,
  ): Promise<DisconnectResult> {
    // Re-resolve under the lock: a queued duplicate disconnect must fail
    // with connection_not_found, not tear down a successor's connection.
    const connection = this.resolve(connectionName, true);
    // Captured before delete so the front-end can clear stored auth for this
    // server's URL (disconnect --clear-auth). Undefined for stdio / no-URL
    // configs, where there is no URL-keyed OAuth entry to clear.
    const cfg = connection.serverConfig;
    const serverUrl =
      "url" in cfg && typeof cfg.url === "string" && cfg.url !== ""
        ? cfg.url
        : undefined;
    this.connections.delete(connectionName);
    this.expiry.stop(connection);
    if (this.mruName === connectionName) {
      // Promote the next most-recently-accessed connection, if any.
      const remaining = [...this.connections.values()].sort(
        (a, b) => b.lastAccessedAt - a.lastAccessedAt,
      );
      this.setMru(remaining[0]?.name ?? null);
    }
    await safeDisconnect(connection.client);
    this.armIdleTimerIfEmpty();
    return {
      name: connectionName,
      ...(serverUrl && {
        serverUrl,
        clearAuth: {
          revoke: connection.serverSettings?.oauthRevokeOnClear !== false,
          headers: connection.serverSettings?.headers ?? [],
        },
      }),
    };
  }

  async disconnectAll(): Promise<void> {
    this.closed = true;
    const names = [...this.connections.keys()];
    for (const name of names) {
      // Settle each teardown independently: one failed disconnect (e.g. a
      // connection_not_found race with a concurrent explicit disconnect)
      // must not abandon the remaining connections — that would leak live
      // clients and stdio child processes, and make daemon shutdown reject
      // before the socket server closes.
      try {
        await this.disconnect(name, false);
      } catch {
        // Best-effort teardown on shutdown; the connection is already gone
        // or its transport close failed, neither of which should block the
        // rest.
      }
    }
    // A load run still in flight would close these in its own `finally`, but
    // the daemon may exit first; close them now. Disconnecting twice is safe.
    const extras = [...this.loadClients];
    this.loadClients.clear();
    await Promise.all(extras.map((client) => safeDisconnect(client)));
    this.clearIdleTimer();
  }

  private assertOpen(): void {
    if (this.closed) {
      throw new CliExitCodeError(
        EXIT_CODES.UNREACHABLE,
        "Connection daemon is shutting down.",
        { code: "daemon_stopping" },
      );
    }
  }

  private armIdleTimer(): void {
    this.clearIdleTimer();
    if (this.idleMs <= 0 || !this.onIdle) return;
    this.idleDeadline = Date.now() + this.idleMs;
    this.idleTimer = setTimeout(() => {
      this.idleTimer = null;
      this.idleDeadline = null;
      if (this.connections.size === 0 && this.pendingConnects === 0) {
        this.onIdle?.();
      }
    }, this.idleMs);
    // Don't keep the process alive solely for the idle timer when nothing else
    // is pending — the socket server keeps the event loop alive.
    this.idleTimer.unref?.();
  }

  private clearIdleTimer(): void {
    if (this.idleTimer) {
      clearTimeout(this.idleTimer);
      this.idleTimer = null;
    }
    this.idleDeadline = null;
  }

  /** Remaining ms until idle shutdown, or null if not armed. */
  idleRemainingMs(): number | null {
    if (this.idleDeadline === null) return null;
    return Math.max(0, this.idleDeadline - Date.now());
  }
}

/**
 * Connect failures that should trigger front-end interactive OAuth (then retry),
 * not a hard ErrorEnvelope. Includes SDK token-exchange mistakes that happen when
 * stored creds need a full re-auth.
 */
export function isConnectionAuthRequiredError(error: unknown): boolean {
  if (
    error instanceof AuthRecoveryRequiredError ||
    isUnauthorizedError(error)
  ) {
    return true;
  }
  // EMA misconfiguration (no/disabled install-level IdP) must surface via the
  // front-end too: authorizeInFrontend re-hits it in-process and maps it to
  // actionable mcpdo guidance, instead of this daemon relaying the web-centric
  // core message in an opaque error envelope.
  if (isEmaClientNotConfiguredError(error)) {
    return true;
  }
  const message = error instanceof Error ? error.message : String(error);
  return (
    /prepareTokenRequest\(\) or authorizationCode is required/i.test(message) ||
    /redirectUrl is required for authorization_code/i.test(message) ||
    /No code verifier saved for connection/i.test(message)
  );
}

/**
 * Maps a persisted/overridden `elicitCapability` mode onto the `elicit` shape
 * `InspectorClient` expects. Absence reads back as {@link
 * DEFAULT_ELICIT_CAPABILITY} (`"both"`), matching the pre-#1783 hardcoded
 * default so existing connections keep behaving the same until a caller opts
 * into something narrower via `--elicit` or a catalog entry's
 * `elicitCapability` field.
 */
export function elicitCapabilityToClientOption(
  mode: ElicitCapabilityMode | undefined,
): InspectorClientOptions["elicit"] {
  switch (mode ?? DEFAULT_ELICIT_CAPABILITY) {
    case "off":
      return false;
    case "url":
      return { url: true };
    case "form":
      return { form: true };
    case "both":
      return { url: true, form: true };
  }
}

/**
 * Project the core `OAuthConnectionState` down to the slim
 * {@link ConnectionAuthInfo} reported on `ConnectionInfo`.
 */
function projectAuthState(state: OAuthConnectionState): ConnectionAuthInfo {
  return {
    method: state.protocol === "ema" ? "ema" : "oauth",
    authorized: state.authorized,
    ...(state.grantedScope && { scope: state.grantedScope }),
    ...(state.client?.clientId && { clientId: state.client.clientId }),
    ...(state.ema?.idpSession && { idpSession: state.ema.idpSession }),
  };
}

/**
 * Connect-time auth snapshot, read through the live client's own storage.
 * Undefined for stdio servers and HTTP servers that never engaged OAuth
 * (`getOAuthState()` returns undefined for both), so no-auth connections simply
 * omit the field. Best-effort: a storage read failure must never fail the
 * connect that already succeeded.
 */
export async function getConnectionAuthInfo(
  client: InspectorClient,
): Promise<ConnectionAuthInfo | undefined> {
  let state;
  try {
    state = await client.getOAuthState();
  } catch {
    return undefined;
  }
  if (!state) return undefined;
  return projectAuthState(state);
}

/**
 * Live auth snapshot for `connections/show`, read from *disk* rather than the
 * client's storage. `NodeOAuthStorage` is load-once/memory-authoritative, so
 * the live client never observes cross-process changes to `oauth.json` (an
 * `auth/clear`, `auth/ema-logout`, or a web-client re-auth) — a fresh storage
 * after a cache reset does. Mirrors `OAuthManager.getOAuthState()`'s inputs:
 * the oauth config assembled from client.json + the saved server settings.
 * Best-effort: any failure falls back to the connect-time snapshot's absence
 * semantics (undefined).
 */
export async function getLiveConnectionAuthInfo(connection: {
  serverConfig: MCPServerConfig;
  serverSettings?: InspectorServerSettings;
}): Promise<ConnectionAuthInfo | undefined> {
  try {
    const config = connection.serverConfig;
    if (!isOAuthCapableServerConfig(config)) return undefined;
    const serverUrl = "url" in config ? config.url : undefined;
    if (typeof serverUrl !== "string" || serverUrl === "") return undefined;
    resetNodeOAuthStorageCache();
    const storage = new NodeOAuthStorage();
    const clientConfig = await loadRunnerClientConfig({});
    const authOptions = buildRunnerClientAuthOptions(
      clientConfig,
      connection.serverSettings,
      {},
    );
    const oauthConfig = authOptions.oauth ?? {};
    if (
      !isServerOAuthConfigured(oauthConfig) &&
      !(await hasPersistedOAuthServerState(storage, serverUrl))
    ) {
      return undefined;
    }
    return projectAuthState(
      await buildOAuthConnectionState({
        serverUrl,
        protocol: protocolFromOAuthConfig(oauthConfig),
        configuredScope: oauthConfig.scope,
        enterpriseManagedAuth: authOptions.enterpriseManagedAuth,
        storage,
      }),
    );
  } catch {
    return undefined;
  }
}

/**
 * The OAuth storage each daemon-built client was given, so a load run's extra
 * sessions can share their primary's (see `openLoadClient`). `InspectorClient`
 * exposes no accessor for it.
 */
const clientOAuthStorage = new WeakMap<InspectorClient, NodeOAuthStorage>();

async function createConnectionClient(
  serverConfig: MCPServerConfig,
  serverSettings: InspectorServerSettings | undefined,
  oauthStorage?: NodeOAuthStorage,
): Promise<InspectorClient> {
  const environment: InspectorClientEnvironment = {
    transport: createTransportNode,
    // HTTPS_PROXY / HTTP_PROXY / NO_PROXY, as in the one-shot CLI (#2642).
    // `InspectorClient` builds its fetch chain on `environment.fetch ?? fetch`
    // and always hands the transport the result, so the transport's own
    // `createProxyFetch()` fallback is never reached — leave this out and the
    // daemon connects direct. Undefined when no proxy variable is set.
    fetch: createProxyFetch(),
    // OAuth on the destination-guarded base (#2749), which refuses link-local
    // and cloud-metadata targets; proxy-aware itself.
    oauthFetch: createGuardedFetch(),
  };
  const redirectUrlProvider = new MutableRedirectUrlProvider();
  if (isOAuthCapableServerConfig(serverConfig)) {
    // Must be non-empty: SDK treats a falsy redirectUrl as "non-interactive" and
    // calls fetchToken() without an authorization code (breaking stored-token /
    // refresh reconnect). Interactive login still runs in the front-end on
    // auth_required; this value only keeps the daemon's silent path correct.
    const callbackUrlConfig = parseRunnerOAuthCallbackUrl(
      process.env.MCP_OAUTH_CALLBACK_URL ?? DEFAULT_RUNNER_OAUTH_CALLBACK_URL,
    );
    redirectUrlProvider.redirectUrl =
      formatRunnerOAuthRedirectUrl(callbackUrlConfig);
    environment.oauth = {
      storage: oauthStorage ?? new NodeOAuthStorage(),
      navigation: new ConsoleNavigation(),
      redirectUrlProvider,
    };
  }

  const clientConfig = await loadRunnerClientConfig({});
  const clientAuthOptions = buildRunnerClientAuthOptions(
    clientConfig,
    serverSettings,
    {},
  );

  const client = new InspectorClient(serverConfig, {
    environment,
    clientIdentity: {
      name: CONNECTION_CLIENT_NAME,
      version: readInspectorVersion(import.meta.url),
    },
    // `mcpdo connect` takes the same --connect-timeout as the one-shot CLI, so
    // a timeout names that rather than the web's Server Settings (#2615).
    connectionTimeoutRemedy: CLI_CONNECTION_TIMEOUT_REMEDY,
    initialLoggingLevel: "debug",
    progress: false,
    sample: false,
    // Advertise the roots configured for this server in mcp.json, exactly as
    // the one-shot CLI (`cli.ts`), web and TUI do. Passing the option (even
    // empty) is what negotiates `capabilities.roots` at `initialize` and
    // registers the `roots/list` handler — omitting it meant a server that
    // asks for roots was told the client doesn't support them, and
    // `roots/set` changed local state only (#1797).
    roots: cleanRoots(serverSettings?.roots ?? []),
    // Elicitation capability advertised to the server: derived from
    // `serverSettings.elicitCapability` (settable via a catalog entry or the
    // `--elicit` connect flag), defaulting to url+form when unset. A server
    // that ignores our (possibly empty) capabilities and elicits anyway is
    // defensively auto-declined by the daemon's elicitation prompt.
    elicit: elicitCapabilityToClientOption(serverSettings?.elicitCapability),
    serverSettings,
    ...(serverSettings?.protocolEra && {
      versionNegotiation: eraToVersionNegotiation(serverSettings.protocolEra),
    }),
    ...clientAuthOptions,
  });
  if (environment.oauth?.storage instanceof NodeOAuthStorage) {
    clientOAuthStorage.set(client, environment.oauth.storage);
  }
  return client;
}

async function safeDisconnect(client: InspectorClient): Promise<void> {
  try {
    await client.disconnect();
  } catch {
    // Best-effort teardown.
  }
}

/**
 * Run a cancellable async operation. Guards the whole class of
 * abort-listener races: `AbortSignal` does not replay its event, so any
 * "check aborted, await something, then addEventListener" sequence can miss
 * an abort that fired in the gap and hang forever. Here the aborted check is
 * synchronous and the listener is installed *before* the operation starts,
 * so no abort can interleave. When aborted pre-start the operation is never
 * invoked; when aborted mid-flight its eventual settlement is still
 * observed by the race handlers, so nothing rejects unhandled.
 */
async function withAbort<T>(
  start: () => Promise<T>,
  signal: AbortSignal | undefined,
  makeError: () => Error,
): Promise<T> {
  if (!signal) return start();
  if (signal.aborted) throw makeError();
  return await new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(makeError());
    signal.addEventListener("abort", onAbort, { once: true });
    start().then(
      (value) => {
        signal.removeEventListener("abort", onAbort);
        resolve(value);
      },
      (error: unknown) => {
        signal.removeEventListener("abort", onAbort);
        reject(error);
      },
    );
  });
}

/**
 * Error thrown when a connect is abandoned because the requesting client's
 * socket closed. The response is written to a dead socket, so the exit code
 * only matters for in-process callers; UNREACHABLE ("no connection was
 * established") is the closest fit.
 */
function connectCancelledError(): CliExitCodeError {
  return new CliExitCodeError(
    EXIT_CODES.UNREACHABLE,
    "Connect cancelled: the requesting client disconnected while the connection was still in progress.",
    { code: "connect_cancelled" },
  );
}
