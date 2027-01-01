/**
 * The shared type model for core/mcp: server configs and catalog entries,
 * connection state, Inspector server settings, message and fetch log entries,
 * pending requests and tasks, and the transport factory contract. Kept in one
 * module so every client and the web backend agree on these shapes; it is
 * mostly types, with a few related constants and tiny helpers.
 */

import type {
  CallToolResult,
  ClientNotification,
  ClientRequest,
  GetPromptResult,
  Implementation,
  JSONRPCErrorResponse,
  JSONRPCNotification,
  JSONRPCRequest,
  JSONRPCResultResponse,
  LoggingLevel,
  Prompt,
  ReadResourceResult,
  Resource,
  Root,
  ServerCapabilities,
  ServerNotification,
  ServerRequest,
  Tool,
  VersionNegotiationOptions,
} from "@modelcontextprotocol/client";
import type { Client } from "@modelcontextprotocol/client";
import type { OAuthClientProvider } from "@modelcontextprotocol/client";
import type { Transport } from "@modelcontextprotocol/client";
import type { TaskView } from "@modelcontextprotocol/ext-tasks/client";
import type { InspectorLogger } from "../logging/logger.js";
import type { AppElicitationRenderer } from "./appElicitation.js";
import type {
  JsonValue,
  StrictJsonObject,
  StrictJsonValue,
} from "../json/jsonUtils.js";
import type {
  ClientConfig,
  EnterpriseManagedAuthIdpConfig,
} from "../client/types.js";
import type {
  OAuthNavigation,
  RedirectUrlProvider,
} from "../auth/providers.js";
import type { OAuthStorage } from "../auth/storage.js";
import type { PkceFlowStore } from "../auth/pkce-flow-store.js";
import type { AuthChallenge } from "../auth/challenge.js";
import type { ServerCardSource } from "../extension/server-card/source.js";

/**
 * Requester task shape rendered by Inspector surfaces: a narrow normalized
 * overlay of the ext-tasks `TaskView`. Shared fields (including the
 * generation-neutral status union) are picked from the SDK type so the two
 * contracts cannot drift; the overlay exists only because Inspector state
 * stores require concrete timestamps (`TaskView` leaves them optional) and
 * an unbranded task id.
 */
export interface InspectorTask extends Pick<
  TaskView,
  "status" | "statusMessage" | "ttl" | "pollInterval"
> {
  taskId: string;
  createdAt: string;
  lastUpdatedAt: string;
  /** Original generation-specific task payload, preserved without type claims. */
  raw?: Readonly<Record<string, unknown>>;
}

// Stdio transport config
export interface StdioServerConfig {
  // Optional: stdio is the implicit default when `type` is absent. A
  // narrowing `switch (config.type)` must therefore cover the `undefined`
  // branch as `StdioServerConfig`.
  type?: "stdio";
  command: string;
  args?: string[];
  env?: Record<string, string>;
  cwd?: string;
}

// SSE transport config
export interface SseServerConfig {
  type: "sse";
  url: string;
  eventSourceInit?: Record<string, unknown>;
  requestInit?: Record<string, unknown>;
}

// StreamableHTTP transport config
export interface StreamableHttpServerConfig {
  type: "streamable-http";
  url: string;
  requestInit?: Record<string, unknown>;
}

export type MCPServerConfig =
  | StdioServerConfig
  | SseServerConfig
  | StreamableHttpServerConfig;

export type ServerType = "stdio" | "sse" | "streamable-http";

/**
 * On-disk shape for a single `mcp.json` server entry (post-#1358). The base
 * is the SDK-compatible `MCPServerConfig`; each Inspector-specific extension
 * field lives directly alongside `type` / `url` / `command` rather than
 * under a nested `settings` wrapper. This matches the shape Claude Code /
 * Cursor / Cline write to their own `.mcp.json` files (`headers` as a
 * `Record<string, string>`, `oauth` as a nested object), so a hand-edited
 * file from any of those tools is readable on Inspector's first connect.
 *
 * The in-memory + wire shape is unchanged from #1352: `InspectorServerSettings`
 * keeps its pair-array `headers` and flat `oauth*` fields because the form
 * needs them in that shape to drive controlled-component editing. The
 * conversion between disk-flat and memory-pair-array lives in
 * `serverList.ts` (`mcpConfigToServerEntries` /
 * `serverEntriesToMcpConfig`) and the `/api/servers` route's
 * `buildStoredEntry`.
 *
 * Files written by the pre-#1358 build (one #1352 release of v2/main that
 * never shipped a stable tag) had a nested `settings` block here; that
 * shape is dropped on read with a warn and not re-emitted on next write.
 */
