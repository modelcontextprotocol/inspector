/**
 * Hono-based remote server for MCP transports.
 * Hosts /api/config, /api/mcp/connect, send, events, disconnect,
 * /api/mcp/sessions (+ DELETE /api/mcp/sessions/:sessionId), /api/fetch, /api/log,
 * /api/storage/:storeId, /api/servers (+ /api/servers/:id), /api/import-source.
 */

import { randomBytes, timingSafeEqual } from "node:crypto";
import { existsSync, readFileSync, statSync } from "node:fs";
import { stat as fsStat } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import type pino from "pino";
import {
  getDefaultStorageDir,
  getDefaultMcpConfigPath,
  getStoreFilePath,
  validateStoreId,
  readStoreFile,
  writeStoreFile,
  deleteStoreFile,
  parseStore,
  serializeStore,
} from "../../../storage/store-io.js";
import type { LogEvent } from "pino";
import { Hono } from "hono";
import type { Context, Env, Next } from "hono";
import { streamSSE } from "hono/streaming";
import { bodyLimit } from "hono/body-limit";
import { watch as chokidarWatch, type FSWatcher } from "chokidar";
import { createTransportNode } from "../../node/transport.js";
import { declaresOversizeBody, readCappedText } from "./cappedBody.js";
import {
  createWebhookReceiverApp,
  resolveWebhookReceiverUrl,
  WebhookReceiver,
  type WebhookReceiverEvent,
} from "./webhookReceiver.js";
import { WEBHOOK_RECEIVER_PATH } from "../constants.js";
import {
  checkEd25519Jwk,
  MAX_SIGNING_KEYS,
  type Ed25519Jwk,
} from "../../../extension/events/serverIdentity.js";
import {
  findFetchTargetError,
  guardedFetch,
  normalizeFetchHeaders,
} from "../../node/fetchGuard.js";
import { OAUTH_TIMEOUT_WIRE_CODE } from "../../../auth/requestTimeout.js";
import {
  FETCH_TARGET_REFUSED_WIRE_CODE,
  type FetchTargetRefusedWire,
} from "../../../auth/fetchRefusal.js";
import { redactUrlQuery } from "../../fetchTracking.js";
import { isRateLimitError } from "../../rateLimit.js";
import {
  cancelledRequestIdOf,
  isUnboundedStreamRequest,
} from "../streamRequests.js";
import { terminateSessionBestEffort } from "../../sessionTermination.js";
import type {
  RemoteConnectRequest,
  RemoteSendRequest,
  RemoteSessionListResponse,
  RemoteSetAuthStateRequest,
} from "../types.js";
import type { JSONRPCMessage } from "@modelcontextprotocol/client";
import { SdkHttpError } from "@modelcontextprotocol/client";
import { AuthChallengeError } from "../../../auth/challenge.js";
import {
  parseOAuthStoreWriteBody,
  OAUTH_PERSIST_STORE_ID as OAUTH_STORE_ID,
} from "../../../auth/oauth-persist.js";
import {
  readOAuthStore,
  removeOAuthStore,
  writeOAuthSections,
} from "../../../auth/node/oauth-persist-file.js";
import { MCP_PARAM_HEADER_PREFIX } from "../../../json/xMcpHeader.js";
import {
  DEFAULT_MAX_FETCH_REQUESTS,
  DEFAULT_TASK_TTL_MS,
  isModernLogLevel,
} from "../../types.js";
import {
  isMaxResponseSizeMb,
  MAX_RESPONSE_SIZE_MB_EXPECTED,
} from "../../responseSize.js";
import type {
  InspectorServerSettings,
  RequestMetadata,
  MCPConfig,
  MCPServerConfig,
  StdioServerConfig,
  StoredMCPServer,
} from "../../types.js";
import {
  defaultSeedConfig,
  expectedSecretFields,
  extractSecretsFromStored,
  INSPECTOR_FIELD_KEYS,
  isElicitCapability,
  inspectorSettingsToStoredFields,
  isProtocolEra,
  mergeSecretsIntoStored,
  normalizeServerType,
  stdioConfigFieldsFromSettings,
  storedFieldsToInspectorSettings,
  stripInspectorFields,
} from "../../serverList.js";
import { toRecord } from "../../../json/jsonUtils.js";
import {
  isServerCardSource,
  normalizeServerCardSource,
} from "../../../extension/server-card/source.js";
import { isSkillCatalogLimit } from "../../../extension/skills/conformance.js";
import { resolveImportSource } from "../../import/resolveSource.js";
import { RemoteSession, type SessionEvent } from "./remote-session.js";
import {
  TAB_ATTACH_PATH,
  TAB_DETACH_PATH,
  TAB_PING_PATH,
  TAB_STREAM_EVENTS,
  TAB_STREAM_PATH,
  type TabAttachRequest,
  type TabHello,
  type TabSessionEnd,
  type TabSessionEvent,
} from "../tabStream.js";
import { createRemoteAuthProvider } from "./tokenAuthProvider.js";
import { API_SERVER_ENV_VARS, REMOTE_AUTH_HEADER } from "../constants.js";
import {
  restoreSecretFields,
  secretStoreGetMany,
  secretStoreSetMany,
  secretStoreGetStrict,
  secretStoreIsDurable,
  SecretStoreUnavailableError,
  snapshotSecretFields,
  settleStoreMutations,
  type SecretStore,
} from "../../../auth/node/secret-store.js";
import { defaultSecretStore } from "../../../auth/node/secret-store-selection.js";
import { setOwnEntry } from "../../../storage/own-entry.js";
import {
  deleteClientConfigStore,
  readClientConfigStore,
  writeClientConfigStore,
} from "../../../client/node-persistence.js";
import { formatClientConfigLoadError } from "../../../client/config-parse.js";
import {
  envSecretField,
  SECRET_FIELD_OAUTH_CLIENT_PRIVATE_KEY,
  SECRET_FIELD_OAUTH_CLIENT_SECRET,
} from "../../../auth/secret-fields.js";
import type { SecretStorageInfo } from "../../../auth/secret-storage-info.js";
import { ZodError } from "zod";

/**
 * Written to every SSE stream the instant it opens, before anything else.
 *
 * Firefox does not hand a streaming `fetch()` response to JS until the first
 * *body* byte arrives; Chromium resolves the promise as soon as the headers
 * do. Both SSE endpoints here flush headers immediately and then stay silent
 * until there is something to report, which deadlocks Firefox on
 * `/api/mcp/events`: `RemoteClientTransport.openEventStream()` awaits that
 * fetch *before* the MCP client sends `initialize`, so no `initialize` → no
 * event to report → no body byte → the fetch never resolves → the web UI
 * hangs on "Connecting…" forever with no error anywhere (#1858).
 *
 * A `:` comment line is inert per the SSE spec — conforming parsers ignore it
 * — so priming with one unblocks the read without inventing a wire event.
 *
 * `X-Content-Type-Options: nosniff` does **not** fix this. Verified against
 * Firefox 153: with the header and no body byte, the fetch still never
 * resolves. The delay is not MIME sniffing.
 */
const SSE_PRIMING_COMMENT = ":\n\n";

/**
 * Written to every held-open SSE stream each {@link SSE_KEEPALIVE_MS}, so a
 * reverse proxy does not take a quiet stream for a dead one and close it
 * (#3331). Losing `/api/tab/stream` that way ends every MCP session attached
 * to it, and the replacement stream does not bring them back. A comment, so
 * no client sees an event.
 */
const SSE_KEEPALIVE_COMMENT = ": keepalive\n\n";
/**
 * The interval the HTML standard suggests for this; well inside the 60 s idle
 * timeout that nginx and AWS load balancers default to.
 */
export const SSE_KEEPALIVE_MS = 15_000;

/**
 * How long `mcp.json` has to stay unchanged before an edit is reported, and how
 * long after the watcher's start we check for an edit it could not see.
 */
const WATCH_SETTLE_MS = 100;

/** What the `mcp.json` watcher compares to tell an edit from no edit (#3354). */
interface ConfigFingerprint {
  mtimeMs: number;
  /** `null` when the file exists but could not be read. */
  contents: string | null;
}

/**
 * Whether two looks at the catalog saw the same file. Contents unread on
 * either side leave the mtime to decide, so a read failure is never taken for
 * an edit.
 */
function sameFingerprint(
  a: ConfigFingerprint,
  b: ConfigFingerprint | null,
): boolean {
  if (b === null || a.mtimeMs !== b.mtimeMs) return false;
  return (
    a.contents === null || b.contents === null || a.contents === b.contents
  );
}

/** How often a missing `mcp.json` is checked for, while someone is listening. */
const MISSING_CONFIG_POLL_MS = 250;

/** One open `/api/tab/stream` and the sessions routed onto it (#3107). */
interface TabChannel {
  write: (event: string, data: unknown) => Promise<void>;
  sessions: Map<
    string,
    { consumer: (event: SessionEvent) => void; detachEnd: () => void }
  >;
}

/**
 * The per-server OAuth keychain slots. Unlike a stdio `env:` field, neither is
 * implied by the entry's shape, so the PUT reconcile retires one only when the
 * caller actually spoke about settings (see the reconcile in the PUT handler).
 */
const OAUTH_SECRET_FIELDS: ReadonlySet<string> = new Set([
  SECRET_FIELD_OAUTH_CLIENT_SECRET,
  SECRET_FIELD_OAUTH_CLIENT_PRIVATE_KEY,
]);

/**
 * Close an SSE stream from inside an `onAbort` listener, discarding the
 * rejection.
 *
 * `close()` is async and the peer is, by definition, already gone here — a
 * write that loses the race rejects with nothing left to recover. The listener
 * itself cannot own the promise either: Hono's `abort()` invokes subscribers
 * with a bare `subscriber()` (`hono/utils/stream`), so a promise *returned*
 * from the listener is floated by Hono rather than awaited, turning an
 * `async` listener into the same unhandled rejection one layer up. Swallowing
 * it here is the only place the rejection has an owner.
 */
export function closeAbortedStream(stream: { close(): Promise<void> }): void {
  stream.close().catch(() => {});
}

/** The slice of Hono's `StreamingApi` the SSE prime-and-hold helper needs. */
export interface PrimableSseStream {
  write(input: string): Promise<unknown>;
  onAbort(listener: () => void): void;
  close(): Promise<void>;
}

/**
 * Prime an SSE stream, then hold the handler open until the client aborts,
 * running `cleanup` exactly once when it does.
 *
 * The registration order is the whole point (#1999). Hono's `onAbort` is a
 * plain push onto a subscriber array with **no already-aborted replay**, and
 * `abort()` fires only the subscribers registered at that moment
 * (`hono/utils/stream`). Priming is an `await`, so a listener registered
 * *after* it never runs if the client disconnects while that write is in
 * flight — leaving the caller's subscriber/consumer installed forever and the
 * handler parked on a promise nothing will resolve.
 *
 * So the listener goes in before the first `await`, and the same one both
 * cleans up and releases the hold. Note this must not be inlined back into a
 * caller in a way that reintroduces an `await` ahead of the registration —
 * priming itself cannot move earlier, because callers deliberately install
 * their subscriber before the first bytes go out (see GET /api/servers/events).
 *
 * `cleanup` runs inside Hono's bare `subscriber()` call, so it must be
 * synchronous and must not throw — a rejection there has no owner.
 *
 * `end` lets the *server* end the stream too (#2831): when its signal fires,
 * the same exactly-once `cleanup` runs, `flush` is awaited so events already
 * handed to the stream reach the client, and the stream is closed — so a
 * terminated session does not hold its events response open until the
 * browser happens to abort it.
 *
 * While held, the stream also carries a comment every
 * {@link SSE_KEEPALIVE_MS} (#3331). The timer stops with the cleanup, so it
 * never outlives the stream.
 */
export async function primeAndHoldSseStream(
  stream: PrimableSseStream,
  cleanup: () => void,
  end?: { signal: AbortSignal; flush: () => Promise<unknown> },
  // The first write. Defaults to the inert priming comment; a stream whose
  // first frame carries data (the tab stream's hello, #3107) passes it here,
  // so that write too comes after the abort listener.
  prime: () => Promise<unknown> = () => stream.write(SSE_PRIMING_COMMENT),
): Promise<void> {
  let done = false;
  const keepalive = setInterval(() => {
    stream.write(SSE_KEEPALIVE_COMMENT).catch(() => {
      // The peer is gone; the abort listener below stops the timer.
    });
  }, SSE_KEEPALIVE_MS);
  // Hono's `abort()` guards its own re-entry, but the guard belongs here
  // too: this helper's contract is exactly-once teardown, and running a
  // caller's cleanup twice would double-delete a subscriber that has
  // since been re-added by a reconnect.
  const finish = (): boolean => {
    if (done) return false;
    done = true;
    clearInterval(keepalive);
    cleanup();
    return true;
  };
  const released = new Promise<void>((resolve) => {
    // Closing the stream and releasing the handler is its own exactly-once
    // step, separate from `cleanup`: a client abort that arrives while a
    // server-side end is still flushing has already lost the cleanup race,
    // but must still release the handler rather than leave it waiting on a
    // write to a peer that is gone.
    let closed = false;
    const release = (): void => {
      if (closed) return;
      closed = true;
      closeAbortedStream(stream);
      resolve();
    };
    // Set below when there is an end signal to stop listening to.
    let detachEnd = (): void => {};
    stream.onAbort(() => {
      // The session outlives this stream, so its end signal must not keep
      // the finished stream's listener (and closures) alive across reattaches.
      if (finish()) detachEnd();
      release();
    });
    if (!end) return;
    const { signal, flush } = end;
    const onEnd = (): void => {
      if (!finish()) return;
      // An abort listener cannot await; `flush` is settled by the `catch`,
      // and `release` discards the close's own rejection.
      void flush()
        .catch(() => {})
        .then(release);
    };
    detachEnd = () => signal.removeEventListener("abort", onEnd);
    if (signal.aborted) onEnd();
    else signal.addEventListener("abort", onEnd, { once: true });
  });

  await prime();
  await released;
}

/**
 * Shape of the initial config returned by GET /api/config (defaults for client).
 */
export interface InitialConfigPayload {
  defaultCommand?: string;
  defaultArgs?: string[];
  defaultTransport?: string;
  defaultServerUrl?: string;
  defaultCwd?: string;
  defaultEnvironment: Record<string, string>;
  /**
   * Whether the session's server list is writable (catalog) or read-only
   * (a `--config` session file or ad-hoc seeded server). Absent → treated as
   * true by clients for backward compatibility. Drives whether the web UI
   * shows catalog CRUD affordances.
   */
  writable?: boolean;
  /**
   * The Inspector version (from the root `package.json`), so the browser — which
   * can't read the filesystem the way the CLI/TUI do — can display it. Absent on
   * a legacy backend that predates the field; the UI just shows nothing then.
   */
  version?: string;
  /**
   * Where secrets typed into this session end up (#1950): the OS keychain,
   * a file, or memory. The browser cannot work this out for itself — the
   * store lives entirely on the Node side — and it is what the permanent
   * footer in the Client/Server Settings modals reports. Absent on a
   * legacy backend, in which case the footer renders nothing rather than
   * guessing "keychain", since a wrong answer here is worse than none.
   */
  secretStorage?: SecretStorageInfo;
  /**
   * The callback URL the Events webhook receiver is reached at (#3064): the
   * public address the user configured, or the bind-derived default. Set by
   * `/api/config` from the backend's current value, which Settings can change
   * for the life of the process.
   */
  webhookReceiverUrl?: string;
  /** The value {@link webhookReceiverUrl} returns to when the override is cleared. */
  webhookReceiverDefaultUrl?: string;
}

export interface RemoteServerOptions {
  /** Optional auth token. If not provided, uses API_SERVER_ENV_VARS.AUTH_TOKEN env var or generates one. Ignored when dangerouslyOmitAuth is true. */
  authToken?: string;

  /**
   * When true, do not require x-mcp-remote-auth on API routes.
   * Origin validation (allowedOrigins) still applies.
   * Set via DANGEROUSLY_OMIT_AUTH env var; not recommended for any exposed deployment.
   */
  dangerouslyOmitAuth?: boolean;

  /** Optional: validate Origin header against allowed origins (for CORS) */
  allowedOrigins?: string[];

  /** Optional pino file logger. When set, /api/log forwards received events to it. */
  logger?: pino.Logger;

  /**
   * How long an MCP session may go with no `/api/mcp/events` consumer before
   * its transport is closed and the session dropped (#2824) — a closed tab
   * otherwise leaks the session and its stdio child until the Inspector
   * exits. Default {@link RemoteSession.DEFAULT_DETACH_GRACE_MS}; tests pass a
   * small value.
   */
  sessionDetachGraceMs?: number;

  /** Optional storage directory for /api/storage/:storeId. Default: ~/.mcp-inspector/storage */
  storageDir?: string;

  /** Optional path for the user's server list file (/api/servers). Default: ~/.mcp-inspector/mcp.json */
  mcpConfigPath?: string;

  /**
   * When false, the server list is read-only for this session: all
   * `/api/servers` mutations (POST/PUT/DELETE/order) are rejected with 403,
   * the file is never seeded on first read, and on-disk plaintext secrets are
   * not migrated into the keychain (migration is a write). Used for the web
   * launcher's read-only `--config` session file and ad-hoc seeded servers, so
   * a foreign config passed at launch is never silently rewritten. Defaults to
   * true (the default catalog and `--catalog` are writable).
   */
  writable?: boolean;

  /**
   * In-memory server list served by GET /api/servers instead of reading from
   * disk. Set by the web launcher to seed an ad-hoc `--server-url` / command
   * target (with `--header`) without writing any file. Implies a read-only
   * session — pass `writable: false` alongside it. When set, `mcpConfigPath`
   * is ignored for reads and the file watcher is not started.
   */
  initialServers?: MCPConfig;

  /** Optional sandbox URL for MCP Apps tab. When set, GET /api/config includes sandboxUrl. */
  sandboxUrl?: string;

  /**
   * Publish a fully-wrapped MCP App document to the backend's dedicated
   * app-origin listener and return the URL to load it from (#2056). When set,
   * `POST /api/app-document` is served; when absent — or when it returns
   * `null`, meaning the listener never bound — the route answers 503 and the
   * browser falls back to the default opaque-origin `srcdoc` render.
   *
   * Supplied by the web backends only. It is an option rather than a route
   * built here because the listener is a `clients/web/server` concern; this
   * module owns nothing but the authenticated seam the browser reaches it
   * through.
   */
  publishAppDocument?: (doc: {
    html: string;
    csp?: string;
  }) => { url: string } | null;

  /** Initial config for GET /api/config. Caller must pass this (e.g. from webServerConfigToInitialPayload(config)). */
  initialConfig: InitialConfigPayload;

  /**
   * Backend for per-server secret values that we keep out of mcp.json
   * (OAuth client secret, stdio env values). Defaults to a
   * store selected for this host — the OS keychain where one is
   * reachable, otherwise the file or in-memory fallback chosen by
   * `secret-store-selection.ts` (#1950). Tests inject
   * `InMemorySecretStore` so the suite doesn't need libsecret on Linux CI
   * runners.
   */
  secretStore?: SecretStore;
  /**
   * Re-resolve the secret-storage descriptor for each `GET /api/config`.
   *
   * A function rather than a value because the answer changes while the
   * process runs (see the route). Optional: a backend that doesn't supply
   * one falls back to whatever `initialConfig` carried, which is what the
   * tests and any embedder that doesn't care get.
   */
  secretStorageResolver?: () => Promise<SecretStorageInfo | undefined>;

  /**
   * The Events webhook receiver's callback URL at startup (#3064): the
   * configured public address, else the bind-derived default. When set, the
   * `/api/events/webhook/*` routes are served and {@link
   * CreateRemoteAppResult.webhookReceiverApp} answers deliveries; when
   * absent, neither exists.
   */
  webhookReceiverUrl?: string;
  /** The URL a cleared Settings override falls back to. Default: {@link webhookReceiverUrl}. */
  webhookReceiverDefaultUrl?: string;
}

/**
 * Upper bound on a single MCP App document accepted by `POST /api/app-document`
 * (#2056). Counted in UTF-16 code units, which is what `String.length` gives —
 * a loose but cheap proxy for bytes, and it only has to keep a runaway or
 * hostile payload from being pinned in the backend's memory. Generous: a real
 * app inlines its own scripts and styles into this one document.
 */
const MAX_APP_DOCUMENT_CHARS = 8 * 1024 * 1024;

/**
 * Upper bound on the request BODY, in bytes, enforced by `bodyLimit` *before*
 * anything is parsed. {@link MAX_APP_DOCUMENT_CHARS} alone is not enough: it is
 * checked after `c.req.json()` has already buffered and parsed the whole
 * request, so an unbounded body — or one whose bulk sits in `csp` or in keys
 * the route never reads — is fully materialized in memory before being
 * rejected. Generous relative to the document bound because JSON escaping
 * inflates the payload (`<` stays one byte, but a `"` or a newline becomes
 * two, and non-BMP text more), so this must not reject a document the char
 * check would accept.
 */
const MAX_APP_DOCUMENT_BODY_BYTES = 24 * 1024 * 1024;