export type StoredMCPServer = MCPServerConfig & {
  /**
   * HTTP headers for SSE / streamable-http transports. Persisted as a flat
   * `Record<string, string>` matching the Claude Code / Cursor / Cline
   * `.mcp.json` convention. Lifted into `InspectorServerSettings.headers`
   * (pair-array form) when read into memory.
   */
  headers?: Record<string, string>;
  /**
   * Default `_meta` payload merged into every outgoing MCP request. Inspector-
   * specific (no analog in the broader mcp.json ecosystem).
   *
   * A JSON object, so a value may be any JSON — object, array, number, boolean,
   * `null` — not just a string (#1910). Nothing in the MCP spec restricts
   * `_meta` to string values, and the SDK models it as a passthrough object;
   * the string-pair restriction was the Inspector's own.
   *
   * The pre-#1910 on-disk shape was a `{ key, value }[]` pair array. It is
   * still **read** (see `normalizeStoredMetadata` in `serverList.ts`) so an
   * existing `mcp.json` keeps working, but it is never written back — a
   * round-trip through the Inspector rewrites the field as an object.
   */
  metadata?: StrictJsonObject;
  /**
   * Protocol era to negotiate with this server (`"legacy" | "auto" | "modern"`),
   * orthogonal to the transport `type`. Inspector-specific (no analog in the
   * broader mcp.json ecosystem). Omitted on disk when it equals the default
   * (`"legacy"`). (#1626)
   */
  protocolEra?: ServerProtocolEra;
  /**
   * Elicitation capability this client advertises to this server
   * (`"off" | "url" | "form" | "both"`). Inspector-specific (no analog in the
   * broader mcp.json ecosystem). Omitted on disk when it equals the default
   * (`"both"`). Currently consumed by mcpdo only. (#1783)
   */
  elicitCapability?: ElicitCapabilityMode;
  /**
   * Modern-era per-request log level stamped by default (`"off"` or one of the
   * eight logging levels). Inspector-specific. Omitted on disk when it equals
   * `DEFAULT_MODERN_LOG_LEVEL` (`"debug"`). Only affects modern connections.
   * (#1629)
   */
  modernLogLevel?: ModernLogLevel;
  /**
   * Inspector-specific connect-time timeout (ms). Absent reads back as
   * `DEFAULT_CONNECTION_TIMEOUT_MS`; an explicit `0` disables the timeout and
   * is persisted so it round-trips (#2320).
   */
  connectionTimeout?: number;
  /** Inspector-specific request timeout (ms). */
  requestTimeout?: number;
  /** Inspector-specific TTL (ms) for tasks created via "Run as task". */
  taskTtl?: number;
  /**
   * When true, the managed list state auto-refreshes on `list_changed`
   * notifications instead of only flagging the list-changed indicator and
   * waiting for the user to pull. Inspector-specific. Omitted on disk when
   * false (the default). (#1402)
   */
  autoRefreshOnListChanged?: boolean;
  /**
   * When true, the tools/resources/prompts lists are fetched one page at a time
   * (a manual "Load next page" control surfaces the server's `nextCursor`)
   * instead of auto-aggregating every page on load. A defensive default for
   * servers with very large lists. Inspector-specific. Omitted on disk when
   * false (the default). (#1721)
   */
  paginatedLists?: boolean;
  /**
   * When true, a legacy-era Streamable HTTP connection does not open the
   * standalone `GET` notification stream. See
   * {@link InspectorServerSettings.suppressNotificationStream}.
   * Inspector-specific. Omitted on disk when false (the default). (#2317)
   */
  suppressNotificationStream?: boolean;
  /**
   * When true, an HTTP (Streamable HTTP or legacy SSE) connection keeps a
   * connection-scoped cookie jar. See {@link InspectorServerSettings.cookieJar}.
   * Inspector-specific. Omitted on disk when false (the default). (#2936)
   */
  cookieJar?: boolean;
  /**
   * Where this server's Server Card (SEP-2127) came from, recorded when the
   * server was imported from a card (#3367): a card URL, or a catalog URL plus
   * the entry identifier for a card embedded in the catalog. See
   * {@link InspectorServerSettings.serverCard}. Inspector-specific. Omitted on
   * disk when the server was not imported from a card.
   */
  serverCard?: ServerCardSource;
  /**
   * Per-extension overrides for which extensions the Inspector advertises to
   * this server (keyed by extension id; a present key wins over the registry
   * default). Inspector-specific. Omitted on disk when empty, keeping the file
   * diff minimal for servers that never toggled one. (#1739)
   */
  advertisedExtensions?: Record<string, boolean>;
  /**
   * Maximum number of HTTP fetch requests retained in the Network log for this
   * server (oldest rotate out past the cap). Inspector-specific. Omitted on
   * disk when it equals `DEFAULT_MAX_FETCH_REQUESTS` (the default), keeping the
   * file diff minimal for servers that never tuned it. `0` means unlimited.
   */
  maxFetchRequests?: number;
  /**
   * The most of one HTTP response the Inspector accepts from this server, in
   * MB. See {@link InspectorServerSettings.maxResponseSizeMb}.
   * Inspector-specific. Omitted on disk when it equals
   * `DEFAULT_MAX_RESPONSE_SIZE_MB`.
   */
  maxResponseSizeMb?: number;
  /**
   * The maximum number of skills whose files are read in one skills
   * verification run (#2294). Omitted on disk when it equals
   * `SKILL_MAX_CATALOG_SKILLS`. Must be a positive integer
   * — there is no unlimited value, since the bound is what makes `--verify`
   * terminate.
   */
  skillCatalogMaxSkills?: number;
  /**
   * The maximum number of bytes read across all skills in one skills
   * verification run (#2294). Omitted on disk
   * when it equals `SKILL_MAX_CATALOG_BYTES`. Positive integer, as above.
   */
  skillCatalogMaxBytes?: number;
  /**
   * Pre-configured OAuth client credentials for HTTP transports. Nested to
   * match Claude Code's `.mcp.json` shape; lifted into the flat `oauthClientId`
   * / `oauthClientSecret` / `oauthScopes` fields on `InspectorServerSettings`
   * when read into memory.
   */
  oauth?: {
    clientId?: string;
    clientSecret?: string;
    /**
     * Private key (PKCS#8 PEM or private JWK) for `private_key_jwt` client
     * authentication at the resource authorization server in EMA leg 3
     * (#2989). A secret like `clientSecret`: lifted into the keychain and
     * never written to `mcp.json` by the Inspector.
     */
    clientPrivateKey?: string;
    /**
     * The `issuer` of the resource authorization server the client
     * credentials above belong to. Under EMA, a server whose metadata names
     * an authorization server with any other issuer is refused before any
     * credential is sent. Unset, the server's metadata decides. Not a secret.
     */
    expectedIssuer?: string;
    scopes?: string;
    /** When true, connect via enterprise IdP (EMA) instead of standard resource OAuth. */
    enterpriseManaged?: boolean;
    /** SEP-2350 step-up policy for `403 insufficient_scope` (default `reauthorize`). */
    onInsufficientScope?: OnInsufficientScopePolicy;
    /**
     * Whether the Inspector declares the `refresh_token` grant when it
     * registers. Defaults to `true`; only `false` is written to disk, so an
     * entry that never touched the setting keeps a minimal diff. Turning it off
     * stops the SDK's *automatic* `offline_access` augmentation, and so the
     * `prompt=consent` that scope forces — but only that one: an
     * `offline_access` from `scopes` here, or from the resource's advertised
     * scopes when `scopes` is unset, still reaches the authorization request.
     * See {@link InspectorServerSettings.oauthRequestRefreshToken}.
     * Inspector-specific. (#2068)
     */
    requestRefreshToken?: boolean;
    /**
     * Whether a refresh-token request carries `scope`. Defaults to `false`;
     * only `true` is written to disk. See
     * {@link InspectorServerSettings.oauthScopeOnRefresh}. Inspector-specific.
     * (#2805)
     */
    scopeOnRefresh?: boolean;
    /**
     * Whether the RFC 8414 §3.3 issuer check on the authorization server's
     * metadata document is skipped. Defaults to `false`; only `true` is written
     * to disk. **Security-weakening** — see
     * {@link InspectorServerSettings.oauthSkipIssuerMetadataValidation}.
     * Inspector-specific. (#2983)
     */
    skipIssuerMetadataValidation?: boolean;
    /**
     * Whether the Inspector sender-constrains this server's tokens with DPoP
     * (RFC 9449 / SEP-1932). Defaults to `false`; only `true` is written to
     * disk. See {@link InspectorServerSettings.oauthDpop}. Inspector-specific.
     * (#2981)
     */
    dpop?: boolean;
    /**
     * Whether clearing this server's OAuth state also revokes the grant at the
     * authorization server (RFC 7009). Defaults to `true`; only `false` is
     * written to disk, so an entry that never touched the setting keeps a
     * minimal diff. See {@link InspectorServerSettings.oauthRevokeOnClear}.
     * Inspector-specific. (#2144)
     */
    revokeOnClear?: boolean;
    /**
     * Custom query parameters appended to the OAuth **authorization request**
     * (never the token request) — e.g. Keycloak's `kc_idp_hint`, OIDC's
     * `login_hint` / `prompt` / `acr_values`, Auth0's `audience`. Reserved,
     * protocol-critical keys (`client_id`, `state`, `code_challenge`, …) are
     * rejected by the form and dropped with a warning at merge time. Omitted on
     * disk when empty, keeping the file diff minimal. Inspector-specific.
     * (#2018)
     */
    authorizationParams?: Record<string, string>;
    /**
     * Overrides the `authorization_endpoint` the authorization server's
     * metadata document advertises — for pointing a server at a development or
     * staging authorization server without changing what it publishes.
     * Inspector-specific. (#1906)
     */
    authorizationUrl?: string;
    /**
     * Overrides the `token_endpoint` the authorization server's metadata
     * document advertises. Independent of {@link authorizationUrl}.
     * Inspector-specific. (#1906)
     */
    tokenUrl?: string;
  };
  /**
   * Filesystem/URI roots advertised to the server via the `roots` client
   * capability. Inspector-specific (no analog in the broader mcp.json
   * ecosystem). Each root is the SDK `Root` shape `{ uri, name? }`; unlike v1
   * (URI-only), the optional `name` round-trips here. Persisted as-is on disk
   * and lifted onto `InspectorServerSettings.roots` when read into memory.
   */
  roots?: Root[];
};

export interface MCPConfig {
  mcpServers: Record<string, StoredMCPServer>;
}

export type ConnectionStatus =
  | "disconnected"
  | "connecting"
  | "connected"
  | "error";

/**
 * True when a connection has settled into a non-live terminal state — either a
 * clean `"disconnected"` or a crashed `"error"`. Both mean the session is over
 * and any cached server state (tool/resource/prompt lists, message log,
 * subscriptions) should be torn down.
 *
 * Session-teardown consumers must key off this predicate rather than branching
 * on `status === "disconnected"` alone: on a real mid-session crash many SDK
 * transports fire BOTH `onclose` and `onerror` in a transport-dependent order,
 * and the canonical terminal status is now `"error"` regardless of ordering
 * (see InspectorClient's `onclose` handler, #1490). A bare `=== "disconnected"`
 * check would therefore tear down in one ordering but not the other.
 */
export function isTerminalStatus(
  status: ConnectionStatus | undefined,
): boolean {
  return status === "disconnected" || status === "error";
}

/**
 * Snapshot of a server's connection state, used by dumb components
 * that display status, retry count, and error details.
 */
export interface ConnectionState {
  status: ConnectionStatus;
  retryCount?: number;
  error?: { message: string; details?: string };
  /**
   * MCP protocol version negotiated with the server during initialize
   * (e.g. "2025-06-18"). Only present once connected; surfaced in the
   * ServerCard transport row. Populated when #1324 plumbs the value
   * through `useInspectorClient`.
   */
  protocolVersion?: string;
}

export interface ServerEntry {
  /** Stable unique identifier — the MCPConfig.mcpServers map key. */
  id: string;
  /** Display label shown in the card header. May or may not equal id. */
  name: string;
  config: MCPServerConfig;
  /**
   * Optional per-server runtime settings (headers, metadata, timeouts, OAuth
   * credentials). On disk these live as direct keys on the entry (post-#1358);
   * in memory they're grouped here in the pair-array / flat-OAuth shape the
   * form needs for controlled-component editing. Edited via ServerSettingsForm;
   * consumed by the transport / InspectorClient at connect time.
   */
  settings?: InspectorServerSettings;
  info?: Implementation;
  connection: ConnectionState;
}

export interface StderrLogEntry {
  timestamp: Date;
  message: string;
}

/** Who sent a tracked message: the inspector ("client") or the "server". */
export type MessageOrigin = "client" | "server";

/**
 * How a pending sampling/elicitation request reached the Inspector, so the
 * pending-request UI can show era-accurate semantics:
 * - `"server-request"` — a legacy (≤2025-11-25) server→client JSON-RPC request
 *   (`sampling/createMessage` / `elicitation/create`) delivered to our handler.
 * - `"input-required"` — a modern (2026-07-28) MRTR round: the request was
 *   embedded in a tool-call/prompt/resource `input_required` result, and the
 *   user's answer is echoed back to the server as a retry (SEP-2322).
 * - `"task-input-required"` — a modern task (SEP-2663) that reached
 *   `input_required`: the request came from the task's `tasks/get` `inputRequests`
 *   map, and the user's answer is submitted via a `tasks/update` request (NOT a
 *   retry of the original call, unlike MRTR).
 */
export type PendingRequestOrigin =
  | "server-request"
  | "input-required"
  | "task-input-required";

export interface MessageEntry {
  id: string;
  timestamp: Date;
  direction: "request" | "response" | "notification";
  /**
   * Who sent the message — drives the History direction badge (client → server
   * vs client ← server). Set at tracking time: outgoing (transport `send`) is
   * "client", incoming (`onmessage`) is "server". Optional for back-compat with
   * older logs and test fixtures that predate it.
   */
  origin?: MessageOrigin;
  message:
    | JSONRPCRequest
    | JSONRPCNotification
    | JSONRPCResultResponse
    | JSONRPCErrorResponse;
  response?: JSONRPCResultResponse | JSONRPCErrorResponse;
  duration?: number; // Time between request and response in ms
  /**
   * Why the CLIENT rejected an otherwise well-formed response — e.g. the SDK's
   * era codec refusing a 2026-07-28 `tools/list` result that omits
   * `ttlMs`/`cacheScope`. Distinct from a JSON-RPC `error` response: the server
   * answered successfully and the wire frame is valid, so without this the
   * entry renders as a clean success even though the call failed (#1953).
   * Also set on a request whose send failed — refused at the HTTP layer (a
   * bare `403`) or never delivered — since no response will ever be folded
   * into it and it would otherwise render as "Pending" for good (#2721).
   */
  clientError?: string;
}

/** Method name for any MessageEntry traffic, plus synthetic "response" for result/error entries. */
export type MessageMethod =
  | ClientRequest["method"]
  | ClientNotification["method"]
  | ServerRequest["method"]
  | ServerNotification["method"]
  | "response";

/**
 * What a recorded fetch was for: OAuth work, MCP transport traffic, or
 * `discovery` — Server Card and AI Catalog requests (#3368).
 */
export type FetchRequestCategory = "auth" | "transport" | "discovery";

export interface FetchRequestEntry {
  id: string;
  timestamp: Date;
  method: string;
  url: string;
  requestHeaders: Record<string, string>;
  requestBody?: string;
  responseStatus?: number;
  responseStatusText?: string;
  responseHeaders?: Record<string, string>;
  responseBody?: string;
  duration?: number; // Time between request and response in ms
  error?: string;
  /**
   * Lifecycle of a long-lived stream response (the standalone `GET` on
   * Streamable HTTP, the legacy SSE event stream), whose body is never
   * captured. Filled in asynchronously via `fetchRequestStreamUpdate` as
   * events arrive and when the stream ends; absent on every bounded response
   * (#2318).
   */
  stream?: FetchStreamState;
  /** Distinguishes OAuth/auth fetches from MCP transport fetches */
  category: FetchRequestCategory;
}

/**
 * What the fetch tracker knows about a long-lived stream it declined to
 * buffer: how many SSE events have been delivered on it so far, and when it
 * ended. `closedAt` is absent while the stream is still open. The Network
 * tab renders it in place of the body, and `InspectorClient` folds the most
 * recent transport stream into its connection diagnostics (#2318).
 */
export interface FetchStreamState {
  /** SSE events delivered so far — dispatched events, not keepalive comments. */
  eventCount: number;
  /** When the stream ended (server close, network error, or abort), once it has. */
  closedAt?: Date;
}

/** Entry shape from createFetchTracker before category is added by the caller */
export type FetchRequestEntryBase = Omit<FetchRequestEntry, "category">;

export interface ServerState {
  status: ConnectionStatus;
  error: string | null;
  capabilities?: ServerCapabilities;
  serverInfo?: Implementation;
  instructions?: string;
  resources: Resource[];
  prompts: Prompt[];
  tools: Tool[];
  stderrLogs: StderrLogEntry[];
}

/**
 * A `_meta` payload: a JSON object whose values may be any JSON, not just
 * strings (#1910).
 *
 * {@link StrictJsonValue}, not `JsonValue`: the latter admits `undefined`,
 * which `JSON.stringify` drops from an object and turns into `null` inside an
 * array — so a value the type accepted would not be the value that reaches the
 * server, contradicting the one promise this payload makes.
 *
 * The MCP spec places no restriction on `_meta` value types and the SDK models
 * the field as a passthrough object, so the Inspector must be able to send —
 * and to record — nested objects, arrays, numbers, booleans and `null`. Used
 * for both the per-server default payload (`InspectorServerSettings.metadata`,
 * `InspectorClientOptions.defaultMetadata`) and the per-call metadata every
 * request verb accepts.
 */
export type RequestMetadata = Record<string, StrictJsonValue>;

/**
 * Represents a complete resource read invocation, including request parameters,
 * response, and metadata.
 */
export interface ResourceReadInvocation {
  result: ReadResourceResult;
  timestamp: Date;
  uri: string;
  metadata?: RequestMetadata;
}

/**
 * Represents a complete resource template read invocation, including request parameters,
 * response, and metadata.
 */
export interface ResourceTemplateReadInvocation {
  uriTemplate: string;
  expandedUri: string;
  result: ReadResourceResult;
  timestamp: Date;
  params: Record<string, string>;
  metadata?: RequestMetadata;
}

/**
 * Represents a complete prompt get invocation, including request parameters,
 * response, and metadata.
 */
export interface PromptGetInvocation {
  result: GetPromptResult;
  timestamp: Date;
  name: string;
  params?: Record<string, string>;
  metadata?: RequestMetadata;
}

/**
 * Represents a complete tool call invocation, including request parameters,
 * response, and metadata.
 */
export interface ToolCallInvocation {
  toolName: string;
  params: Record<string, JsonValue>;
  result: CallToolResult | null;
  timestamp: Date;
  success: boolean;
  error?: string;
  metadata?: RequestMetadata;
  /**
   * Set only on the `skipOutputValidation` path: present when the (delivered)
   * result's structuredContent does NOT match the tool's declared outputSchema.
   * The call still succeeds and the result is returned — this is a non-fatal
   * advisory so callers can warn that strict MCP clients would reject the
   * payload (and the app may not render in them).
   */
  outputValidationError?: string;
}

// v2-only wrapper types (no v1.5 equivalent)

/**
 * Resource subscription wrapper used by the Resources screen to track
 * subscribed resources and the time of the last update notification.
 */
export interface InspectorResourceSubscription {
  resource: Resource;
  lastUpdated?: Date;
}

/**
 * Lifecycle status of the single modern-era `subscriptions/listen` stream that
 * backs every resource subscription on a 2026-07-28 server (#1630).
 *
 * - `"connecting"` — a `listen()` request is in flight and hasn't been
 *   acknowledged yet (the optimistic state shown the moment the user subscribes,
 *   so the UI responds to the click without waiting for the ack round-trip).
 * - `"acknowledged"` — the `listen()` request resolved and the server sent
 *   `notifications/subscriptions/acknowledged`; the stream is open and carrying
 *   updates.
 * - `"reconnecting"` — the stream dropped unexpectedly (`closed` resolved
 *   `"remote"`) and a re-listen is in flight (reconnect-by-re-listen; there is
 *   no resumability, so the re-listen re-establishes the full filter).
 * - `"ended"` — the server tore the stream down deliberately (`closed` resolved
 *   `"graceful"`, e.g. on shutdown) or reconnection was abandoned; no automatic
 *   re-listen.
 * - `"never-acknowledged"` — the server answered the `listen()` request itself
 *   with a JSON-RPC `result` (the spec's graceful-closure marker) without ever
 *   sending `notifications/subscriptions/acknowledged`, so the stream was closed
 *   in the same breath it was opened (#2097). Distinct from `"ended"` because
 *   the condition is deterministic rather than a shutdown of an established
 *   stream: the Inspector does not retry it, and the UI says why.
 * - `"refused"` — the server refused the `listen()` request at the HTTP layer
 *   with a status a retry cannot change (a bare 403, or a 400/404/405), so the
 *   stream never opened (#2722). Like `"never-acknowledged"` it is deterministic,
 *   is not retried, and has a status of its own so the UI can say why; the HTTP
 *   answer is on `ResourceSubscriptionStreamState.refusal`.
 */
export type ResourceSubscriptionStreamStatus =
  | "connecting"
  | "acknowledged"
  | "reconnecting"
  | "ended"
  | "never-acknowledged"
  | "refused";

/** The HTTP answer a refused `subscriptions/listen` carried (#2722). */
export interface SubscriptionListenRefusal {
  status: number;
  statusText?: string;
}