/**
 * Upper bound on the per-app CSP policy string. Unlike the document, this is
 * retained for the life of the published entry, and a real policy is a few
 * hundred characters — an app pushing more is not describing sources.
 */
const MAX_APP_CSP_CHARS = 8 * 1024;

/**
 * Upper bound on a `POST /api/storage/:storeId` body, in bytes, enforced by
 * `bodyLimit` *before* `c.req.json()` buffers it (same reasoning as
 * {@link MAX_APP_DOCUMENT_BODY_BYTES}). The sectioned OAuth write rides in
 * this body precisely because a query parameter could not hold a large
 * descriptor (see `OAuthStoreWrite`), so the body is where the bound must
 * actually exist. Generous: the largest legitimate payload is a full OAuth
 * or servers store plus a descriptor naming every entry — thousands of
 * server URLs and their residues still measure in the hundreds of KB.
 */
const MAX_STORAGE_BODY_BYTES = 4 * 1024 * 1024;

/**
 * Upper bound on a response body `POST /api/fetch` will buffer, in bytes.
 *
 * The route reads the upstream body in full before answering, because it hands
 * it back inside a JSON envelope, so without a bound the size of that buffer is
 * whatever the upstream chooses to send. Enforced while reading (see
 * `readCappedText`), and early from `Content-Length` when one is declared.
 *
 * Sized for what actually travels this route on the web client: OAuth work —
 * authorization-server and protected-resource metadata, token and revocation
 * responses, Dynamic Client Registration and client ID metadata documents.
 * Those measure in kilobytes. MCP traffic does not come through here; it rides
 * `/api/mcp/*`, whose transport ignores `environment.fetch`. 4 MiB leaves three
 * orders of magnitude of headroom over a real OAuth document while keeping one
 * request's buffer small, and matches {@link MAX_STORAGE_BODY_BYTES}.
 */
export const MAX_PROXIED_RESPONSE_BYTES = 4 * 1024 * 1024;

/**
 * Headers that describe a response body's framing rather than the response.
 * An oversize error is relayed with its status and headers but no body, and
 * the browser rebuilds it as a `Response` with a null body, so these would
 * claim a length or an encoding for a body that is not there (#2771).
 */
const BODY_FRAMING_HEADERS = new Set([
  "content-length",
  "transfer-encoding",
  "content-encoding",
]);

function withoutBodyFraming(
  headers: Record<string, string>,
): Record<string, string> {
  return Object.fromEntries(
    Object.entries(headers).filter(([k]) => !BODY_FRAMING_HEADERS.has(k)),
  );
}

/**
 * Whether a string is safe to emit as an HTTP header VALUE.
 *
 * The published `csp` is handed to `res.writeHead()` verbatim by the app-origin
 * controller. Node validates header values there and throws
 * `ERR_INVALID_CHAR` **synchronously inside the request handler** — outside
 * this route's error handling, on a request this route is not even part of —
 * so a CR/LF or NUL accepted here surfaces later as a thrown listener rather
 * than a 400. Restrict to tab plus printable ASCII, which is stricter than RFC
 * 9110 field-value grammar and is all a CSP policy needs.
 */
function isHeaderSafeValue(value: string): boolean {
  return !/[^\t\x20-\x7e]/.test(value);
}

export interface CreateRemoteAppResult {
  /** The Hono app */
  app: Hono;
  /** The auth token (from options, env var, or generated). Returned so caller can embed in client. */
  authToken: string;
  /**
   * Tear down stateful resources owned by the app (currently the lazy
   * chokidar watcher behind `/api/servers/events`). Long-lived prod callers
   * (the standalone server, the vite dev plugin) chain this into their own
   * HTTP-server close so the watcher is released on shutdown. Tests that
   * exercise SSE should call it in teardown — tests that never subscribe
   * never start the watcher and can omit it without leaking.
   *
   * Resolves once the subscriber set is cleared and the watcher is closed.
   * Individual SSE stream callbacks held inside `streamSSE` are not awaited
   * here — they resolve on their own when the underlying socket aborts.
   * Callers that need to be sure those have settled (e.g. the standalone
   * server) should call `httpServer.closeAllConnections()` *after* this.
   */
  close: () => Promise<void>;
  /**
   * The unauthenticated Events webhook receiver route (`POST
   * WEBHOOK_RECEIVER_PATH`, #3064), present when the app was given a
   * `webhookReceiverUrl`. Separate from {@link app} because it must be
   * mounted outside `/api/*` and ahead of the Host allow-list: its caller is
   * an MCP server, which holds no API token.
   */
  webhookReceiverApp?: Hono;
}

/**
 * Hono middleware for origin validation (CORS and DNS rebinding protection).
 * Validates Origin header against allowedOrigins if provided.
 */
function createOriginMiddleware(allowedOrigins?: string[]) {
  return async (c: Context, next: Next) => {
    // If no allowedOrigins configured, skip validation (allow all)
    if (!allowedOrigins || allowedOrigins.length === 0) {
      await next();
      return;
    }

    const origin = c.req.header("origin");

    // Handle CORS preflight requests
    if (c.req.method === "OPTIONS") {
      if (origin && allowedOrigins.includes(origin)) {
        c.header("Access-Control-Allow-Origin", origin);
        c.header("Access-Control-Allow-Methods", "GET, POST, DELETE, OPTIONS");
        c.header(
          "Access-Control-Allow-Headers",
          `Content-Type, ${REMOTE_AUTH_HEADER}`,
        );
        c.header("Access-Control-Max-Age", "86400"); // 24 hours
        return c.body(null, 204);
      }
      // Invalid origin for preflight - return 403
      return c.json(
        {
          error: "Forbidden",
          message:
            "Invalid origin. Request blocked to prevent DNS rebinding attacks.",
        },
        403,
      );
    }

    // For actual requests, validate origin if present
    if (origin) {
      if (!allowedOrigins.includes(origin)) {
        return c.json(
          {
            error: "Forbidden",
            message:
              "Invalid origin. Request blocked to prevent DNS rebinding attacks. Configure allowed origins via allowedOrigins option.",
          },
          403,
        );
      }
      // Set CORS header for allowed origin
      c.header("Access-Control-Allow-Origin", origin);
    }
    // If no origin header (same-origin or non-browser client), allow request

    await next();
  };
}

/**
 * Hono middleware for auth token validation.
 * Expects Bearer token format: x-mcp-remote-auth: Bearer <token>
 */
function createAuthMiddleware(authToken: string) {
  return async (c: Context, next: Next) => {
    const authHeader = c.req.header(REMOTE_AUTH_HEADER);
    if (!authHeader || !authHeader.startsWith("Bearer ")) {
      return c.json(
        {
          error: "Unauthorized",
          message: `Authentication required. Use the ${REMOTE_AUTH_HEADER} header with Bearer token.`,
        },
        401,
      );
    }

    const providedToken = authHeader.substring(7); // Remove 'Bearer ' prefix
    const expectedToken = authToken;

    // Convert to buffers for timing-safe comparison
    const providedBuffer = Buffer.from(providedToken);
    const expectedBuffer = Buffer.from(expectedToken);

    // Check length first to prevent timing attacks
    if (providedBuffer.length !== expectedBuffer.length) {
      return c.json(
        {
          error: "Unauthorized",
          message: `Authentication required. Use the ${REMOTE_AUTH_HEADER} header with Bearer token.`,
        },
        401,
      );
    }

    // Perform timing-safe comparison
    if (!timingSafeEqual(providedBuffer, expectedBuffer)) {
      return c.json(
        {
          error: "Unauthorized",
          message: `Authentication required. Use the ${REMOTE_AUTH_HEADER} header with Bearer token.`,
        },
        401,
      );
    }

    await next();
  };
}

function forwardLogEvent(
  logger: pino.Logger,
  logEvent: Partial<LogEvent>,
): void {
  const levelLabel = (logEvent?.level?.label ?? "info").toLowerCase();
  const method = toRecord(logger)[levelLabel];
  if (typeof method !== "function") return;

  const bindings = Object.assign(
    {},
    ...(Array.isArray(logEvent.bindings) ? logEvent.bindings : []),
  );
  const messages = Array.isArray(logEvent.messages) ? logEvent.messages : [];

  if (messages.length === 0) {
    (method as (obj: object) => void).call(logger, bindings);
    return;
  }

  const first = messages[0];
  if (typeof first === "object" && first !== null && !Array.isArray(first)) {
    const obj = { ...bindings, ...(first as Record<string, unknown>) };
    const msg = messages[1];
    const args = messages.slice(2);
    (method as (obj: object, msg?: unknown, ...args: unknown[]) => void).call(
      logger,
      obj,
      msg,
      ...args,
    );
  } else {
    const msg = messages[0];
    const args = messages.slice(1);
    (method as (obj: object, msg?: unknown, ...args: unknown[]) => void).call(
      logger,
      bindings,
      msg,
      ...args,
    );
  }
}

// Exported for unit coverage of the `subscriptions/listen` exemption (#1630).
export function requestIdForSendWait(
  message: JSONRPCMessage,
): string | number | undefined {
  if (
    "method" in message &&
    "id" in message &&
    message.id !== null &&
    message.id !== undefined
  ) {
    // `subscriptions/listen` (modern era, #1630) is a long-lived stream request:
    // it never produces a JSON-RPC response — it's answered by a
    // `notifications/subscriptions/acknowledged` and, only on graceful close, an
    // empty result. Waiting for a response would block `/api/mcp/send` for the
    // full timeout, delaying the client's `listen()` (which awaits `send()`) and
    // then tearing the stream down (`closed`) when the wait finally rejects,
    // which spuriously drives the reconnect loop. Don't wait: the ack and all
    // stream notifications reach the client over the SSE event channel.
    if (message.method === "subscriptions/listen") {
      return undefined;
    }
    return message.id;
  }
  return undefined;
}

/**
 * Restrict client-supplied per-send headers to SEP-2243 `Mcp-Param-*` mirroring
 * with string values. The sanctioned channel for arbitrary upstream headers is
 * the server's configured `settings.headers`; this per-send channel must not let
 * a client inject other headers (e.g. `Authorization`) onto the upstream fetch.
 */