/**
 * State of the modern-era resource-subscription listen stream (#1630).
 *
 * On the legacy era each `resources/subscribe` is an independent request with no
 * persistent stream, so `active` is `false` and the UI surfaces no stream chrome.
 * On the modern era all subscriptions are a filter over one long-lived
 * `subscriptions/listen` stream; `active` is `true` whenever that stream is being
 * managed *for resource subscriptions* (i.e. at least one URI is subscribed), and
 * `honoredUris` is the subset of requested URIs the server acknowledged in its
 * `honoredFilter` (may be a strict subset — a server is allowed to decline some).
 *
 * `active: false` does not imply no stream: the same stream also carries the
 * list-change opt-ins, so it can be open with no subscribed URI at all (#1920).
 * This state describes the Subscriptions section, which has nothing to show for
 * such a stream.
 *
 * The one exception is `"refused"` (#2722), which is reported whatever `active`
 * says: a subscribe the server refused is rolled back, so the subscribed set is
 * empty and `active` false by the time the state is announced — and gating the
 * refusal on `active` is what hid it before.
 */
export interface ResourceSubscriptionStreamState {
  active: boolean;
  status: ResourceSubscriptionStreamStatus;
  honoredUris: string[];
  /** The HTTP refusal, present exactly when `status` is `"refused"`. */
  refusal?: SubscriptionListenRefusal;
}

/** The stream state reported on the legacy era (or before any subscription). */
export const INACTIVE_SUBSCRIPTION_STREAM_STATE: ResourceSubscriptionStreamState =
  {
    active: false,
    status: "ended",
    honoredUris: [],
  };

/**
 * Wraps a URL-based elicit request from the server. v1.5 only supports
 * form elicitation; v2 introduces URL elicitation as a discriminated variant
 * of the elicitation panel. The wrapper carries the request payload
 * plus the URL the user must visit to satisfy it.
 *
 * @public Staged: specification/v2_ux_interfaces.md names this as a target
 * prop type for work not yet landed, so no module imports it yet.
 */
export interface InspectorUrlElicitRequest {
  id: string;
  timestamp: Date;
  /** Free-form prompt shown alongside the URL (server-supplied). */
  message: string;
  /** Authorization or interaction URL the user must visit. */
  url: string;
  /** Optional task association for grouping in the tasks view. */
  taskId?: string;
}

/**
 * Generic envelope for pending server-originated requests surfaced to
 * dumb components. Used by the pending-request panel to list anything
 * the user must act on before the protocol can proceed (sampling, elicitation,
 * URL elicitation, roots list, etc.).
 *
 * @public Staged: specification/v2_ux_interfaces.md names this as a target
 * prop type for work not yet landed, so no module imports it yet.
 */
export interface InspectorPendingRequest {
  id: string;
  timestamp: Date;
  kind: "sampling" | "elicitation" | "urlElicitation" | "rootsList";
  /** Display label rendered on the queue row. */
  label: string;
  /** Optional task association so panels can group/route. */
  taskId?: string;
}

/**
 * Single entry rendered in the history view. v2 extracts this from the
 * message log so the HistoryScreen can filter/group entries without needing
 * to re-derive direction or method from raw JSON-RPC frames.
 *
 * @public Staged: specification/v2_ux_interfaces.md names this as a target
 * prop type for work not yet landed, so no module imports it yet.
 */
export interface InspectorRequestHistoryItem {
  id: string;
  timestamp: Date;
  direction: "request" | "response" | "notification";
  method: string;
  durationMs?: number;
  /** Surfaces the original log entry for detail panes. */
  messageId: MessageEntry["id"];
}

/**
 * OAuth credentials surfaced by the settings form. The form callback
 * passes this whole object so callers don't have to thread per-field
 * dispatches through stringly-typed key arguments.
 */
export interface OAuthSettings {
  clientId: string;
  clientSecret: string;
  /**
   * EMA leg 3 `private_key_jwt` key (#2989). Optional so callers building an
   * `OAuthSettings` for the other fields need not supply it.
   */
  clientPrivateKey?: string;
  /**
   * EMA: the resource authorization server's expected `issuer`. Optional for
   * the same reason as `clientPrivateKey`.
   */
  expectedIssuer?: string;
  scopes: string;
  /**
   * Custom authorization-request parameters as controlled key/value rows.
   * Optional so callers constructing an `OAuthSettings` for the other fields
   * don't have to supply an empty array; the form always passes the current
   * rows (blank ones included, so a half-typed row survives a re-render).
   * (#2018)
   */
  authorizationParams?: { key: string; value: string }[];
  /**
   * Endpoint overrides applied to the discovered authorization-server metadata
   * (#1906). Optional for the same reason as `authorizationParams` — callers
   * building an `OAuthSettings` for the other fields need not supply them.
   */
  authorizationUrl?: string;
  tokenUrl?: string;
  enterpriseManaged?: boolean;
  onInsufficientScope?: OnInsufficientScopePolicy;
  /**
   * Whether to declare the `refresh_token` grant (#2068). Optional for the same
   * reason as `authorizationParams`; `undefined` means the default, on.
   */
  requestRefreshToken?: boolean;
  /**
   * Whether a refresh-token request carries `scope` (#2805). Optional for the
   * same reason as `authorizationParams`; `undefined` means the default, off.
   */
  scopeOnRefresh?: boolean;
  /**
   * Whether the RFC 8414 §3.3 issuer check on authorization-server metadata is
   * skipped (#2983, security-weakening). Optional for the same reason as
   * `authorizationParams`; `undefined` means the default, off.
   */
  skipIssuerMetadataValidation?: boolean;
  /**
   * Whether tokens are sender-constrained with DPoP (#2981). Optional for the
   * same reason as `authorizationParams`; `undefined` means the default, off.
   */
  dpop?: boolean;
  /**
   * Whether clearing the stored OAuth state revokes the grant at the
   * authorization server (#2144). Optional for the same reason as
   * `authorizationParams`; `undefined` means the default, on.
   */
  revokeOnClear?: boolean;
}

/**
 * SEP-2350 step-up policy for a `403 insufficient_scope` challenge. `reauthorize`
 * (the SDK default) drives step-up authorization with the accumulated scope union;
 * `throw` surfaces the challenge to the host instead. Forwarded to the
 * StreamableHTTP transport's `onInsufficientScope` option.
 */
export type OnInsufficientScopePolicy = "reauthorize" | "throw";

/**
 * Default TTL (ms) for tasks created via "Run as task". Mirrors v1/v1.5's
 * `MCP_TASK_TTL` config default. Used when a server has no explicit `taskTtl`.
 */
export const DEFAULT_TASK_TTL_MS = 60000;

/**
 * Default connect-time timeout (ms) applied when a server has no explicit
 * `connectionTimeout` — on disk, in the form, or on the client. The SDK has no
 * connect-time timeout of its own; without this, the only thing bounding a
 * connect attempt was the SDK's per-request timeout on `initialize`, which
 * fires after 60 s with a message that describes a JSON-RPC request rather
 * than a connection (#2320). `0` remains the explicit opt-out ("no timeout"),
 * so a stored `connectionTimeout: 0` and the CLI's `--connect-timeout 0` keep
 * their documented meaning; only an *absent* value resolves to this.
 */
export const DEFAULT_CONNECTION_TIMEOUT_MS = 30000;

/**
 * The largest `connectionTimeout` (ms) a connect attempt can actually wait out
 * (#3071). `setTimeout` stores its delay as a signed 32-bit integer, so past
 * `2 ** 31 - 1` Node prints a `TimeoutOverflowWarning` and fires after
 * **1 ms** — a huge timeout becomes an immediate one, and the error then tells
 * the user to raise it further. The CLI and mcpdo flags reject anything above
 * this as a usage error; a value from a config file, a catalog or the web's
 * Server Settings is clamped to it by `InspectorClient.connect()` instead, since
 * those are not validated at read time. About 24.8 days, so in practice the
 * clamped bound means "no timeout".
 */
export const MAX_CONNECTION_TIMEOUT_MS = 2_147_483_647;

/**
 * Default maximum number of HTTP fetch requests retained in the Network log
 * (per server). When exceeded, the oldest entries rotate out. A larger value
 * keeps more history at the cost of memory; `0` means unlimited (not
 * recommended). Mirrors `FetchRequestLogState`'s built-in default so the form
 * and the log state agree on the omit-sentinel.
 */
export const DEFAULT_MAX_FETCH_REQUESTS = 1000;

/**
 * Per-server protocol era (SEP §7.8 backward-compat model), an orthogonal
 * dimension to the transport `type`. Drives the SDK Client's
 * `versionNegotiation`:
 *
 * - `"legacy"` — the plain 2025-11-25 `initialize` handshake, byte-identical to
 *   a client without negotiation. **This is the default** per the SDK's
 *   guidance that a debugging tool must not auto-probe (a probe stalls on
 *   silent stdio legacy servers and pollutes recorded transcripts).
 * - `"auto"` — probe `server/discover` at connect and fall back to `initialize`
 *   on any non-modern outcome.
 * - `"modern"` — pin the modern era at exactly `MODERN_PROTOCOL_VERSION`; no
 *   fallback (a non-modern server fails loudly).
 */
export type ServerProtocolEra = "legacy" | "auto" | "modern";

/** The default per-server protocol era when none is configured. */
export const DEFAULT_PROTOCOL_ERA: ServerProtocolEra = "legacy";

/**
 * Elicitation capability mode a client advertises to a server for one
 * connection — see {@link InspectorServerSettings.elicitCapability}.
 */
export type ElicitCapabilityMode = "off" | "url" | "form" | "both";

/** The default elicitation capability mode when none is configured. */
export const DEFAULT_ELICIT_CAPABILITY: ElicitCapabilityMode = "both";

/**
 * Per-server modern (2026-07-28) per-request log level (#1629). `logging/setLevel`
 * is gone on the modern era; instead the client opts into logs by stamping
 * `_meta["io.modelcontextprotocol/logLevel"]` on each request. This setting is
 * the level stamped by default on a modern connection — one of the eight logging
 * levels, or `"off"` to not opt in (no server logs). Legacy connections ignore
 * it (they use the session-scoped `logging/setLevel` instead).
 */
export type ModernLogLevel = LoggingLevel | "off";

/**
 * The default modern per-request log level when none is configured. Defaults to
 * opted-in at the most verbose level so a modern connection surfaces server logs
 * out of the box (the Inspector is a debugging tool); set `"off"` per server to
 * opt back out.
 */
export const DEFAULT_MODERN_LOG_LEVEL: ModernLogLevel = "debug";

/**
 * The live modern per-request log level a server's settings imply: the
 * configured value, or {@link DEFAULT_MODERN_LOG_LEVEL} when unset, with
 * `"off"` meaning not opted in.
 *
 * One derivation, because the client stamps `_meta` from it while the web Logs
 * control displays it — computing it separately on each side is how the two
 * come to disagree, which is a bad failure for a tool whose job is showing what
 * it sent (#1629, #1797). The web maps `undefined` to `null` at its own
 * boundary; that is display, not a second derivation.
 */
export function resolveModernLogLevel(
  settings?: Pick<InspectorServerSettings, "modernLogLevel">,
): LoggingLevel | undefined {
  const level = settings?.modernLogLevel ?? DEFAULT_MODERN_LOG_LEVEL;
  return level === "off" ? undefined : level;
}

/** All modern-log-level values, for form options and the runtime guard. */
export const MODERN_LOG_LEVELS: ModernLogLevel[] = [
  "off",
  "debug",
  "info",
  "notice",
  "warning",
  "error",
  "critical",
  "alert",
  "emergency",
];

/** Runtime guard for the {@link ModernLogLevel} literal (hand-edited files). */
export function isModernLogLevel(value: unknown): value is ModernLogLevel {
  return (
    typeof value === "string" && (MODERN_LOG_LEVELS as string[]).includes(value)
  );
}

/**
 * The modern protocol revision `"modern"` era pins to. The successor to
 * 2025-11-25; the first revision with the per-request-metadata / sessionless
 * model (SEP §7.1).
 */
export const MODERN_PROTOCOL_VERSION = "2026-07-28";

/**
 * Map a per-server {@link ServerProtocolEra} onto the SDK Client's
 * `versionNegotiation` option. `"modern"` pins {@link MODERN_PROTOCOL_VERSION};
 * `"legacy"`/`"auto"` pass their mode straight through.
 */
export function eraToVersionNegotiation(
  era: ServerProtocolEra,
): VersionNegotiationOptions {
  switch (era) {
    case "auto":
      return { mode: "auto" };
    case "modern":
      return { mode: { pin: MODERN_PROTOCOL_VERSION } };
    case "legacy":
      return { mode: "legacy" };
  }
}

/**
 * Runtime settings for a configured server. A subset of
 * InspectorClientOptions (v1.5) relevant to the settings form:
 * headers, metadata, timeouts, and OAuth credentials.
 */