export function mcpParamHeadersOnly(
  headers: unknown,
): Record<string, string> | undefined {
  if (headers === null || typeof headers !== "object") return undefined;
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(headers)) {
    if (
      typeof value === "string" &&
      key.toLowerCase().startsWith(MCP_PARAM_HEADER_PREFIX.toLowerCase())
    ) {
      out[key] = value;
    }
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

/** Why a session ended, as its attached tab is told (#2831). */
export const SESSION_TERMINATED_MESSAGE =
  "Session terminated from the Inspector's active session list";

/** Longest server name a session records; it is only a display label. */
const MAX_SESSION_SERVER_NAME_CHARS = 256;

/**
 * The display name a connect body offers, if it is a usable one (#2831). The
 * body is unvalidated JSON, so anything but a non-blank string is dropped
 * rather than trusted, and an over-long one is cut to a label's length.
 */
export function sessionServerName(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const name = value.trim();
  return name === "" ? undefined : name.slice(0, MAX_SESSION_SERVER_NAME_CHARS);
}

export function createRemoteApp(
  options: RemoteServerOptions,
): CreateRemoteAppResult {
  const dangerouslyOmitAuth = !!options.dangerouslyOmitAuth;

  // Determine auth token when auth is enabled: options > env var > generate
  const authToken = dangerouslyOmitAuth
    ? ""
    : options.authToken ||
      process.env[API_SERVER_ENV_VARS.AUTH_TOKEN] ||
      randomBytes(32).toString("hex");

  const app = new Hono<Env>();
  const sessions = new Map<string, RemoteSession>();
  const sessionDetachGraceMs =
    options.sessionDetachGraceMs ?? RemoteSession.DEFAULT_DETACH_GRACE_MS;
  /**
   * Arm the detach grace on `session` (#2824): unless a consumer attaches
   * within the window, close its transport — which ends a stdio child — and
   * drop it. Removed from the map *before* the close, so the transport's
   * `onclose` finds no session to mark dead and queue a 30s sweep for. Every
   * step is idempotent, so a session the dead-transport sweep already dropped
   * is reaped harmlessly a second time.
   */
  const armSessionReap = (session: RemoteSession): void => {
    session.armDetachGrace(sessionDetachGraceMs, () => {
      sessions.delete(session.sessionId);
      session.rejectActiveRequestWaits(
        new Error("Session closed: no client attached"),
      );
      // End the upstream Streamable HTTP session first (#2924) — a closed tab
      // must not leave it on the server either. Both steps are best-effort:
      // the session is already forgotten here either way.
      const transport = session.transport;
      // void: a synchronous grace-timer callback, and neither step can reject.
      void terminateSessionBestEffort(transport).then(() =>
        transport.close().catch(() => {}),
      );
    });
  };
  const { logger: fileLogger, allowedOrigins } = options;
  const storageDir = options.storageDir ?? getDefaultStorageDir();
  const mcpConfigPath = options.mcpConfigPath ?? getDefaultMcpConfigPath();
  const secretStore: SecretStore = options.secretStore ?? defaultSecretStore();

  // Read-only session support (#1481/#1483). `writable: false` rejects every
  // /api/servers mutation and suppresses the seed/migrate writes on read.
  // `initialServers` serves an in-memory list (ad-hoc launch) with no file at
  // all. Both default off so the catalog path is unchanged.
  const writable = options.writable ?? true;
  const inMemoryServers = options.initialServers;
  // Watch only a real on-disk catalog/session file — never for an in-memory
  // ad-hoc list (there is nothing to watch and the default path is unrelated).
  // A read-only `--config` *file* is still watched on purpose: read-only blocks
  // UI-driven writes, not external observation, so an external edit to the file
  // should still refresh the UI. (`writable` does not gate watching.)
  const watchable = !inMemoryServers;

  // --- /api/servers/events: file-watch fanout state -----------------------
  //
  // Subscribers are SSE writers added by GET /api/servers/events and removed
  // on stream abort. The chokidar watcher is created lazily on the first
  // subscription and torn down again when the last one leaves, so tests (and
  // headless tools) that never open the channel never spin up a real fs
  // watcher. The `lastWrittenMtimeMs` field is captured after every write we
  // initiate ourselves; the watcher handler stat()s on each event and
  // suppresses the broadcast if the mtime matches — that's how we avoid
  // refreshing every connected browser tab for our own POST/PUT/DELETE.
  const serverEventSubscribers = new Set<(data: string) => void>();
  let mcpConfigWatcher: FSWatcher | null = null;
  let missingConfigPoll: NodeJS.Timeout | null = null;
  let lastWrittenMtimeMs: number | null = null;

  const broadcastServerListChange = (): void => {
    const payload = JSON.stringify({ type: "change" });
    for (const send of serverEventSubscribers) {
      try {
        send(payload);
      } catch {
        // Each subscriber owns its own write loop and cleans itself up in
        // onAbort; swallowing here keeps one bad stream from blocking the
        // fanout to the rest.
      }
    }
  };

  const writeMcpAndTrackMtime = async (data: string): Promise<void> => {
    // If an external editor wrote the file between our previous write and
    // this one, chokidar's `awaitWriteFinish` will coalesce both events
    // into a single watcher fire whose mtime matches what we're about to
    // write — and the watcher handler will then suppress the broadcast.
    // Peer subscribers (e.g. a second browser tab) would never learn about
    // the external edit. Detect that case here by comparing the current
    // on-disk mtime against our last tracked mtime; broadcast after the
    // write completes so peers re-fetch.
    //
    // This is a notification-of-divergence, not a preservation guarantee:
    // depending on whether the external write landed before or after the
    // route handler's `readMcpConfig()`, the external edit's content may
    // already be inside our serialized payload (it'll round-trip) or it
    // may have been read-around and the next `writeStoreFile` below will
    // overwrite it. Either way peers learn there's been a change and
    // re-fetch the resulting authoritative on-disk state. Preserving the
    // external edit's content in the second ordering would require a
    // read-modify-write retry loop, which is outside this PR's scope and
    // probably not worth it for a single-user local dev tool.
    //
    // The originating tab's mutator triggers its own refresh on PUT/POST
    // success, so this extra broadcast is intended for peers only — a
    // double refresh on the originating tab is cheap (same GET, same
    // payload) and acceptable.
    let externalEditDetected = false;
    if (lastWrittenMtimeMs !== null) {
      try {
        const s = await fsStat(mcpConfigPath);
        if (s.mtimeMs !== lastWrittenMtimeMs) {
          externalEditDetected = true;
        }
      } catch {
        // File missing → an external delete slipped in between our writes.
        // Treat as an external edit so peers learn about it.
        externalEditDetected = true;
      }
    }

    await writeStoreFile(mcpConfigPath, data);
    try {
      const s = await fsStat(mcpConfigPath);
      lastWrittenMtimeMs = s.mtimeMs;
    } catch {
      // If the stat fails the next watcher event will broadcast — that's the
      // correct fallback (the only cost is a redundant client refresh).
    }

    if (externalEditDetected) {
      broadcastServerListChange();
    }
  };

  const handleWatcherEvent = async (event: string): Promise<void> => {
    if (event !== "add" && event !== "change" && event !== "unlink") return;
    if (event !== "unlink") {
      try {
        const s = await fsStat(mcpConfigPath);
        if (lastWrittenMtimeMs !== null && s.mtimeMs === lastWrittenMtimeMs) {
          return;
        }
      } catch {
        // File vanished between event and stat — broadcast so subscribers
        // re-fetch and the GET handler can re-seed on the next read.
      }
    }
    broadcastServerListChange();
  };

  const handleWatcherError = (err: unknown): void => {
    const msg = err instanceof Error ? err.message : String(err);
    if (fileLogger) {
      fileLogger.warn({ err: msg }, "mcp.json watcher error");
    } else {
      console.warn("[mcp.json watcher]", msg);
    }
  };

  /** The catalog's mtime on disk right now, or `null` when it can't be read. */
  const configMtimeMs = (): number | null => {
    try {
      return statSync(mcpConfigPath).mtimeMs;
    } catch {
      return null;
    }
  };

  /**
   * The catalog's mtime and contents right now, or `null` when it is gone. An
   * mtime alone cannot tell two writes apart that land in one tick of a coarse
   * filesystem clock (Windows, #3354), so the contents decide those. The
   * catalog is small enough to read whole. `contents` is `null` when the file
   * is there but cannot be read, which is not a deletion.
   */
  const configFingerprint = (): ConfigFingerprint | null => {
    let mtimeMs: number;
    try {
      mtimeMs = statSync(mcpConfigPath).mtimeMs;
    } catch {
      return null;
    }
    try {
      return { mtimeMs, contents: readFileSync(mcpConfigPath, "utf-8") };
    } catch {
      return { mtimeMs, contents: null };
    }
  };

  // chokidar runs only while the catalog exists. Asked to watch a missing file
  // it watches the parent directory, which on macOS goes through FSEvents: on
  // a busy machine those events come seconds late or never, so it may not learn
  // that the file was created and then misses every edit to it (#3320). Closing
  // such a watch also blocks the event loop, at times for over a second. A
  // watch on the file itself has neither problem, so until there is a file we
  // look for it on a timer. The usual case is a first launch, where the page
  // opens its change stream and triggers the seed write at the same moment.
  const ensureWatcher = (): void => {
    if (mcpConfigWatcher || missingConfigPoll) return;
    if (configMtimeMs() !== null) {
      startWatcher();
      return;
    }
    let mtimeLastSeen: number | null = null;
    let fileSeen = false;
    missingConfigPoll = setInterval(() => {
      // Act on two equal looks in a row, so a file still being written, or one
      // briefly gone while an editor replaces it, is not reported.
      const mtime = configMtimeMs();
      const settled = mtime === mtimeLastSeen;
      mtimeLastSeen = mtime;
      if (mtime !== null) fileSeen = true;
      if (!settled) return;
      if (mtime === null) {
        // Deleted again before we got to watch it, but a client may have read it.
        // void: a timer callback cannot await; the handler owns its failures.
        if (fileSeen) void handleWatcherEvent("unlink");
        fileSeen = false;
        return;
      }
      clearMissingConfigPoll();
      startWatcher();
      // The handler tells our own seed write from an external one, by mtime.
      // void: a timer callback cannot await; the handler owns its failures.
      void handleWatcherEvent("add");
    }, MISSING_CONFIG_POLL_MS);
  };

  const clearMissingConfigPoll = (): void => {
    if (missingConfigPoll) clearInterval(missingConfigPoll);
    missingConfigPoll = null;
  };

  // chokidar attaches asynchronously, and an edit made before it has is never
  // reported. So the file's fingerprint is read synchronously here and compared
  // once the watcher is live: every edit after this call is seen by one or the
  // other.
  const startWatcher = (): void => {
    const fingerprintAtStart = configFingerprint();
    // `awaitWriteFinish` coalesces the multi-event sequence editors produce
    // when they save via temp-file + rename (the watched path briefly
    // disappears then reappears). The stability threshold also covers our
    // own atomically-written rename, so a single backend POST yields one
    // event to inspect rather than an unlink/add pair.
    const watcher = chokidarWatch(mcpConfigPath, {
      ignoreInitial: true,
      awaitWriteFinish: {
        stabilityThreshold: WATCH_SETTLE_MS,
        pollInterval: 50,
      },
    });
    mcpConfigWatcher = watcher;
    const onEvent = (event: string): void => {
      if (event === "unlink") {
        // Back to looking for the file: chokidar is now on the directory.
        // void: an event listener cannot await; closeWatcher owns its failures.
        void closeWatcher();
        ensureWatcher();
      }
      // void: an event listener cannot await; the handler owns its failures.
      void handleWatcherEvent(event);
    };
    watcher.on("all", onEvent);
    watcher.on("error", handleWatcherError);
    // Looks again for as long as the file keeps changing, so a file still being
    // written is not reported.
    const reportEditDuringStart = (
      lastSeen: ConfigFingerprint | null,
    ): void => {
      if (mcpConfigWatcher !== watcher) return;
      const fingerprint = configFingerprint();
      if (fingerprint === null) onEvent("unlink");
      else if (sameFingerprint(fingerprint, fingerprintAtStart)) return;
      else if (sameFingerprint(fingerprint, lastSeen)) onEvent("change");
      else
        setTimeout(() => reportEditDuringStart(fingerprint), WATCH_SETTLE_MS);
    };
    // Not on "ready" itself: on macOS the kernel starts reporting a file only
    // once the event loop next polls, so an edit made just after "ready" can
    // still be missed.
    watcher.on("ready", () =>
      setTimeout(
        () => reportEditDuringStart(fingerprintAtStart),
        WATCH_SETTLE_MS,
      ),
    );
  };

  const maybeStopWatcher = async (): Promise<void> => {
    if (serverEventSubscribers.size > 0) return;
    clearMissingConfigPoll();
    await closeWatcher();
  };

  const closeWatcher = async (): Promise<void> => {
    if (!mcpConfigWatcher) return;
    const w = mcpConfigWatcher;
    mcpConfigWatcher = null;
    try {
      await w.close();
    } catch {
      // Closing a chokidar instance can throw on already-closed handles
      // (e.g. if the underlying fs watch was unhooked by a signal). The
      // resource is gone either way; nothing to do.
    }
  };

  // --- Events webhook receiver (#3064) -----------------------------------
  //
  // One receiver per backend process, shared by every tab: a webhook grant is
  // the server's, not a tab's, so a reload must not lose the secrets the
  // receiver verifies with. The callback URL is mutable for the life of the
  // process (Settings re-points it at a new tunnel without a restart); a
  // restart returns it to the flag / env / bind-derived value.
  const webhookReceiver = options.webhookReceiverUrl
    ? new WebhookReceiver()
    : undefined;
  const webhookReceiverDefaultUrl =
    options.webhookReceiverDefaultUrl ?? options.webhookReceiverUrl;
  let webhookReceiverUrl = options.webhookReceiverUrl;

  // Apply origin validation middleware first (before auth)
  // This prevents DNS rebinding attacks by validating Origin header
  app.use("*", createOriginMiddleware(allowedOrigins));

  // Apply auth middleware unless dangerously omitted
  if (!dangerouslyOmitAuth) {
    app.use("*", createAuthMiddleware(authToken));
  }

  app.get("/api/config", async (c) => {
    // `secretStorage` is re-resolved per request, not taken from the
    // startup payload. It describes bytes on disk that this very process
    // changes — the first `set` under a newly-set passphrase encrypts a
    // pre-existing plaintext file — so a value captured at boot would keep
    // telling every page load "still unencrypted" until a restart. That is
    // stale in the safe direction, but stale about the single fact this
    // field exists to state, which makes re-reading a small file per config
    // fetch (once per page load) the obviously right trade.
    const secretStorage = options.secretStorageResolver
      ? await options.secretStorageResolver()
      : options.initialConfig?.secretStorage;
    const payload = {
      ...options.initialConfig,
      writable,
      // Assigned unconditionally, not spread-when-truthy. The resolver's
      // contract is that `undefined` means "not known right now", and a
      // conditional spread leaves the *startup* descriptor from
      // `initialConfig` standing in its place — so a store that became
      // undescribable would keep serving a stale, confident answer. Setting
      // it to `undefined` is what clears it; `c.json` omits the key.
      secretStorage,
      ...(options.sandboxUrl ? { sandboxUrl: options.sandboxUrl } : {}),
      ...(webhookReceiver
        ? {
            webhookReceiverUrl,
            webhookReceiverDefaultUrl,
          }
        : {}),
    };
    return c.json(payload);
  });

  if (webhookReceiver) {
    registerWebhookRoutes(app, webhookReceiver, {
      get: () => webhookReceiverUrl,
      set: (url) => {
        webhookReceiverUrl = url ?? webhookReceiverDefaultUrl;
        return webhookReceiverUrl;
      },
    });
  }

  /**
   * Hand the backend a wrapped MCP App document and get back the URL its
   * dedicated origin serves it from (#2056).
   *
   * The browser is what holds the document — it read the `ui://` resource over
   * the MCP connection and wrapped it — so the only way it can reach a real
   * HTTP origin is to hand the bytes back. This route is the authenticated
   * seam for that; the returned URL is unguessable and is served by a separate
   * listener on its own port, which is what makes the app's origin real
   * instead of opaque.
   */
  app.post(
    "/api/app-document",
    // Before the parse, not after: see MAX_APP_DOCUMENT_BODY_BYTES.
    bodyLimit({
      maxSize: MAX_APP_DOCUMENT_BODY_BYTES,
      onError: (c) => c.json({ error: "Document too large" }, 413),
    }),
    async (c) => {
      const publish = options.publishAppDocument;
      if (!publish) {
        return c.json({ error: "App-origin hosting is not available" }, 503);
      }
      let parsed: unknown;
      try {
        parsed = await c.req.json();
      } catch {
        return c.json({ error: "Invalid JSON body" }, 400);
      }
      // `null` and `[1,2]` are both valid JSON, so `c.req.json()` resolving is
      // not proof there is an object to destructure — and destructuring `null`
      // here would throw OUTSIDE the try above, turning a malformed body into a
      // 500 instead of the 400 every other bad shape gets.
      if (
        parsed === null ||
        typeof parsed !== "object" ||
        Array.isArray(parsed)
      ) {
        return c.json({ error: "Invalid JSON body" }, 400);
      }
      const { html, csp } = parsed as { html?: unknown; csp?: unknown };
      if (typeof html !== "string" || html === "") {
        return c.json({ error: "Missing html" }, 400);
      }
      if (csp !== undefined && typeof csp !== "string") {
        return c.json({ error: "csp must be a string" }, 400);
      }
      if (csp !== undefined && !isHeaderSafeValue(csp)) {
        // Rejected here rather than sanitized: a policy carrying a control
        // character is not a policy with a stray byte in it, it is a caller
        // doing something this route has no honest interpretation of.
        return c.json({ error: "csp is not a valid header value" }, 400);
      }
      if (html.length > MAX_APP_DOCUMENT_CHARS) {
        return c.json({ error: "Document too large" }, 413);
      }
      if (csp !== undefined && csp.length > MAX_APP_CSP_CHARS) {
        return c.json({ error: "csp too large" }, 413);
      }
      const published = publish({ html, csp });
      if (!published) {
        return c.json({ error: "App-origin hosting is not available" }, 503);
      }
      return c.json(published);
    },
  );

  app.post("/api/mcp/connect", async (c) => {
    let body: RemoteConnectRequest;
    try {
      body = (await c.req.json()) as RemoteConnectRequest;
    } catch {
      return c.json({ error: "Invalid JSON body" }, 400);
    }

    const config = body.config as MCPServerConfig;
    if (!config) {
      return c.json({ error: "Missing config" }, 400);
    }
    // Refused rather than quietly replaced by the default the transport would
    // fall back to: the caller asked for a limit it is not going to get.
    const maxResponseSizeMb = body.settings?.maxResponseSizeMb;
    if (
      maxResponseSizeMb !== undefined &&
      !isMaxResponseSizeMb(maxResponseSizeMb)
    ) {
      return c.json(
        {
          error: `settings.maxResponseSizeMb must be ${MAX_RESPONSE_SIZE_MB_EXPECTED}`,
        },
        400,
      );
    }

    const sessionId = crypto.randomUUID();
    const session = new RemoteSession(sessionId, {
      serverName: sessionServerName(body.serverName),
      transport: config.type ?? "stdio",
    });

    let transport: Awaited<ReturnType<typeof createTransportNode>>["transport"];
    let authHandle: ReturnType<typeof createRemoteAuthProvider>;
    try {
      const initialAuthState =
        body.authState ??
        (body.oauthTokens ? { oauthTokens: body.oauthTokens } : undefined);
      authHandle = createRemoteAuthProvider(initialAuthState);

      const result = createTransportNode(config, {
        pipeStderr: true,
        onStderr: (entry) => session.onStderr(entry),
        onFetchRequest: (entry) => session.onFetchRequest(entry),
        onFetchResponseBody: (id, body) =>
          session.onFetchResponseBody(id, body),
        onFetchStreamUpdate: (id, stream) =>
          session.onFetchStreamUpdate(id, stream),
        authProvider: authHandle?.provider,
        settings: body.settings,
        // Always intercept 401/403 on the node MCP transport. Without this, the
        // SDK's built-in auth() retry on a frozen token snapshot can hang or
        // succeed locally while /api/mcp/send still awaits a JSON-RPC response.
        interceptAuthChallenges: true,
      });
      transport = result.transport;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      return c.json({ error: `Failed to create transport: ${msg}` }, 500);
    }

    session.setAuthProviderHandle(authHandle ?? null);
    session.setTransport(transport);
    transport.onmessage = (msg) => session.onMessage(msg);

    // Track if transport closes/errors during start - this matches local behavior
    // If transport.start() throws, we catch it. If it resolves but transport closes immediately,
    // we detect that too (process failure after spawn).
    let transportFailed = false;
    let transportError: string | null = null;

    const originalOnclose = transport.onclose;
    const originalOnerror = transport.onerror;

    // Set up error handlers BEFORE calling start() so we catch failures during start
    transport.onerror = (err) => {
      if (session.handleTransportAuthError(err)) {
        originalOnerror?.(err);
        return;
      }
      transportFailed = true;
      transportError = err instanceof Error ? err.message : String(err);
      originalOnerror?.(err);
    };

    transport.onclose = () => {
      const session = sessions.get(sessionId);
      if (session) {
        // Mark transport as dead but don't delete session yet
        // We'll notify client via SSE and cleanup when client disconnects
        const errorMsg =
          transportError || "Transport closed - process may have exited";
        session.markTransportDead(errorMsg);
        // If no client connected yet, the client may still be about to
        // open /api/mcp/events for this session — common path when the
        // subprocess fails during startup, after we've already returned
        // 200 with the sessionId. Hold the session (with the queued
        // stderr + transport_error event) for a grace window so the
        // events endpoint can drain them and surface a real error to
        // the user. The endpoint cleans up on stream close; this TTL
        // sweeps sessions whose client never connects at all.
        if (!session.hasEventConsumer()) {
          // This sweep is a best-effort GC of an abandoned session, not work
          // the process must stay alive for — unref it so a pending timer
          // can't keep the event loop (or a test worker) alive for 30s after
          // everything else has finished.
          setTimeout(() => {
            const stale = sessions.get(sessionId);
            if (stale && !stale.hasEventConsumer()) {
              sessions.delete(sessionId);
            }
          }, 30_000).unref();
        }
      } else {
        // Session not created yet - failed during start
        transportFailed = true;
        transportError =
          transportError ||
          "Transport closed during start - process may have failed";
      }
      originalOnclose?.();
    };

    try {
      // transport.start() should throw if process fails to start
      // If it resolves, the process should be running
      await transport.start();

      // Check if transport failed during start (onerror/onclose fired synchronously)
      if (transportFailed) {
        const errorMsg = transportError || "Transport failed during start";
        return c.json({ error: `Failed to start transport: ${errorMsg}` }, 500);
      }
    } catch (err) {
      // transport.start() threw - this is the expected failure path
      if (err instanceof AuthChallengeError) {
        try {
          await transport.close();
        } catch {
          // Best-effort cleanup when connect fails with auth challenge.
        }
        session.noteAuthChallengeDeliveredViaHttp();
        return c.json({
          ok: false,
          kind: "auth_challenge",
          authChallenge: err.authChallenge,
        });
      }
      const msg = err instanceof Error ? err.message : String(err);
      // Preserve 401 only when the transport/SDK reports it (no message guessing)
      const status =
        (err as { code?: number; status?: number }).code ??
        (err as { code?: number; status?: number }).status;
      const is401 = status === 401;
      return c.json(
        { error: `Failed to start transport: ${msg}` },
        is401 ? 401 : 500,
      );
    }

    // Transport started successfully - add to sessions
    sessions.set(sessionId, session);
    // Covers a browser that goes away between this 200 and opening
    // /api/mcp/events; the events route cancels it on attach.
    armSessionReap(session);

    return c.json({ sessionId });
  });

  app.post("/api/mcp/send", async (c) => {
    let body: RemoteSendRequest & { sessionId?: string };
    try {
      body = (await c.req.json()) as RemoteSendRequest & { sessionId?: string };
    } catch {
      return c.json({ error: "Invalid JSON body" }, 400);
    }

    const { sessionId, message, relatedRequestId, headers, protocolVersion } =
      body;
    if (!sessionId || !message) {
      return c.json({ error: "Missing sessionId or message" }, 400);
    }

    const session = sessions.get(sessionId);
    if (!session) {
      return c.json({ error: "Session not found" }, 404);
    }

    // Check if transport is dead - return error immediately (matches local behavior)
    if (session.isTransportDead()) {
      const errorMsg = session.getTransportError() || "Transport closed";
      return c.json({ ok: false, kind: "transport_error", error: errorMsg });
    }

    // The browser's SDK Client negotiated the version; hand it to the real
    // upstream transport before the send so `Mcp-Protocol-Version` is stamped
    // on this request and everything after it (#1935).
    session.applyProtocolVersion(protocolVersion);

    const requestId = requestIdForSendWait(message);
    let responseWait: Promise<void> | undefined;
    if (requestId !== undefined) {
      // An `events/stream` is held open for as long as the subscription runs,
      // so its wait has no timeout; the browser's abort, a cancellation or the
      // server's final frame ends it (#3029).
      responseWait = session.waitForRequestResponse(
        requestId,
        isUnboundedStreamRequest(message) ? 0 : undefined,
      );
      // When send() throws, the catch below cancels this wait unawaited.
      void responseWait.catch(() => {});
    }
    // A cancelled request gets no answer: release the `/api/mcp/send` still
    // holding open for it, which for an unbounded stream would otherwise never
    // return (#3029).
    const cancelledId = cancelledRequestIdOf(message);
    if (cancelledId !== undefined) {
      session.releaseRequestWait(cancelledId);
    }

    // #2140: this route is held open for the whole call, so the browser
    // aborting its `POST /api/mcp/send` mid-flight *is* the client's
    // cancellation signal on a per-request-stream upstream. Forward it as
    // `requestSignal` so the upstream StreamableHTTP transport closes that
    // request's SSE response stream, which is what the 2026-07-28 spec makes
    // the cancellation signal. A transport with no per-request stream (stdio,
    // SSE) ignores the option, and a *cancel* never reaches it as an abort
    // anyway: `RemoteClientTransport` withholds `hasPerRequestStream` there, so
    // the SDK keeps sending `notifications/cancelled`. Forwarding the
    // disconnect unconditionally is still right — a browser that went away
    // mid-call is not waiting for the answer whatever the transport is.
    const upstreamAbort = new AbortController();
    const clientSignal = c.req.raw.signal;
    const onClientDisconnect = () => {
      upstreamAbort.abort(clientSignal.reason);
      // The response will never arrive now; release the wait so this handler
      // unwinds instead of sitting on a promise nothing can settle.
      if (requestId !== undefined) {
        session.cancelRequestWait(requestId);
      }
    };
    if (clientSignal.aborted) {
      onClientDisconnect();
    } else {
      clientSignal.addEventListener("abort", onClientDisconnect, {
        once: true,
      });
    }

    try {
      // SEP-2243: apply the client's mirrored headers to the upstream request,
      // restricted to the `Mcp-Param-` prefix so a client can't inject other
      // upstream headers. The StreamableHTTP transport merges these onto the
      // outbound fetch; other transports ignore unknown send options. The
      // SEP-2792 `Accept-Language` mirror is not taken from the client at all:
      // the transport derives it from the message itself (#2987).
      const paramHeaders = mcpParamHeadersOnly(headers);
      await session.transport.send(message, {
        relatedRequestId: relatedRequestId as string | number | undefined,
        ...(paramHeaders && { headers: paramHeaders }),
        requestSignal: upstreamAbort.signal,
      });
      if (responseWait) {
        await responseWait;
      }
      return c.json({ ok: true });
    } catch (err) {
      if (requestId !== undefined) {
        session.cancelRequestWait(requestId);
      }
      if (err instanceof AuthChallengeError) {
        session.noteAuthChallengeDeliveredViaHttp();
        return c.json({
          ok: false,
          kind: "auth_challenge",
          authChallenge: err.authChallenge,
        });
      }
      const msg = err instanceof Error ? err.message : String(err);
      // Keep an HTTP failure's classification typed on the wire, so the
      // browser rebuilds an `SdkHttpError` the era probe can classify (#2660).
      if (err instanceof SdkHttpError) {
        const text = err.data.text;
        // The 429's own header, by this send's JSON-RPC id (#2442). Read off
        // the message rather than `requestId`, which is unset for a request
        // the route deliberately does not wait on (`subscriptions/listen`).
        const sentId = "id" in message ? message.id : undefined;
        const retryAfter =
          isRateLimitError(err) &&
          (typeof sentId === "string" || typeof sentId === "number")
            ? session.takeRetryAfter(sentId)
            : undefined;
        return c.json({
          ok: false,
          kind: "transport_error",
          error: msg,
          http: {
            code: err.code,
            status: err.status,
            ...(err.statusText !== undefined && {
              statusText: err.statusText,
            }),
            ...(typeof text === "string" && { text }),
            ...(retryAfter !== undefined && { retryAfter }),
          },
        });
      }
      return c.json({ ok: false, kind: "transport_error", error: msg });
    } finally {
      clientSignal.removeEventListener("abort", onClientDisconnect);
    }
  });

  // Prime every SSE stream the instant it opens — see SSE_PRIMING_COMMENT.
  app.get("/api/mcp/events", async (c) => {
    const sessionId = c.req.query("sessionId");
    if (!sessionId) {
      return c.json({ error: "Missing sessionId query" }, 400);
    }

    const session = sessions.get(sessionId);
    if (!session) {
      return c.json({ error: "Session not found" }, 404);
    }

    return streamSSE(c, async (stream) => {
      // The most recent write, so a terminate (#2831) can let the event it
      // just pushed reach the client before the stream is closed.
      let lastWrite: Promise<unknown> = Promise.resolve();
      const consumer = (event: SessionEvent): void => {
        const data = JSON.stringify(event);
        lastWrite = stream
          .writeSSE({
            event: event.type,
            data,
          })
          .catch(() => {
            // The peer is gone; nothing is left to deliver it to.
          });
      };
      session.setEventConsumer(consumer);

      // Crash-on-startup path: if the subprocess died between POST
      // /api/mcp/connect (which returned 200) and this GET, the session is
      // alive but the transport is dead. setEventConsumer above just
      // drained the queued stderr + the transport_error event. Yield once
      // so the writeSSE writes flush, then return — closing the stream and
      // surfacing the real error instead of a bare 404 / silent hang.
      //
      // This branch needs no abort listener despite its `await`: it performs
      // the same teardown unconditionally on the way out, so a disconnect
      // during the yield changes nothing.
      if (session.isTransportDead()) {
        await new Promise((resolve) => setTimeout(resolve, 0));
        session.clearEventConsumer();
        sessions.delete(sessionId);
        return;
      }

      // Prime only after the consumer is registered, so nothing observable
      // to the client happens before this stream can actually report
      // events. See SSE_PRIMING_COMMENT. The disconnect cleanup is
      // registered ahead of that priming write and the stream is then held
      // open until the client aborts — see primeAndHoldSseStream (#1999).
      await primeAndHoldSseStream(
        stream,
        () => {
          // Client disconnected. A stream that was already replaced by a newer
          // one owns nothing any more, so it must not touch the session.
          if (!session.detachEventConsumer(consumer)) return;

          // If transport is dead and no client connected, cleanup session
          if (session.isTransportDead()) {
            sessions.delete(sessionId);
            return;
          }
          // Otherwise give a reattach (the OAuth redirect's) the grace window,
          // then close the transport — a closed tab must not keep a stdio
          // child alive until the Inspector exits (#2824).
          armSessionReap(session);
        },
        { signal: session.terminatedSignal, flush: () => lastWrite },
      );
    });
  });

  app.post("/api/mcp/disconnect", async (c) => {
    let body: { sessionId?: string };
    try {
      body = (await c.req.json()) as { sessionId?: string };
    } catch {
      return c.json({ error: "Invalid JSON body" }, 400);
    }

    const sessionId = body.sessionId;
    if (!sessionId) {
      return c.json({ error: "Missing sessionId" }, 400);
    }

    const session = sessions.get(sessionId);
    if (session) {
      session.cancelDetachGrace();
      session.clearEventConsumer();
      // The session is over: end its route on a tab stream (#3107), which
      // would otherwise keep it — and its transport — referenced for as long
      // as that tab stays open.
      session.terminate();
      // The browser's disconnect ends the upstream session too (#2924): the
      // backend holds the real Streamable HTTP transport, so this is where the
      // session-terminating DELETE is sent, through that transport's own fetch
      // and auth headers. Best-effort and bounded; a no-op for stdio and SSE.
      await terminateSessionBestEffort(session.transport);
      await session.transport.close();
      sessions.delete(sessionId);
    }

    return c.json({ ok: true });
  });

  // #2831: the operator's view of every live session, including ones whose
  // tab went away, and a way to end one without restarting the Inspector.
  // Behind the same `x-mcp-remote-auth` middleware as every other route.
  app.get("/api/mcp/sessions", (c) => {
    const list: RemoteSessionListResponse = {
      sessions: [...sessions.values()]
        .map((session) => session.describe())
        .sort((a, b) => a.createdAt.localeCompare(b.createdAt)),
    };
    return c.json(list);
  });

  app.delete("/api/mcp/sessions/:sessionId", async (c) => {
    const sessionId = c.req.param("sessionId");
    const session = sessions.get(sessionId);
    if (!session) {
      return c.json({ error: "Session not found" }, 404);
    }
    // Forgotten first, so the transport's `onclose` finds no session to mark
    // dead and sweep — the same order the detach-grace reap uses.
    sessions.delete(sessionId);
    session.cancelDetachGrace();
    // A tab still attached learns why its connection ended instead of seeing
    // the stream go quiet; a detached session queues it for nobody, harmlessly.
    session.markTransportDead(SESSION_TERMINATED_MESSAGE);
    // …then end that tab's events stream, which would otherwise stay open
    // until the browser aborts it.
    session.terminate();
    session.rejectActiveRequestWaits(new Error(SESSION_TERMINATED_MESSAGE));
    await session.transport.close().catch(() => {
      // Best-effort: the session is already forgotten either way.
    });
    return c.json({ ok: true });
  });

  app.post("/api/mcp/auth-state", async (c) => {
    let body: RemoteSetAuthStateRequest;
    try {
      body = (await c.req.json()) as RemoteSetAuthStateRequest;
    } catch {
      return c.json({ error: "Invalid JSON body" }, 400);
    }

    const { sessionId, authState } = body;
    if (!sessionId || !authState) {
      return c.json({ error: "Missing sessionId or authState" }, 400);
    }

    const session = sessions.get(sessionId);
    if (!session) {
      return c.json({ error: "Session not found" }, 404);
    }

    if (session.isTransportDead()) {
      const errorMsg = session.getTransportError() || "Transport closed";
      return c.json({ ok: false, kind: "transport_error", error: errorMsg });
    }

    try {
      session.setAuthState(authState);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      return c.json({ error: msg }, 400);
    }

    return c.json({ ok: true });
  });

  app.post("/api/fetch", async (c) => {
    let body: {
      url: string;
      method?: string;
      headers?: Record<string, string>;
      body?: string;
      /** Per-request deadline, set only by a bounded OAuth call (#2319). */
      timeoutMs?: number;
      /** `"manual"`: return a redirect to the caller rather than follow it. */
      redirect?: string;
    };
    try {
      body = (await c.req.json()) as typeof body;
    } catch {
      return c.json({ error: "Invalid JSON body" }, 400);
    }

    const {
      url,
      method = "GET",
      headers = {},
      body: reqBody,
      timeoutMs: requestedTimeoutMs,
      redirect,
    } = body;
    if (!url) {
      return c.json({ error: "Missing url" }, 400);
    }

    // #2319: bound the outbound call, and release it when the browser gives up.
    // This hop is where a client-side deadline used to stop being enforceable:
    // the browser abandons its promise, but the request it made is served here,
    // and an outbound fetch with neither a signal nor a timeout holds a handler
    // and an authorization-server socket open indefinitely — once per timed-out
    // retry (Copilot). `c.req.raw.signal` is the propagated cancellation, now
    // that `createRemoteFetch` forwards it; the timer is the backstop for a
    // client that vanishes without aborting, and it matches the client-side
    // budget so the two agree on when this is hopeless.
    const controller = new AbortController();
    // Set by the timer below and read in the `catch`. The fetch rejects with
    // the signal's abort reason, but which of several aborts won is not worth
    // inferring from the error — the flag says it directly, the same
    // normalization `withOAuthRequestTimeout` uses.
    let deadlineFired = false;
    const clientSignal: AbortSignal | undefined = c.req.raw.signal;
    const signal = clientSignal
      ? AbortSignal.any([controller.signal, clientSignal])
      : controller.signal;
    // Cleared in `finally`, before the handler returns. Safe because by then
    // the body has been either read or explicitly cancelled — this route never
    // hands a live stream to its caller, so there is nothing left for the timer
    // to protect and nothing it could sever.
    // ⚠️ Only the caller decides whether this request is bounded, and by how
    // much. On the web client today this route carries OAuth work only — MCP
    // transport traffic rides `/api/mcp/*`, since `createRemoteTransport`
    // ignores the fetch it is handed (see `MAX_PROXIED_RESPONSE_BYTES`).
    // But `createRemoteFetch` is a general-purpose fetch and the route proxies
    // whatever it is sent, so an unconditional timer here would also bound a
    // caller that legitimately waits longer than the OAuth budget — a request
    // withholding its response headers, say — and report it as an OAuth
    // timeout besides (Copilot). No deadline in the envelope means no timer at
    // all.
    // Clamped to what `setTimeout` can schedule: past 2**31-1 the delay
    // overflows and Node falls back to 1ms, turning an over-large budget into
    // an immediate timeout. Non-finite is ignored outright rather than
    // defaulted — an envelope carrying `NaN` is a malformed request, and the
    // safe reading of a malformed deadline is "no deadline".
    const deadlineMs =
      typeof requestedTimeoutMs === "number" &&
      Number.isFinite(requestedTimeoutMs)
        ? Math.min(2_147_483_647, Math.max(0, Math.round(requestedTimeoutMs)))
        : undefined;
    // Redacted for the same reason `OAuthRequestTimeoutError` redacts: this
    // message and this URL are handed back to the browser, recorded in the
    // Network log and persisted, and an OAuth endpoint's query string can carry
    // a `code`, an `access_token` or a `client_secret` (Copilot).
    const safeUrl = redactUrlQuery(url);
    const timer =
      deadlineMs === undefined
        ? undefined
        : setTimeout(() => {
            deadlineFired = true;
            controller.abort(
              new Error(
                `proxied request to ${safeUrl} timed out after ${deadlineMs}ms`,
              ),
            );
          }, deadlineMs);

    try {
      // Proxy-aware, not the bare global. This route is the browser's ONLY way
      // out to the network: the web client's `environment.fetch` is
      // `createRemoteFetch()`, which forwards OAuth discovery and token
      // requests here. Left on the global `fetch`, a corporate-proxy user could
      // connect to a server but never authorize against it. Node's native
      // `NODE_USE_ENV_PROXY` is present at our floor but opt-in at process
      // start and still experimental (#2067). The guard (#2749) reads the same proxy
      // variables and routes through the same `EnvHttpProxyAgent` class.
      //
      // Guarded because some of these URLs come from the server under test:
      // every hop is checked against the link-local / metadata block-list,
      // redirects are followed there rather than by the fetch, and each
      // connection the guard opens is pinned to the addresses it checked.
      // What it can and cannot promise behind a proxy is its header.
      //
      // A caller that asked for `redirect: "manual"` gets the redirect back
      // instead: the SDK applies its own same-origin policy to token requests,
      // and following the hop here would hide the redirect from it. Any other
      // value keeps the follow behavior above.
      const res = await guardedFetch(url, {
        method,
        headers: normalizeFetchHeaders(headers),
        body: reqBody,
        signal,
        ...(redirect === "manual" && { redirect }),
      });

      const resHeaders: Record<string, string> = {};
      res.headers.forEach((v, k) => {
        resHeaders[k] = v;
      });

      const contentType = res.headers.get("content-type");
      const isStream =
        contentType?.includes("text/event-stream") ||
        contentType?.includes("application/x-ndjson");
      let resBody: string | undefined;
      if (!isStream && res.body) {
        // An oversize body is never relayed. What replaces it depends on the
        // upstream status:
        //
        // - A success becomes a 502: the upstream answered, and what it
        //   answered is more than this gateway will buffer, so there is no
        //   faithful way to hand it on. Distinct from the 500 an outbound
        //   failure gets and the 504 a deadline gets; the browser surfaces it
        //   through `createRemoteFetch` as a failed fetch carrying this message.
        // - An error status is relayed as itself, with its headers and no body
        //   (less the dropped body's framing headers, #2771).
        //   The status is what an OAuth client acts on there — a 404 from a
        //   path-aware protected-resource metadata URL is what sends SDK
        //   discovery on to the root well-known URL — and a 502 in its place
        //   would end discovery instead of letting it fall back.
        const refuseOversize = () =>
          res.ok
            ? c.json(
                {
                  error: `response from ${safeUrl} exceeds the ${MAX_PROXIED_RESPONSE_BYTES}-byte limit for a proxied response`,
                },
                502,
              )
            : c.json({
                ok: res.ok,
                status: res.status,
                statusText: res.statusText,
                headers: withoutBodyFraming(resHeaders),
              });
        if (
          declaresOversizeBody(
            res.headers.get("content-length"),
            MAX_PROXIED_RESPONSE_BYTES,
          )
        ) {
          // Refused before a byte is read, so nothing else will release the
          // body. Not awaited, for the same reason as the stream branch below;
          // the callee owns its failure through the `catch`.
          void res.body.cancel().catch(() => {});
          return refuseOversize();
        }
        // Cancels its own reader on overflow.
        const read = await readCappedText(res.body, MAX_PROXIED_RESPONSE_BYTES);
        if (read.kind === "overflow") return refuseOversize();
        resBody = read.text;
      } else if (isStream) {
        // This route does not return the stream — it answers with JSON and no
        // body — so nobody downstream owns it and nothing will ever read it.
        // Left un-cancelled, an OAuth endpoint that sends event-stream or
        // NDJSON headers and never closes would hold the upstream socket open
        // for good, since the `finally` below clears the only deadline once
        // this handler returns (Copilot). Best-effort, like `releaseBody` in
        // `oidcDiscoveryCompat`: a body already consumed, locked or absent is
        // not an error here. Measured, undici does reclaim an unread body on
        // its own in this configuration — so this is belt and braces rather
        // than a demonstrated leak, and it is kept because relying on that is
        // an implementation detail of the fetch beneath us, not a contract.
        //
        // ⚠️ Started, not awaited. `ReadableStream.cancel()` adopts the
        // underlying source's cancel promise, which is permitted never to
        // settle — awaiting it would keep this handler pending forever, and on
        // an unbounded request there is no timer to release it either
        // (Copilot). The `void` is the documented case where the callee owns
        // its failures, via the `catch` below, and the caller cannot await.
        void res.body?.cancel().catch(() => {});
      }

      return c.json({
        ok: res.ok,
        status: res.status,
        statusText: res.statusText,
        headers: resHeaders,
        body: resBody,
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (deadlineFired) {
        // Stamped so the browser can rebuild an `OAuthRequestTimeoutError`
        // rather than receiving a plain `Error` that no `instanceof` check
        // downstream can recognize (Copilot). 504 because that is what this
        // is — the gateway gave up on the upstream, not a fault in the route.
        return c.json(
          {
            error: msg,
            code: OAUTH_TIMEOUT_WIRE_CODE,
            url: safeUrl,
            timeoutMs: deadlineMs,
          },
          504,
        );
      }
      // A refused destination is the caller's request being declined, not a
      // fault in the route, so 403 — the status v1's `/fetch` returns for it.
      // Stamped, like the deadline above, so the browser can rebuild the
      // typed `FetchTargetError` and report the refusal by the URL that was
      // actually refused — a redirect hop, possibly — rather than as an opaque
      // "Remote fetch failed (403)" (#2846).
      const refused = findFetchTargetError(err);
      if (refused) {
        const body: FetchTargetRefusedWire = {
          error: refused.message,
          code: FETCH_TARGET_REFUSED_WIRE_CODE,
          url: redactUrlQuery(refused.url ?? url),
        };
        return c.json(body, 403);
      }
      return c.json({ error: msg }, 500);
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
  });

  app.post("/api/log", async (c) => {
    const body = (await c.req.json().catch(() => ({}))) as Partial<LogEvent>;
    if (fileLogger) {
      forwardLogEvent(fileLogger, body);
    }
    return c.json({ ok: true });
  });

  app.get("/api/storage/:storeId", async (c) => {
    const storeId = c.req.param("storeId");
    if (!storeId || !validateStoreId(storeId)) {
      return c.json({ error: "Invalid storeId" }, 400);
    }

    const filePath = getStoreFilePath(storageDir, storeId);

    try {
      if (storeId === "client") {
        const config = await readClientConfigStore(filePath, secretStore);
        return c.json(config);
      }

      // The OAuth store is split across the file (non-secret state) and the
      // secret store (tokens, client secrets) — reads rejoin the two, and
      // lazily migrate a pre-split plaintext file. Other stores are raw KV.
      if (storeId === OAUTH_STORE_ID) {
        const snapshot = await readOAuthStore(filePath, secretStore);
        return c.json(snapshot ?? {});
      }

      const raw = await readStoreFile(filePath);
      if (raw === null) {
        return c.json({}, 200);
      }
      const store = parseStore(raw);
      return c.json(store);
    } catch (error) {
      // Lock contention and secret-store failures are retryable/actionable
      // — map them to 503 like the write paths, not a generic 500.
      const keychainResp = keychainErrorResponse(c, error);
      if (keychainResp) return keychainResp;
      const msg = error instanceof Error ? error.message : String(error);
      return c.json({ error: `Failed to read store: ${msg}` }, 500);
    }
  });

  app.post(
    "/api/storage/:storeId",
    // Before the parse, not after: see MAX_STORAGE_BODY_BYTES.
    bodyLimit({
      maxSize: MAX_STORAGE_BODY_BYTES,
      onError: (c) => c.json({ error: "Storage payload too large" }, 413),
    }),
    async (c) => {
      const storeId = c.req.param("storeId");
      if (!storeId || !validateStoreId(storeId)) {
        return c.json({ error: "Invalid storeId" }, 400);
      }

      let body: unknown;
      try {
        body = await c.req.json();
      } catch {
        return c.json({ error: "Invalid JSON body" }, 400);
      }

      const filePath = getStoreFilePath(storageDir, storeId);

      try {
        if (storeId === "client") {
          await writeClientConfigStore(filePath, body, secretStore);
          return c.json({ ok: true });
        }

        // The OAuth store routes through the shared locked merge + secret
        // split. Sectioned bodies overlay only the named entries (the
        // remote OAuth persist backend sends a `{ sections, snapshot }`
        // envelope — see `parseOAuthStoreWriteBody`) — without that, a
        // browser tab holding a stale snapshot would overwrite entries
        // other processes (daemon, CLI) wrote since the tab loaded. A
        // plain blob body is a full replacement, still split.
        //
        // The descriptor used to ride a `?sections=` query parameter.
        // Reject it rather than ignore it: silently dropping a stale
        // client's descriptor would turn its sectioned merge into a
        // destructive full replacement.
        if (c.req.query("sections") !== undefined) {
          return c.json(
            {
              error:
                "The sections descriptor moved from the ?sections query parameter to the request body",
            },
            400,
          );
        }
        if (storeId === OAUTH_STORE_ID) {
          const write = parseOAuthStoreWriteBody(body);
          if (!write) {
            return c.json(
              { error: "OAuth store writes require an OAuth state body" },
              400,
            );
          }
          await writeOAuthSections(
            filePath,
            write.snapshot,
            write.sections,
            secretStore,
          );
          return c.json({ ok: true });
        }

        const jsonData = serializeStore(body);
        await writeStoreFile(filePath, jsonData);
        return c.json({ ok: true });
      } catch (error) {
        // A malformed client.json body fails `parseClientConfig` with a ZodError
        // — that's a client error (bad request), not a server failure. Return 400
        // with the same human-readable formatting the load path uses, rather than
        // letting it fall through to the generic 500 below.
        if (error instanceof ZodError) {
          return c.json({ error: formatClientConfigLoadError(error) }, 400);
        }
        // Secret-store failures (keychain down, secrets file unreadable) are
        // typed; map them to the actionable 503 for every store that touches
        // the secret store (client and oauth) — the helper returns undefined
        // for anything else, so running it unconditionally is safe.
        const keychainResp = keychainErrorResponse(c, error);
        if (keychainResp) return keychainResp;
        const msg = error instanceof Error ? error.message : String(error);
        return c.json({ error: `Failed to write store: ${msg}` }, 500);
      }
    },
  );

  app.delete("/api/storage/:storeId", async (c) => {
    const storeId = c.req.param("storeId");
    if (!storeId || !validateStoreId(storeId)) {
      return c.json({ error: "Invalid storeId" }, 400);
    }

    const filePath = getStoreFilePath(storageDir, storeId);

    try {
      if (storeId === "client") {
        await deleteClientConfigStore(filePath, secretStore);
        return c.json({ ok: true });
      }

      if (storeId === OAUTH_STORE_ID) {
        await removeOAuthStore(filePath, secretStore);
        return c.json({ ok: true });
      }

      await deleteStoreFile(filePath);
      return c.json({ ok: true });
    } catch (error) {
      // `removeOAuthStore` (and the client store's delete) propagate an
      // unavailable secret store so the file remains as the index of the
      // store's entries — surface that as the same actionable 503 as the
      // other secret-backed routes, not a generic 500.
      const keychainResp = keychainErrorResponse(c, error);
      if (keychainResp) return keychainResp;
      const msg = error instanceof Error ? error.message : String(error);
      return c.json({ error: `Failed to delete store: ${msg}` }, 500);
    }
  });

  // --- /api/servers (server list backed by mcp.json) ---

  // Match handleWatcherError's pattern: log to the configured logger if
  // present, fall back to console.warn for visibility in `npm run dev`
  // where no logger is wired up. Both gates below feed user-visible
  // signals (legacy on-disk shape, client bug smuggling fields), so a
  // silent drop is worse than a console line.
  const logWarn = (bindings: Record<string, unknown>, msg: string): void => {
    if (fileLogger) {
      fileLogger.warn(bindings, msg);
    } else {
      console.warn("[mcp.json]", msg, bindings);
    }
  };

  // Defensive normalize so editor-edited files with type:"http" or missing
  // type round-trip into the canonical form on every read. Inspector-
  // extension fields (headers / metadata / connectionTimeout / requestTimeout
  // / oauth) sit at the top level of each entry post-#1358; this function
  // is the read-side gate — it validates each field's shape and drops
  // anything malformed with a logged warn, so a hand-edited file with
  // `headers: "oops"` can't put garbage rows into the form.
  //
  // Legacy `settings` nodes written by the pre-#1358 build (one #1352
  // release on v2/main that never shipped stable) are dropped with a
  // warn — those persisted headers / metadata / timeouts / OAuth
  // credentials are intentionally lost on first read (hard cutover per
  // #1358 decision 4). Users re-enter via the form or hand-edit into the
  // flat shape.
  // The *container* `_meta` requires — a plain JSON object.
  //
  // Value-level validity is deliberately not checked here. Values are
  // arbitrary JSON (#1910), and the one class that survives `JSON.parse` yet
  // cannot be sent — a non-finite number, from a literal like `1e400` in a
  // hand-edited catalog — is filtered **per key** by
  // `normalizeStoredMetadata`, which every read routes through. Rejecting the
  // whole field here instead would cost a user every other key they had
  // configured, for one bad value.
  //
  // Note the wire cannot carry the bad case at all: a client's own
  // `JSON.stringify` turns `Infinity` into `null` before the request is sent.
  const isJsonObject = (v: unknown): v is RequestMetadata =>
    v !== null && typeof v === "object" && !Array.isArray(v);
  const isStringRecord = (v: unknown): v is Record<string, string> => {
    if (v === null || typeof v !== "object" || Array.isArray(v)) return false;
    for (const val of Object.values(v as Record<string, unknown>)) {
      if (typeof val !== "string") return false;
    }
    return true;
  };
  const isKvArray = (v: unknown): v is { key: string; value: string }[] => {
    if (!Array.isArray(v)) return false;
    return v.every(
      (e) =>
        e !== null &&
        typeof e === "object" &&
        typeof (e as Record<string, unknown>).key === "string" &&
        typeof (e as Record<string, unknown>).value === "string",
    );
  };
  const isOauthObject = (
    v: unknown,
  ): v is {
    clientId?: string;
    clientSecret?: string;
    clientPrivateKey?: string;
    expectedIssuer?: string;
    scopes?: string;
    authorizationParams?: Record<string, string>;
    authorizationUrl?: string;
    tokenUrl?: string;
    enterpriseManaged?: boolean;
    requestRefreshToken?: boolean;
    scopeOnRefresh?: boolean;
    skipIssuerMetadataValidation?: boolean;
    dpop?: boolean;
    revokeOnClear?: boolean;
  } => {
    if (v === null || typeof v !== "object" || Array.isArray(v)) return false;
    const o = v as Record<string, unknown>;
    for (const k of [
      "clientId",
      "clientSecret",
      "clientPrivateKey",
      "expectedIssuer",
      "scopes",
      // #1906 — shape only; the values are validated as absolute http(s) URLs
      // where they're applied (core/auth/endpointOverrides.ts), so a typo drops
      // one field with a warning instead of dropping the whole `oauth` block.
      "authorizationUrl",
      "tokenUrl",
    ] as const) {
      if (o[k] !== undefined && typeof o[k] !== "string") return false;
    }
    if (
      o.authorizationParams !== undefined &&
      !isStringRecord(o.authorizationParams)
    ) {
      return false;
    }
    if (
      o.enterpriseManaged !== undefined &&
      typeof o.enterpriseManaged !== "boolean"
    ) {
      return false;
    }
    // #2068 — shape only; the read side keeps just an explicit `false`, so a
    // stray `true` from a hand-edited file reads back as the default anyway.
    if (
      o.requestRefreshToken !== undefined &&
      typeof o.requestRefreshToken !== "boolean"
    ) {
      return false;
    }
    // #2805 — shape only; the read side keeps just an explicit `true`.
    if (
      o.scopeOnRefresh !== undefined &&
      typeof o.scopeOnRefresh !== "boolean"
    ) {
      return false;
    }
    // #2983 — shape only; the read side keeps just an explicit `true`.
    if (
      o.skipIssuerMetadataValidation !== undefined &&
      typeof o.skipIssuerMetadataValidation !== "boolean"
    ) {
      return false;
    }
    // #2981 — shape only; the read side keeps just an explicit `true`.
    if (o.dpop !== undefined && typeof o.dpop !== "boolean") {
      return false;
    }
    // #2144 — shape only, same as the flag above: the read side keeps just an
    // explicit `false`, so a stray `true` reads back as the default anyway.
    if (o.revokeOnClear !== undefined && typeof o.revokeOnClear !== "boolean") {
      return false;
    }
    return true;
  };
  // A roots array: each entry must have a string `uri` and, when present, a
  // string `name` (SDK `Root`). Other keys (e.g. `_meta`) pass through — we
  // only gate the two fields the Inspector reads/writes.
  const isRootArray = (v: unknown): v is { uri: string; name?: string }[] => {
    if (!Array.isArray(v)) return false;
    return v.every((e) => {
      if (e === null || typeof e !== "object") return false;
      const o = e as Record<string, unknown>;
      if (typeof o.uri !== "string") return false;
      if (o.name !== undefined && typeof o.name !== "string") return false;
      return true;
    });
  };
  // `Number.isFinite` rejects `Infinity` and `NaN` as well as non-numbers,
  // matching the write-side semantics in `validateSettings`. A hand-edited
  // file with `connectionTimeout: Infinity` would otherwise pass the guard
  // and propagate to the form (where it has no useful meaning).
  const isNonNegNumber = (v: unknown): v is number =>
    typeof v === "number" && Number.isFinite(v) && v >= 0;

  const normalizeMcpServers = (
    raw: unknown,
  ): Record<string, StoredMCPServer> => {
    if (!raw || typeof raw !== "object") return {};
    const out: Record<string, StoredMCPServer> = {};
    for (const [id, val] of Object.entries(raw as Record<string, unknown>)) {
      if (!val || typeof val !== "object") continue;
      // A `__proto__` key survives JSON.parse as an own property, but every
      // downstream `mcpServers[id] = …` rebuild would hit the prototype
      // setter and silently drop the entry (and strand any secrets it
      // indexes). The routes reject the id (`validateStoreId`); a
      // hand-edited file gets it dropped loudly here.
      if (id === "__proto__") {
        logWarn(
          { route: "/api/servers", id },
          "Dropping mcp.json entry with reserved id `__proto__` — rename the server to use it.",
        );
        continue;
      }
      // `valObj` is the per-entry object we'll mutate in place via the
      // `delete` calls below. Safe because the only callers
      // (`readMcpConfig` and the GET handler's file-present branch — the
      // seed branch returns `defaultSeedConfig(…)` without normalizing)
      // pass in freshly-parsed JSON they don't retain a reference to
      // elsewhere.
      const valObj = val as Record<string, unknown>;

      // Strip a legacy nested `settings` node before normalizeServerType
      // would spread it through. Hard cutover per decision 4.
      if ("settings" in valObj) {
        logWarn(
          { route: "/api/servers", id, droppedKey: "settings" },
          "Dropping legacy `settings` node from mcp.json entry — fields now live at the top level. Re-enter via the settings form or hand-edit the file into the flat shape.",
        );
        delete valObj.settings;
      }

      // Per-field shape validation on the Inspector-extension keys. The
      // write path (validateSettings) is symmetric — same checks. Drop
      // bad shapes individually so a single malformed key doesn't take
      // out the rest of the entry; log so the user can fix the file.
      if ("headers" in valObj && !isStringRecord(valObj.headers)) {
        logWarn(
          { route: "/api/servers", id, droppedKey: "headers" },
          "Dropping malformed `headers` field — expected `Record<string, string>`.",
        );
        delete valObj.headers;
      }
      // A JSON object post-#1910; the pre-#1910 `{ key, value }[]` pair array
      // is still accepted so an existing file keeps working (it is normalized
      // by `normalizeStoredMetadata` on the way into the settings shape, and
      // rewritten as an object on the next save).
      if (
        "metadata" in valObj &&
        !isJsonObject(valObj.metadata) &&
        !isKvArray(valObj.metadata)
      ) {
        logWarn(
          { route: "/api/servers", id, droppedKey: "metadata" },
          "Dropping malformed `metadata` field — expected a JSON object.",
        );
        delete valObj.metadata;
      }
      if (
        "connectionTimeout" in valObj &&
        !isNonNegNumber(valObj.connectionTimeout)
      ) {
        logWarn(
          { route: "/api/servers", id, droppedKey: "connectionTimeout" },
          "Dropping malformed `connectionTimeout` field — expected non-negative number.",
        );
        delete valObj.connectionTimeout;
      }
      if (
        "requestTimeout" in valObj &&
        !isNonNegNumber(valObj.requestTimeout)
      ) {
        logWarn(
          { route: "/api/servers", id, droppedKey: "requestTimeout" },
          "Dropping malformed `requestTimeout` field — expected non-negative number.",
        );
        delete valObj.requestTimeout;
      }
      if ("taskTtl" in valObj && !isNonNegNumber(valObj.taskTtl)) {
        logWarn(
          { route: "/api/servers", id, droppedKey: "taskTtl" },
          "Dropping malformed `taskTtl` field — expected non-negative number.",
        );
        delete valObj.taskTtl;
      }
      if (
        "maxFetchRequests" in valObj &&
        !isNonNegNumber(valObj.maxFetchRequests)
      ) {
        logWarn(
          { route: "/api/servers", id, droppedKey: "maxFetchRequests" },
          "Dropping malformed `maxFetchRequests` field — expected non-negative number.",
        );
        delete valObj.maxFetchRequests;
      }
      if (
        "maxResponseSizeMb" in valObj &&
        !isMaxResponseSizeMb(valObj.maxResponseSizeMb)
      ) {
        logWarn(
          { route: "/api/servers", id, droppedKey: "maxResponseSizeMb" },
          `Dropping malformed \`maxResponseSizeMb\` field — expected ${MAX_RESPONSE_SIZE_MB_EXPECTED}.`,
        );
        delete valObj.maxResponseSizeMb;
      }
      // #2294 — positive integers only; `0` is not "unlimited" for these.
      for (const key of [
        "skillCatalogMaxSkills",
        "skillCatalogMaxBytes",
      ] as const) {
        if (key in valObj && !isSkillCatalogLimit(valObj[key])) {
          logWarn(
            { route: "/api/servers", id, droppedKey: key },
            `Dropping malformed \`${key}\` field — expected a positive integer.`,
          );
          delete valObj[key];
        }
      }
      if ("oauth" in valObj && !isOauthObject(valObj.oauth)) {
        logWarn(
          { route: "/api/servers", id, droppedKey: "oauth" },
          "Dropping malformed `oauth` field — expected `{ clientId?, clientSecret?, clientPrivateKey?, expectedIssuer?, scopes?, authorizationParams?, authorizationUrl?, tokenUrl?, enterpriseManaged?, onInsufficientScope?, requestRefreshToken?, scopeOnRefresh?, skipIssuerMetadataValidation?, dpop?, revokeOnClear? }`.",
        );
        delete valObj.oauth;
      }
      if ("roots" in valObj && !isRootArray(valObj.roots)) {
        logWarn(
          { route: "/api/servers", id, droppedKey: "roots" },
          "Dropping malformed `roots` field — expected `Array<{ uri: string, name?: string }>`.",
        );
        delete valObj.roots;
      }
      if ("protocolEra" in valObj && !isProtocolEra(valObj.protocolEra)) {
        logWarn(
          { route: "/api/servers", id, droppedKey: "protocolEra" },
          "Dropping malformed `protocolEra` field — expected 'legacy', 'auto', or 'modern'.",
        );
        delete valObj.protocolEra;
      }
      if (
        "modernLogLevel" in valObj &&
        !isModernLogLevel(valObj.modernLogLevel)
      ) {
        logWarn(
          { route: "/api/servers", id, droppedKey: "modernLogLevel" },
          "Dropping malformed `modernLogLevel` field — expected 'off' or a logging level.",
        );
        delete valObj.modernLogLevel;
      }

      out[id] = normalizeServerType(
        valObj as Record<string, unknown> & { type?: string },
      ) as StoredMCPServer;
    }
    return out;
  };

  // Build a single on-disk entry from `{ config, settings }`, normalizing the
  // type discriminator and splatting Inspector-extension fields onto the
  // entry as direct keys (post-#1358 flat shape).
  //
  // `normalizeServerType` spreads unknown keys from the incoming config
  // through verbatim, so a caller that included `config.settings` (or any
  // of the now-flat Inspector keys) on the wire would smuggle those values
  // onto the stored entry — bypassing `validateSettings`. Strip them here
  // so `validateSettings` remains the single write path for those fields.
  // Log a warning if we observe this — it indicates a client bug (settings
  // travel through the body's top-level `settings` field per the kept-
  // envelope wire shape from #1358 decision 5, not nested in config).
  //
  // `id` is threaded through purely so the warning correlates to a specific
  // entry; the route ultimately reaches here via POST or PUT and both know
  // the target id at call time.
  //
  // The set of guarded keys is the source-of-truth `INSPECTOR_FIELD_KEYS`
  // plus the legacy `"settings"` wrapper key. Adding a new Inspector-
  // extension field to `StoredMCPServer` propagates through the
  // `satisfies` check in `serverList.ts` and updates this guard
  // automatically; nothing to remember to update here.
  const SMUGGLE_GUARDED_KEYS: ReadonlySet<string> = new Set<string>([
    ...INSPECTOR_FIELD_KEYS,
    "settings",
  ]);
  const buildStoredEntry = (
    id: string,
    config: unknown,
    settings: InspectorServerSettings | undefined,
  ): StoredMCPServer => {
    // `unknown` parameter contract: be honest about the shape rather than
    // assuming the route layer's pre-checks. The route handlers do reject
    // non-object config before reaching here, but this helper should stay
    // safe to call from anywhere.
    const configObj: Record<string, unknown> =
      config !== null && typeof config === "object"
        ? (config as Record<string, unknown>)
        : {};
    const smuggled: string[] = [];
    const configOnly: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(configObj)) {
      if (SMUGGLE_GUARDED_KEYS.has(k)) {
        smuggled.push(k);
        continue;
      }
      configOnly[k] = v;
    }
    if (smuggled.length > 0) {
      logWarn(
        { route: "/api/servers", id, smuggledKeys: smuggled },
        "Stripping Inspector-extension keys from request body's `config` — those must travel through the top-level `settings` field, not nested inside `config`.",
      );
    }
    const normalized = normalizeServerType(
      configOnly as Record<string, unknown> & { type?: string },
    ) as StoredMCPServer;
    if (settings !== undefined) {
      Object.assign(normalized, inspectorSettingsToStoredFields(settings));
    }
    return normalized;
  };

  // Write-through for the stdio `env` / `cwd` config fields edited via the
  // Server Settings modal. They are NOT Inspector-extension fields (the
  // transport reads them off `config`), so `inspectorSettingsToStoredFields`
  // doesn't emit them. Instead, on a settings-only patch the settings mirror is
  // authoritative: this maps `settings.env` / `settings.cwd` back onto the
  // stored stdio config, including clearing (empty list / blank cwd → field
  // removed) so a user can delete a value through the modal.
  //
  // Each field is only written when the caller actually *sent* it (`provided`).
  // An absent field on the wire means "leave the stored value alone" — without
  // this gate an `env`-unaware client doing a settings patch (e.g. just bumping
  // a timeout) would silently wipe the server's `env`/`cwd`, since
  // `validateSettings` coerces a missing `env` to `[]` (which otherwise reads as
  // "clear"). The integrated web client always resends the full GET-rehydrated
  // `env`, so it is unaffected either way; this protects the raw HTTP contract.
  // No-op for non-stdio entries. Mutates `entry` in place.
  const applyStdioSettingsToConfig = (
    entry: StoredMCPServer,
    settings: InspectorServerSettings,
    provided: { env: boolean; cwd: boolean },
  ): void => {
    if (!(entry.type === "stdio" || entry.type === undefined)) return;
    const stdio = entry as StdioServerConfig & StoredMCPServer;
    // Shared with the web client's connect-time application of the same
    // mapping (#2096), so the environment a save persists and the one the
    // child process is spawned with cannot be derived differently.
    const { env, cwd } = stdioConfigFieldsFromSettings(settings);
    if (provided.env) {
      if (env) {
        stdio.env = env;
      } else {
        delete stdio.env;
      }
    }
    if (provided.cwd) {
      if (cwd) {
        stdio.cwd = cwd;
      } else {
        delete stdio.cwd;
      }
    }
  };

  // Structurally validates an InspectorServerSettings payload off the wire so
  // a malformed body can't persist to disk and crash the UI later (e.g.
  // `settings: []` or `settings: { headers: "oops" }`). Mirrors the lenient
  // read on `normalizeMcpServers` so the only fully-trusted invariant is
  // "what we accept on the write path."
  const validateSettings = (
    raw: unknown,
  ):
    | {
        ok: true;
        value: InspectorServerSettings;
        // Whether the caller actually sent `env` / `cwd` (vs. them being absent
        // and defaulted). The write-through uses this to preserve a stored
        // `config.env`/`cwd` on a patch that omits the field, rather than
        // treating "absent" as "clear".
        envProvided: boolean;
        cwdProvided: boolean;
      }
    | { ok: false; error: string } => {
    if (raw === null || typeof raw !== "object" || Array.isArray(raw)) {
      return { ok: false, error: "settings must be an object" };
    }
    const obj = raw as Record<string, unknown>;
    const isKvArray = (v: unknown): v is { key: string; value: string }[] => {
      if (!Array.isArray(v)) return false;
      return v.every(
        (e) =>
          e !== null &&
          typeof e === "object" &&
          typeof (e as Record<string, unknown>).key === "string" &&
          typeof (e as Record<string, unknown>).value === "string",
      );
    };
    const isBooleanRecord = (v: unknown): v is Record<string, boolean> => {
      if (v === null || typeof v !== "object" || Array.isArray(v)) return false;
      return Object.values(v as Record<string, unknown>).every(
        (flag) => typeof flag === "boolean",
      );
    };
    if (!isKvArray(obj.headers)) {
      return {
        ok: false,
        error: "settings.headers must be an array of { key, value }",
      };
    }
    // `_meta` takes any JSON, so metadata crosses the wire as a plain JSON
    // object rather than the `{ key, value }` rows headers/env still use
    // (#1910). Only the container is checked — the values are arbitrary JSON
    // by design, and anything that survived `c.req.json()` already is.
    if (!isJsonObject(obj.metadata)) {
      return {
        ok: false,
        error: "settings.metadata must be a JSON object",
      };
    }
    // env is optional on the wire (older clients / non-stdio servers won't send
    // it); when present it must be an array of { key, value } like headers.
    if (obj.env !== undefined && !isKvArray(obj.env)) {
      return {
        ok: false,
        error: "settings.env must be an array of { key, value }",
      };
    }
    // cwd is optional; when present it must be a string. Empty coerces to absent
    // below (matching the read side), which the write-through reads as "clear".
    if (obj.cwd !== undefined && typeof obj.cwd !== "string") {
      return { ok: false, error: "settings.cwd must be a string" };
    }
    if (
      typeof obj.connectionTimeout !== "number" ||
      obj.connectionTimeout < 0
    ) {
      return {
        ok: false,
        error: "settings.connectionTimeout must be a non-negative number",
      };
    }
    if (typeof obj.requestTimeout !== "number" || obj.requestTimeout < 0) {
      return {
        ok: false,
        error: "settings.requestTimeout must be a non-negative number",
      };
    }
    // taskTtl is optional on the wire (older clients won't send it); when
    // present it must be a non-negative number, otherwise it defaults below.
    if (
      obj.taskTtl !== undefined &&
      (typeof obj.taskTtl !== "number" || obj.taskTtl < 0)
    ) {
      return {
        ok: false,
        error: "settings.taskTtl must be a non-negative number",
      };
    }
    // Optional on the wire (older clients won't send it); when present it must
    // be a boolean. Absent reads back as false below.
    if (
      obj.autoRefreshOnListChanged !== undefined &&
      typeof obj.autoRefreshOnListChanged !== "boolean"
    ) {
      return {
        ok: false,
        error: "settings.autoRefreshOnListChanged must be a boolean",
      };
    }
    // Optional on the wire; boolean when present, else defaults to false below.
    if (
      obj.paginatedLists !== undefined &&
      typeof obj.paginatedLists !== "boolean"
    ) {
      return {
        ok: false,
        error: "settings.paginatedLists must be a boolean",
      };
    }
    // Optional on the wire; boolean when present, else unset (off) (#2317).
    if (
      obj.suppressNotificationStream !== undefined &&
      typeof obj.suppressNotificationStream !== "boolean"
    ) {
      return {
        ok: false,
        error: "settings.suppressNotificationStream must be a boolean",
      };
    }
    // Optional on the wire; boolean when present, else unset (off) (#2936).
    if (obj.cookieJar !== undefined && typeof obj.cookieJar !== "boolean") {
      return {
        ok: false,
        error: "settings.cookieJar must be a boolean",
      };
    }
    // Optional on the wire; one of the two source shapes when present (#3376).
    if (obj.serverCard !== undefined && !isServerCardSource(obj.serverCard)) {
      return {
        ok: false,
        error:
          'settings.serverCard must be { kind: "url", cardUrl } or { kind: "inline", catalogUrl, identifier }',
      };
    }
    // maxFetchRequests is optional on the wire (older clients won't send it);
    // when present it must be a non-negative number (0 = unlimited), otherwise
    // it defaults below.
    if (
      obj.maxFetchRequests !== undefined &&
      (typeof obj.maxFetchRequests !== "number" || obj.maxFetchRequests < 0)
    ) {
      return {
        ok: false,
        error: "settings.maxFetchRequests must be a non-negative number",
      };
    }
    // Optional on the wire; absent means the default limit.
    if (
      obj.maxResponseSizeMb !== undefined &&
      !isMaxResponseSizeMb(obj.maxResponseSizeMb)
    ) {
      return {
        ok: false,
        error: `settings.maxResponseSizeMb must be ${MAX_RESPONSE_SIZE_MB_EXPECTED}`,
      };
    }
    // #2294 — optional on the wire; absent means the default budget.
    for (const key of [
      "skillCatalogMaxSkills",
      "skillCatalogMaxBytes",
    ] as const) {
      if (obj[key] !== undefined && !isSkillCatalogLimit(obj[key])) {
        return {
          ok: false,
          error: `settings.${key} must be a positive integer`,
        };
      }
    }
    for (const optional of [
      "oauthClientId",
      "oauthClientSecret",
      "oauthClientPrivateKey",
      "oauthExpectedIssuer",
      "oauthScopes",
      // #1906 — string-shaped on the wire; URL validity is checked where the
      // override is applied, not here.
      "oauthAuthorizationUrl",
      "oauthTokenUrl",
    ] as const) {
      if (obj[optional] !== undefined && typeof obj[optional] !== "string") {
        return { ok: false, error: `settings.${optional} must be a string` };
      }
    }
    // Optional on the wire (older clients won't send it); when present it must
    // be the same `{ key, value }` row shape the headers/metadata lists use.
    if (
      obj.oauthAuthorizationParams !== undefined &&
      !isKvArray(obj.oauthAuthorizationParams)
    ) {
      return {
        ok: false,
        error:
          "settings.oauthAuthorizationParams must be an array of { key, value }",
      };
    }
    if (
      obj.enterpriseManaged !== undefined &&
      typeof obj.enterpriseManaged !== "boolean"
    ) {
      return {
        ok: false,
        error: "settings.enterpriseManaged must be a boolean",
      };
    }
    if (
      obj.oauthRequestRefreshToken !== undefined &&
      typeof obj.oauthRequestRefreshToken !== "boolean"
    ) {
      return {
        ok: false,
        error: "settings.oauthRequestRefreshToken must be a boolean",
      };
    }
    if (
      obj.oauthScopeOnRefresh !== undefined &&
      typeof obj.oauthScopeOnRefresh !== "boolean"
    ) {
      return {
        ok: false,
        error: "settings.oauthScopeOnRefresh must be a boolean",
      };
    }
    if (
      obj.oauthSkipIssuerMetadataValidation !== undefined &&
      typeof obj.oauthSkipIssuerMetadataValidation !== "boolean"
    ) {
      return {
        ok: false,
        error: "settings.oauthSkipIssuerMetadataValidation must be a boolean",
      };
    }
    if (obj.oauthDpop !== undefined && typeof obj.oauthDpop !== "boolean") {
      return {
        ok: false,
        error: "settings.oauthDpop must be a boolean",
      };
    }
    if (
      obj.oauthRevokeOnClear !== undefined &&
      typeof obj.oauthRevokeOnClear !== "boolean"
    ) {
      return {
        ok: false,
        error: "settings.oauthRevokeOnClear must be a boolean",
      };
    }
    if (
      obj.oauthOnInsufficientScope !== undefined &&
      obj.oauthOnInsufficientScope !== "reauthorize" &&
      obj.oauthOnInsufficientScope !== "throw"
    ) {
      return {
        ok: false,
        error:
          "settings.oauthOnInsufficientScope must be 'reauthorize' or 'throw'",
      };
    }
    // roots is optional on the wire (older clients won't send it); when
    // present it must be an array of `{ uri, name? }`. Reuses the same
    // module-scope `isRootArray` guard the read path applies in
    // `normalizeMcpServers`, so the two paths can't drift.
    if (obj.roots !== undefined && !isRootArray(obj.roots)) {
      return {
        ok: false,
        error: "settings.roots must be an array of { uri, name? }",
      };
    }
    // protocolEra is optional on the wire (older clients won't send it); when
    // present it must be one of the three era literals, otherwise it defaults
    // to absent (→ legacy) below.
    if (obj.protocolEra !== undefined && !isProtocolEra(obj.protocolEra)) {
      return {
        ok: false,
        error: "settings.protocolEra must be 'legacy', 'auto', or 'modern'",
      };
    }
    // elicitCapability is optional on the wire, like protocolEra.
    if (
      obj.elicitCapability !== undefined &&
      !isElicitCapability(obj.elicitCapability)
    ) {
      return {
        ok: false,
        error:
          "settings.elicitCapability must be 'off', 'url', 'form', or 'both'",
      };
    }
    // modernLogLevel is optional on the wire; when present it must be "off" or
    // one of the eight logging levels, otherwise it defaults to absent below.
    if (
      obj.modernLogLevel !== undefined &&
      !isModernLogLevel(obj.modernLogLevel)
    ) {
      return {
        ok: false,
        error:
          "settings.modernLogLevel must be 'off' or a logging level (debug…emergency)",
      };
    }
    // advertisedExtensions is optional on the wire (older clients won't send
    // it); when present it must be a flat record of boolean flags keyed by
    // extension id, otherwise it defaults to absent below.
    if (
      obj.advertisedExtensions !== undefined &&
      !isBooleanRecord(obj.advertisedExtensions)
    ) {
      return {
        ok: false,
        error:
          "settings.advertisedExtensions must be an object of boolean flags",
      };
    }
    // Build the validated value from explicitly named fields rather than
    // casting the raw object through. Unknown keys silently drop so a
    // misconfigured client can't smuggle stowaways onto disk, and consumers
    // can rely on the validated shape being exactly InspectorServerSettings.
    // Empty-string OAuth fields coerce to absent — the form emits `""` when
    // the user clears an input, and an empty `oauthClientId` on disk would
    // later be misread as "OAuth configured."
    const value: InspectorServerSettings = {
      headers: obj.headers as { key: string; value: string }[],
      // Absent → empty list, matching the read side. The write-through drops
      // empty-key rows and clears `config.env` when the list is empty.
      env: isKvArray(obj.env) ? obj.env : [],
      metadata: obj.metadata as RequestMetadata,
      connectionTimeout: obj.connectionTimeout as number,
      requestTimeout: obj.requestTimeout as number,
      // Absent → product default, matching the read side
      // (storedFieldsToInspectorSettings). The default is the omit-sentinel in
      // inspectorSettingsToStoredFields, so this won't write a spurious taskTtl
      // to disk for a client that didn't send one.
      taskTtl:
        typeof obj.taskTtl === "number" ? obj.taskTtl : DEFAULT_TASK_TTL_MS,
      // Absent → false, matching the read side. The omit-on-false logic lives
      // in inspectorSettingsToStoredFields, so a false value writes nothing.
      autoRefreshOnListChanged: obj.autoRefreshOnListChanged === true,
      // Absent → false, matching the read side (omit-on-false on the write side).
      paginatedLists: obj.paginatedLists === true,
      // Absent → unset (off); only an explicit true is carried (#2317).
      ...(obj.suppressNotificationStream === true && {
        suppressNotificationStream: true,
      }),
      // Absent → unset (off); only an explicit true is carried (#2936).
      ...(obj.cookieJar === true && { cookieJar: true }),
      // Validated above; rebuilt so a stray key on the source never reaches
      // disk (#3376).
      ...(isServerCardSource(obj.serverCard) && {
        serverCard: normalizeServerCardSource(obj.serverCard),
      }),
      // Absent → product default, matching the read side. The default is the
      // omit-sentinel in inspectorSettingsToStoredFields, so a client that
      // didn't send one writes no spurious maxFetchRequests to disk.
      maxFetchRequests:
        typeof obj.maxFetchRequests === "number"
          ? obj.maxFetchRequests
          : DEFAULT_MAX_FETCH_REQUESTS,
      // Absent → empty list, matching the read side
      // (storedFieldsToInspectorSettings). Empty rows are dropped on the way
      // to disk by inspectorSettingsToStoredFields, so an empty array here
      // writes no spurious `roots` field.
      roots: isRootArray(obj.roots) ? obj.roots : [],
    };
    // Validated above; absent stays absent (the default limit).
    if (isMaxResponseSizeMb(obj.maxResponseSizeMb)) {
      value.maxResponseSizeMb = obj.maxResponseSizeMb;
    }
    // Validated above; absent stays absent (the default budget).
    if (isSkillCatalogLimit(obj.skillCatalogMaxSkills)) {
      value.skillCatalogMaxSkills = obj.skillCatalogMaxSkills;
    }
    if (isSkillCatalogLimit(obj.skillCatalogMaxBytes)) {
      value.skillCatalogMaxBytes = obj.skillCatalogMaxBytes;
    }
    if (typeof obj.oauthClientId === "string" && obj.oauthClientId !== "") {
      value.oauthClientId = obj.oauthClientId;
    }
    if (
      typeof obj.oauthClientSecret === "string" &&
      obj.oauthClientSecret !== ""
    ) {
      value.oauthClientSecret = obj.oauthClientSecret;
    }
    // #2989 — same coercion as the secret: the form's cleared input is `""`.
    if (
      typeof obj.oauthClientPrivateKey === "string" &&
      obj.oauthClientPrivateKey !== ""
    ) {
      value.oauthClientPrivateKey = obj.oauthClientPrivateKey;
    }
    if (
      typeof obj.oauthExpectedIssuer === "string" &&
      obj.oauthExpectedIssuer.trim() !== ""
    ) {
      value.oauthExpectedIssuer = obj.oauthExpectedIssuer.trim();
    }
    if (typeof obj.oauthScopes === "string" && obj.oauthScopes !== "") {
      value.oauthScopes = obj.oauthScopes;
    }
    // Carried through with its blank rows intact — the omit-on-empty filtering
    // happens on the way to disk (inspectorSettingsToStoredFields), matching
    // how the headers/metadata rows are handled. (#2018)
    if (isKvArray(obj.oauthAuthorizationParams)) {
      value.oauthAuthorizationParams = obj.oauthAuthorizationParams;
    }
    // Empty-string coerces to absent like the credential fields above: the form
    // emits `""` when a user clears the input, and an empty override on disk
    // would read back as a configured-but-blank endpoint. (#1906)
    if (
      typeof obj.oauthAuthorizationUrl === "string" &&
      obj.oauthAuthorizationUrl !== ""
    ) {
      value.oauthAuthorizationUrl = obj.oauthAuthorizationUrl;
    }
    if (typeof obj.oauthTokenUrl === "string" && obj.oauthTokenUrl !== "") {
      value.oauthTokenUrl = obj.oauthTokenUrl;
    }
    if (obj.enterpriseManaged === true) {
      value.enterpriseManaged = true;
    }
    // #2068: the default is on, so only the explicit opt-out is carried; a
    // `true` on the wire reads back as unset, which means the same thing.
    if (obj.oauthRequestRefreshToken === false) {
      value.oauthRequestRefreshToken = false;
    }
    // #2805: the default is off, so only the opt-in travels.
    if (obj.oauthScopeOnRefresh === true) {
      value.oauthScopeOnRefresh = true;
    }
    // #2983: off by default, so only the opt-in travels.
    if (obj.oauthSkipIssuerMetadataValidation === true) {
      value.oauthSkipIssuerMetadataValidation = true;
    }
    // #2981: off by default, so only the opt-in travels.
    if (obj.oauthDpop === true) {
      value.oauthDpop = true;
    }
    // #2144: same shape — the default is on, so only the opt-out travels.
    if (obj.oauthRevokeOnClear === false) {
      value.oauthRevokeOnClear = false;
    }
    if (
      obj.oauthOnInsufficientScope === "reauthorize" ||
      obj.oauthOnInsufficientScope === "throw"
    ) {
      value.oauthOnInsufficientScope = obj.oauthOnInsufficientScope;
    }
    // Optional; when a valid era is present, carry it. Absence reads back as the
    // default era downstream (eraToVersionNegotiation is not called for absent).
    if (isProtocolEra(obj.protocolEra)) {
      value.protocolEra = obj.protocolEra;
    }
    // Only mcpdo acts on this one, but leaving it out here would delete it from
    // disk on every settings write, an import's overwrite included (#3277).
    if (isElicitCapability(obj.elicitCapability)) {
      value.elicitCapability = obj.elicitCapability;
    }
    // Optional; carry a valid modern log level. Absence reads back as the
    // default (DEFAULT_MODERN_LOG_LEVEL) downstream.
    if (isModernLogLevel(obj.modernLogLevel)) {
      value.modernLogLevel = obj.modernLogLevel;
    }
    // Optional; carry a non-empty boolean-flag map. Empty/absent reads back as
    // unset downstream (omit-on-empty in inspectorSettingsToStoredFields), so a
    // client that sent none writes no spurious advertisedExtensions to disk.
    if (
      isBooleanRecord(obj.advertisedExtensions) &&
      Object.keys(obj.advertisedExtensions).length > 0
    ) {
      value.advertisedExtensions = { ...obj.advertisedExtensions };
    }
    // Empty cwd coerces to absent on the value (matching the read side); the
    // write-through distinguishes "sent cwd: '' " (clear) from "cwd omitted"
    // (preserve) via `cwdProvided` below rather than the value alone.
    if (typeof obj.cwd === "string" && obj.cwd !== "") {
      value.cwd = obj.cwd;
    }
    return {
      ok: true,
      value,
      envProvided: obj.env !== undefined,
      cwdProvided: obj.cwd !== undefined,
    };
  };

  // In-process serialization for the read-modify-write flow on the
  // mutating routes (POST/PUT/DELETE). `atomically` guarantees torn-write
  // safety on the file itself, but two concurrent requests can both read the
  // same baseline and the second write clobbers the first. Single-user local
  // dev tool, so this is a guardrail rather than a hot-path concern, but it
  // avoids a real lost-update once file watching (#1345) or any remote/
  // multi-client usage lands.
  let writeQueue: Promise<void> = Promise.resolve();
  const withWriteLock = async <T>(fn: () => Promise<T>): Promise<T> => {
    const prev = writeQueue;
    let release: () => void = () => {};
    writeQueue = new Promise<void>((r) => {
      release = r;
    });
    try {
      await prev;
      return await fn();
    } finally {
      release();
    }
  };

  // Load current config from disk. ENOENT → empty. A valid-JSON file without
  // `mcpServers` is treated as empty (the user may have deliberately wiped it
  // or a future field arrived above the key). Invalid JSON surfaces a 500
  // from the route's outer try — we'd rather flag corruption than silently
  // present "no servers" and let the next write clobber the broken file.
  // The seed-write on first GET happens in the route, not here, so mutating
  // routes don't accidentally trigger it.
  const readMcpConfig = async (): Promise<MCPConfig> => {
    const raw = await readStoreFile(mcpConfigPath);
    if (raw === null) return { mcpServers: {} };
    const parsed = parseStore(raw) as { mcpServers?: unknown } | null;
    return { mcpServers: normalizeMcpServers(parsed?.mcpServers) };
  };

  // ---- Keychain helpers -------------------------------------------------
  //
  // Centralizes the "write the secrets in this entry to the keychain" and
  // "fetch all secrets for this entry from the keychain" steps so the
  // POST/PUT/DELETE/GET handlers stay readable. Each operation translates a
  // `SecretStoreUnavailableError` from the underlying store into a Hono
  // 503 — a keychain the user can install without restarting (Linux
  // without libsecret), or a secrets file we refuse to overwrite because
  // the passphrase changed (#1950). Both are fixable outside the process,
  // which is what makes 503 the right code rather than 500.

  // Same Promise.all reasoning as `readKeychainEntriesFor`: each set
  // is a native round-trip and there's no ordering requirement among
  // distinct (id, field) keys. If the keychain is unavailable every
  // set will reject — Promise.all surfaces the first rejection, which
  // is the right signal for the route handler (translates to 503).
  const writeKeychainEntriesFor = async (
    id: string,
    secrets: Record<string, string>,
  ): Promise<void> => {
    // One pass for the entry's whole secret set. The settings form resends a
    // server's full `env` map on any edit, and for the file store each `set`
    // is a read-decrypt-encrypt-write-verify cycle — so this is the
    // difference between one of those and one per variable.
    await secretStoreSetMany(secretStore, id, secrets);
  };

  // Fetch every keychain value an entry could need into a flat record
  // keyed by field name. Used by the GET handler to rehydrate the on-disk
  // stripped shape into the shape today's browser code expects. Missing
  // fields are simply absent from the result (so `mergeSecretsIntoStored`
  // leaves the disk value untouched).
  // Issue many keychain reads in parallel. On macOS each round-trip to
  // Keychain Services is 10-50ms; a server with 20 entries × 5 env vars
  // each would otherwise serialize to ~5s of rehydration on every GET.
  // `@napi-rs/keyring`'s async APIs release the event loop, so
  // Promise.all is a real win, not just stylistic.
  const readKeychainEntriesFor = async (
    id: string,
    fields: string[],
  ): Promise<Record<string, string>> => {
    // Single-server callers (rename, POST/PUT) go through the same batch
    // seam with a one-element request. `rehydrateConfig` below batches the
    // whole catalog instead — see `secretStoreGetMany`.
    const many = await secretStoreGetMany(secretStore, [
      { serverId: id, fields },
    ]);
    return many[id] ?? {};
  };

  // Cheap structural check used by the GET handler to decide whether
  // to enter the write lock for migration. Pure — no keychain or disk
  // access. The actual migration (`migratePlaintextSecrets`) writes
  // to the keychain, so we must not run it speculatively outside the
  // lock; this predicate lets us keep the fast path lock-free.
  const hasPlaintextSecrets = (config: MCPConfig): boolean => {
    for (const stored of Object.values(config.mcpServers)) {
      const { secrets } = extractSecretsFromStored(stored);
      if (Object.keys(secrets).length > 0) return true;
    }
    return false;
  };

  // Migrate plaintext secrets in a freshly-read mcp.json into the
  // keychain. Idempotent: when the keychain already has a value for
  // `(id, field)`, that value wins and the disk plaintext is dropped
  // unread. Returns the rewritten config plus a flag so the GET handler
  // knows whether to persist the cleanup.
  //
  // When the keychain is unavailable (Linux without libsecret), the
  // first `secretStore.set` throws `SecretStoreUnavailableError`. We catch
  // it and abandon the migration for this GET — the on-disk file stays
  // as-is so the user's secret isn't lost, and the next GET retries
  // (e.g. after the user installs libsecret).
  // Warned lazily, at most once per server instance, and only when there is
  // actually something being preserved. Announcing it up front meant every
  // `/api/servers` read on a session-scoped store logged that plaintext
  // values were left on disk — including for the default empty catalog,
  // where the statement is simply false, repeated on every list refresh.
  // Hoisted out of the function so it is once per process rather than once
  // per read.
  let warnedSessionPreserved = false;

  const migratePlaintextSecrets = async (
    config: MCPConfig,
  ): Promise<{ migrated: MCPConfig; changed: boolean }> => {
    let changed = false;
    const next: MCPConfig = { mcpServers: {} };
    const durable = await secretStoreIsDurable(secretStore);
    const warnSessionPreserved = () => {
      if (warnedSessionPreserved || durable || !fileLogger) return;
      warnedSessionPreserved = true;
      fileLogger.warn(
        "Secrets are kept in memory for this session, so plaintext values in mcp.json are left on disk rather than migrated away. They would otherwise be lost when the Inspector exits.",
      );
    };
    try {
      for (const [id, stored] of Object.entries(config.mcpServers)) {
        const { stripped, secrets } = extractSecretsFromStored(stored);
        if (Object.keys(secrets).length === 0) {
          next.mcpServers[id] = stored;
          continue;
        }
        for (const [field, value] of Object.entries(secrets)) {
          // Strict: `get` maps an unreadable store to `null`, and this
          // branch *writes* on `null` — so a transient keychain read
          // failure would let the older plaintext value overwrite a newer
          // keychain one, and the disk copy would then be stripped. A throw
          // is a `SecretStoreUnavailableError`, which the catch below turns
          // into "abandon the migration and keep mcp.json as it is".
          const existing = await secretStoreGetStrict(secretStore, id, field);
          if (existing === null) {
            await secretStore.set(id, field, value);
          }
          // existing !== null → keychain already had a value for this
          // (id, field); keep the keychain authoritative and drop the
          // plaintext from disk. This handles the case where a user has
          // edited mcp.json by hand after the original migration.
        }
        // Only strip the plaintext once it is somewhere that outlives us.
        // Against a session-scoped store (the container fallback added in
        // #1950) this would trade a secret that survives restarts for one
        // that dies with the process — and it runs on an ordinary GET, so
        // merely opening the app would destroy it. The values are still
        // loaded into the store above, so this session behaves normally;
        // only the disk delete is withheld.
        if (!durable) {
          warnSessionPreserved();
          next.mcpServers[id] = stored;
          continue;
        }
        next.mcpServers[id] = stripped;
        changed = true;
      }
    } catch (err) {
      if (err instanceof SecretStoreUnavailableError) {
        if (fileLogger) {
          fileLogger.warn(
            { err: err.message },
            "Secret store unavailable; skipping plaintext-secret migration on this read. Existing mcp.json plaintext values are preserved.",
          );
        }
        // Partial-migration semantics: if `set` threw partway through
        // the loop, some servers may already have keychain entries
        // while others don't. We deliberately return the original
        // `config` (not the partial `next`) so the disk file stays
        // intact — the next successful GET runs the migration again,
        // and the idempotent "keychain wins on conflict" branch
        // (`existing !== null`) silently absorbs the already-set
        // entries. No data loss; one wasted set on retry per
        // already-migrated entry.
        return { migrated: config, changed: false };
      }
      throw err;
    }
    return { migrated: next, changed };
  };

  // Rehydrate every server's secrets so the GET response matches what
  // the browser saw before the keychain split. Runs after migration in
  // the GET handler.
  const rehydrateConfig = async (config: MCPConfig): Promise<MCPConfig> => {
    const entries = Object.entries(config.mcpServers);
    // One batch for the whole catalog. The per-server loop this replaced
    // was serial, so an encrypted file store paid one scrypt derivation per
    // *server* on every `GET /api/servers` — a 20-server catalog spent the
    // same ~450ms the bulk seam was introduced to remove, reached one
    // server at a time instead of one field at a time.
    const secrets = await secretStoreGetMany(
      secretStore,
      entries.map(([serverId, stored]) => ({
        serverId,
        fields: expectedSecretFields(stored),
      })),
    );
    const out: MCPConfig = { mcpServers: {} };
    for (const [id, stored] of entries) {
      out.mcpServers[id] = mergeSecretsIntoStored(stored, secrets[id] ?? {});
    }
    return out;
  };

  // Fields the previous entry held that the new entry doesn't —
  // candidates for deletion after the disk write succeeds. Returned
  // as an array so the caller can decide where in the write sequence
  // to perform the destructive operation (we want it after the disk
  // write so a failed disk write doesn't leave the user with their
  // old config on disk but missing keychain entries).

  /**
   * Merge keychain secrets for a server-id rename. PUT payload values win
   * over the old id's keychain entries; keychain fills fields missing from
   * the payload (e.g. config-modal rename that does not re-send stripped
   * secrets). Filtered to the new on-disk entry's expected fields so env
   * keys removed during the rename are not carried over.
   */
  const mergeRenameKeychainSecrets = (
    stripped: StoredMCPServer,
    keychainSecrets: Record<string, string>,
    nextSecrets: Record<string, string>,
  ): Record<string, string> => {
    const allowedFields = new Set(expectedSecretFields(stripped));
    const merged = { ...keychainSecrets, ...nextSecrets };
    const out: Record<string, string> = {};
    for (const [field, value] of Object.entries(merged)) {
      if (allowedFields.has(field)) out[field] = value;
    }
    return out;
  };

  // Parallel for symmetry with `readKeychainEntriesFor` /
  // `writeKeychainEntriesFor`: distinct (id, field) deletes have no
  // ordering requirement. A delete throws on an unavailable keychain
  // (missing entries still resolve as success), and the routes translate
  // that to the same 503 a failed `set` produces. Every delete settles
  // before the first failure escapes, so the callers' compensation
  // blocks never race a delete still in flight (see
  // `settleStoreMutations`).
  const deleteKeychainFields = async (
    id: string,
    fields: string[],
  ): Promise<void> => {
    await settleStoreMutations(
      fields.map((field) => secretStore.delete(id, field)),
    );
  };

  // Restore-failure sink for the catalog mutations' compensation blocks
  // (see `restoreSecretFields`): the original route failure is the
  // actionable error and escapes; a failed restore can only be reported.
  const warnSecretRestoreFailure = (error: unknown): void => {
    const msg = error instanceof Error ? error.message : String(error);
    if (fileLogger) {
      fileLogger.warn(
        { err: msg },
        "Could not restore keychain entries after a failed catalog mutation; keychain and mcp.json may disagree until the next successful save.",
      );
    } else {
      console.warn(
        `[mcp-inspector] Could not restore keychain entries after a failed catalog mutation: ${msg}`,
      );
    }
  };

  /**
   * The entry that actually goes to disk.
   *
   * `stripped` while the store outlives the process, `built` (secrets and
   * all) while it does not. The GET migration already withheld its strip for
   * a session-scoped store; the POST/PUT paths did not, so saving any
   * unrelated setting round-tripped the rehydrated secret through the form
   * and then wrote the stripped shape — moving the only durable copy into
   * RAM, where exiting loses it. The user changed a timeout and lost a
   * client secret, with every operation reporting success.
   *
   * The two paths have to agree: while the store cannot outlive the process,
   * `mcp.json` stays the durable copy.
   */
  const entryForDisk = async (
    built: StoredMCPServer,
    stripped: StoredMCPServer,
    previous?: StoredMCPServer,
  ): Promise<StoredMCPServer> => {
    if (await secretStoreIsDurable(secretStore)) return stripped;
    // Non-durable, and the distinction is the whole of it: **legacy plaintext
    // that was already on disk** is preserved, because stripping it would
    // move the only durable copy into RAM. A **newly entered** secret is not,
    // because the footer promises that a session store writes secrets
    // nowhere — and the first version of this used the whole submitted entry
    // as a proxy for provenance, which turned `MCP_INSPECTOR_SECRET_STORE=
    // memory` into "write every new secret to mcp.json in the clear" while
    // the UI said the opposite.
    //
    // A changed value is new: the old plaintext goes, the new value lives in
    // the session store, and the footer's promise holds for it.
    const prior = previous ? extractSecretsFromStored(previous).secrets : {};
    const submitted = extractSecretsFromStored(built).secrets;
    const carry: Record<string, string> = {};
    for (const [field, value] of Object.entries(submitted)) {
      if (prior[field] === value) carry[field] = value;
    }
    return Object.keys(carry).length > 0
      ? mergeSecretsIntoStored(stripped, carry)
      : stripped;
  };

  const keychainErrorResponse = (
    c: Context,
    err: unknown,
  ): Response | undefined => {
    if (err instanceof SecretStoreUnavailableError) {
      return c.json({ error: err.message }, 503);
    }
    return undefined;
  };

  // Reject catalog mutations in a read-only session. Checked first in each
  // mutating route — before body parse or existence checks — so a read-only
  // backend answers uniformly and never leaks whether an id exists (403, not
  // 404). Returns a Response to short-circuit, or undefined to proceed.
  const requireWritable = (c: Context): Response | undefined => {
    if (writable) return undefined;
    return c.json({ error: "Server list is read-only for this session." }, 403);
  };

  app.get("/api/servers", async (c) => {
    try {
      // In-memory session (ad-hoc launch): serve the seeded list verbatim.
      // No disk read, no seed, no migration — there is no file. Ad-hoc env /
      // header values live as plaintext in this list and flow straight to
      // POST /api/mcp/connect, which is what makes `--header` take effect.
      if (inMemoryServers) {
        const normalized: MCPConfig = {
          mcpServers: normalizeMcpServers(inMemoryServers.mcpServers),
        };
        return c.json(await rehydrateConfig(normalized));
      }

      // Fast path: peek at the file without taking the write lock. Most
      // GETs land here — file exists, no plaintext to migrate. The
      // unlocked read is safe because we don't write anything in this
      // branch; a concurrent mutation just means the response is a
      // snapshot from a moment ago.
      const raw = await readStoreFile(mcpConfigPath);
      if (raw !== null) {
        const parsed = parseStore(raw) as { mcpServers?: unknown } | null;
        const onDisk: MCPConfig = {
          mcpServers: normalizeMcpServers(parsed?.mcpServers),
        };
        // Read-only session file (`--config`): never migrate (a write) and
        // never seed. Return the file as-is so a foreign config is shown but
        // its bytes — and any plaintext secrets — are left untouched on disk.
        if (!writable) {
          return c.json(await rehydrateConfig(onDisk));
        }
        if (!hasPlaintextSecrets(onDisk)) {
          return c.json(await rehydrateConfig(onDisk));
        }
      } else if (!writable) {
        // Read-only and the file is absent: present an empty list rather than
        // seeding the default sample servers into a path the user pointed us at.
        return c.json({ mcpServers: {} });
      }

      // Slow path: either the file is missing (first-launch seed) or it
      // contains plaintext we need to migrate. Both branches write the
      // file, so the entire read + decide + write sequence must happen
      // inside the write lock — otherwise a concurrent POST/PUT/DELETE
      // could land between our unlocked read and our locked write, and
      // we'd clobber it. Re-read once we hold the lock so the decision
      // is based on the same snapshot we're about to mutate.
      const settled = await withWriteLock(async () => {
        const rawInside = await readStoreFile(mcpConfigPath);
        if (rawInside === null) {
          // Still absent after taking the lock → no concurrent POST
          // beat us to it; seed the file ourselves. The seed has no
          // secrets so nothing else to do.
          const seed = defaultSeedConfig(tmpdir());
          await writeMcpAndTrackMtime(serializeStore(seed));
          return seed;
        }
        const parsedInside = parseStore(rawInside) as {
          mcpServers?: unknown;
        } | null;
        const inside: MCPConfig = {
          mcpServers: normalizeMcpServers(parsedInside?.mcpServers),
        };
        // A concurrent POST may have run between the unlocked peek and
        // the lock acquisition — if the file now has no plaintext to
        // migrate, leave it alone and return the latest snapshot.
        if (!hasPlaintextSecrets(inside)) return inside;
        const { migrated, changed } = await migratePlaintextSecrets(inside);
        if (changed) {
          await writeMcpAndTrackMtime(serializeStore(migrated));
        }
        return migrated;
      });
      return c.json(await rehydrateConfig(settled));
    } catch (error) {
      const keychainResp = keychainErrorResponse(c, error);
      if (keychainResp) return keychainResp;
      const msg = error instanceof Error ? error.message : String(error);
      return c.json({ error: `Failed to read server list: ${msg}` }, 500);
    }
  });

  // Read another MCP client's well-known config file on this host and return
  // its servers in canonical form, for the "Import config" source picker
  // (#1348). Read-only: it never writes, so it's allowed even in a read-only
  // session (the subsequent POST /api/servers per chosen entry is what's gated).
  // `?type=` selects the strategy (claude-desktop | cursor | cline | vscode);
  // an unknown type is a 400. When none of the strategy's well-known paths exist
  // the response is `{ found: false, searched }` so the UI can fall back to the
  // file picker; when a path exists but won't parse, `{ found: true, error }`.
  app.get("/api/import-source", (c) => {
    const type = c.req.query("type") ?? "";
    const result = resolveImportSource(
      type,
      process.platform,
      homedir(),
      (path) => (existsSync(path) ? readFileSync(path, "utf-8") : null),
    );
    if (!result) {
      return c.json(
        { error: `Unknown import source: ${type || "(none)"}` },
        400,
      );
    }
    return c.json(result);
  });

  app.post("/api/servers", async (c) => {
    const ro = requireWritable(c);
    if (ro) return ro;
    let body: { id?: unknown; config?: unknown; settings?: unknown };
    try {
      body = (await c.req.json()) as {
        id?: unknown;
        config?: unknown;
        settings?: unknown;
      };
    } catch {
      return c.json({ error: "Invalid JSON body" }, 400);
    }
    if (typeof body.id !== "string" || !validateStoreId(body.id)) {
      return c.json(
        {
          error:
            "Invalid id: must be non-empty, contain only alphanumeric, hyphen, or underscore, and not be `__proto__`",
        },
        400,
      );
    }
    if (!body.config || typeof body.config !== "object") {
      return c.json({ error: "Missing or invalid config" }, 400);
    }
    // Settings on POST: optional. `undefined` → no settings node persisted.
    // Any provided value must structurally match InspectorServerSettings.
    let postSettings: InspectorServerSettings | undefined;
    if (body.settings !== undefined && body.settings !== null) {
      const validated = validateSettings(body.settings);
      if (!validated.ok) return c.json({ error: validated.error }, 400);
      postSettings = validated.value;
    }
    const id = body.id;

    try {
      return await withWriteLock(async () => {
        const current = await readMcpConfig();
        // Own-property check: `in` consults the prototype chain, where an
        // Object.prototype-named id would read as a permanent duplicate.
        if (Object.hasOwn(current.mcpServers, id)) {
          return c.json({ error: `Server '${id}' already exists` }, 409);
        }
        const built = buildStoredEntry(id, body.config, postSettings);
        // Split secret values out of the new entry — the stripped shape
        // goes to disk, the values go to the keychain.
        const { stripped, secrets } = extractSecretsFromStored(built);
        // Order: sweep → keychain → disk. The initial sweep handles the
        // case where a previous DELETE failed midway and left orphans
        // under the same id the user is now reusing — left in place they
        // would rehydrate into the new entry. Under the confirmed-delete
        // contract an unavailable keychain makes the sweep throw (503),
        // which is the safe direction: proceeding could resurrect those
        // orphans into the new server. The keychain writes come before the
        // disk write and are compensated: if the disk write fails, the
        // just-written entries are removed again (post-sweep snapshot, so
        // every prior value is "absent"), leaving no orphans and a retry
        // POST that isn't trapped at 409.
        await secretStore.deleteAllForServer(id);
        const prior = await snapshotSecretFields(
          secretStore,
          id,
          Object.keys(secrets),
        );
        try {
          await writeKeychainEntriesFor(id, secrets);
          current.mcpServers[id] = await entryForDisk(built, stripped);
          await writeMcpAndTrackMtime(serializeStore(current));
        } catch (error) {
          await restoreSecretFields(
            secretStore,
            prior,
            warnSecretRestoreFailure,
          );
          throw error;
        }
        return c.json({ ok: true });
      });
    } catch (error) {
      const keychainResp = keychainErrorResponse(c, error);
      if (keychainResp) return keychainResp;
      const msg = error instanceof Error ? error.message : String(error);
      return c.json({ error: `Failed to add server: ${msg}` }, 500);
    }
  });

  // Reorder the on-disk `mcpServers` map. Registered before
  // `PUT /api/servers/:id` so the literal `/order` segment isn't captured
  // as an `:id` param ("order" would otherwise be a valid store id). The
  // request body is `{ order: string[] }` — the complete set of server ids
  // in the desired iteration order. We reject (409) unless that set matches
  // the on-disk set exactly, so a reorder racing an external add/remove
  // can't silently drop or duplicate an entry. Reordering touches no secret
  // values, so we just permute the existing stripped entries and reuse the
  // same atomic-write + watcher-notify path as the other mutators.
  app.put("/api/servers/order", async (c) => {
    const ro = requireWritable(c);
    if (ro) return ro;
    let body: { order?: unknown };
    try {
      body = (await c.req.json()) as { order?: unknown };
    } catch {
      return c.json({ error: "Invalid JSON body" }, 400);
    }
    if (
      !Array.isArray(body.order) ||
      !body.order.every((id): id is string => typeof id === "string")
    ) {
      return c.json({ error: "order must be an array of strings" }, 400);
    }
    const order = body.order;
    if (new Set(order).size !== order.length) {
      return c.json({ error: "order contains duplicate ids" }, 400);
    }

    try {
      return await withWriteLock(async () => {
        const current = await readMcpConfig();
        const currentIds = Object.keys(current.mcpServers);
        // Exact-set match: same size and every requested id present on disk.
        // The duplicate check above plus equal sizes guarantees this is a
        // permutation, never a partial reorder that would drop an entry.
        const currentSet = new Set(currentIds);
        const sameSet =
          currentIds.length === order.length &&
          order.every((id) => currentSet.has(id));
        if (!sameSet) {
          return c.json(
            {
              error:
                "order does not match the current server set (it may have changed on disk)",
            },
            409,
          );
        }
        const next: MCPConfig = { mcpServers: {} };
        for (const id of order) {
          // Non-null: `sameSet` proves every `id` is a key of the map.
          next.mcpServers[id] = current.mcpServers[id]!;
        }
        await writeMcpAndTrackMtime(serializeStore(next));
        return c.json({ ok: true });
      });
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      return c.json({ error: `Failed to reorder servers: ${msg}` }, 500);
    }
  });

  app.put("/api/servers/:id", async (c) => {
    const ro = requireWritable(c);
    if (ro) return ro;
    const originalId = c.req.param("id");
    if (!originalId || !validateStoreId(originalId)) {
      return c.json({ error: "Invalid id" }, 400);
    }
    let body: { id?: unknown; config?: unknown; settings?: unknown };
    try {
      body = (await c.req.json()) as {
        id?: unknown;
        config?: unknown;
        settings?: unknown;
      };
    } catch {
      return c.json({ error: "Invalid JSON body" }, 400);
    }
    // Config on PUT: optional. If the field is omitted, preserve the
    // existing transport config from disk. This makes "patch only settings"
    // a first-class shape — callers like updateServerSettings don't have to
    // snapshot the current config off in-memory state (which could race
    // against a concurrent refresh and silently revert a separate edit).
    // A provided config must structurally be an object; we let
    // `normalizeServerType` do the lenient type coercion downstream.
    if (
      body.config !== undefined &&
      (body.config === null || typeof body.config !== "object")
    ) {
      return c.json({ error: "Invalid config" }, 400);
    }
    // Settings on PUT have three intents:
    //   - field omitted (`undefined`)  → preserve the existing settings node
    //   - explicit `null`              → clear the settings node
    //   - a settings object            → validate and apply
    // Preserving on omission means callers that only want to update config
    // (e.g. ServerConfigModal save) don't silently wipe persisted settings.
    type SettingsIntent =
      | { kind: "preserve" }
      | { kind: "clear" }
      | {
          kind: "apply";
          value: InspectorServerSettings;
          envProvided: boolean;
          cwdProvided: boolean;
        };
    let settingsIntent: SettingsIntent;
    if (body.settings === undefined) {
      settingsIntent = { kind: "preserve" };
    } else if (body.settings === null) {
      settingsIntent = { kind: "clear" };
    } else {
      const validated = validateSettings(body.settings);
      if (!validated.ok) return c.json({ error: validated.error }, 400);
      settingsIntent = {
        kind: "apply",
        value: validated.value,
        envProvided: validated.envProvided,
        cwdProvided: validated.cwdProvided,
      };
    }
    const newId = typeof body.id === "string" ? body.id : originalId;
    if (!validateStoreId(newId)) {
      return c.json({ error: "Invalid new id" }, 400);
    }

    try {
      return await withWriteLock(async () => {
        const current = await readMcpConfig();
        // Own-property checks — see the POST route's duplicate check.
        if (!Object.hasOwn(current.mcpServers, originalId)) {
          return c.json({ error: `Server '${originalId}' not found` }, 404);
        }
        if (newId !== originalId && Object.hasOwn(current.mcpServers, newId)) {
          return c.json({ error: `Server '${newId}' already exists` }, 409);
        }
        // Rebuild preserving insertion order; replace the original key in
        // place so the file diff stays minimal when not renaming. Writing
        // the full map back also means normalize-on-read self-heals any
        // malformed settings node on *other* servers in the file — a
        // deliberate side-effect of using `readMcpConfig` + full rewrite
        // here.
        const existing = current.mcpServers[originalId];
        /* v8 ignore next 5 -- the own-property check above guarantees this branch is unreachable; narrowing without the non-null assertion keeps TS happy and makes the contract explicit for future refactors. */
        if (!existing) {
          return c.json({ error: `Server '${originalId}' not found` }, 404);
        }
        // Split the existing entry into its SDK-only config (no Inspector-
        // extension fields) and its lifted settings, then apply patch
        // semantics from the body to each. The flat-on-disk Inspector
        // fields are sliced off `existing` so the preserve-on-omit `config`
        // path doesn't accidentally carry them through as raw disk keys —
        // they need to flow through `buildStoredEntry` so empty `settings`
        // intents can clear them.
        //
        // `stripInspectorFields` + `storedFieldsToInspectorSettings` both
        // derive from the same `INSPECTOR_FIELD_KEYS` set, so adding a new
        // Inspector-extension field to `StoredMCPServer` doesn't silently
        // leak through this preserve path.
        const existingConfig = stripInspectorFields(existing);
        const existingSettings = storedFieldsToInspectorSettings(existing);
        const nextConfig =
          body.config !== undefined ? body.config : existingConfig;
        let nextSettings: InspectorServerSettings | undefined;
        switch (settingsIntent.kind) {
          case "preserve":
            nextSettings = existingSettings;
            break;
          case "clear":
            nextSettings = undefined;
            break;
          case "apply":
            nextSettings = settingsIntent.value;
            break;
        }
        // Build the new entry, then split off secrets before writing to
        // disk. Reconcile uses the previously-stored entry to know which
        // keychain fields existed so any field the user removed (env
        // key dropped, OAuth secret cleared) gets cleaned up rather
        // than orphaned.
        const built = buildStoredEntry(newId, nextConfig, nextSettings);
        // stdio env/cwd are config fields editable from both the Add/Edit modal
        // (patches `config`) and the Server Settings modal (patches `settings`).
        // On a settings-only *apply* (config preserved) the settings mirror is
        // authoritative for the fields the caller actually sent — write those
        // through onto the stored config so edits and explicit clears take
        // effect, while a field the caller omitted leaves the stored value
        // untouched. When a config body was provided it owns env/cwd and the
        // settings mirror is ignored; a preserve/clear settings intent never
        // touches config env/cwd. Runs before secret extraction so a removed env
        // key reconciles out of the keychain.
        if (body.config === undefined && settingsIntent.kind === "apply") {
          applyStdioSettingsToConfig(built, settingsIntent.value, {
            env: settingsIntent.envProvided,
            cwd: settingsIntent.cwdProvided,
          });
          // When the caller omitted `env`, the stored env is preserved
          // structurally but its values are blanked on disk (the real values
          // live in the keychain). Rehydrate those onto `built` so the secret
          // extraction + reconcile below re-persist them, instead of treating
          // the blanked keys as "removed" and sweeping them from the keychain.
          // The integrated web client always resends the full GET-rehydrated
          // env, so this only matters for env-unaware raw HTTP callers.
          if (
            !settingsIntent.envProvided &&
            (built.type === "stdio" || built.type === undefined)
          ) {
            const stdio = built as StdioServerConfig & StoredMCPServer;
            if (stdio.env && Object.keys(stdio.env).length > 0) {
              const keys = Object.keys(stdio.env);
              const existingSecrets = await readKeychainEntriesFor(
                originalId,
                keys.map((k) => envSecretField(k)),
              );
              const rehydrated: Record<string, string> = { ...stdio.env };
              for (const k of keys) {
                const v = existingSecrets[envSecretField(k)];
                if (v !== undefined) rehydrated[k] = v;
              }
              stdio.env = rehydrated;
            }
          }
        }
        const { stripped, secrets } = extractSecretsFromStored(built);
        const onDisk = await entryForDisk(built, stripped, existing);
        const next: MCPConfig = { mcpServers: {} };
        for (const [key, val] of Object.entries(current.mcpServers)) {
          if (key === originalId) {
            next.mcpServers[newId] = onDisk;
          } else {
            next.mcpServers[key] = val;
          }
        }
        // Ordering: write the new keychain entries first, then the
        // disk file, then clean up obsolete keychain entries — with
        // every touched field snapshotted first so any failure after
        // the first mutation restores the pre-PUT state.
        //
        // - Keychain set is the only hard-fail step (it raises 503 on
        //   `SecretStoreUnavailableError`). Doing it first means a failed
        //   set leaves both disk and keychain in their pre-PUT state;
        //   the user retries and nothing is half-applied.
        // - The disk write happens after the keychain is fully primed,
        //   so a successful disk write is also a fully-consistent end
        //   state. If it fails, the keychain writes are rolled back to
        //   the snapshot — otherwise the old on-disk entry would
        //   rehydrate with the *new* secrets on the next read.
        // - Obsolete deletion comes last because it's destructive. Under
        //   the confirmed-delete contract a failed delete now throws
        //   *after* the disk commit — so the compensation also rewrites
        //   the pre-PUT config: without that, a rename 503 would leave
        //   the new id on disk while the old id's undeleted secrets are
        //   no longer discoverable from any file entry (orphaned), and a
        //   retry could no longer find them. All-or-nothing: a PUT that
        //   returns an error has changed nothing.
        if (newId !== originalId) {
          const previousFields = expectedSecretFields(existing);
          // Strict snapshot first, and it does double duty: rollback
          // record *and* the source of the values to carry to the new
          // id. The tolerant read used elsewhere answers `{}` for an
          // unreadable store, and this read drives a delete — a
          // transient blank would commit the rename without the old
          // id's secrets and then `deleteAllForServer` would erase the
          // only copy. Strict reads throw instead, aborting the PUT
          // before anything is mutated.
          const originalPrior = await snapshotSecretFields(
            secretStore,
            originalId,
            previousFields,
          );
          const keychainSecrets: Record<string, string> = {};
          for (const { field, value } of originalPrior) {
            if (value === null) continue;
            // Same rule as the in-place reconcile below: an OAuth slot the
            // caller's settings left out was cleared, so it is not carried to
            // the new id — only a `preserve` (config-only) rename keeps it.
            // Carrying it would let the next GET restore a cleared private
            // key, which then outranks a configured client secret. (#2989)
            if (
              settingsIntent.kind !== "preserve" &&
              OAUTH_SECRET_FIELDS.has(field)
            ) {
              continue;
            }
            setOwnEntry(keychainSecrets, field, value);
          }
          const secretsToWrite = mergeRenameKeychainSecrets(
            stripped,
            keychainSecrets,
            secrets,
          );
          // Sweep the destination id before writing to it — same reuse
          // safeguard as POST: `newId` has no file entry (409 above), so
          // any fields under it are orphans from a previous failed DELETE,
          // and left in place the ones `secretsToWrite` doesn't overwrite
          // would rehydrate into the renamed server. Under the
          // confirmed-delete contract an unavailable keychain makes the
          // sweep throw (503) before anything else has been mutated. The
          // post-sweep snapshot below then records every destination field
          // as absent, so the rollback removes exactly what this PUT wrote.
          await secretStore.deleteAllForServer(newId);
          const prior = [
            ...(await snapshotSecretFields(
              secretStore,
              newId,
              Object.keys(secretsToWrite),
            )),
            ...originalPrior,
          ];
          let diskCommitted = false;
          try {
            await writeKeychainEntriesFor(newId, secretsToWrite);
            await writeMcpAndTrackMtime(serializeStore(next));
            diskCommitted = true;
            await secretStore.deleteAllForServer(originalId);
          } catch (error) {
            if (diskCommitted) {
              try {
                await writeMcpAndTrackMtime(serializeStore(current));
              } catch (diskError) {
                warnSecretRestoreFailure(diskError);
              }
            }
            await restoreSecretFields(
              secretStore,
              prior,
              warnSecretRestoreFailure,
            );
            throw error;
          }
        } else {
          // In-place update: same id, possibly different fields. Set
          // the new values first, then write disk, then drop obsolete
          // fields (env keys the user removed, OAuth secret cleared).
          //
          // **Only when the caller said something about settings.** On a
          // `preserve` intent the body carried no `settings` at all — the
          // config-only PUT that `useServers.updateServer` sends for the
          // Add/Edit modal — so the settings are re-derived from the *disk*
          // entry, which by #1356's design no longer holds the secrets. They
          // were therefore absent from `secrets`, `expectedSecretFields`
          // always lists the OAuth slot, and the reconcile deleted a value
          // the user never touched: editing a server's URL destroyed its
          // stored OAuth client secret, on the keychain as much as on a
          // session store. Saying nothing about settings has to mean
          // "leave the secrets alone", not "the user cleared them".
          // Two kinds of field, retired on different evidence — a single
          // "absent from the submitted secrets" test cannot serve both.
          //
          // A stdio `env:` field is implied by the entry's *shape*: `env` is
          // part of `config`, so a config-only PUT that drops a key really
          // has retired that secret, and the new entry no longer expecting it
          // is the proof.
          //
          // The OAuth slots (the client secret and, since #2989, the
          // private key) are not implied by anything —
          // `expectedSecretFields` always lists them — so absence from the
          // submitted set means "the caller cleared it" only when the caller
          // spoke about settings at all. On a `preserve` intent (the
          // config-only PUT the Add/Edit modal sends) the settings were
          // re-derived from the disk entry, which by #1356's design no longer
          // holds the secret; treating that absence as a clear deleted a
          // value the user never touched, on the keychain as much as on a
          // session store.
          const previousFields = new Set(expectedSecretFields(existing));
          const stillExpected = new Set(expectedSecretFields(built));
          const obsolete = [...previousFields].filter((field) =>
            OAUTH_SECRET_FIELDS.has(field)
              ? settingsIntent.kind !== "preserve" && !(field in secrets)
              : !stillExpected.has(field),
          );
          const prior = await snapshotSecretFields(secretStore, newId, [
            ...new Set([...Object.keys(secrets), ...obsolete]),
          ]);
          let diskCommitted = false;
          try {
            await writeKeychainEntriesFor(newId, secrets);
            await writeMcpAndTrackMtime(serializeStore(next));
            diskCommitted = true;
            await deleteKeychainFields(newId, obsolete);
          } catch (error) {
            if (diskCommitted) {
              try {
                await writeMcpAndTrackMtime(serializeStore(current));
              } catch (diskError) {
                warnSecretRestoreFailure(diskError);
              }
            }
            await restoreSecretFields(
              secretStore,
              prior,
              warnSecretRestoreFailure,
            );
            throw error;
          }
        }
        return c.json({ ok: true });
      });
    } catch (error) {
      const keychainResp = keychainErrorResponse(c, error);
      if (keychainResp) return keychainResp;
      const msg = error instanceof Error ? error.message : String(error);
      return c.json({ error: `Failed to update server: ${msg}` }, 500);
    }
  });

  app.delete("/api/servers/:id", async (c) => {
    const ro = requireWritable(c);
    if (ro) return ro;
    const id = c.req.param("id");
    if (!id || !validateStoreId(id)) {
      return c.json({ error: "Invalid id" }, 400);
    }

    try {
      return await withWriteLock(async () => {
        const current = await readMcpConfig();
        // Own-property check — see the POST route's duplicate check.
        if (!Object.hasOwn(current.mcpServers, id)) {
          // Idempotent DELETE — but still sweep the keychain in case a
          // prior delete failed after rewriting the file and orphaned
          // entries are sitting there.
          await secretStore.deleteAllForServer(id);
          return c.json({ ok: true });
        }
        // All-or-nothing, like the other combined writers: snapshot the
        // entry's secret fields, then run the purge *and* the disk write
        // inside one compensated block. The purge precedes the disk
        // commit but is not atomic itself — the keyring backend deletes
        // credentials sequentially and can fail midway — so a purge
        // failure must restore the snapshot exactly like a file-write
        // failure, not assume nothing was deleted. A DELETE that returns
        // an error has changed nothing. `deleteAllForServer` may also
        // sweep legacy fields the snapshot does not cover — those are
        // orphans by definition and losing them is the sweep working as
        // intended.
        const stored = current.mcpServers[id];
        delete current.mcpServers[id];
        const prior = await snapshotSecretFields(
          secretStore,
          id,
          expectedSecretFields(stored),
        );
        try {
          await secretStore.deleteAllForServer(id);
          await writeMcpAndTrackMtime(serializeStore(current));
        } catch (error) {
          await restoreSecretFields(
            secretStore,
            prior,
            warnSecretRestoreFailure,
          );
          throw error;
        }
        return c.json({ ok: true });
      });
    } catch (error) {
      const keychainResp = keychainErrorResponse(c, error);
      if (keychainResp) return keychainResp;
      const msg = error instanceof Error ? error.message : String(error);
      return c.json({ error: `Failed to delete server: ${msg}` }, 500);
    }
  });

  // Server-sent events for `mcp.json` external edits. The payload is
  // intentionally empty-of-meaning ({"type":"change"}) — the client only
  // cares that *something* happened on disk and re-fetches GET /api/servers
  // to get the authoritative state. This sidesteps any drift between an
  // event payload and the canonical normalize-on-read shape.
  app.get("/api/servers/events", async (c) => {
    return streamSSE(c, async (stream) => {
      const send = (data: string): void => {
        // void: Hono's writeSSE swallows write errors, so this never rejects.
        void stream.writeSSE({ event: "change", data });
      };
      // An in-memory ad-hoc list never changes and has no file to watch, so we
      // hold the stream open (so the client's fetch resolves cleanly) but
      // register no subscriber and start no watcher — there is nothing to emit.
      if (watchable) {
        serverEventSubscribers.add(send);
        ensureWatcher();
      }

      // Prime the stream so the client's fetch() actually resolves — on
      // Firefox it otherwise stays pending until the first real change
      // event, which for an unedited `mcp.json` is never. See
      // SSE_PRIMING_COMMENT. Deliberately *after* the subscriber is
      // registered and the watcher started: callers treat the arrival of
      // this stream's first bytes as proof they are subscribed, so priming
      // first would hand out that proof across an `await`, before the
      // watcher exists, and drop an edit made in the gap. The unsubscribe is
      // nonetheless registered *before* that write, and the stream is held
      // open until the client aborts — see primeAndHoldSseStream (#1999).
      await primeAndHoldSseStream(stream, () => {
        serverEventSubscribers.delete(send);
        // Voided rather than awaited: this runs inside Hono's synchronous
        // abort subscriber, which cannot await. maybeStopWatcher owns its
        // own failures (it swallows a close() that throws).
        void maybeStopWatcher();
      });
    });
  });
  // --- /api/tab/stream: one held-open response per browser tab (#3107) -----
  //
  // A browser allows six HTTP/1.1 connections per host across all of the
  // origin's tabs, and each SSE response holds one for its whole life. The
  // three streams above cost a tab up to three, so two connected tabs held
  // all six and every later request queued in the browser for good. This
  // stream carries all three in one response — see `../tabStream.ts` for the
  // wire format. The per-purpose routes stay for non-browser callers.
  const tabs = new Map<string, TabChannel>();

  // Take `sessionId` off `tab` exactly as its own /api/mcp/events stream
  // dropping used to: unless a newer route replaced this one, the session is
  // left without a consumer and reaped after the detach grace (#2824).
  const detachTabSession = (tab: TabChannel, sessionId: string): void => {
    const attached = tab.sessions.get(sessionId);
    if (!attached) return;
    attached.detachEnd();
    tab.sessions.delete(sessionId);
    const session = sessions.get(sessionId);
    if (!session || !session.detachEventConsumer(attached.consumer)) return;
    if (session.isTransportDead()) sessions.delete(sessionId);
    else armSessionReap(session);
  };

  const readTabSessionBody = async (
    c: Context,
  ): Promise<TabAttachRequest | Response> => {
    let body: Partial<TabAttachRequest>;
    try {
      body = (await c.req.json()) as Partial<TabAttachRequest>;
    } catch {
      return c.json({ error: "Invalid JSON body" }, 400);
    }
    const { tabId, sessionId } = body;
    if (typeof tabId !== "string" || typeof sessionId !== "string") {
      return c.json({ error: "tabId and sessionId are required" }, 400);
    }
    return { tabId, sessionId };
  };

  app.get(TAB_STREAM_PATH, async (c) => {
    return streamSSE(c, async (stream) => {
      const tabId = crypto.randomUUID();
      const write = (event: string, data: unknown): Promise<void> =>
        stream.writeSSE({ event, data: JSON.stringify(data) });
      const tab: TabChannel = { write, sessions: new Map() };
      tabs.set(tabId, tab);

      const sendServersChange = (data: string): void => {
        void stream
          .writeSSE({ event: TAB_STREAM_EVENTS.servers, data })
          .catch(() => {
            // The tab is gone; its abort handler unsubscribes it.
          });
      };
      // Same rule as /api/servers/events: an in-memory list has nothing to
      // watch, so no subscriber and no watcher.
      if (watchable) {
        serverEventSubscribers.add(sendServersChange);
        ensureWatcher();
      }
      // Returns the write, so the receiver acknowledges a delivery only once
      // a tab actually took it (as /api/events/webhook/deliveries does).
      const unsubscribeWebhook = webhookReceiver?.subscribe((event) =>
        write(TAB_STREAM_EVENTS.webhook, event),
      );

      // Everything is registered before the first bytes go out, so the hello
      // frame is proof that this tab will see whatever happens next. It is
      // the stream's priming write, sent only after the abort cleanup below
      // is registered (see primeAndHoldSseStream).
      const hello: TabHello = { tabId };

      await primeAndHoldSseStream(
        stream,
        () => {
          tabs.delete(tabId);
          serverEventSubscribers.delete(sendServersChange);
          // Voided: Hono's abort subscriber cannot await, and maybeStopWatcher
          // owns its own failures.
          void maybeStopWatcher();
          unsubscribeWebhook?.();
          // Each attached session loses its consumer exactly as it would have
          // when its own /api/mcp/events stream dropped: reaped after the
          // detach grace unless something reattaches it (#2824).
          for (const sessionId of [...tab.sessions.keys()]) {
            detachTabSession(tab, sessionId);
          }
        },
        undefined,
        () => write(TAB_STREAM_EVENTS.hello, hello),
      );
    });
  });

  app.get(TAB_PING_PATH, (c) => c.body(null, 204));

  // Route one session's events onto a tab's stream — the tab-stream
  // replacement for opening GET /api/mcp/events?sessionId=….
  app.post(TAB_ATTACH_PATH, async (c) => {
    const body = await readTabSessionBody(c);
    if (body instanceof Response) return body;
    const { tabId, sessionId } = body;
    const tab = tabs.get(tabId);
    if (!tab) return c.json({ error: "Tab stream not found" }, 404);
    const session = sessions.get(sessionId);
    if (!session) return c.json({ error: "Session not found" }, 404);

    // A re-attach of the same session replaces its previous route.
    tab.sessions.get(sessionId)?.detachEnd();

    // The most recent write, so the end frame follows every event before it.
    let lastWrite: Promise<unknown> = Promise.resolve();
    const consumer = (event: SessionEvent): void => {
      const data: TabSessionEvent = { sessionId, event };
      lastWrite = tab.write(TAB_STREAM_EVENTS.mcp, data).catch(() => {
        // The tab is gone; nothing is left to deliver it to.
      });
    };
    // End this session's events on the tab, as closing its own stream used
    // to: after every event already written, so a terminate's reason (#2831)
    // or a crash's transport_error reaches the tab first.
    const end = (): void => {
      const attached = tab.sessions.get(sessionId);
      if (attached?.consumer !== consumer) return;
      attached.detachEnd();
      tab.sessions.delete(sessionId);
      session.detachEventConsumer(consumer);
      const data: TabSessionEnd = { sessionId };
      // void: never rejects; lastWrite and this write both end in a catch.
      void lastWrite.then(() =>
        tab.write(TAB_STREAM_EVENTS.sessionEnd, data).catch(() => {}),
      );
    };
    const signal = session.terminatedSignal;
    signal.addEventListener("abort", end, { once: true });
    tab.sessions.set(sessionId, {
      consumer,
      detachEnd: () => signal.removeEventListener("abort", end),
    });
    session.setEventConsumer(consumer);

    // Crash-on-startup path, as in GET /api/mcp/events: setEventConsumer just
    // drained the queued transport_error, so end the session after it.
    if (session.isTransportDead()) {
      sessions.delete(sessionId);
      end();
    } else if (signal.aborted) {
      end();
    }
    return c.json({ ok: true });
  });

  // The tab-stream replacement for aborting a session's own events stream:
  // the browser stops listening to one session and keeps the tab's stream.
  app.post(TAB_DETACH_PATH, async (c) => {
    const body = await readTabSessionBody(c);
    if (body instanceof Response) return body;
    const tab = tabs.get(body.tabId);
    if (tab) detachTabSession(tab, body.sessionId);
    return c.json({ ok: true });
  });

  return {
    app,
    authToken,
    close: async () => {
      serverEventSubscribers.clear();
      webhookReceiver?.close();
      await maybeStopWatcher();
    },
    ...(webhookReceiver && {
      webhookReceiverApp: createWebhookReceiverApp(
        webhookReceiver,
        WEBHOOK_RECEIVER_PATH,
      ),
    }),
  };
}

/** Upper bound on a `POST /api/events/webhook/*` body: a secret (with its card keys) or a URL. */
const MAX_WEBHOOK_API_BODY_BYTES = 16 * 1024;

/**
 * The `signingKeys` of a secret registration (#3370): absent means none, and
 * anything else must be an array of ed25519 public JWKs within the cap. The
 * browser sends only keys it read through the trusted-card path; this checks
 * the shape again because the route is the boundary. Undefined on a refusal.
 */
function signingKeysOf(value: unknown): Ed25519Jwk[] | undefined {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.length > MAX_SIGNING_KEYS)
    return undefined;
  const keys: Ed25519Jwk[] = [];
  for (const item of value) {
    const checked = checkEd25519Jwk(item);
    if ("problem" in checked) return undefined;
    keys.push(checked.key);
  }
  return keys;
}

/**
 * The authenticated half of the webhook receiver (#3064), under the app's
 * origin and token middleware like every other `/api/*` route:
 *
 * - `POST /api/events/webhook/secrets` `{ secret, subscriptionId?, signingKeys? }` — accept
 *   deliveries signed with it. The browser calls this before each webhook
 *   subscribe, since the server's verification challenge arrives during the
 *   subscribe; `subscriptionId` is the id a previous grant of the same
 *   subscription returned, which re-binds it to this (possibly new) secret.
 * - `GET /api/events/webhook/deliveries` — an SSE stream of every verified
 *   delivery (`delivery`) and every refused POST (`rejected`).
 * - `PUT /api/events/webhook/receiver-url` `{ url }` — re-point the callback
 *   URL at a new public address; `null` restores the default.
 */
function registerWebhookRoutes(
  app: Hono<Env>,
  receiver: WebhookReceiver,
  url: {
    get: () => string | undefined;
    set: (value: string | null) => string | undefined;
  },
): void {
  const limit = bodyLimit({
    maxSize: MAX_WEBHOOK_API_BODY_BYTES,
    onError: (c) => c.json({ error: "Request body too large" }, 413),
  });

  app.post("/api/events/webhook/secrets", limit, async (c) => {
    let body: {
      secret?: unknown;
      subscriptionId?: unknown;
      signingKeys?: unknown;
    };
    try {
      body = (await c.req.json()) as {
        secret?: unknown;
        subscriptionId?: unknown;
        signingKeys?: unknown;
      };
    } catch {
      return c.json({ error: "Invalid JSON body" }, 400);
    }
    if (
      body.subscriptionId !== undefined &&
      typeof body.subscriptionId !== "string"
    ) {
      return c.json({ error: "subscriptionId must be a string" }, 400);
    }
    const signingKeys = signingKeysOf(body.signingKeys);
    if (signingKeys === undefined) {
      return c.json(
        {
          error: `signingKeys must be an array of at most ${MAX_SIGNING_KEYS} ed25519 public JWKs`,
        },
        400,
      );
    }
    // Keys `signingKeysOf` passed always import, so a refusal here is the
    // secret's.
    if (
      typeof body.secret !== "string" ||
      !receiver.register(body.secret, body.subscriptionId, signingKeys)
    ) {
      return c.json({ error: "secret must be a whsec_ webhook secret" }, 400);
    }
    return c.body(null, 204);
  });

  app.put("/api/events/webhook/receiver-url", limit, async (c) => {
    let body: { url?: unknown };
    try {
      body = (await c.req.json()) as { url?: unknown };
    } catch {
      return c.json({ error: "Invalid JSON body" }, 400);
    }
    if (body.url === null) return c.json({ url: url.set(null) });
    if (typeof body.url !== "string") {
      return c.json({ error: "url must be a string or null" }, 400);
    }
    const resolved = resolveWebhookReceiverUrl(body.url, WEBHOOK_RECEIVER_PATH);
    if ("reason" in resolved) {
      return c.json({ error: `Invalid address: ${resolved.reason}` }, 400);
    }
    return c.json({ url: url.set(resolved.url) });
  });

  // Prime the stream the instant it opens — see SSE_PRIMING_COMMENT.
  app.get("/api/events/webhook/deliveries", async (c) => {
    return streamSSE(c, async (stream) => {
      // Returns the write, so the receiver acknowledges a delivery only once
      // a tab actually took it; a failed write (the tab is gone, and its
      // abort handler unsubscribes it) leaves the server to retry.
      const unsubscribe = receiver.subscribe((event: WebhookReceiverEvent) =>
        stream.writeSSE({ event: event.type, data: JSON.stringify(event) }),
      );
      // Subscribed before priming, so the first bytes the tab sees are proof
      // a delivery arriving next will reach it.
      await primeAndHoldSseStream(stream, unsubscribe);
    });
  });
}