export interface InspectorServerSettings {
  headers: { key: string; value: string }[];
  /**
   * Default `_meta` payload for this server, edited as a JSON object rather
   * than key/value rows so a value can be any JSON (#1910). Always present;
   * `{}` means "send no default metadata".
   */
  metadata: RequestMetadata;
  /**
   * Environment variables for stdio servers, edited as controlled key/value
   * rows (mirrors `headers`). Only meaningful for stdio transports; non-stdio
   * servers keep this an empty list. These do NOT live on disk as a settings
   * field — they round-trip through the SDK config's `env` (the standard
   * mcp.json location). The settings layer mirrors them for the form, and the
   * `/api/servers` PUT route writes an edited list back onto `config.env` when
   * the caller patches settings only. Empty-key rows are dropped on persist.
   */
  env: { key: string; value: string }[];
  /**
   * Working directory for stdio servers (`config.cwd`). Like `env`, this is a
   * mirror of the SDK config field rather than a persisted settings field;
   * empty/unset means "inherit". Only meaningful for stdio transports.
   */
  cwd?: string;
  /**
   * Connect-time timeout (ms). Defaults to `DEFAULT_CONNECTION_TIMEOUT_MS`
   * (30000) when the server has no explicit value; `0` means no timeout.
   */
  connectionTimeout: number;
  requestTimeout: number;
  /** TTL (ms) for tasks created via "Run as task". Defaults to 60000. */
  taskTtl: number;
  oauthClientId?: string;
  oauthClientSecret?: string;
  /**
   * EMA leg 3 `private_key_jwt` key (PKCS#8 PEM or private JWK), persisted as
   * `oauth.clientPrivateKey` and held in the keychain like the client secret.
   * Used only when `enterpriseManaged` is on; wins over the secret. (#2989)
   */
  oauthClientPrivateKey?: string;
  /**
   * EMA: the `issuer` the resource authorization server must have, persisted
   * as `oauth.expectedIssuer`. When set, an MCP server that points at any
   * other authorization server is refused before the resource-AS
   * credentials, the ID Token or an ID-JAG are sent. Used only when
   * `enterpriseManaged` is on.
   */
  oauthExpectedIssuer?: string;
  oauthScopes?: string;
  /**
   * Custom authorization-request parameters, edited as controlled key/value
   * rows (mirrors `headers` / `metadata`). Persisted as the
   * `oauth.authorizationParams` record on disk; blank-key rows are dropped on
   * the way there. Applied to the authorization request only. (#2018)
   */
  oauthAuthorizationParams?: { key: string; value: string }[];
  /**
   * Overrides the authorization endpoint discovery resolved, so a server can be
   * pointed at a development or staging authorization server without changing
   * what it advertises. Empty/absent means "use what discovery returned".
   * Persisted as `oauth.authorizationUrl`. (#1906)
   */
  oauthAuthorizationUrl?: string;
  /**
   * Overrides the token endpoint discovery resolved. Independent of
   * {@link oauthAuthorizationUrl}; persisted as `oauth.tokenUrl`. (#1906)
   */
  oauthTokenUrl?: string;
  /**
   * SEP-2350 step-up policy for a `403 insufficient_scope` challenge on this
   * server's HTTP transport. Defaults to `reauthorize` when unset.
   */
  oauthOnInsufficientScope?: OnInsufficientScopePolicy;
  /**
   * Whether the Inspector declares the `refresh_token` grant in its OAuth
   * client metadata for this server. `undefined` (the default) means on;
   * persisted as `oauth.requestRefreshToken` only when explicitly off. Turning
   * it off drops the SDK's *automatic* `offline_access` scope and so the
   * `prompt=consent` it forces — the Entra admin-consent failure in #2068.
   *
   * Only the automatic one: `startAuthorization` adds `prompt=consent` for any
   * `offline_access` in the effective scope without consulting `grant_types`,
   * so a scope the user configured (or one the resource advertises when the
   * scope field is blank) still forces the prompt.
   *
   * Read at connect time like the rest of the OAuth block, so a live client
   * keeps the metadata it was built with. It changes what the Inspector
   * declares, not state the authorization server already holds: an existing
   * registration still lists the grant, and a refresh token issued earlier
   * stays usable (the SDK's refresh path never consults `grant_types`) until
   * the stored OAuth state is cleared.
   */
  oauthRequestRefreshToken?: boolean;
  /**
   * Whether the Inspector sends `scope` on a refresh-token request for this
   * server (#2805). `undefined` (the default) means off, which leaves the
   * SDK's refresh request unchanged: no `scope`, asking for the scope already
   * granted. Persisted as `oauth.scopeOnRefresh` only when on.
   *
   * For an authorization server that rejects a refresh without `scope` —
   * Microsoft Entra ID's `AADSTS90009`, when the client and the resource are
   * the same app registration. Off by default because a `scope` on refresh can
   * narrow or alter the grant elsewhere. The value sent is the granted scope;
   * see `BaseOAuthClientProvider.scopeForRefresh`. Read at connect time like
   * the rest of the OAuth block.
   */
  oauthScopeOnRefresh?: boolean;
  /**
   * Whether the Inspector skips the RFC 8414 §3.3 check that the `issuer` in
   * the authorization server's metadata document matches the URL the document
   * was fetched for (#2983). `undefined` (the default) means off — the check
   * runs. Persisted as `oauth.skipIssuerMetadataValidation` only when on.
   *
   * **Security-weakening.** The check is what stops a metadata document served
   * for one authorization server from naming another, so this is for an
   * authorization server known to publish a non-matching `issuer` and nothing
   * else: Microsoft Entra ID's multi-tenant endpoints (`/organizations/v2.0`,
   * `/common/v2.0`) answer with the literal template
   * `https://login.microsoftonline.com/{tenantid}/v2.0`. Per server, never
   * global, and never turned on automatically. It reaches metadata discovery
   * only — the RFC 9207 `iss` check on the authorization response and the
   * SEP-2352 callback binding are unaffected. Read at connect time like the
   * rest of the OAuth block.
   */
  oauthSkipIssuerMetadataValidation?: boolean;
  /**
   * Whether the Inspector sender-constrains this server's tokens with DPoP
   * (RFC 9449 / SEP-1932, #2981). `undefined` (the default) means off.
   * Persisted as `oauth.dpop` only when on.
   *
   * On, the token request carries a DPoP proof signed with a per-server key,
   * and a token the authorization server issues as `token_type: DPoP` is
   * presented with the `DPoP` scheme plus a fresh proof on every request. A
   * server that answers with a plain Bearer token is unaffected. The key is
   * stored with the tokens and cleared with them; see `specification/dpop.md`.
   * Read at connect time like the rest of the OAuth block.
   */
  oauthDpop?: boolean;
  /**
   * Whether clearing this server's stored OAuth state also revokes the grant
   * at the authorization server, per RFC 7009 (#2144). `undefined` (the
   * default) means on; persisted as `oauth.revokeOnClear` only when explicitly
   * off.
   *
   * The request is built from the stored state *before* the clear and sent
   * *after* it, so the local delete never waits on the network — see
   * `core/auth/revocation.ts`.
   *
   * On is the right default because the alternative is silent: the Inspector
   * deletes its local copy and the access token — and the refresh token, which
   * is long-lived by design — stay valid at the authorization server until they
   * expire on their own, leaving it holding grants for sessions that ended
   * hours ago.
   *
   * Turning it off is a testing affordance rather than only an escape hatch: a
   * client that walks away still holding live tokens is a case a server author
   * may want to reproduce on purpose. It is read at clear time, not at connect
   * time, so toggling it takes effect on the next clear without reconnecting.
   */
  oauthRevokeOnClear?: boolean;
  /**
   * When true, connect via the configured enterprise IdP (EMA) instead of
   * interactive OAuth to the MCP authorization server. Per-server OAuth
   * fields below are resource AS credentials. (#1509)
   */
  enterpriseManaged?: boolean;
  /**
   * When true, lists auto-refresh on `list_changed` notifications; when
   * false (default), the notification only lights the list-changed indicator
   * and the user pulls the new list via Refresh. (#1402)
   */
  autoRefreshOnListChanged?: boolean;
  /**
   * When true, the tools/resources/prompts lists fetch one page at a time (a
   * manual "Load next page" control) instead of auto-aggregating all pages.
   * Default false. Server-wide; the per-list sidebar toggle edits this. (#1721)
   */
  paginatedLists?: boolean;
  /**
   * When true, a Streamable HTTP connection on the **legacy** (initialize
   * handshake) era does not open the standalone `GET` notification stream,
   * which the client MAY open but is never required to (#2317). Two uses: a
   * one-click diagnostic for a server that cannot serve a second concurrent
   * request — which the long-lived stream otherwise occupies, hanging every
   * request after `initialize` (#2187) — and an escape hatch that makes such a
   * server inspectable. The cost is that server→client messages not carried on
   * a request's own response stream (list_changed, resource updates,
   * standalone logs) do not arrive.
   *
   * Two things it does not change. A `Last-Event-ID` `GET` resuming a dropped
   * POST response stream is part of request/response traffic and still goes
   * out. And a modern-era connection never opens the standalone stream (its
   * notifications arrive over POST `subscriptions/listen`), so the setting has
   * no effect there. Read at connect time; no effect on stdio or legacy SSE
   * transports. Default false.
   */
  suppressNotificationStream?: boolean;
  /**
   * When true, a Streamable HTTP or legacy SSE connection keeps an in-memory
   * cookie jar for the server's origin: `Set-Cookie` from its responses is
   * stored and replayed as `Cookie` on later requests to the same origin
   * (#2936). For servers deployed as several replicas behind a load balancer
   * that routes by cookie affinity — without it, every request after
   * `initialize` may land on a replica that does not hold the MCP session and
   * fail with `404 Session not found`. The jar lives for one connection (a
   * reconnect starts empty), is never persisted, and never touches requests to
   * another origin. Read at connect time; no effect on stdio. Default false.
   */
  cookieJar?: boolean;
  /**
   * Where this server's Server Card came from, when it was imported from one
   * (#3367): `{ kind: "url", cardUrl }`, or `{ kind: "inline", catalogUrl,
   * identifier }` for a card embedded in an AI Catalog. The connected server's
   * card view (#3368) re-reads the card from here, and falls back to
   * `<connected-url>/server-card` when it is absent. A pointer only: the card
   * itself is never persisted. See `core/extension/server-card/source.ts`.
   */
  serverCard?: ServerCardSource;
  /**
   * Maximum number of HTTP fetch requests retained in the Network log for this
   * server. When exceeded, the oldest entries rotate out (and any deferred
   * response body that arrives after its entry rotated out is dropped — see
   * `FetchRequestLogState`). Concrete value so the form always has something to
   * render; defaults to `DEFAULT_MAX_FETCH_REQUESTS`. `0` means unlimited.
   */
  maxFetchRequests: number;
  /**
   * The most of one HTTP response the Inspector accepts from this server, in MB
   * (1024 * 1024 bytes), counted after decompression: a whole number from 1 to
   * `MAX_RESPONSE_SIZE_MB_CEILING`, with no unlimited value. It bounds a JSON
   * reply and, over SSE, each single event, so the same result is accepted or
   * refused either way. Optional: absent means `DEFAULT_MAX_RESPONSE_SIZE_MB`,
   * resolved by `resolveMaxResponseBytes` (`core/mcp/responseSize.ts`). Read at
   * connect time; no effect on stdio.
   */
  maxResponseSizeMb?: number;
  /**
   * Catalog budget for skills verification (#2294): the most skills, and the
   * most bytes, one run reads. Optional rather than concrete like
   * `maxFetchRequests` — absent means `SKILL_MAX_CATALOG_SKILLS` /
   * `SKILL_MAX_CATALOG_BYTES`, resolved by `resolveSkillCatalogBudget`, and
   * the form renders those defaults itself. Read by `verifySkills` through
   * `getServerSettings()`, so the CLI's `--verify` and the TUI's Skills pane
   * both honor it.
   */
  skillCatalogMaxSkills?: number;
  skillCatalogMaxBytes?: number;
  /**
   * Roots advertised to the server via the `roots` client capability. Each
   * root carries a required `uri` and an optional `name` (SDK `Root`). The
   * form edits these as controlled rows; empty-uri rows are dropped on
   * persist (see `inspectorSettingsToStoredFields`).
   */
  roots: Root[];
  /**
   * Protocol era to negotiate with this server (orthogonal to the transport
   * `type`). Drives the SDK Client's `versionNegotiation`. Optional so a bare
   * settings node reads back without one; absence means {@link
   * DEFAULT_PROTOCOL_ERA} (`"legacy"`). Persisted on disk as `protocolEra` and
   * omitted when it equals the default, keeping the file diff minimal.
   */
  protocolEra?: ServerProtocolEra;
  /**
   * Elicitation capability this client advertises to the server for this
   * connection: `"off"` (no `capabilities.elicitation` at all — the server
   * sees a client that can't do elicitation and can fall back to whatever
   * it does when the capability is absent, e.g. proceeding with defaults or
   * failing its own way, rather than getting a guaranteed decline/cancel),
   * `"url"` (URL-mode only), `"form"` (form-mode only), or `"both"`. Optional
   * so a bare settings node reads back without one; absence means {@link
   * DEFAULT_ELICIT_CAPABILITY} (`"both"`). Persisted on disk as
   * `elicitCapability` and omitted when it equals the default. Currently
   * consumed by mcpdo only (#1783) — a connect-time, sticky-per-connection
   * choice rather than a per-call one, since a daemon-managed session can be
   * reused by several later callers (interactive and scripted) over its
   * lifetime.
   */
  elicitCapability?: ElicitCapabilityMode;
  /**
   * Modern-era per-request log level stamped by default on this server's
   * connections (#1629). One of the eight logging levels, or `"off"` to not opt
   * in. Absence means {@link DEFAULT_MODERN_LOG_LEVEL} (`"debug"`). Only affects
   * modern (2026-07-28) connections; legacy uses `logging/setLevel`. Persisted
   * on disk as `modernLogLevel` and omitted when it equals the default.
   */
  modernLogLevel?: ModernLogLevel;
  /**
   * Per-extension overrides for which extensions the Inspector advertises to
   * this server in `capabilities.extensions`, keyed by extension id. A present
   * key wins over the registry default in `ADVERTISABLE_EXTENSIONS`; an absent
   * key falls back to it. Toggling an entry is a debugging knob — a server may
   * change tool registration on a client-declared extension. Persisted on disk
   * as `advertisedExtensions` and omitted when empty. (#1739)
   */
  advertisedExtensions?: Record<string, boolean>;
}

/**
 * Draft state for importing a server from registry JSON. Owned by the
 * ImportServerJsonPanel wiring layer. `parsed` is typed `unknown` until the
 * registry schema type is added in a follow-up.
 */
export interface InspectorServerJsonDraft {
  rawText: string;
  parsed?: unknown;
  selectedPackageIndex?: number;
  envOverrides: Record<string, string>;
  nameOverride?: string;
}

// ---------------------------------------------------------------------------
// v1.5 InspectorClient runtime types (#1302)
// These are required by the ported InspectorClient class and its supporting
// modules (oauthManager, transports). v2 had pruned them when it kept only
// the static InspectorClientProtocol interface; restoring them verbatim from
// v1.5 keeps the ported client compilable.
// ---------------------------------------------------------------------------

export interface CreateTransportOptions {
  /**
   * Optional fetch function. When provided, used as the base for transport HTTP requests
   * (SSE, streamable-http). Enables proxy fetch in browser (CORS bypass).
   */
  fetchFn?: typeof fetch;

  /**
   * Optional callback to handle stderr logs from stdio transports
   */
  onStderr?: (entry: StderrLogEntry) => void;

  /**
   * Whether to pipe stderr for stdio transports (default: true for TUI, false for CLI)
   */
  pipeStderr?: boolean;

  /**
   * Optional callback to track HTTP fetch requests (for SSE and streamable-http transports).
   * Receives entries without category; caller adds category when storing.
   */
  onFetchRequest?: (entry: FetchRequestEntryBase) => void;

  /**
   * Optional callback fired asynchronously when a previously tracked
   * fetch's response body has been read. Lets the consumer update the
   * already-dispatched entry without blocking the transport on body
   * reading (critical for SSE responses that include progress events).
   */
  onFetchResponseBody?: (id: string, responseBody: string) => void;

  /**
   * Optional callback fired asynchronously as a previously tracked long-lived
   * stream (GET + `text/event-stream`) delivers events and when it ends. The
   * tracker never buffers such a body, so this is the only view the consumer
   * gets of the stream's lifetime (#2318).
   */
  onFetchStreamUpdate?: (id: string, stream: FetchStreamState) => void;

  /**
   * Optional OAuth client provider for Bearer authentication (SSE, streamable-http).
   * When set, the SDK injects tokens and handles 401 via the provider.
   */
  authProvider?: OAuthClientProvider;

  /**
   * Optional per-server runtime settings. Currently used to source custom
   * HTTP headers (settings.headers) for SSE / streamable-http transports.
   * Stdio ignores this — headers are not applicable.
   */
  settings?: InspectorServerSettings;

  /**
   * When true, wrap HTTP transport fetch with auth-challenge detection so 401/403
   * become {@link AuthChallengeError} before the SDK calls `auth()` on a frozen provider.
   */
  interceptAuthChallenges?: boolean;

  /**
   * Called for every HTTP 401/403 the transport sees, without altering control
   * flow. Unlike {@link interceptAuthChallenges} this never throws, so it also
   * covers the legacy first-time-authorization path where interception is
   * deliberately off and the SDK's headerless `UnauthorizedError` would
   * otherwise lose the challenge's `resource_metadata` (#2071).
   */
  onAuthChallengeObserved?: (challenge: AuthChallenge) => void;
}

export interface CreateTransportResult {
  transport: Transport;
}

/**
 * A tool a conforming Streamable HTTP client MUST exclude from `tools/list`
 * because its `x-mcp-header` annotations violate SEP-2243 (the whole tool
 * definition is invalidated). The SDK's `listTools()` drops these silently; the
 * Inspector surfaces them — with the constraint they broke — so a user can see
 * *why* a tool vanished (#1632). Only modern non-stdio connections exclude.
 */
export interface ExcludedTool {
  tool: Tool;
  /** The first violated constraint, from the `x-mcp-header` scan. */
  reason: string;
}

/**
 * Factory that creates a client transport for an MCP server configuration.
 * Required by InspectorClient; caller provides the implementation for their
 * environment (e.g. createTransport for Node, RemoteClientTransport factory for browser).
 */
export type CreateTransport = (
  config: MCPServerConfig,
  options: CreateTransportOptions,
) => CreateTransportResult;

/**
 * The SDK `Client` handed to the MCP Apps host bridge (`AppBridge` in
 * `@modelcontextprotocol/ext-apps`), obtained through
 * `InspectorClient.getAppRendererClient()`, which returns it only while the
 * connection status is `connected` and `null` otherwise. It is the real client,
 * not a wrapper: since ext-apps 2.0.0 peers on SDK v2 the bridge registers on
 * it directly, and the v1-peer translation proxy this alias used to denote is
 * gone (#1745). Use this type when passing the client to the Apps tab.
 */
export type AppRendererClient = Client;

/**
 * Consolidated environment interface that defines all environment-specific seams.
 * Each environment (Node, browser, tests) provides a complete implementation bundle.
 */
export interface InspectorClientEnvironment {
  /**
   * Factory that creates a client transport for the given server config.
   * Required. Environment provides the implementation:
   * - Node: createTransportNode
   * - Browser: createRemoteTransport
   */
  transport: CreateTransport;

  /**
   * Optional fetch function for HTTP requests (OAuth discovery/token exchange and
   * MCP transport). When provided, used for both auth and transport to bypass CORS.
   * - Node: `createProxyFetch()` (core/mcp/node/proxyFetch.ts) — a proxy-aware
   *   fetch when `HTTPS_PROXY`/`HTTP_PROXY` is set, and `undefined` otherwise,
   *   which leaves the built-in global fetch in place. This is the BOTTOM of the
   *   fetch stack: `InspectorClient` wraps whatever it finds here, so proxying
   *   composes with request tracking and the OAuth endpoint overrides instead of
   *   being discarded by them (#2067).
   * - Browser: createRemoteFetch
   */
  fetch?: typeof fetch;

  /**
   * Optional base fetch for OAuth work only — discovery, protected-resource
   * metadata, DCR/CIMD, token and revocation — never the MCP endpoint (#2749).
   * When set, `InspectorClient` builds its auth chain on it and routes the
   * transport chain's non-MCP requests (the SDK's own discovery on a 401 or a
   * refresh) to it as well; absent, OAuth shares `fetch`.
   * - Node: `createGuardedFetch()` (core/mcp/node/fetchGuard.ts) — refuses
   *   link-local and cloud-metadata destinations, proxy-aware like
   *   `createProxyFetch()`.
   * - Browser: unset; the browser's OAuth already goes through the guarded
   *   `/api/fetch` route via `createRemoteFetch`.
   */
  oauthFetch?: typeof fetch;

  /**
   * Optional logger for InspectorClient events (transport, OAuth, etc.).
   * - Node: pino file logger
   * - Browser: createRemoteLogger
   */
  logger?: InspectorLogger;

  /**
   * OAuth environment components
   */
  oauth?: {
    /**
     * OAuth storage implementation
     * - Node: NodeOAuthStorage (file-based)
     * - Browser: BrowserOAuthStorage (sessionStorage) or RemoteOAuthStorage (shared state)
     */
    storage?: OAuthStorage;

    /**
     * Navigation handler for redirecting users to authorization URLs
     * - Node: ConsoleNavigation
     * - Browser: BrowserNavigation
     */
    navigation?: OAuthNavigation;

    /**
     * Redirect URL provider
     * - Node: from OAuth callback server
     * - Browser: from window.location or callback route
     */
    redirectUrlProvider?: RedirectUrlProvider;

    /**
     * Where in-flight PKCE verifiers live, keyed by the OAuth `state` of their
     * flow (#2726). Omit to keep the verifier in {@link storage}.
     * - Browser: `createWebStoragePkceFlowStore()` (the tab's sessionStorage)
     */
    flowStore?: PkceFlowStore;
  };
}

export interface InspectorClientOptions {
  /**
   * Environment-specific implementations (transport, fetch, logger, OAuth components)
   */
  environment: InspectorClientEnvironment;

  /**
   * Client identity (name and version)
   */
  clientIdentity?: {
    name: string;
    version: string;
  };
  /**
   * Whether to pipe stderr for stdio transports (default: true for TUI, false for CLI)
   */
  pipeStderr?: boolean;

  /**
   * The sentence `connect()` appends to its connect-time timeout error, naming
   * where this client's user raises the timeout (#2615). Defaults to the web
   * client's Server Settings wording; the CLI, mcpdo and TUI pass their own,
   * since none of them has that form.
   */
  connectionTimeoutRemedy?: string;

  /**
   * Initial logging level to set after connection, via `logging/setLevel`.
   * If not provided, the logging level will not be set automatically.
   *
   * **Legacy era only (#1990).** `logging/setLevel` is a legacy-era method, and
   * the modern (2026-07-28) era rejects it — so this option is ignored on a
   * modern connection even when the server advertises `logging`. Modern has no
   * session-scoped level at all: the equivalent is the per-request
   * `io.modelcontextprotocol/logLevel` `_meta` opt-in, configured through the
   * `modernLogLevel` server setting and applied via
   * `InspectorClient.setModernLogLevel()`.
   */
  initialLoggingLevel?: LoggingLevel;

  /**
   * Whether to advertise sampling capability (default: true)
   */
  sample?: boolean;

  /**
   * Elicitation capability configuration
   * - `true` - support form-based elicitation only (default, for backward compatibility)
   * - `{ form: true }` - support form-based elicitation only
   * - `{ url: true }` - support URL-based elicitation only
   * - `{ form: true, url: true }` - support both form and URL-based elicitation
   * - `false` or `undefined` - no elicitation support
   */
  elicit?:
    | boolean
    | {
        form?: boolean;
        url?: boolean;
      };

  /**
   * Initial roots to configure. If provided (even if empty array), the client will
   * advertise roots capability and handle roots/list requests from the server.
   */
  roots?: Root[];

  /**
   * Per-extension overrides for which extensions the Inspector advertises in
   * `capabilities.extensions`, keyed by extension id. A present key wins over
   * the registry default in `ADVERTISABLE_EXTENSIONS`; an absent key falls back
   * to it. Lets a user toggle advertised extensions as a debugging knob —
   * servers legitimately change tool registration on client-declared extensions
   * (#1633). EMA is not configured here (it follows the auth mode). (#1738)
   */
  advertisedExtensions?: Record<string, boolean>;

  /**
   * Whether this client can render MCP Apps. When true, the MCP Apps UI
   * extension (`io.modelcontextprotocol/ui`) is advertised by default; when
   * false or absent it is advertised only if `advertisedExtensions` turns it
   * on explicitly. Servers decide whether to return an App from this
   * advertisement, so only a client with a renderer (today: the web client)
   * should set it. Supplying `appElicitation` implies it (#2403).
   */
  rendersApps?: boolean;

  /**
   * Renders an app-rendered form elicitation (#1854) and resolves with the
   * app's standard `ElicitResult`.
   *
   * Supplying this is what opts a client into advertising the nested MCP Apps
   * `elicitation` capability — so only a client that can actually host an MCP
   * App and drive its bridge should pass one (today: the web client, when the
   * sandbox renderer is available). CLI and TUI pass nothing and therefore
   * never claim the capability, even though they share this client.
   *
   * A rejection means "fall back to the native elicitation UI"; a resolved
   * `decline`/`cancel` is a completed elicitation and is returned to the server.
   */
  appElicitation?: AppElicitationRenderer;

  /**
   * Whether to enable listChanged notification handlers (default: true)
   * If enabled, InspectorClient will subscribe to list_changed notifications and fire
   * corresponding events (toolsListChanged, resourcesListChanged, promptsListChanged).
   * `events` opts into `notifications/events/list_changed` (`eventsListChanged`)
   * on a server whose Events extension declares `listChanged` (#3028).
   */
  listChangedNotifications?: {
    tools?: boolean;
    resources?: boolean;
    prompts?: boolean;
    events?: boolean;
  };

  /**
   * Whether to enable progress notification handling (default: true)
   * If enabled, InspectorClient will register a handler for progress notifications and dispatch progressNotification events
   */
  progress?: boolean;

  /**
   * If true, receiving a progress notification resets the request timeout (default: true).
   * Only applies to requests that can receive progress. Set to false for strict timeout caps.
   */
  resetTimeoutOnProgress?: boolean;

  /**
   * Per-request timeout in milliseconds. If not set, the SDK default (60_000) is used.
   */
  timeout?: number;

  /**
   * Default `_meta` payload merged into every outgoing request the client
   * issues (tools/list, tools/call, prompts/get, resources/read, etc.). Call-
   * site metadata wins on key collision. Set this from `InspectorServerSettings.metadata`
   * so persisted server-wide metadata reaches the wire on the first request.
   */
  defaultMetadata?: RequestMetadata;

  /**
   * Optional per-server runtime settings forwarded to the transport factory
   * (for HTTP transports, settings.headers becomes the wire headers). The
   * other fields on `InspectorServerSettings` are unpacked by the caller
   * into `timeout`, `defaultMetadata`, and `oauth` on this options object —
   * `serverSettings` itself is only consumed by the transport.
   */
  serverSettings?: InspectorServerSettings;

  /**
   * Protocol version negotiation for the SDK Client (SEP §7.8 era model).
   * When omitted, the client pins the legacy 2025-11-25 era
   * (`{ mode: "legacy" }`), byte-identical to a client without negotiation.
   * Callers derive this from the per-server {@link ServerProtocolEra} via
   * {@link eraToVersionNegotiation}. (#1626)
   */
  versionNegotiation?: VersionNegotiationOptions;

  /**
   * OAuth configuration (client credentials, scope, etc.)
   * Note: OAuth environment components (storage, navigation, redirectUrlProvider)
   * are in environment.oauth, but clientId/clientSecret/scope are config.
   */
  oauth?: {
    clientId?: string;
    clientSecret?: string;
    /**
     * EMA leg 3 `private_key_jwt` key (PKCS#8 PEM or private JWK). When set,
     * leg 3 sends a signed client assertion instead of `clientSecret` (#2989).
     */
    clientPrivateKey?: string;
    /**
     * EMA: the resource authorization server's expected `issuer`. When set,
     * any other authorization server is refused before legs 2 and 3.
     */
    expectedIssuer?: string;
    clientMetadataUrl?: string;
    scope?: string;
    /** Route to EMA flow when true (resource AS creds in clientId/clientSecret). */
    enterpriseManaged?: boolean;
    /**
     * Custom query parameters merged into the authorization request URL only
     * (#2018). Reserved, protocol-critical keys are dropped with a warning.
     */
    authorizationParams?: Record<string, string>;
    /**
     * Overrides for the endpoints the authorization server's metadata document
     * advertises (#1906). Applied to the discovered document, so they reach both
     * the authorization request and the token request.
     */
    authorizationUrl?: string;
    tokenUrl?: string;
    /**
     * Declare the `refresh_token` grant in the registered client metadata
     * (#2068). Defaults to `true` when omitted.
     */
    requestRefreshToken?: boolean;
    /** Send `scope` on the refresh-token request (#2805). Defaults to `false`. */
    scopeOnRefresh?: boolean;
    /**
     * Skip the RFC 8414 §3.3 issuer check on authorization-server metadata
     * (#2983). Security-weakening; defaults to `false`.
     */
    skipIssuerMetadataValidation?: boolean;
    /**
     * Sender-constrain tokens with DPoP (RFC 9449, #2981). Defaults to
     * `false`.
     */
    dpop?: boolean;
  };

  /**
   * Global enterprise IdP credentials (from client.json). Used for EMA legs 1–2
   * when {@link oauth.enterpriseManaged} is true on the server.
   */
  enterpriseManagedAuth?: {
    idp: EnterpriseManagedAuthIdpConfig;
  };

  /**
   * Full install-level EMA config from client.json (including when disabled).
   * Used to produce friendly errors when a server expects EMA but IdP is inactive.
   */
  installEnterpriseManagedAuth?: ClientConfig["enterpriseManagedAuth"];

  /**
   * When true, direct transports (TUI/CLI) route MCP 401/403 through
   * `handleAuthChallenge()` via fetch intercept instead of the SDK auth() path.
   * Web remote clients should leave this false (default).
   */
  directAuthRecovery?: boolean;

  /**
   * Optional session ID. If not provided, will be extracted from OAuth state
   * when OAuth flow starts. Passed in saveSession event for FetchRequestLogState.
   */
  sessionId?: string;

  /**
   * When true, advertise receiver-task capability and handle task-augmented
   * sampling/createMessage and elicit; register tasks/list, tasks/get,
   * tasks/result, tasks/cancel handlers. Default false.
   */
  receiverTasks?: boolean;

  /**
   * TTL in ms for receiver tasks when server sends params.task without ttl.
   * Only used when receiverTasks is true. If a function, called at task creation.
   * Default 60_000 when omitted.
   */
  receiverTaskTtlMs?: number | (() => number);
}
