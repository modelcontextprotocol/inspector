/**
 * `InspectorClient`, the shared MCP client every Inspector surface drives: it
 * wraps the SDK client and owns connection lifecycle, OAuth recovery, request
 * tracking, pending server-to-client requests and tasks, announcing changes
 * through typed events the state stores and UI listen to. Protocol-facing
 * behavior lives here so the web, TUI, CLI and mcpdo act identically against
 * the same server.
 */

import { isRecord } from "../json/isRecord.js";
import {
  Client,
  DEFAULT_REQUEST_TIMEOUT_MSEC,
  isInputRequiredResult,
  withInputRequired,
} from "@modelcontextprotocol/client";
import {
  createApplicationInputHandler,
  createTaskSessionFromClient,
  resultFromTaskOutcome,
  taskViewFromExecutionEvent,
  toolDeclarationFromMcpTool,
} from "@modelcontextprotocol/ext-tasks/client";
import type {
  ApplicationElicitContentValue,
  ApplicationSamplingContentBlock,
  ApplicationRoot,
  JsonRpcResponse,
  RawClientDispatch,
  SerializedTaskReference,
  TaskCapabilities,
  TaskEnabledSession,
  TaskExecutionEvent,
} from "@modelcontextprotocol/ext-tasks/client";
import { bindTaskReceiver } from "@modelcontextprotocol/ext-tasks/receiver";
import type { TaskReceiverBinding } from "@modelcontextprotocol/ext-tasks/receiver";
import {
  taskId as extTaskId,
  toJsonValue,
} from "@modelcontextprotocol/ext-tasks/core";
import type { JsonValue as TasksJsonValue } from "@modelcontextprotocol/ext-tasks/core";
// The protocol's own schemas for the reserved `_meta` members, so the client
// validates against the SDK rather than a restatement of it that can drift.
import {
  ProgressTokenSchema,
  RequestMetaSchema,
} from "@modelcontextprotocol/core";
import type {
  MCPServerConfig,
  StderrLogEntry,
  ConnectionStatus,
  MessageEntry,
  MessageOrigin,
  FetchRequestEntry,
  FetchRequestEntryBase,
  FetchStreamState,
  InspectorServerSettings,
  ResourceReadInvocation,
  ResourceTemplateReadInvocation,
  PromptGetInvocation,
  ToolCallInvocation,
  AppRendererClient,
  InspectorClientOptions,
  PendingRequestOrigin,
  ResourceSubscriptionStreamState,
  SubscriptionListenRefusal,
  ExcludedTool,
  RequestMetadata,
  InspectorTask,
} from "./types.js";
import {
  scanXMcpHeaderDeclarations,
  mcpParamHeadersForTool,
} from "../json/xMcpHeader.js";
// Re-export so v1.5 tests that do `import { InspectorClientOptions } from
// "@inspector/core/mcp/inspectorClient.js"` keep resolving.
export type {
  InspectorClientOptions,
  CreateTransport,
  AppRendererClient,
} from "./types.js";
import { getServerType as getServerTypeFromConfig } from "./config.js";
import {
  INACTIVE_SUBSCRIPTION_STREAM_STATE,
  isTerminalStatus,
  resolveModernLogLevel,
} from "./types.js";
import { cleanRoots } from "./serverList.js";
import { prefixedFailure } from "./prefixedFailure.js";
import {
  isNeverAcknowledgedSubscriptionClose,
  subscriptionFailure,
  NEVER_ACKNOWLEDGED_SUBSCRIPTION_MESSAGE,
  ackedEventsListChanged,
  type EventsSubscriptionFilter,
} from "./subscriptionAck.js";
import { isNotificationStreamRefusal } from "./notificationStreamRefusal.js";
import { oversizedReplyError, ResponseTooLargeError } from "./responseSize.js";
import {
  subscriptionListenRefusal,
  subscriptionListenRefusalMessage,
} from "./subscriptionRefusal.js";
// Fallback client identity, used ONLY when a caller doesn't pass
// `clientIdentity`. Real clients supply their own: the Node clients (CLI, TUI)
// read the single-source version from the root package.json via
// `readInspectorVersion()`, and the web browser — which can't read the
// filesystem — passes the version sourced from `GET /api/config` (#1639, #2445).
// This stays a neutral placeholder rather than a hardcoded release number that
// would silently drift out of sync with the root package.json version.
const corePackageJson = {
  name: "mcp-inspector",
  version: "0.0.0",
} as const;
import type {
  CreateTransport,
  CreateTransportOptions,
  ServerType,
} from "./types.js";
import {
  DEFAULT_CONNECTION_TIMEOUT_MS,
  MAX_CONNECTION_TIMEOUT_MS,
} from "./types.js";
import {
  MessageTrackingTransport,
  type MessageTrackingCallbacks,
} from "./messageTrackingTransport.js";
import type {
  JSONRPCRequest,
  JSONRPCNotification,
  JSONRPCResultResponse,
  JSONRPCErrorResponse,
  StandardSchemaV1,
  ServerCapabilities,
  ClientCapabilities,
  Implementation,
  LoggingLevel,
  Tool,
  Resource,
  ResourceTemplateType as ResourceTemplate,
  Prompt,
  Root,
  CreateMessageRequest,
  CreateMessageResult,
  ElicitRequest,
  ElicitResult,
  ElicitRequestURLParams,
  CallToolResult,
  Task,
  Progress,
  ProgressToken,
  ListToolsRequest,
  ListResourcesRequest,
  ListResourceTemplatesRequest,
  ListPromptsRequest,
  ReadResourceRequest,
  GetPromptRequest,
  CompleteRequest,
  ListRootsRequest,
} from "@modelcontextprotocol/client";
import type { Transport } from "@modelcontextprotocol/client";
import type {
  RequestOptions,
  RequestId,
  CacheableRequestOptions,
  CacheMode,
  ProgressCallback,
  VersionNegotiationOptions,
  ProtocolEra,
  DiscoverResult,
  InputRequests,
  InputRequiredOptions,
  McpSubscription,
} from "@modelcontextprotocol/client";
import {
  ProtocolError,
  ProtocolErrorCode,
  LOG_LEVEL_META_KEY,
  CLIENT_CAPABILITIES_META_KEY,
  CLIENT_INFO_META_KEY,
  PROTOCOL_VERSION_META_KEY,
} from "@modelcontextprotocol/client";
import { MODERN_PROTOCOL_VERSION } from "./types.js";
import {
  TasksListChangedNotificationSchema,
  TaskProgressRouter,
  RawWireChannel,
  isTasksExtensionNegotiated,
  jsonObject,
  paramsWithRelatedTask,
  taskInputOrigin,
  taskSessionEndpointId,
  taskToolResultCodec,
  toInspectorTask,
  toProtocolError,
  unwrapTaskDispatchError,
} from "../extension/tasks/index.js";
import { buildClientExtensions } from "./extensions.js";
import {
  DirectoryReadResultSchema,
  ModernDirectoryReadResultSchema,
  GetSkillEnvelopeSchema,
  ModernGetSkillEnvelopeSchema,
  ListSkillsResultSchema,
  ModernListSkillsResultSchema,
  RESOURCES_DIRECTORY_READ_METHOD,
  SKILLS_EXTENSION_KEY,
  type DirectoryReadResult,
  type GetSkillEnvelope,
  SKILLS_GET_METHOD,
  SKILLS_LIST_METHOD,
  type SkillEntry,
} from "../extension/skills/schemas.js";
import {
  getSkillsExtension,
  type SkillsExtensionSupport,
} from "../extension/skills/conformance.js";
import {
  EVENTS_EXTENSION_KEY,
  EVENTS_LIST_CHANGED_NOTIFICATION,
  EVENTS_LIST_METHOD,
  EVENTS_POLL_METHOD,
  EVENTS_STREAM_METHOD,
  EVENTS_STREAM_NOTIFICATIONS,
  EVENTS_SUBSCRIBE_METHOD,
  EVENTS_UNSUBSCRIBE_METHOD,
} from "../extension/events/constants.js";
import { redactSubscribeSecret } from "../extension/events/webhookSecret.js";
import {
  EventsListChangedNotificationParamsSchema,
  ListEventsResultSchema,
  PollEventsResultSchema,
  StreamEventsResultSchema,
  SubscribeEventsResultSchema,
  UnsubscribeEventsResultSchema,
  EventsStreamNotificationEnvelopeSchema,
  type EventType,
  type SubscribeEventsParams,
  type SubscribeEventsResult,
  type UnsubscribeEventsParams,
  type PollEventsParams,
  type PollEventsResult,
  type StreamEventsParams,
  type StreamEventsResult,
} from "../extension/events/schemas.js";
import {
  getEventsExtension,
  type EventsExtensionSupport,
} from "../extension/events/support.js";
import {
  mcpParamHeadersForEvent,
  partitionEventTypesByHeaderValidity,
  type ExcludedEventType,
} from "../extension/events/headers.js";
import {
  getElicitationUiResourceUri,
  isFormElicitation,
  supportsAppElicitation,
  validateAppElicitResult,
  type AppElicitationRenderer,
} from "./appElicitation.js";
import {
  EmptyResultSchema,
  CallToolResultSchema,
  GetPromptResultSchema,
  ReadResourceResultSchema,
  TaskStatusNotificationSchema,
  // List result schemas — used by the single-page list methods below. SDK v2's
  // high-level `client.listTools()` etc. auto-aggregate ALL pages (returning
  // `nextCursor: undefined`), which defeats the Inspector's pagination-debugging
  // purpose. Drop to raw `client.request` with these explicit schemas so each
  // call fetches exactly one page and surfaces the server's `nextCursor`.
  ListToolsResultSchema,
  ListResourcesResultSchema,
  ListResourceTemplatesResultSchema,
  ListPromptsResultSchema,
  // Per-primitive item schemas — the salvage fallback validates a list's
  // entries one at a time with these when the whole-result parse rejects
  // (#1909, see `listAllSalvaging`). Tools go through `toolItemSchemaForEra`
  // instead, since the neutral schema is looser than the negotiated era's.
  ResourceSchema,
  ResourceTemplateSchema,
  PromptSchema,
} from "@modelcontextprotocol/core";
import { z } from "zod/v4";
import {
  ToolOutputValidationError,
  validateToolOutput,
} from "./toolOutputValidation.js";
import { LinearPatternJsonSchemaValidator } from "./linearPatternValidator.js";
import {
  LIST_MAX_PAGES,
  ModernResultEnvelopeSchema,
  isSalvageableRejection,
  isClientDecodeRejection,
  listPaginationExceeded,
  toolItemSchemaForEra,
  nextCursorOf,
  lenientListPageSchema,
  rawItemsOf,
  salvageListItems,
  summarizeMalformed,
  type MalformedListItem,
} from "./listSalvage.js";
import {
  type JsonValue,
  convertToolParameters,
  convertPromptArguments,
} from "../json/jsonUtils.js";
import { expandUriTemplateStrict } from "./uriTemplate.js";
import { InspectorClientEventTarget } from "./inspectorClientEventTarget.js";
import { SamplingCreateMessage } from "./samplingCreateMessage.js";
import { ElicitationCreateMessage } from "./elicitationCreateMessage.js";
import {
  getUrlElicitationsFromError,
  UrlElicitationLoopError,
} from "./urlElicitation.js";
import { ToolCallCancelledError } from "./toolCallCancelledError.js";
import type {
  OAuthConnectionState,
  OAuthFlowState,
  OAuthStep,
} from "../auth/types.js";
import {
  AuthRecoveryRequiredError,
  EMA_STEP_UP_PENDING_URL,
  findNestedAuthError,
  isAuthChallengeError,
  isConnectAuthRecoveryError,
  type AuthChallengeError,
  isRequestStepUpChallenge,
  isRequestTokenRefusal,
  parseAuthChallengeFromError,
  type AuthChallenge,
  type AuthChallengeOutcome,
  type CheckAuthChallengeSatisfiedOptions,
  type HandleAuthChallengeOptions,
} from "../auth/challenge.js";
import { accessTokenIdentity } from "../auth/tokenIdentity.js";
import { withOAuthEndpointOverrides } from "../auth/endpointOverrides.js";
import { routeOAuthRequests } from "../auth/routeOAuthRequests.js";
import { withServerOriginHeaders } from "../auth/serverOriginHeaders.js";
import {
  withFetchRefusalReporting,
  type FetchRefusal,
} from "../auth/fetchRefusal.js";
import { withRfc8414OidcCompat } from "../auth/oidcDiscoveryCompat.js";
import {
  DEFAULT_OAUTH_REQUEST_TIMEOUT_MS,
  exemptMcpEndpoint,
  withOAuthRequestTimeout,
} from "../auth/requestTimeout.js";
import type { TokenRevocationOutcome } from "../auth/revocation.js";
import type { OAuthTokens } from "@modelcontextprotocol/client";
import { silentLogger, type InspectorLogger } from "../logging/logger.js";
import {
  createFetchTracker,
  findHeader,
  isLongLivedStreamResponse,
  redactFetchRequestEntry,
} from "./fetchTracking.js";
import {
  annotateRequestTimeout,
  isRequestTimeoutError,
  describeSendFailure,
  type ConnectionDiagnostics,
  type LastResponse,
  type NotificationStreamState,
  type OutstandingRequest,
} from "./connectionDiagnostics.js";
import {
  annotateRateLimit,
  attachRetryAfter,
  RateLimitLedger,
} from "./rateLimit.js";
import {
  OAuthManager,
  type AuthenticateOptions,
  type OAuthManagerConfig,
} from "./oauthManager.js";
import { RemoteClientTransport } from "./remote/remoteClientTransport.js";
import { terminateSessionBestEffort } from "./sessionTermination.js";

/**
 * The notification stream the diagnostics are following, plus the fetch entry
 * id that ties later `fetchRequestStreamUpdate`s back to it (#2318).
 */
interface TrackedNotificationStream extends NotificationStreamState {
  id: string;
}

/**
 * Cap on how many times a single `callTool` will surface URL elicitations and
 * retry after a `-32042` (UrlElicitationRequired) response. A spec-compliant
 * flow resolves in one round; the bound only guards against a server that keeps
 * returning the error.
 */
const MAX_URL_ELICITATION_RETRIES = 5;

/**
 * The web client's remedy for a connect-time timeout — the default
 * {@link InspectorClientOptions.connectionTimeoutRemedy}, since the web is the
 * only client with a Server Settings form to point at.
 */
const WEB_CONNECTION_TIMEOUT_REMEDY =
  "To accommodate a slower server, you may increase the timeout value in Server Settings.";

/**
 * The message `connect()` rejects with when the connect-time timeout fires.
 * Names the bound that fired and, since the default is now a real value that
 * a slow server on a slow link can legitimately hit, says where to raise it
 * (#2320). Every client surfaces this text as-is — the web client's "Failed
 * to connect" toast, the TUI status line, the CLI and mcpdo error envelopes —
 * so the remedy sentence is the client's to supply: each one names its own
 * knob rather than a web-only setting (#2615).
 */
export function connectionTimeoutMessage(
  timeoutMs: number,
  remedy: string = WEB_CONNECTION_TIMEOUT_REMEDY,
): string {
  return `Connection timed out after ${timeoutMs} ms. ${remedy}`;
}

/**
 * Error used to reject a pending sampling/elicitation request when the tool
 * call driving its MRTR round is aborted (e.g. the user hits Cancel). Its
 * message is not surfaced directly — `callToolWithRetries` maps the abort to a
 * {@link ToolCallCancelledError} by inspecting the controller's reason — but a
 * concrete error is needed to reject the awaiting driver promise.
 */
function createPendingAbortError(): Error {
  return new Error("Pending request aborted");
}

/**
 * The abort reason used by `cancelToolCall()`. It rides along on the
 * `notifications/cancelled` sent to the server and lets `callToolWithRetries`
 * tell a deliberate user cancel apart from other aborts of the same controller
 * (e.g. a disconnect, which aborts with a different reason and should surface as
 * an ordinary error, not a "Tool call cancelled" — #1458).
 */
const TOOL_CALL_CANCELLED_REASON = "Tool call cancelled by user";

/**
 * Combine two optional abort signals into one for {@link RequestOptions}: the
 * result aborts when either source does (#1783). Returns the lone signal when
 * only one is present and `undefined` when neither is, so a request that needs
 * no cancellation keeps carrying no signal. `AbortSignal.any` (Node 20.3+)
 * creates a fresh composite per call, GC'd when the request settles.
 */
function combineAbortSignals(
  a?: AbortSignal,
  b?: AbortSignal,
): AbortSignal | undefined {
  if (a && b) {
    return AbortSignal.any([a, b]);
  }
  return a ?? b;
}

/**
 * Close a modern listen stream best-effort, absorbing both failure modes a
 * third-party `close()` can produce: a rejected promise and a synchronous
 * throw. All three stream closes go through here, and every one of them has
 * already dropped its reference to the stream — so in each case an escaping
 * failure abandons a stream that may still be open on the server. What it does
 * *besides* that differs per site, because the shape of the call does:
 *
 * - `resetSubscriptionStream` — fire-and-forget (`void`), and the last statement
 *   of the method. Because this helper is `async`, even a synchronous throw
 *   becomes a rejection of the promise it returns, which the `void` then drops:
 *   the caller is unaffected, and the harm is an *unhandled rejection* — fatal
 *   to a Node process by default, a console error in the browser. That, not
 *   skipped teardown, is what the wrapping buys at this site.
 * - `refreshModernSubscription`'s re-listen close — awaited, with the
 *   replacement `listen()` after it, so an escaping failure skips the re-listen
 *   and leaves a non-empty subscription set with no stream. On the reconnect
 *   caller it is instead absorbed into the backoff run and retried.
 * - the superseded-generation discard — awaited, but `return` follows, so
 *   nothing local is skipped; the failure only propagates out of
 *   `refreshModernSubscription` to whichever caller a newer refresh had already
 *   superseded. Self-healing on the reconnect path; on the two user-initiated
 *   paths it is a report of a failure that did not happen — for
 *   `unsubscribeFromResource`, whose removal is kept regardless, a "Failed to
 *   unsubscribe" for an unsubscribe that stuck. Both of those gate their
 *   failure handling on still owning the re-listen, so a superseded call
 *   reports its error without editing a filter or a badge that is no longer
 *   its own (see `subscribeToResource`'s catch for the reasoning).
 *
 * Note what the generation bump proves in that last case is that a newer
 * refresh had *started*, not that it succeeded — it may yet fail at its own
 * `listen()`, making an escaping failure here a second one rather than a
 * redundant one.
 *
 * Wrapped identically all the same, so the rule is one rule (#1630, #1797).
 */
async function closeSubscriptionBestEffort(
  subscription: Pick<McpSubscription, "close">,
): Promise<void> {
  try {
    await subscription.close();
  } catch {
    // Best-effort: there is nothing to do about a stream that won't close.
  }
}

/** What {@link InspectorClient.callTool} / `callToolStream` take beyond the call itself. */
interface ToolCallOptions {
  /** Return a result that fails the tool's `outputSchema` instead of throwing. */
  skipOutputValidation?: boolean;
  /**
   * Send `args` as given, without retyping string values by the `inputSchema`
   * (#3328). For a caller whose arguments already carry their JSON types, where
   * retyping replaces a value with a different, schema-valid one: `"abc"` for a
   * nullable integer becomes `null`. Unset for the web and TUI forms, which
   * hand field values over as text.
   */
  verbatimArgs?: boolean;
}

/**
 * The descriptor for a single tools/call, threaded through the retry loop and
 * each attempt. Bundled into one object so `callToolWithRetries`/`attemptToolCall`
 * don't take a long, transposition-prone positional parameter list.
 */
interface ToolCallRequest {
  tool: Tool;
  args: Record<string, JsonValue>;
  generalMetadata?: RequestMetadata;
  toolSpecificMetadata?: RequestMetadata;
  taskOptions?: { ttl?: number };
  options?: ToolCallOptions;
}

/**
 * The largest delay `setTimeout` accepts (2^31 - 1 ms, about 24.8 days); a
 * larger one, `Infinity` included, fires after 1 ms instead. It stands in for
 * "no timeout" on a request the SDK would otherwise time out at 60 s — the SDK
 * always arms a timer — which is what a push stream needs (#3029).
 */
const UNBOUNDED_REQUEST_TIMEOUT_MS = 2_147_483_647;

// Backoff for reconnect-by-re-listen on the modern `subscriptions/listen` stream
// (#1630). A `"remote"` drop schedules a re-listen after a capped exponential
// delay (based on the count of *consecutive failed* re-lists) so a flapping
// server can't spin a tight zero-delay loop; a successful acknowledgement resets
// the count, and past the cap we give up (mark the stream ended) rather than
// retry a persistently-failing re-list forever.
/**
 * A one-word name for a JSON value's type, for diagnostics that must not
 * disclose the value itself.
 */
function describeJsonType(value: unknown): string {
  if (value === null) return "null";
  if (Array.isArray(value)) return "array";
  return typeof value;
}

/**
 * Whether a `_meta.progressToken` value is one the protocol allows.
 *
 * Delegates to the SDK's own `ProgressTokenSchema` rather than restating it.
 * A hand-rolled check drifts: this was `Number.isInteger` until review pointed
 * out that zod 4's `.int()` rejects anything past `Number.MAX_SAFE_INTEGER`,
 * so an unsafe integer passed here and was rejected by the server instead.
 */
function isProgressToken(value: unknown): value is ProgressToken {
  return ProgressTokenSchema.safeParse(value).success;
}

/**
 * Drop the reserved `_meta` members whose value the protocol will not accept.
 *
 * Most of `_meta` is arbitrary JSON (#1910), but a few keys are **reserved**
 * and carry their own schema — `progressToken` (a string or a safe integer;
 * zod's `.int()` rejects anything past `Number.MAX_SAFE_INTEGER`) and
 * `io.modelcontextprotocol/related-task` (`{ taskId: string }`) in the pinned
 * SDK. Before the widening every value was a string, so only `progressToken`
 * could even be wrong; now any of them can, and one bad reserved member makes a
 * conforming server reject the **whole request** rather than ignore the key.
 *
 * Validated with the SDK's `RequestMetaSchema` instead of a hand-maintained
 * list, which is the point: the schema is loose, so unknown keys pass through
 * untouched, and a member the SDK constrains in a later release is covered here
 * without anyone remembering to add it. Zod reports the offending top-level key
 * as `issue.path[0]`, so only that member is removed — siblings survive, and
 * the request stays well-formed because every reserved member is optional.
 */
function dropInvalidReservedMeta(
  meta: RequestMetadata,
  logger: InspectorLogger,
): RequestMetadata {
  const result = RequestMetaSchema.safeParse(meta);
  if (result.success) return meta;

  const cleaned = { ...meta };
  for (const issue of result.error.issues) {
    const key = issue.path[0];
    if (typeof key !== "string" || !(key in cleaned)) continue;
    // The key and the reason, never the value: `_meta` can carry credentials,
    // and this logger is persisted by real clients (the TUI writes it to
    // `~/.mcp-inspector/auth.log`).
    logger.warn(
      { key, received: describeJsonType(cleaned[key]) },
      "Dropping reserved `_meta` member — it does not match the protocol schema.",
    );
    delete cleaned[key];
  }
  return cleaned;
}

const MODERN_RECONNECT_BASE_MS = 500;
const MODERN_RECONNECT_MAX_MS = 15_000;
const MODERN_RECONNECT_MAX_ATTEMPTS = 8;

/**
 * How many distinct refusals {@link InspectorClient.getFetchRefusals} keeps.
 * Bounded because the list lives as long as the client; the oldest go first.
 */
export const MAX_FETCH_REFUSALS = 20;

export class InspectorClient extends InspectorClientEventTarget {
  /**
   * We construct the v2 client with auto-fulfilment disabled and drive MRTR
   * ourselves, so this mirrors the SDK auto-driver's default round bound.
   */
  private static readonly MRTR_MAX_ROUNDS = 10;
  private client: Client | null = null;
  /** Requester-side Tasks orchestration, attached once per connected SDK client. */
  private taskSession: TaskEnabledSession | null = null;
  /** Receiver-side Tasks binding, replaced with each connected session. */
  private taskReceiverBinding: TaskReceiverBinding | null = null;
  // Lazily-built validator for server-supplied schemas (a tool's outputSchema,
  // an app elicitation's requestedSchema). Its `pattern` checks run in bounded
  // time: the schema is server-controlled, and the native backtracking RegExp
  // would let a crafted pattern freeze the thread that validates it.
  private outputValidator: LinearPatternJsonSchemaValidator | null = null;
  private transport: Transport | MessageTrackingTransport | null = null;
  private baseTransport: Transport | null = null;
  // The `rawDispatch` ext-tasks requires: below-SDK requests whose responses
  // MessageTrackingTransport hands back before the SDK sees them.
  private readonly rawWire = new RawWireChannel({
    transport: () => this.transport,
    defaultTimeoutMs: () => this.requestTimeout ?? DEFAULT_REQUEST_TIMEOUT_MSEC,
    resetTimeoutOnProgress: () => this.resetTimeoutOnProgress,
    annotateError: (error, method) => this.annotateRequestError(error, method),
  });
  private readonly dispatchTaskRequest: RawClientDispatch = (
    request,
    options,
  ) => this.rawWire.dispatch(request, options);
  // Every outbound request still awaiting a response, keyed by JSON-RPC id.
  // Serves two readers: the `markResponseRejected` correlation (#1953), which
  // needs the method, and the connection diagnostics (#2318), which need the
  // method and when it went out. Entries are dropped as responses arrive; a
  // request the SDK gave up on (a timeout, a cancel) stays until the session
  // resets, because it is still unanswered and that is what the diagnostics
  // report.
  private outstandingRequests = new Map<string | number, OutstandingRequest>();
  // A caller waiting to learn the JSON-RPC id the SDK assigns to the request it
  // is about to send (#3029). Set immediately before `client.request` and
  // cleared immediately after: the SDK assigns the id and hands the frame to
  // the transport synchronously inside that call, so the claim is consumed by
  // `trackRequest` for exactly that request and no other.
  private requestIdClaim:
    | { method: string; onRequestId: (id: RequestId) => void }
    | undefined;
  // The id of the most recently answered request per method, for
  // `markResponseRejected` (#1953). At most one id per method, so it does not
  // grow with the session.
  private lastAnsweredRequestByMethod = new Map<string, string | number>();
  // Connection diagnostics (#2318): the most recent response to one of our
  // requests, and the most recent long-lived transport stream (the standalone
  // `GET` on Streamable HTTP). Both per-session, reset with the maps above.
  private lastResponse: LastResponse | undefined;
  private notificationStream: TrackedNotificationStream | undefined;
  /**
   * The server answered the latest standalone `GET` with something other than
   * a stream (a 405, typically), or it failed outright: none is coming.
   */
  private notificationStreamRefused = false;
  // Each tracked `429`'s `Retry-After`, by the JSON-RPC id that drew it, until
  // that id's failed send claims it (#2442). Per-session, reset with the
  // diagnostics above.
  private readonly rateLimits = new RateLimitLedger();
  /** True when the cached transport was built with an OAuth authProvider attached. */
  private transportHasAuthProvider = false;
  /**
   * Whose token the running session was opened with, if it says. Read as the
   * session starts and not at the next sign-in: the token store is shared, and
   * another client may have signed in as someone else by then (#3322).
   */
  private sessionIdentity: Promise<string | undefined> =
    Promise.resolve(undefined);
  /**
   * The transport a sign-in kept, until a request on it has got through with
   * the new token (#3322).
   */
  private keptBySignIn: Transport | null = null;
  /** Sign-ins that kept their session, so a request can tell it spans one. */
  private keptSignIns = 0;
  /** The reconnect in progress for requests a kept session refused. */
  private keptSessionReplacement: Promise<void> | null = null;
  /** Dedupes concurrent ambient auth challenges (reason + scopes). */
  private ambientAuthChallengeInFlight = new Map<string, Promise<void>>();
  private pipeStderr: boolean;
  private connectionTimeoutRemedy: string;
  private initialLoggingLevel?: LoggingLevel;
  // Modern-era per-request log level (#1629). On 2026-07-28 servers
  // `logging/setLevel` is gone; the client opts into logs per request via the
  // `io.modelcontextprotocol/logLevel` `_meta` key, and the SDK does not attach
  // it automatically. When set, `mergeMeta` stamps this level on every outgoing
  // request so server logs arrive on each request's stream; `undefined` means
  // "don't opt in" (logs stay silently absent). Only honored on the modern era.
  private modernLogLevel?: LoggingLevel;
  private readonly sample: boolean;
  private readonly elicit: boolean | { form?: boolean; url?: boolean };
  private progress: boolean;
  private resetTimeoutOnProgress: boolean;
  private requestTimeout: number | undefined;
  private defaultMetadata: RequestMetadata | undefined;
  private serverSettings: InspectorServerSettings | undefined;
  // The settings the current transport was built from. `serverSettings` is
  // replaced live on every settings save (#1444), but transport-level inputs
  // such as custom headers are fixed when the transport is created, so this
  // is what the open connection actually sends (#2460).
  private transportSettings: InspectorServerSettings | undefined;
  private versionNegotiation: VersionNegotiationOptions;
  private status: ConnectionStatus = "disconnected";
  // True only while an explicit disconnect() owns the teardown. close() can
  // trigger the transport's onclose synchronously, so this lets onclose defer
  // the canonical status set + `disconnect` event to disconnect() and fire it
  // exactly once (see onclose / disconnect()).
  private disconnecting = false;
  // Server data (resources, resourceTemplates, prompts are in state managers)
  private capabilities?: ServerCapabilities;
  private serverInfo?: Implementation;
  private instructions?: string;
  private protocolVersion?: string;
  // Era model (SEP §7.8). Populated after connect from the SDK Client's
  // negotiation accessors. `protocolEra` is the negotiated era ("legacy" |
  // "modern"); `discoverResult` is the `server/discover` payload on a
  // probed/pinned connection (undefined on a plain legacy connect).
  private protocolEra?: ProtocolEra;
  private discoverResult?: DiscoverResult;
  // Tools the SDK excludes from `tools/list` for invalid `x-mcp-header`
  // annotations (SEP-2243), recomputed on every aggregate tools refresh and
  // surfaced so the Tools tab can show why a tool vanished (#1632).
  private excludedTools: ExcludedTool[] = [];
  // Event types left out of `events/list` for invalid `x-mcp-header`
  // annotations (SEP-3415, #3028). Recomputed by every full walk.
  private excludedEventTypes: ExcludedEventType[] = [];
  // Whether the server echoed `eventsListChanged` in the last
  // `notifications/subscriptions/acknowledged` (#3028). Read off the raw
  // frame because the SDK's acknowledged-filter schema strips the field.
  private eventsListChangedHonored = false;
  // Entries the Inspector dropped from a list result because they failed the
  // spec schema for that primitive, keyed by list method. Populated only by the
  // salvage fallback in `listAllSalvaging` — empty against a conforming server
  // (#1909).
  private malformedListItems = new Map<string, MalformedListItem[]>();
  // The capabilities this Inspector client advertises to the server during the
  // initialize handshake. Built once in setupClient() and snapshotted here so
  // UI surfaces (Server Info modal) can display them without poking at the
  // SDK Client's private state.
  private clientCapabilities: ClientCapabilities = {};
  // The client identity ({name, version}) passed to the SDK Client. Reused to
  // build the modern per-request envelope for raw tasks/* requests.
  private clientInfo: Implementation;
  // Sampling requests
  private pendingSamples: SamplingCreateMessage[] = [];
  // Elicitation requests
  private pendingElicitations: ElicitationCreateMessage[] = [];
  // Roots (undefined means roots capability not enabled, empty array means enabled but no roots)
  private roots: Root[] | undefined;
  /**
   * Whether `capabilities.roots` was advertised at `initialize`, read off the
   * capability object actually sent rather than re-derived from the constructor
   * option. Fixed for the client's lifetime, because the capability is
   * negotiated at construction and the SDK refuses `registerCapabilities` after
   * connect.
   *
   * The `roots/list` registration gates on *this*, not on `this.roots`, which
   * `setRoots()` can make defined later: the SDK throws "Client does not support
   * roots capability" from `setRequestHandler` when the capability was never
   * advertised, and that throw would land before the handshake on every
   * subsequent `connect()` — wedging the client permanently (#1797).
   */
  private readonly rootsCapabilityAdvertised: boolean;
  /**
   * Whether `capabilities.elicitation` was advertised, on the same terms as
   * {@link rootsCapabilityAdvertised}. Not the same question as `this.elicit`
   * being truthy: `{}` / `{ form: false, url: false }` are valid options that
   * enable no mode, so nothing is advertised — and registering
   * `elicitation/create` anyway throws "Client does not support elicitation
   * capability" before the handshake, leaving the client unable to connect
   * at all (#1797).
   */
  private readonly elicitationCapabilityAdvertised: boolean;
  /** As above, for `capabilities.sampling`. */
  private readonly samplingCapabilityAdvertised: boolean;
  /** Whether receiver-side Tasks were advertised for at least one input method. */
  private readonly tasksCapabilityAdvertised: boolean;
  /** As above, for `capabilities.elicitation.url` (the URL-mode completion). */
  private readonly urlElicitationCapabilityAdvertised: boolean;
  /**
   * As above, for `capabilities.roots.listChanged` — the predicate the SDK
   * asserts before letting us *send* `roots/list_changed`, which is narrower
   * than the `capabilities.roots` presence it asserts before letting us
   * *register* `roots/list`. They coincide today (roots are only ever
   * advertised as `{ listChanged: true }`), but reading each assertion's own
   * predicate is what keeps a future conditional advertisement from silently
   * un-gating one of them.
   */
  private readonly rootsListChangedCapabilityAdvertised: boolean;
  // Content cache
  // ListChanged notification configuration
  private listChangedNotifications: {
    tools: boolean;
    resources: boolean;
    prompts: boolean;
    events: boolean;
  };
  // Resource subscriptions. The set of subscribed URIs is the era-agnostic
  // source of truth for the UI (the `resourceSubscriptionsChange` list). How a
  // subscription reaches the wire forks by era: legacy sends one
  // `resources/subscribe` per URI; modern (2026-07-28) has no such method — all
  // subscriptions are a filter over one long-lived `subscriptions/listen` stream
  // (#1630, SEP §7.4).
  private subscribedResources: Set<string> = new Set();
  // Modern-era listen stream backing the subscriptions above. A single
  // `McpSubscription` whose filter's `resourceSubscriptions` mirrors
  // `subscribedResources`; mutating the set re-lists (close old, open new), and
  // an unexpected `"remote"` close re-lists (reconnect-by-re-listen — the stream
  // is not resumable). `null` on the legacy era, and on the modern era whenever
  // the filter is empty — which is *not* the same as "no URI subscribed": the
  // stream also carries the list-change opt-ins, so a tools-only server opens it
  // with no subscriptions at all (#1920).
  private modernSubscription: McpSubscription | null = null;
  // Monotonic guard so a stale re-list/reconnect (whose `listen()` or `closed`
  // resolves after a newer refresh already started) can detect it lost the race
  // and bail without clobbering the current stream.
  private modernListenGeneration = 0;
  // Last dispatched modern stream state; `active: false` on the legacy era.
  private modernStreamState: ResourceSubscriptionStreamState =
    INACTIVE_SUBSCRIPTION_STREAM_STATE;
  // Reconnect-by-re-listen backoff state (#1630): the count of consecutive
  // *failed* re-lists (reset to 0 on any successful acknowledgement) and the
  // pending re-listen timer.
  private modernReconnectAttempts = 0;
  private modernReconnectTimer: ReturnType<typeof setTimeout> | undefined;
  // Set when the last `listen()` was rejected because the server answered it
  // with a bare graceful-closure result instead of acknowledging (#2097). That
  // condition is deterministic, so the reconnect machinery must not treat it as
  // a drop to retry; the flag is what carries the distinction from the rejection
  // site to the two failure handlers. Cleared by any user-initiated refresh (a
  // subscribe/unsubscribe is a fresh attempt, and the server may have changed).
  private modernNeverAcknowledged = false;
  // Set when the last `listen()` was refused at the HTTP layer with a status a
  // retry cannot change (#2722) — the sibling of `modernNeverAcknowledged`,
  // carried and cleared the same way, holding the HTTP answer the UI reports.
  private modernListenRefusal: SubscriptionListenRefusal | null = null;
  /** Which in-flight task calls own each progress token (#2316). */
  private readonly taskProgress = new TaskProgressRouter();
  // Abort controller for the in-flight ordinary (non-task) tool call. Aborting
  // it hands the SDK the MCP cancellation flow for that request and rejects the
  // pending call, which `callTool` surfaces as a `ToolCallCancelledError`. Which
  // signal reaches the server is the transport's business, not ours: a
  // per-request-stream transport on a 2026-era connection has that request's
  // stream aborted, and everything else gets `notifications/cancelled` (#2140).
  // Undefined when no ordinary call is in flight.
  // Task-augmented calls have a server-side task and are cancelled via
  // `cancelRequestorTask` instead, so they don't use this (#1458).
  private activeToolCallAbortController?: AbortController;
  // An "ambient" abort signal folded into *every* request's options by
  // {@link getRequestOptions} while it is set (#1783). Unlike
  // `activeToolCallAbortController`, which only cancels tool calls, this covers
  // any method — a list, a read, a prompt get. The daemon sets it for the span
  // of one serialized command so a caller disconnect cancels whatever request
  // is in flight, freeing the per-connection rpc queue instead of wedging it
  // behind a request the server never answers. It is opt-in per consumer: web
  // and tui never set it, so their behavior is unchanged, and it is per-client
  // rather than global, so it never cross-cancels concurrent requests.
  private ambientRequestSignal?: AbortSignal;
  /** Enable ext-tasks receiver ownership for advertised sampling/elicitation methods. */
  private readonly receiverTasks: boolean;
  // Per-extension advertise overrides (#1738); undefined key falls back to the
  // registry default in ADVERTISABLE_EXTENSIONS.
  private readonly advertisedExtensions?: Record<string, boolean>;
  /**
   * Host-supplied renderer for app-rendered form elicitations (#1854), or
   * undefined on a client that cannot host MCP Apps. Its presence is what
   * advertises the nested MCP Apps `elicitation` capability, so this is the one
   * fact both the advertisement and the routing gate read.
   */
  private readonly appElicitationRenderer?: AppElicitationRenderer;

  /**
   * Monotonic counter behind the request-scoped id handed to the renderer. The
   * association MUST be per request (a map keyed by this id owns the resource
   * URI, renderer instance and promise on the host side) so two concurrent
   * elicitations cannot resolve through each other's bridges.
   */
  private appElicitationSeq = 0;
  /**
   * Per-instance prefix for {@link appElicitationSeq}.
   *
   * A counter alone is not enough: a host may hold ONE renderer across
   * replacement clients (the web client rebuilds its `InspectorClient` on a
   * settings change), and every fresh instance would otherwise mint
   * `app-elicitation-1` for its first request. Settling that id would then
   * resolve — or discard — whichever connection's request the host happened to
   * be keying.
   */
  private readonly appElicitationPrefix = `app-elicitation-${globalThis.crypto?.randomUUID?.() ?? Math.random().toString(36).slice(2)}`;
  /**
   * Abort controllers for app-rendered elicitations still awaiting an answer.
   * Aborted alongside the native pending queue on disconnect, so a rendered app
   * cannot outlive the connection that asked for it.
   */
  private activeAppElicitations = new Set<AbortController>();
  private readonly receiverTaskTtlMs: number | (() => number);
  // OAuth support (config owned by oauthManager; client delegates and uses !!oauthManager for "is OAuth configured")
  private oauthManager: OAuthManager | null = null;
  private logger: InspectorLogger;
  private transportClientFactory: CreateTransport;
  private fetchFn?: typeof fetch;
  private effectiveAuthFetch: typeof fetch;
  /** Server Card and AI Catalog requests; see {@link getServerCardFetch}. */
  private readonly serverCardFetch: typeof fetch;
  /**
   * Destination-guard refusals seen on this client's fetch chains (#2846),
   * oldest first, one entry per distinct URL and reason, at most
   * {@link MAX_FETCH_REFUSALS}. Kept for the client's lifetime rather than
   * reset per connect: a connect that fails on a 401, an authorization flow,
   * then a reconnect are one story, and the refusal that bent it is usually in
   * the middle.
   */
  private fetchRefusals: FetchRefusal[] = [];
  // Session ID (for OAuth state and saveSession event; persistence is in FetchRequestLogState)
  private sessionId?: string;
  private transportConfig: MCPServerConfig;
  /** null until first transport is built; then true for in-process OAuth runners. */
  private directAuthRecoveryActive: boolean | null = null;
  /**
   * Nesting depth of in-flight silent auth recoveries. `withDirectAuthRecovery`
   * bounds retries per call (`attempt >= 1`), but a satisfied outcome recovers
   * by running a *nested* `connect()`, which starts its own recovery with a
   * fresh counter — so a server that keeps answering 401 with freshly refreshed
   * tokens would recurse without bound. Counted across the nesting boundary and
   * capped at {@link InspectorClient.MAX_NESTED_AUTH_RECOVERIES}.
   */
  private authRecoveryDepth = 0;
  /** 401s waiting on their request's recovery — see {@link holdTokenRefusal}. */
  private heldTokenRefusals = new Map<
    unknown,
    { report: () => void; timer: ReturnType<typeof setTimeout> }
  >();
  /**
   * Cap on nested silent recoveries. One is the normal case (challenge →
   * refresh → reconnect); a couple more absorb a legitimately re-challenged
   * reconnect. Beyond that the credentials are not fixing the challenge, so the
   * challenge is surfaced to the caller instead of recovered again.
   *
   * Enterprise-managed authorization stops sooner, after one re-mint — see
   * {@link OAuthManager.freshTokenRejection}.
   */
  private static readonly MAX_NESTED_AUTH_RECOVERIES = 3;
  /**
   * Opt-in from {@link InspectorClientOptions.directAuthRecovery}: when true and
   * the live transport is direct (not {@link RemoteClientTransport}), RPCs use
   * fetch intercept + {@link withDirectAuthRecovery}.
   */
  private readonly directAuthRecovery: boolean;

  constructor(
    transportConfig: MCPServerConfig,
    options: InspectorClientOptions,
  ) {
    super();
    this.transportConfig = transportConfig;
    // Extract environment components
    this.transportClientFactory = options.environment.transport;
    this.fetchFn = options.environment.fetch;
    this.logger = options.environment.logger ?? silentLogger;

    // Initialize content cache
    this.pipeStderr = options.pipeStderr ?? false;
    this.connectionTimeoutRemedy =
      options.connectionTimeoutRemedy ?? WEB_CONNECTION_TIMEOUT_REMEDY;
    this.initialLoggingLevel = options.initialLoggingLevel;
    this.sample = options.sample ?? true;
    this.elicit = options.elicit ?? true;
    this.receiverTasks = options.receiverTasks ?? false;
    this.advertisedExtensions = options.advertisedExtensions;
    this.appElicitationRenderer = options.appElicitation;
    this.receiverTaskTtlMs = options.receiverTaskTtlMs ?? 60_000;
    this.progress = options.progress ?? true;
    this.resetTimeoutOnProgress = options.resetTimeoutOnProgress ?? true;
    this.requestTimeout = options.timeout;
    this.defaultMetadata =
      options.defaultMetadata && Object.keys(options.defaultMetadata).length > 0
        ? options.defaultMetadata
        : undefined;
    this.serverSettings = options.serverSettings;
    // Seed the modern per-request log level from the server setting (#1629), so
    // a modern connection opts into logs by default without the user touching
    // the Logs-tab control. Absence means DEFAULT_MODERN_LOG_LEVEL; `"off"`
    // clears the opt-in. Only stamped on modern connections (see mergeMeta) —
    // legacy uses `logging/setLevel`.
    this.modernLogLevel = resolveModernLogLevel(options.serverSettings);
    // Default to the legacy 2025-11-25 era when the caller doesn't pin one, per
    // the SDK guidance that a debugging tool must not auto-probe (#1626).
    this.versionNegotiation = options.versionNegotiation ?? { mode: "legacy" };
    this.directAuthRecovery = options.directAuthRecovery ?? false;
    // Only set roots if explicitly provided (even if empty array) - this enables
    // roots capability. Normalized here as well as in `setRoots`, so core owns
    // the invariant rather than trusting each client to clean at its call site
    // (they do, and `cleanRoots` is idempotent, so this costs nothing). The
    // ternary preserves the `undefined`-vs-`[]` distinction the capability
    // advertisement below gates on.
    this.roots =
      options.roots !== undefined ? cleanRoots(options.roots) : undefined;
    // Initialize listChangedNotifications config (default: all enabled)
    this.listChangedNotifications = {
      tools: options.listChangedNotifications?.tools ?? true,
      resources: options.listChangedNotifications?.resources ?? true,
      prompts: options.listChangedNotifications?.prompts ?? true,
      events: options.listChangedNotifications?.events ?? true,
    };

    // Effective auth fetch: base fetch + tracking with category 'auth'
    // #1906: apply the per-server authorization/token endpoint overrides to the
    // authorization-server metadata document in flight. This wraps the *base*
    // fetch rather than `effectiveAuthFetch` so it also covers the discovery the
    // SDK runs from inside the transport (the 401/refresh path), which is handed
    // `this.fetchFn` directly. The overrides are read lazily — `oauthManager` is
    // created a few lines below, and `setOAuthConfig` can change them later — so
    // the wrapper is inert until a server actually configures one.
    //
    // #2749: OAuth work gets its own base when the environment supplies one —
    // the Node clients' destination-guarded fetch. The auth chain sits on it
    // outright; the transport chain routes to it everything that is not the
    // MCP endpoint (`routeOAuthRequests`), which is exactly the
    // transport-internal discovery described above. Absent, both chains share
    // the one base as before.
    //
    // #2846: both bases report a destination-guard refusal before anything
    // above them can swallow it — SDK discovery treats one as just another
    // failed candidate and falls back. Innermost, so every chain built on top
    // is covered, and each request passes exactly one of the two, so nothing
    // is reported twice. In the browser the refusal arrives through the
    // transport base, rebuilt by `createRemoteFetch`.
    const reportRefusal = (refusal: FetchRefusal) =>
      this.recordFetchRefusal(refusal);
    const transportBase = withFetchRefusalReporting(
      this.fetchFn ?? fetch,
      reportRefusal,
    );
    const oauthBase =
      options.environment.oauthFetch &&
      withFetchRefusalReporting(options.environment.oauthFetch, reportRefusal);
    // Server Card requests (#3368) are credential-free public metadata, so
    // they sit on the guarded base with none of the chain's header, override
    // or OAuth wrappers: the OAuth base (Node's destination guard) when there
    // is one, else the transport base (the web relay, guarded server-side).
    // Tracked under their own category so they show in the Network tab.
    this.serverCardFetch = createFetchTracker(oauthBase || transportBase, {
      trackRequest: (entry) =>
        this.dispatchFetchRequest({ ...entry, category: "discovery" }),
      updateResponseBody: (id, body) =>
        this.dispatchFetchRequestBodyUpdate(id, body),
    });
    // Legacy SSE negotiates its message endpoint inside the stream, so its path
    // is unknowable here and the exemption has to widen to the origin.
    // Streamable HTTP sends everything to the configured URL, so the path rule
    // is exact there and same-origin OAuth stays bounded (and guarded).
    const isMcpEndpoint = exemptMcpEndpoint(
      () => this.getServerUrl(),
      () => this.transportConfig?.type === "sse",
    );
    const getOverrides = () => this.oauthManager?.getEndpointOverrides();
    const withOverrides = withOAuthEndpointOverrides(
      oauthBase
        ? routeOAuthRequests(transportBase, oauthBase, isMcpEndpoint)
        : transportBase,
      getOverrides,
    );
    // #2985: the server's custom headers reach the transport through its
    // `requestInit`, which this chain never sees — so the OAuth requests the
    // manager makes itself went out without them, and a header-routed
    // deployment answered discovery, registration and the token request from
    // the wrong environment. Applied to the auth chain only (the transport
    // chain already carries them) and to the MCP server's own origin only.
    // Read per request, from the settings the open transport was built with
    // while there is one — a live settings save does not reach the transport
    // until the next connect, and OAuth must not move to the new environment
    // ahead of the MCP requests it authorizes.
    //
    // Applied twice, at both ends of the chain. Innermost, because the compat
    // wrapper issues probe requests of its own from below everything above it.
    // Outermost (where `effectiveAuthFetch` is assigned), because the tracker
    // snapshots a request's headers as it receives them, and the Network log
    // should show the headers that were sent. The second application is a
    // pass-through: a header already on the request is never set again.
    const withCustomHeaders = (fetchFn: typeof fetch) =>
      withServerOriginHeaders(
        fetchFn,
        () => this.getServerUrl(),
        // Chosen on whether a transport exists, not on whether it has a
        // snapshot: one built with no settings has none, and must not fall
        // through to headers saved since.
        () =>
          (this.baseTransport ? this.transportSettings : this.serverSettings)
            ?.headers,
      );
    const authWithOverrides = withCustomHeaders(
      oauthBase
        ? withOAuthEndpointOverrides(oauthBase, getOverrides)
        : withOverrides,
    );
    // #2172: recover discovery when a plain OAuth 2.0 authorization server
    // publishes RFC 8414 metadata at `/.well-known/openid-configuration`, which
    // the SDK validates as an OpenID provider document and rejects. Wraps the
    // *base* fetch for the same reason the overrides above do: the SDK also
    // runs discovery from inside the transport, which is handed `this.fetchFn`
    // directly, so a reconnect with an existing auth provider would otherwise
    // still hit the upstream failure. The substituted response is stamped with
    // `COMPAT_SOURCE_HEADER` so a captured entry names the URL its body came
    // from rather than appearing to be a 200 from the RFC 8414 path.
    // The transport chain is bounded too, but only for the requests on it that
    // are *not* MCP traffic — the OAuth work the SDK runs from inside the
    // transport on the 401/refresh path, which otherwise waits out the SDK's
    // incidental per-request timeout and reports a bare `Request timed out`
    // naming no endpoint (Copilot). The MCP endpoint itself is exempt, and the
    // predicate fails open: a long-running tool call withholding its response
    // headers for minutes, or an SSE body that stays open, must never be timed
    // here. Deadline innermost, for the same reason as the auth chain below.
    this.fetchFn = withRfc8414OidcCompat(
      withOAuthRequestTimeout(
        withOverrides,
        DEFAULT_OAUTH_REQUEST_TIMEOUT_MS,
        isMcpEndpoint,
      ),
    );
    // #2319: the auth chain is composed separately so the deadline sits
    // *inside* the compat wrapper. Reusing `this.fetchFn` as the base would put
    // it outside, and then a stalled OIDC probe would be reported under the
    // URL of the RFC 8414 request that preceded it — defeating the whole point
    // of naming the endpoint — while every probe in the loop shared that one
    // request's budget (Copilot). Innermost here matches the CLI's
    // `storedAuthFetch`. It also passes no `isExempt`, unlike the transport
    // chain above: every request on this chain is OAuth work, so there is
    // nothing here to exempt.
    this.effectiveAuthFetch = withCustomHeaders(
      this.buildEffectiveAuthFetch(
        withRfc8414OidcCompat(withOAuthRequestTimeout(authWithOverrides)),
      ),
    );

    this.sessionId = options.sessionId;

    // Merge OAuth config with environment components; create internal OAuth manager (owns config)
    if (options.oauth || options.environment.oauth) {
      const oauthConfig: OAuthManagerConfig = {
        // Environment components (storage, navigation, redirectUrlProvider)
        ...options.environment.oauth,
        // Config values (clientId, clientSecret, clientMetadataUrl, scope)
        ...options.oauth,
      };
      this.oauthManager = new OAuthManager({
        getServerUrl: () => this.getServerUrl(),
        effectiveAuthFetch: this.effectiveAuthFetch,
        getEventTarget: () => this,
        onBeforeOAuthRedirect: (sessionId: string) => {
          this.sessionId = sessionId;
          this.saveSession();
          return Promise.resolve();
        },
        initialConfig: oauthConfig,
        logger: this.logger,
        enterpriseManagedAuth: options.enterpriseManagedAuth,
        installEnterpriseManagedAuth: options.installEnterpriseManagedAuth,
        dispatchOAuthComplete: (detail) =>
          this.dispatchTypedEvent("oauthComplete", detail),
        dispatchOAuthAuthorizationRequired: (detail) =>
          this.dispatchTypedEvent("oauthAuthorizationRequired", detail),
        dispatchOAuthError: (detail) =>
          this.dispatchTypedEvent("oauthError", detail),
      });
    }

    // Transport is created in connect() (single place for create / wrap / attach).

    // Build client capabilities
    const clientOptions: {
      capabilities?: ClientCapabilities;
      versionNegotiation?: VersionNegotiationOptions;
      inputRequired?: InputRequiredOptions;
      listMaxPages?: number;
    } = {
      // Bound the SDK's auto-aggregate with the SAME constant the #1909 salvage
      // re-walks use, so the strict path and its fallback cannot drift apart.
      // This is the SDK's own default today; setting it explicitly is what makes
      // the shared value a fact rather than a copied guess.
      listMaxPages: LIST_MAX_PAGES,
      // Per-server protocol era (SEP §7.8), threaded from config via
      // `eraToVersionNegotiation` and defaulted to `{ mode: "legacy" }` in the
      // constructor. "legacy" keeps the wire byte-identical to a 2025 client;
      // "auto"/"modern" opt into 2026-era negotiation (#1626).
      versionNegotiation: this.versionNegotiation,
      // Drive MRTR (SEP-2322) manually instead of letting the SDK auto-fulfil
      // and hide the retry loop (#1704). Unconditional and safe on every era:
      // legacy servers never return `input_required`, so this is a no-op there;
      // on modern connections the three multi-round-trip methods opt in via
      // `allowInputRequired` in `requestWithInputRequired`, and no other method
      // can receive an `input_required` result. The negotiated era is unknown
      // at construction time, so gating here is impossible anyway.
      inputRequired: { autoFulfill: false },
    };
    const capabilities: ClientCapabilities = {};
    if (this.sample) {
      capabilities.sampling = {};
    }
    // Handle elicitation capability with mode support
    if (this.elicit) {
      const elicitationCap: NonNullable<ClientCapabilities["elicitation"]> = {};

      if (this.elicit === true) {
        // Backward compatibility: `elicit: true` means form support only
        elicitationCap.form = {};
      } else {
        // Explicit mode configuration
        if (this.elicit.form) {
          elicitationCap.form = {};
        }
        if (this.elicit.url) {
          elicitationCap.url = {};
        }
      }

      // Only add elicitation capability if at least one mode is enabled
      if (Object.keys(elicitationCap).length > 0) {
        capabilities.elicitation = elicitationCap;
      }
    }
    // Advertise roots capability if roots option was provided (even if empty array)
    if (this.roots !== undefined) {
      capabilities.roots = { listChanged: true };
    }
    if (this.receiverTasks) {
      const requests: NonNullable<
        NonNullable<ClientCapabilities["tasks"]>["requests"]
      > = {};
      if (capabilities.sampling) requests.sampling = { createMessage: {} };
      if (capabilities.elicitation) requests.elicitation = { create: {} };
      capabilities.tasks = {
        list: {},
        cancel: {},
        ...(Object.keys(requests).length > 0 && { requests }),
      };
    }
    // Assemble the advertised-extensions map from one builder (the single
    // source of truth), instead of ad-hoc per-extension spreads. It layers the
    // registry defaults (with any user overrides from `advertisedExtensions`)
    // and the auth-mode-driven EMA extension. The Tasks entry defaults to
    // advertised, so the map is non-empty and `capabilities.extensions` is
    // always attached — the modern Tasks extension (SEP-2663) must ride every
    // modern request envelope for a server to legally return a `CreateTaskResult`
    // (harmless on legacy, where extensions are ignored). (#1738)
    const advertisedExtensions = buildClientExtensions({
      enterpriseManaged: options.oauth?.enterpriseManaged ?? false,
      advertised: this.advertisedExtensions,
      // Only a client that can render Apps claims the UI extension by default
      // (#2403). An app-elicitation renderer is itself a claim to host an App,
      // so supplying one implies it.
      rendersApps:
        options.rendersApps === true ||
        this.appElicitationRenderer !== undefined,
      // Read off the built `capabilities.elicitation.form` rather than
      // re-deriving from `options.elicit`: the nested MCP Apps `elicitation`
      // setting must never be advertised without the core form capability it
      // extends, and two derivations of the same fact can drift. Disabling form
      // elicitation therefore drops both, as the contract requires. (#1854)
      appElicitation:
        this.appElicitationRenderer !== undefined &&
        capabilities.elicitation?.form !== undefined,
    });
    if (Object.keys(advertisedExtensions).length > 0) {
      capabilities.extensions = {
        ...capabilities.extensions,
        ...advertisedExtensions,
      };
    }
    clientOptions.capabilities = capabilities;
    this.clientCapabilities = capabilities;
    // Read off the built capability object rather than re-deriving from
    // `options.roots`: the gate and the advertisement must agree, and two
    // independent derivations of the same fact can drift (a `readonly` field is
    // assignable anywhere in the constructor).
    this.rootsCapabilityAdvertised = capabilities.roots !== undefined;
    this.elicitationCapabilityAdvertised =
      capabilities.elicitation !== undefined;
    this.samplingCapabilityAdvertised = capabilities.sampling !== undefined;
    this.tasksCapabilityAdvertised = capabilities.tasks !== undefined;
    this.urlElicitationCapabilityAdvertised =
      capabilities.elicitation?.url !== undefined;
    this.rootsListChangedCapabilityAdvertised =
      capabilities.roots?.listChanged === true;

    this.clientInfo = options.clientIdentity ?? {
      name: corePackageJson.name.split("/")[1] ?? corePackageJson.name,
      version: corePackageJson.version,
    };
    this.client = new Client(
      this.clientInfo,
      Object.keys(clientOptions).length > 0 ? clientOptions : undefined,
    );
    this.annotateSdkRequestErrors(this.client);
    if (this.tasksCapabilityAdvertised) {
      this.bindReceiverTasks();
    }
  }

  /**
   * Decorate the SDK Client's `request` so a per-request timeout rejects with
   * the connection's state at that moment instead of a bare `Request timed
   * out` (#2318), and a `429` rejects as rate limiting with the server's
   * `Retry-After` instead of a bare `Error POSTing to endpoint` (#2442).
   *
   * `Protocol.request` is the one funnel every SDK verb goes through —
   * `listTools`, `callTool`, `readResource`, the handshake's `initialize`,
   * and this class's own raw `client.request` calls all reach the wire
   * through it — so decorating it here covers the whole surface without a
   * `catch` at each of the several dozen call sites, and covers the next
   * verb added without anyone remembering to. The SDK offers no hook on the
   * rejection path: the timeout error is constructed and thrown inside
   * `request()` itself.
   *
   * Replaced on the instance rather than through a subclass because
   * `request` is declared with two overloads (spec method with a keyed
   * result, custom method with an explicit schema), and an `override` would
   * have to restate both against types that move with every SDK release. One
   * implementation signature serves both at runtime; the single cast on the
   * way back is what the overloads cost.
   */
  private annotateSdkRequestErrors(client: Client): void {
    type SdkRequest = Client["request"];
    const sdkRequest: SdkRequest = client.request.bind(client);
    const decorated = async (
      ...args: Parameters<SdkRequest>
    ): Promise<unknown> => {
      try {
        return await sdkRequest(...args);
      } catch (err) {
        throw this.annotateRequestError(err, args[0].method);
      }
    };
    client.request = decorated as SdkRequest;
  }

  /**
   * The one place a failed request's error is decorated, shared by the SDK
   * funnel above and the raw-wire channel that bypasses it (modern-era tool
   * calls and task operations), so a caller sees the same error whichever
   * path its request took: a timeout with the connection's state (#2318), a
   * `429` named as rate limiting (#2442), our own reply for one over the size
   * limit as that error, anything else untouched.
   */
  private annotateRequestError(err: unknown, method: string): unknown {
    const overLimit = oversizedReplyError(err);
    if (overLimit) return overLimit;
    return annotateRateLimit(
      annotateRequestTimeout(err, method, this.getConnectionDiagnostics()),
      method,
    );
  }

  /**
   * @param base - the composed OAuth-path fetch, deadline innermost (#2319).
   *
   * Passed in rather than read off `this.fetchFn` because the two chains are
   * bounded on different terms, not because one of them is unbounded. Both
   * carry a deadline; the transport chain additionally exempts the MCP endpoint
   * (`exemptMcpEndpoint`), since its bodies are streams meant to stay open and
   * a long-running tool call may withhold its headers for minutes. Reusing it
   * here would extend that exemption to the OAuth manager's own requests — and
   * an authorization server published at the MCP endpoint's path would then go
   * unbounded on the one chain that exists to bound it.
   *
   * The SDK's transport-internal discovery (the 401/refresh path) is covered by
   * the transport chain's own deadline, not by this one.
   */
  private buildEffectiveAuthFetch(base: typeof fetch): typeof fetch {
    // Capture auth response bodies (OAuth discovery, DCR, token exchange) so
    // they're inspectable in the Network tab. Token-exchange responses carry
    // `access_token` / `refresh_token`; the Network UI masks those (and other
    // known secret fields) behind a click-to-reveal toggle so they aren't
    // surfaced at a glance during a screen-share. Masking is a display
    // concern, kept in the UI layer rather than mutating the captured entry,
    // so the raw body stays available for the user who explicitly reveals it;
    // sinks that write an entry elsewhere redact it first (#3023).
    return createFetchTracker(base, {
      trackRequest: (entry) =>
        this.dispatchFetchRequest({ ...entry, category: "auth" }),
      updateResponseBody: (id, body) =>
        this.dispatchFetchRequestBodyUpdate(id, body),
    });
  }

  private createMessageTrackingCallbacks(): MessageTrackingCallbacks {
    const failRequest = (id: RequestId, error: unknown): void => {
      if (this.outstandingRequests.delete(id)) {
        this.dispatchConnectionDiagnosticsChange();
      }
      // The request's log entry is resolved too: no response frame is
      // coming for it, so without this it reads "Pending" forever — even
      // when the server answered with a definitive HTTP refusal (#2721).
      this.dispatchTypedEvent("requestFailed", {
        id,
        reason: describeSendFailure(error),
      });
    };
    return {
      trackRequest: (message: JSONRPCRequest, origin: MessageOrigin) => {
        if (origin === "client") {
          this.takeRequestIdClaim(message);
          this.outstandingRequests.set(message.id, {
            id: message.id,
            method: message.method,
            sentAt: Date.now(),
          });
          this.dispatchConnectionDiagnosticsChange();
        }
        const entry: MessageEntry = {
          id: crypto.randomUUID(),
          timestamp: new Date(),
          direction: "request",
          origin,
          // The Protocol tab records an `events/subscribe` with its webhook
          // signing secret masked (#3031); the sent message keeps it.
          message: redactSubscribeSecret(message),
        };
        this.dispatchTypedEvent("message", entry);
      },
      trackSendFailure: (message: JSONRPCRequest, error: unknown) => {
        // A send that failed because the request timed out is not a send
        // that failed: the browser's remote transport awaits the response
        // inside `send`, so its relay timeout surfaces here — the request
        // reached the server and went unanswered, which is the state to
        // keep reporting. Every other failure means the frame never reached
        // the wire, and leaving it would report a request the server never
        // saw as unanswered, in every timeout message and Connection Info
        // row, until the session resets (#2318).
        if (isRequestTimeoutError(error)) return;
        // The SDK's 429 error carries no headers; this is the one point that
        // knows which request it failed, so it is where that request's own
        // `Retry-After` goes onto it (#2442).
        attachRetryAfter(error, this.rateLimits.take(message.id));
        failRequest(message.id, error);
      },
      trackResponse: (
        message: JSONRPCResultResponse | JSONRPCErrorResponse,
        origin: MessageOrigin,
      ) => {
        // A response to one of OUR requests closes that id's correlation entry
        // and becomes the method's most recent answer (#1953). The transport
        // only tracks responses that carry an id, but the JSON-RPC types leave
        // it optional for an error frame the server couldn't attribute — such a
        // frame answers no specific request, so it is skipped.
        const responseId = message.id;
        // Our own stand-in for a reply over the size limit: the server sent no
        // such response, so the log records a request that failed, as it does
        // for an over-limit JSON reply.
        const overLimit = oversizedReplyError(message);
        if (overLimit && responseId !== undefined) {
          failRequest(responseId, overLimit);
          return;
        }
        if (origin === "server" && responseId !== undefined) {
          const method = this.outstandingRequests.get(responseId)?.method;
          this.outstandingRequests.delete(responseId);
          if (method !== undefined) {
            this.lastAnsweredRequestByMethod.set(method, responseId);
            this.lastResponse = { method, receivedAt: Date.now() };
          }
          this.dispatchConnectionDiagnosticsChange();
        }
        const entry: MessageEntry = {
          id: crypto.randomUUID(),
          timestamp: new Date(),
          direction: "response",
          origin,
          message,
        };
        this.dispatchTypedEvent("message", entry);
      },
      trackNotification: (
        message: JSONRPCNotification,
        origin: MessageOrigin,
      ) => {
        if (origin === "server") {
          this.dispatchTaskProgress(message);
          this.noteSubscriptionAck(message);
        }
        const entry: MessageEntry = {
          id: crypto.randomUUID(),
          timestamp: new Date(),
          direction: "notification",
          origin,
          message,
        };
        this.dispatchTypedEvent("message", entry);
      },
    };
  }

  private dispatchTaskProgress(message: JSONRPCNotification): void {
    if (message.method !== "notifications/progress") return;
    const params = message.params as Progress & {
      progressToken?: ProgressToken;
    };
    const progressToken = params.progressToken;
    if (progressToken === undefined) return;
    // Re-arm any pending raw request's timeout on progress because a
    // long-running immediate modern call that keeps reporting progress must
    // not time out (same contract as the SDK path's resetTimeoutOnProgress).
    this.rawWire.noteProgress(progressToken);
    const taskIds = this.taskProgress.route(progressToken);
    if (taskIds === undefined) return;
    if (this.progress) this.dispatchTypedEvent("progressNotification", params);
    for (const taskId of taskIds)
      this.dispatchTypedEvent("requestorTaskProgress", {
        taskId,
        progress: params,
      });
  }

  private attachTransportListeners(baseTransport: Transport): void {
    baseTransport.onclose = () => {
      // An explicit disconnect() owns the teardown and will set the canonical
      // status + fire `disconnect` itself. Defer to it so the event fires
      // exactly once whether or not the SDK calls onclose synchronously inside
      // close() — without this, an onclose that runs while status is held at
      // "error" would fire `disconnect`, then disconnect()'s own guard would
      // fire it again (#1490 re-review).
      if (this.disconnecting) return;
      // A handshake-time close belongs to the awaited connect() failure path;
      // changing status here races ahead of its catch and briefly reports disconnected.
      if (this.status === "connecting") return;
      // Already fully torn down — nothing to do (avoids a duplicate
      // `disconnect` event after an explicit disconnect()).
      if (this.status === "disconnected") return;
      // Do NOT let a trailing `onclose` downgrade a crash's "error" status to
      // "disconnected". On a real mid-session crash many SDK transports fire
      // BOTH `onclose` and `onerror` in a transport-dependent order; with the
      // old `!== "disconnected"` guard the final status differed by ordering
      // ("disconnected" when onerror landed first, "error" when onclose did).
      // Treating "error" as terminal here makes "error" the canonical resting
      // status in both orderings (#1490). We still emit the `disconnect` event
      // below so session-teardown consumers fire identically either way; only
      // the persistent status value is held at "error".
      if (this.status !== "error") {
        this.status = "disconnected";
        this.dispatchTypedEvent("statusChange", this.status);
      }
      // A mid-session crash ends the connection without going through
      // `disconnect()`, so drop anything the server had queued with us — the
      // same reasoning as the `connect()` failure path. Cleared before the
      // `disconnect` event so a consumer reading the queue while handling it
      // sees it empty. `disconnect()` clears at the same point, but batches its
      // change events with the rest of its teardown dispatches — so on that
      // path the *events* land just after its `disconnect`, not before.
      this.clearAndAnnouncePendingPeerRequests();
      // Same for what *we* asked the server. The SDK's chained `_onclose`
      // settles its own `_responseHandlers`, but the raw-wire map (the modern
      // `tasks/*` frames its era gate refuses to route) is ours and it doesn't
      // know about it — so a Tasks-tab poll in flight when the server dies
      // would otherwise wait out its own 30s timeout and blame the timeout for
      // a crash. Rejecting a settled promise is a no-op and the helper clears
      // the map, so this can't double-settle with `disconnect()`.
      // onclose is synchronous; this best-effort async cleanup owns and logs failures.
      void this.closeTaskSessionBestEffort();
      this.rejectPendingRawWireRequests("Connection closed");
      this.dispatchTypedEvent("disconnect");
    };
    baseTransport.onerror = (error: Error) => {
      // Suppress ONLY the handshake case. These listeners are attached before
      // the handshake runs (see connect()), so an SDK transport that reports a
      // connect-time error via `onerror` — in addition to rejecting connect()
      // — would otherwise dispatch the `error` event for a failure the awaited
      // connect() rejection already surfaces, double-reporting it. "connecting"
      // is precisely that state: the only one with a pending awaited connect()
      // that will reject.
      //
      // We deliberately do NOT guard on `!== "connected"`: on a real
      // mid-session crash many transports fire BOTH `onclose` and `onerror`,
      // and the order is transport-dependent. If `onclose` lands first it flips
      // status to "disconnected", so a "connected"-only guard would swallow the
      // reason that the trailing `onerror` carries (its sole surface). Firing
      // from any non-"connecting" state captures the reason regardless of
      // ordering.
      if (this.status === "connecting") return;
      // A user-requested teardown is not a failure (#2817). Closing a
      // Streamable HTTP transport aborts its standalone GET stream, and that
      // abort reaches here as an AbortError just after disconnect() has
      // settled "disconnected" — so the TUI showed "error" for a disconnect
      // the user asked for. Ignore anything raised while disconnect() owns the
      // teardown, or by a transport the client has since released
      // (disconnect() and dropCachedTransport() null `baseTransport`, and a
      // reconnect replaces it). A crash keeps its error: `onclose` leaves
      // `baseTransport` in place, so the trailing `onerror` still lands below.
      if (this.disconnecting || this.baseTransport !== baseTransport) return;
      // A deterministic HTTP refusal of a POST is a refused REQUEST, not a
      // failed connection (#2776). The SDK's StreamableHTTP `_send` reports it
      // here and then rethrows it to the sender, so the request's rejection
      // already surfaces it, and #2722's listen refusal settles its own stream
      // status from that rejection. Flipping the client to "error" here made
      // that status unreachable on the Node transport. The classifier matches
      // only the code the SDK throws from its POST path, so a failure with no
      // other surface (a dropped stream or connection, a 5xx) and every other
      // auth failure still land below.
      if (subscriptionListenRefusal(error) !== undefined) return;
      // Nor is a refused standalone GET (#3422): the server offers no
      // notification stream, and requests still work over POST. "error" here
      // made the connect-time lists read as empty without being sent. The
      // refusal stays visible in the request log.
      if (isNotificationStreamRefusal(error)) return;
      // So is a step-up challenge (#3259): the token is live and covers the
      // rest of the session, and the request's own rejection carries the
      // challenge into `withDirectAuthRecovery`. "error" here cleared every
      // managed list while the user was still deciding, and a declined step-up
      // left a working connection marked broken.
      if (isRequestStepUpChallenge(error)) return;
      // Nor is a reply over the size limit: only its body was refused, and the
      // request's rejection says so. "error" here made mcpdo open a new session.
      if (error instanceof ResponseTooLargeError) return;
      const fail = (): void => {
        this.status = "error";
        this.dispatchTypedEvent("statusChange", this.status);
        this.dispatchTypedEvent("error", error);
      };
      // A 401 to a request whose sender can refresh the token is not a failure
      // until that has been tried (#3317).
      if (this.usesDirectAuthRecovery() && isRequestTokenRefusal(error)) {
        this.holdTokenRefusal(error, () => {
          // The session may have ended while the recovery ran.
          if (
            this.status === "connected" &&
            !this.disconnecting &&
            this.baseTransport === baseTransport
          )
            fail();
        });
        return;
      }
      fail();
    };
  }

  /**
   * Keep a refused request's 401 from failing the connection until the request
   * has had its recovery: `report` runs when {@link withDirectAuthRecovery}
   * settles it unrecovered, and never runs when the recovery worked.
   *
   * The SDK reports the 401 here and then rejects the request with it, so a
   * request that recovers claims it within the same task. One that does not
   * (a notification, `subscriptions/listen`) leaves it unclaimed, and it is
   * reported on the next.
   */
  private holdTokenRefusal(
    error: AuthChallengeError,
    report: () => void,
  ): void {
    const timer = setTimeout(() => this.settleTokenRefusal(error, false), 0);
    this.heldTokenRefusals.set(error, { report, timer });
  }

  /** The rejected request that carried `error` is recovering from it. */
  private claimTokenRefusal(error: unknown): void {
    clearTimeout(this.heldTokenRefusals.get(error)?.timer);
  }

  private settleTokenRefusal(error: unknown, recovered: boolean): void {
    const held = this.heldTokenRefusals.get(error);
    if (!held) return;
    this.heldTokenRefusals.delete(error);
    clearTimeout(held.timer);
    if (!recovered) held.report();
  }

  /**
   * Build RequestOptions for SDK client calls (timeout, resetTimeoutOnProgress, onprogress).
   * When timeout is unset, SDK uses DEFAULT_REQUEST_TIMEOUT_MSEC (60s).
   *
   * When progress is enabled, we pass a per-request onprogress so the SDK routes progress and
   * runs timeout reset. The SDK injects progressToken: messageId; we do not expose the caller's
   * token to the server. We collect it from metadata and inject it into dispatched progressNotification
   * events only, so listeners can correlate progress with the request that triggered it.
   *
   * @param progressToken Optional token from request metadata; injected into progressNotification
   * events when provided (not sent to server).
   */
  /**
   * Merge per-call metadata with this client's `defaultMetadata` (from
   * `InspectorClientOptions.defaultMetadata`, set from
   * `InspectorServerSettings.metadata`). Call-time keys override defaults.
   * Returns `undefined` when the combined map is empty so callers can skip
   * injecting an empty `_meta` field.
   */
  private mergeMeta(
    callMetadata?: RequestMetadata,
  ): RequestMetadata | undefined {
    const defaults = this.defaultMetadata;
    // Modern-era per-request log level (#1629): stamp the opt-in `_meta` key on
    // every request so the server emits `notifications/message` on this
    // request's stream. Gated on the negotiated era — legacy servers use
    // `logging/setLevel` instead, so we never stamp it there. Placed before the
    // call-time keys so an explicit per-call `logLevel` (if ever passed) wins.
    const logMeta =
      this.protocolEra === "modern" && this.modernLogLevel
        ? { [LOG_LEVEL_META_KEY]: this.modernLogLevel }
        : undefined;
    const merged = {
      ...(defaults ?? {}),
      ...(logMeta ?? {}),
      ...(callMetadata ?? {}),
    };
    // Reserved members carry their own schemas even though the rest of `_meta`
    // is arbitrary JSON, and one bad reserved value makes a conforming server
    // reject the whole request. See `dropInvalidReservedMeta`.
    const sanitized = dropInvalidReservedMeta(merged, this.logger);
    return Object.keys(sanitized).length > 0 ? sanitized : undefined;
  }

  /**
   * The `progressToken` a caller stamped on its request metadata, when it is
   * one the SDK will accept.
   *
   * This governs only **callback correlation** — whether the client wires up an
   * `onprogress` for the request. Keeping an invalid value off the **wire** is
   * a separate concern handled in {@link mergeMeta}, which deletes the member
   * from the outgoing `_meta` so a conforming server is never sent something
   * `ProgressTokenSchema` rejects. The two use the same {@link isProgressToken}
   * predicate, so they cannot disagree about what counts as valid.
   */
  private progressTokenOf(
    metadata: RequestMetadata | undefined,
  ): ProgressToken | undefined {
    const token = metadata?.progressToken;
    return isProgressToken(token) ? token : undefined;
  }

  private getRequestOptions(
    progressToken?: ProgressToken,
    signal?: AbortSignal,
  ): RequestOptions {
    const opts: RequestOptions = {
      resetTimeoutOnProgress: this.resetTimeoutOnProgress,
    };
    if (this.requestTimeout !== undefined) {
      opts.timeout = this.requestTimeout;
    }
    // When provided, aborting this signal cancels the request and rejects it
    // (#1458). The SDK picks the wire signal from the transport: an aborted
    // per-request SSE stream on a 2026-era Streamable HTTP connection, and
    // `notifications/cancelled` everywhere else (#2140). The per-call `signal`
    // is combined with any ambient request signal (#1783) so a caller
    // disconnect aborts the request even for methods that pass no signal of
    // their own.
    const effectiveSignal = combineAbortSignals(
      signal,
      this.ambientRequestSignal,
    );
    if (effectiveSignal) {
      opts.signal = effectiveSignal;
    }
    if (this.progress) {
      const token = progressToken;
      const onprogress: ProgressCallback = (progress: Progress) => {
        const payload: Progress & { progressToken?: ProgressToken } = {
          ...progress,
          ...(token != null && { progressToken: token }),
        };
        this.dispatchTypedEvent("progressNotification", payload);
      };
      opts.onprogress = onprogress;
    }
    return opts;
  }

  /**
   * {@link getRequestOptions} plus the per-call `cacheMode` for the SDK's
   * cacheable verbs (the high-level `client.listTools()` / `listPrompts()` /
   * `listResources()` / `listResourceTemplates()` used by the `listAll*`
   * aggregate methods below). `cacheMode` is only honored by those wrappers —
   * the single-page `client.request` path ignores it — so it lives here rather
   * than in `getRequestOptions`. Omitted when unset so the SDK default
   * (`'use'`) applies.
   */
  private getCacheableRequestOptions(
    cacheMode?: CacheMode,
  ): CacheableRequestOptions {
    const opts: CacheableRequestOptions = this.getRequestOptions();
    if (cacheMode !== undefined) {
      opts.cacheMode = cacheMode;
    }
    return opts;
  }

  /**
   * Build the `params` for the aggregate `listAll*` verbs: merge call metadata
   * with `defaultMetadata` and wrap as `{ _meta }`, or `undefined` when empty
   * (so the SDK skips an empty `_meta`). Shared by all four `listAll*` methods
   * so the merge/omit branch is defined once.
   */
  private aggregateListParams(
    metadata?: RequestMetadata,
  ): { _meta: RequestMetadata } | undefined {
    const effectiveMeta = this.mergeMeta(metadata);
    return effectiveMeta ? { _meta: effectiveMeta } : undefined;
  }

  private isHttpOAuthConfig(): boolean {
    const serverType = getServerTypeFromConfig(this.transportConfig);
    return (
      (serverType === "sse" || serverType === "streamable-http") &&
      !!this.oauthManager
    );
  }

  /** Install package-owned receiver handlers for the current SDK client. */
  private bindReceiverTasks(): void {
    this.taskReceiverBinding?.close();
    this.taskReceiverBinding = null;
    const client = this.client;
    if (!client || !this.tasksCapabilityAdvertised) return;
    const methods = {
      "sampling/createMessage": this.samplingCapabilityAdvertised,
      "elicitation/create": this.elicitationCapabilityAdvertised,
    };
    const ttlMs = this.receiverTaskTtlMs;
    const binding = bindTaskReceiver(client, {
      methods,
      ttlMs,
      sampling: async (request, context) => {
        const result = await this.enqueuePendingSample(
          {
            method: "sampling/createMessage",
            params: paramsWithRelatedTask(request.params, context.taskId),
          } as CreateMessageRequest,
          "server-request",
          context.signal,
        );
        return toJsonValue(result) as Readonly<Record<string, TasksJsonValue>>;
      },
      elicitation: async (request, context) => {
        const result = await this.enqueuePendingElicitation(
          {
            method: "elicitation/create",
            params: paramsWithRelatedTask(request.params, context.taskId),
          } as ElicitRequest,
          "server-request",
          context.signal,
        );
        return toJsonValue(result) as Readonly<Record<string, TasksJsonValue>>;
      },
      onError: (error, context) =>
        this.logger.error({ error, ...context }, "ext-tasks receiver error"),
    });
    this.taskReceiverBinding = binding;
  }

  private closeTaskReceiver(): void {
    this.taskReceiverBinding?.close();
    this.taskReceiverBinding = null;
  }

  /**
   * Drop the cached MCP transport without a full disconnect() teardown.
   * Used when a pre-auth connect failed or tokens arrived after an unauthenticated
   * transport was created, so the next connect() can attach authProvider.
   */
  private async dropCachedTransport(): Promise<void> {
    if (!this.baseTransport && !this.transport) {
      this.transportHasAuthProvider = false;
      return;
    }
    try {
      await this.client?.close();
    } catch {
      // Ignore errors on close
    }
    this.baseTransport = null;
    this.transport = null;
    this.transportSettings = undefined;
    this.transportHasAuthProvider = false;
  }

  /** Register ordinary server→client request handlers before the handshake. */
  private registerPeerRequestHandlers(): void {
    if (!this.client) return;
    if (this.samplingCapabilityAdvertised) {
      this.client.setRequestHandler("sampling/createMessage", (request) =>
        this.enqueuePendingSample(request, "server-request"),
      );
    }
    if (this.elicitationCapabilityAdvertised) {
      this.client.setRequestHandler("elicitation/create", (request, context) =>
        this.enqueuePendingElicitation(
          request,
          "server-request",
          context.mcpReq?.signal,
        ),
      );
    }
    if (this.rootsCapabilityAdvertised) {
      this.client.setRequestHandler("roots/list", async () => ({
        roots: this.roots ?? [],
      }));
    }
  }

  /**
   * Register the inbound *notification* handlers that depend on nothing but
   * constructor-set state, and so belong before the handshake for the same
   * reason as {@link registerPeerRequestHandlers} (#1797).
   *
   * `notifications/roots/list_changed` is the only one — and note it is a
   * **client**→server notification in the spec (`ClientNotification`): we send
   * it from {@link setRoots}, servers do not normally send it to us. This
   * inbound handler is defensive coverage for a non-conformant or experimental
   * server, and its body dispatches `rootsChange` with our own already-known
   * roots, i.e. a refresh signal carrying no new data. It sits here for
   * consistency with the request handlers — it gates on no server capability,
   * so there is nothing to wait for, and an unhandled notification is dropped
   * silently by the SDK (no wire error) rather than answered `-32601`.
   *
   * The remaining listChanged handlers gate on `this.capabilities`, which is
   * not populated until `fetchServerInfo()` runs, so they stay in `connect()`.
   */
  private registerPeerNotificationHandlers(): void {
    /* v8 ignore next -- unreachable: the sole caller is connect(), past its
       `if (!this.client) throw`; the guard exists only to narrow the type. */
    if (!this.client) return;
    this.client.setNotificationHandler(
      "notifications/roots/list_changed",
      async () => {
        // Re-dispatch our already-known roots as a refresh signal for the UI —
        // the payload carries no new data (see the note on ownership above).
        // Copied, as `setRoots` and `getRoots()` do: a listener must not be
        // able to push into the list we advertise.
        this.dispatchTypedEvent("rootsChange", [...(this.roots ?? [])]);
      },
    );
  }

  /**
   * Reset the modern listen-stream cluster: the subscribed set, the stream
   * state derived from it, and the reconnect machinery that reports on it.
   *
   * One helper because these move together — the rest of the file derives the
   * stream's `active` from `subscribedResources.size > 0`, so clearing one
   * without the other leaves a combination those readers treat as impossible,
   * and a surviving `modernReconnectAttempts` makes a *new* session's first
   * drop back off as if it were the old session's nth. Both axes are announced:
   * every other mutation of the set dispatches, and so does the stream state.
   *
   * Closes the stream itself, best-effort. `disconnect()` is the obvious caller
   * with a live one, but not the only one: an `onerror` without an `onclose`
   * leaves the transport up, and `connect()` then reuses it — so the reference
   * dropped here can be the last one to a stream still open on the server.
   */
  private resetSubscriptionStream(): void {
    const closing = this.modernSubscription;
    this.subscribedResources.clear();
    this.modernListenGeneration++;
    this.clearModernReconnectTimer();
    this.modernReconnectAttempts = 0;
    this.modernNeverAcknowledged = false;
    this.modernListenRefusal = null;
    this.modernSubscription = null;
    this.eventsListChangedHonored = false;
    // Announced only once both have moved: a listener that ran between them
    // would see an empty set with an `active` stream — the combination this
    // helper exists to prevent, so its own dispatches must not expose it.
    this.setModernStreamState(INACTIVE_SUBSCRIPTION_STREAM_STATE);
    this.dispatchSubscriptionsChange();
    // After the dispatches, so the ordering above is unaffected, and
    // fire-and-forget because nothing downstream depends on it. That is also
    // why the wrapping matters here in a different way than at the awaited
    // sites: the `void` means a failure cannot reach the caller at all — so it
    // cannot cut `disconnect()`'s straight-line teardown short — and what it
    // would do instead is go unhandled, which ends a Node process by default.
    if (closing) void closeSubscriptionBestEffort(closing);
  }

  /**
   * Drop the session-scoped state a *new* session would misread — anything the
   * next server could be told about, or that would change how we treat its
   * traffic. State that only needs settling on the way out (the peer-request
   * queues, the raw-wire map, the in-flight tool call) is not reset here — the
   * in-flight tool call because `callTool`'s own `finally` releases it once the
   * SDK rejects it, the other two because they are settled *end*-clean, by
   * `disconnect()` and the crash path, so that a consumer handling the
   * `disconnect` event already sees them empty. That is a difference in when,
   * not in whether: the routes out do not cover every route *in* (an `onerror`
   * without an `onclose` runs neither), so `connect()` sweeps those two beside
   * this call as a backstop — see the comment there.
   *
   * `disconnect()` touches all of this on the way out too — two members through
   * the same helpers, three hand-rolled in both places — so a sixth member
   * added here has to be added there as well. One of the three is *paired*
   * rather than duplicated: `modernLogLevel` is re-derived here and blanked
   * there, deliberately (see the comment at that site). It is not the only
   * way a session ends — a crash, or a failed connect the caller retries on
   * this same instance (the auth-recovery path), both leave it behind. Called
   * start-clean from `connect()` so every route in is covered.
   *
   * The task receiver binding is session-owned too: closing it aborts pending
   * callbacks, drops package-owned records, and restores prior request handlers.
   */
  private resetSessionState(): void {
    this.closeTaskReceiver();
    this.resetSubscriptionStream();
    // Correlation data is per-session: JSON-RPC ids don't survive it, and
    // MessageLogState drops its entries on disconnect, so anything left here
    // could only point at an entry that no longer exists. Clearing also
    // releases the ids of requests that never got a response (a timeout, a
    // dropped connection) — the only entries `trackResponse` can't remove, so
    // without this they accumulate across reconnects. Cleared here on the
    // start-clean path rather than in `disconnect()` for the reason documented
    // above: one route out (`onerror` with no `onclose`) tears down nothing
    // (#1953).
    this.outstandingRequests.clear();
    this.lastAnsweredRequestByMethod.clear();
    this.taskProgress.clear();
    this.lastResponse = undefined;
    this.notificationStream = undefined;
    this.notificationStreamRefused = false;
    this.rateLimits.clear();
    this.dispatchConnectionDiagnosticsChange();
    // Per-session for the same reason: both name entries of the PREVIOUS
    // server's list. Cleared here as well as in `disconnect()` because the
    // route out that tears down nothing (`onerror` with no `onclose`) would
    // otherwise carry them into the next connection — indefinitely, if that
    // server never lists the method again. Safe to clear unconditionally at
    // connect: `listAllTools` recomputes the excluded set on every aggregate
    // and the salvage report on every list, so this can only drop a stale set,
    // never a live one (#1909; the `excludedTools` half is the same latent bug
    // from #1632, fixed here rather than left as a known sibling).
    if (this.malformedListItems.size > 0) {
      this.malformedListItems.clear();
      this.dispatchTypedEvent("malformedListItemsChange", []);
    }
    if (this.excludedTools.length > 0) {
      this.excludedTools = [];
      this.dispatchTypedEvent("excludedToolsChange", []);
    }
    if (this.excludedEventTypes.length > 0) {
      this.excludedEventTypes = [];
      this.dispatchTypedEvent("excludedEventTypesChange", []);
    }
    // Restore the configured opt-in rather than carrying a mid-session
    // `setModernLogLevel` override into the next connection — and rather than
    // leaving it `undefined` after a `disconnect()` cleared it, which silently
    // dropped the user's configured level on reconnect (#1629, #1797).
    this.modernLogLevel = resolveModernLogLevel(this.serverSettings);
  }

  /**
   * Settle and drop the queued peer requests (sampling / elicitation).
   *
   * Every entry is settled before being dropped rather than discarded: an
   * elicitation so an error-path `awaitUrlElicitation` — which blocks
   * `callTool` — doesn't hang forever, and a sample so the *server* gets a
   * response frame for the request we accepted (the transport can outlive a
   * failed attempt; see the `connect()` catch). Callers dispatch the change
   * events themselves:
   * `disconnect()` batches them with its other teardown dispatches, and
   * {@link clearAndAnnouncePendingPeerRequests} emits them immediately
   * everywhere else.
   */
  private clearPendingPeerRequests(): void {
    for (const sample of this.pendingSamples) {
      sample.cancel();
    }
    this.pendingSamples = [];
    for (const elicitation of this.pendingElicitations) {
      elicitation.cancel();
    }
    this.pendingElicitations = [];
    // App-rendered elicitations (#1854) are not in the queue above — they live
    // in the host's renderer — so abort them here on the same teardown paths.
    // `tryAppElicitation` removes each controller in its own `finally`.
    for (const controller of this.activeAppElicitations) {
      controller.abort();
    }
    this.activeAppElicitations.clear();
  }

  /**
   * {@link clearPendingPeerRequests} plus the change events, for every route
   * that drops a queue without going through `disconnect()`: the routes *out*
   * that end a connection some other way, plus the top of `connect()` as a
   * backstop for the one route in that settles nothing (an `onerror` without an
   * `onclose` — see the comment at that call). Named as a category rather than
   * counted, because the set has grown before. (One of the routes out doesn't
   * always end the connection: when a `connect()` failure leaves an auth
   * provider holding the transport open, the caller re-authenticates and
   * retries over it, and what's dropped is the queue left by the attempt that
   * failed.)
   *
   * The events are the load-bearing half: `usePendingClientRequests` tracks its
   * own state off them, so clearing the arrays without dispatching leaves the
   * web pending-request modal on screen for a connection that is gone. Guarded
   * on a non-empty queue so the paths that overlap (a `connect()` failure whose
   * `dropCachedTransport` also fires `onclose`) announce it once.
   */
  private clearAndAnnouncePendingPeerRequests(): void {
    if (
      this.pendingSamples.length === 0 &&
      this.pendingElicitations.length === 0 &&
      // App-rendered elicitations (#1854) are not in either array — they live in
      // the host's renderer — so an emptiness check that ignores them lets a
      // mid-session close (the `onclose` route, which reaches teardown only
      // through here) leave a modal open for a connection that is gone.
      this.activeAppElicitations.size === 0
    ) {
      return;
    }
    this.clearPendingPeerRequests();
    this.dispatchTypedEvent("pendingSamplesChange", this.pendingSamples);
    this.dispatchTypedEvent(
      "pendingElicitationsChange",
      this.pendingElicitations,
    );
  }

  /**
   * Connect to the MCP server
   */
  async connect(): Promise<void> {
    if (!this.client) {
      throw new Error("Client not initialized");
    }
    if (this.status === "connected") {
      return;
    }
    this.status = "connecting";
    this.dispatchTypedEvent("statusChange", this.status);
    try {
      // Start from a clean session — see `resetSessionState` for why this is
      // start-clean rather than relying on `disconnect()`.
      this.resetSessionState();
      // Settle UI requests from any previous session before installing fresh
      // receiver handlers. Binding close in resetSessionState aborts receiver
      // callbacks; this sweep also covers ordinary peer requests.
      this.clearAndAnnouncePendingPeerRequests();
      this.rejectPendingRawWireRequests("Connection ended");
      await this.closeTaskSessionBestEffort();

      const oauthManager = this.oauthManager;
      if (
        this.baseTransport &&
        this.isHttpOAuthConfig() &&
        oauthManager &&
        !this.transportHasAuthProvider &&
        !oauthManager.isEnterpriseManaged() &&
        (await oauthManager.isOAuthAuthorized())
      ) {
        await this.dropCachedTransport();
      }

      // Create transport (single place for create / wrap / attach).
      if (!this.baseTransport) {
        const transportOptions: CreateTransportOptions = {
          fetchFn: this.fetchFn,
          pipeStderr: this.pipeStderr,
          onStderr: (entry: StderrLogEntry) => {
            this.dispatchStderrLog(entry);
          },
          onFetchRequest: (entry: FetchRequestEntryBase) => {
            this.dispatchFetchRequest({ ...entry, category: "transport" });
            this.noteTransportStream(entry);
            this.rateLimits.record(entry);
          },
          onFetchResponseBody: (id: string, body: string) => {
            this.dispatchFetchRequestBodyUpdate(id, body);
          },
          onFetchStreamUpdate: (id: string, stream: FetchStreamState) => {
            this.dispatchFetchRequestStreamUpdate(id, stream);
          },
          ...(this.serverSettings && { settings: this.serverSettings }),
        };
        if (this.isHttpOAuthConfig() && oauthManager) {
          // Record every 401/403 the transport sees, whatever else happens to
          // it. The legacy first-authorization path deliberately runs with no
          // authProvider and no challenge interception (see below), so the SDK
          // raises a headerless `UnauthorizedError` and the client calls
          // `authenticate()` with nothing in hand — this is the only place the
          // challenge's RFC 9728 `resource_metadata` still exists (#2071).
          const manager = oauthManager;
          transportOptions.onAuthChallengeObserved = (challenge) => {
            manager.noteObservedAuthChallenge(challenge);
          };
          if (oauthManager.isEnterpriseManaged()) {
            await oauthManager.trySilentEnterpriseManagedAuth();
            const provider =
              await oauthManager.createOAuthProviderForTransport();
            const tokens = await provider.tokens();
            if (!tokens?.access_token) {
              const err = new Error(
                "Unauthorized: EMA resource access token unavailable",
              ) as Error & { status?: number; code?: number };
              err.status = 401;
              err.code = 401;
              throw err;
            }
            transportOptions.authProvider = provider;
          } else if (await oauthManager.isOAuthAuthorized()) {
            // Without stored tokens, omit authProvider so connect() surfaces a plain
            // 401 instead of the SDK opening a browser before the app callback
            // server is listening (TUI/CLI run authenticate() explicitly).
            transportOptions.authProvider =
              await oauthManager.createOAuthProviderForTransport();
          }
        }
        if (
          this.directAuthRecovery &&
          this.directAuthRecoveryActive !== false &&
          this.isHttpOAuthConfig() &&
          oauthManager &&
          // No stored tokens means no authProvider (see above), and then a 401 on
          // the era-negotiation probe reaches the SDK as a raw `SdkHttpError`.
          // The probe's classifier ignores the HTTP status — it only looks for a
          // JSON-RPC error body — so it verdicts "not a modern server", and pin
          // ("modern") mode rethrows that as ERA_NEGOTIATION_FAILED with the 401
          // discarded entirely: no status, not even a cause. Intercepting makes
          // the 401 a typed AuthChallengeError, which survives the probe as
          // `data.cause` for `findNestedAuthError` to recover (#1805).
          //
          // WORKAROUND (#1807, upstream modelcontextprotocol/typescript-sdk#2561):
          // remove this clause once the SDK classifies a probe 401/403 as
          // auth-required. `findNestedAuthError` is the permanent fix; the
          // `|| this.probesProtocolEra()` clause below exists only to compensate
          // for that upstream gap and should be deleted with it.
          //
          // Known, accepted side effect of turning intercept on with no stored
          // tokens: `parseAuthChallengeFromResponse` treats a 403 carrying
          // `WWW-Authenticate` as a challenge too, so a probe answered that way
          // for a *non-auth* reason (a gateway rejecting the unknown
          // `server/discover` method, say) now starts OAuth
          // discovery instead of letting "auto" fall back to the legacy
          // `initialize`. The outcome is a surfaced `oauthError`, not a hang, and
          // it goes away with this clause.
          (transportOptions.authProvider || this.probesProtocolEra())
        ) {
          transportOptions.interceptAuthChallenges = true;
        }
        this.transportHasAuthProvider = !!transportOptions.authProvider;
        const { transport: baseTransport } = this.transportClientFactory(
          this.transportConfig,
          transportOptions,
        );
        this.baseTransport = baseTransport;
        // What the factory was handed, not the live value: `transportOptions`
        // was built before the OAuth awaits above, and a settings save landing
        // during them would otherwise be reported as sent when it was not.
        this.transportSettings = transportOptions.settings;
        if (this.directAuthRecovery) {
          this.directAuthRecoveryActive = !(
            baseTransport instanceof RemoteClientTransport
          );
        }
        if (
          baseTransport instanceof RemoteClientTransport &&
          oauthManager &&
          this.isHttpOAuthConfig()
        ) {
          baseTransport.setAuthRecovery({
            handleAuthChallenge: (challenge, options) =>
              oauthManager.handleAuthChallenge(challenge, options),
            pushAuthState: () => this.pushRemoteAuthState(),
            rejectedAfterRecovery: (challenge) =>
              oauthManager.freshTokenRejection(challenge),
          });
          baseTransport.setOnAuthChallenge((challenge) => {
            // void: a transport callback cannot await; the handler owns its failures.
            void this.handleAmbientAuthChallenge(challenge);
          });
        }
        const messageTracking = this.createMessageTrackingCallbacks();
        this.transport = new MessageTrackingTransport(
          baseTransport,
          messageTracking,
          {
            rawRequestChannel: {
              consume: (message) => this.consumeRawWireResponse(message),
            },
          },
        );
        this.attachTransportListeners(this.baseTransport);
      }

      if (!this.transport) {
        throw new Error("Transport not initialized");
      }

      // Register the handlers for server→client requests and the
      // capability-independent notifications before the handshake — see
      // `registerPeerRequestHandlers` for why the ordering is load-bearing.
      this.registerPeerRequestHandlers();
      this.bindReceiverTasks();
      this.registerPeerNotificationHandlers();

      // Connect-time timeout from per-server settings, defaulting to
      // `DEFAULT_CONNECTION_TIMEOUT_MS` when the settings carry none. The MCP
      // SDK has no connect-time timeout option, so we wrap the handshake in a
      // Promise.race. On timeout, tear the transport down so the next
      // connect() starts clean and the upstream socket isn't left hanging.
      //
      // The default is ours on purpose (#2320): without it the only bound on
      // a connect attempt was the SDK's per-request timeout on `initialize`,
      // which covers nothing outside that request (`transport.start()` for
      // one), fires after 60 s, and reports `Request timed out` — a sentence
      // about a JSON-RPC request, not a connection. An explicit `0` is still
      // "no timeout": that is what the CLI's `--connect-timeout 0` documents
      // and what a user who cleared the field asked for.
      //
      // Clamped to what `setTimeout` can schedule: a larger value from a config
      // file, a catalog or Server Settings would otherwise overflow and fire
      // after 1 ms (#3071).
      const connectTimeoutMs = Math.min(
        this.serverSettings?.connectionTimeout ?? DEFAULT_CONNECTION_TIMEOUT_MS,
        MAX_CONNECTION_TIMEOUT_MS,
      );
      // Set only by the timer below, so the teardown in the catch runs for a
      // timeout and nothing else. Gating it on `connectTimeoutMs > 0` instead
      // would tear down *every* failed connect once the default is non-zero —
      // including a recoverable 401, whose transport the auth recovery needs
      // held open and whose status must stay at "connecting" (see the outer
      // catch and `transportHasAuthProvider`).
      let connectTimedOut = false;
      const identityBefore = this.usesDirectAuthRecovery()
        ? { identity: await this.storedTokenIdentity() }
        : undefined;
      // Unwrap here — the earliest point — so an auth error the SDK's
      // era-negotiation probe buried in its cause chain is surfaced before
      // anything downstream inspects it: `withDirectAuthRecovery` (whose
      // `isAuthChallengeError` check is shallow), the outer catch's
      // `isConnectAuthRecoveryError` status guard, and every client's connect
      // error handling. See {@link findNestedAuthError} (#1805).
      const connectPromise = this.client
        .connect(this.transport)
        .catch((err: unknown) => {
          throw findNestedAuthError(err) ?? err;
        })
        // Either way the handshake presented the stored token, so a mint made
        // for this connect has served its purpose (#3256). On settling rather
        // than up front: the remote transport re-mints and retries inside it.
        .finally(() => oauthManager?.noteTokensPresented());
      // Set when a satisfied auth recovery already completed a full connect()
      // underneath us — see the short-circuit in `runConnect`.
      let recoveredByNestedConnect = false;
      const runConnect = async (attempt: number): Promise<void> => {
        if (attempt > 0) {
          // The *retry* leg of `withDirectAuthRecovery`: the challenge was
          // satisfied silently (e.g. a refresh token), so
          // `reconnectAfterAuthRecovery()` has already run a complete
          // `connect()` — handshake, server info, `connect` event and all.
          // `connectPromise` is created once, outside this closure, so
          // re-awaiting it here would rethrow the *original* rejection and
          // reject a `connect()` whose client is in fact connected. Short-
          // circuit instead, and let the caller skip the post-connect block the
          // nested connect already ran (dispatching a second `connect` event
          // would re-trigger every list-state manager's refresh).
          //
          // Keyed off the leg rather than live status: an `onclose` landing
          // between the nested connect and here would flip status off
          // "connected" and fall through to the rejected `connectPromise`,
          // reporting the stale handshake 401 as the reason the session died.
          recoveredByNestedConnect = true;
          if (this.status !== "connected") {
            throw new Error(
              "Connection closed during authorization recovery, after re-authorizing successfully",
            );
          }
          return;
        }
        if (connectTimeoutMs > 0) {
          connectPromise.catch(() => {});
          let timer: ReturnType<typeof setTimeout> | undefined;
          const timeoutPromise = new Promise<never>((_, reject) => {
            timer = setTimeout(() => {
              connectTimedOut = true;
              reject(
                new Error(
                  connectionTimeoutMessage(
                    connectTimeoutMs,
                    this.connectionTimeoutRemedy,
                  ),
                ),
              );
            }, connectTimeoutMs);
          });
          try {
            await Promise.race([connectPromise, timeoutPromise]);
          } finally {
            if (timer) clearTimeout(timer);
          }
        } else {
          await connectPromise;
        }
      };

      try {
        await this.invokeMcpClient(
          runConnect,
          undefined,
          // A connect made while a recovery is running is the reconnect that
          // recovery runs, on the credentials it just obtained.
          this.authRecoveryDepth >= 1,
        );
      } catch (err) {
        if (connectTimedOut) {
          await this.disconnect().catch(() => {});
        }
        throw err;
      }
      if (recoveredByNestedConnect) {
        // The nested connect() from the auth recovery did all of the below.
        return;
      }
      this.status = "connected";
      if (identityBefore) {
        // Another client may have replaced the token during the handshake, and
        // then there is no telling which one it presented.
        this.sessionIdentity = this.storedTokenIdentity().then((after) =>
          after === identityBefore.identity ? after : undefined,
        );
      }
      this.dispatchTypedEvent("statusChange", this.status);

      // Always fetch server info (capabilities, serverInfo, instructions) - this is just cached data from initialize.
      // Must run BEFORE the "connect" event: the managed list-state managers
      // refresh on "connect" and gate their list RPC on getCapabilities() (see
      // #1395). If "connect" fired first, that gate would read undefined
      // capabilities and wipe tools/prompts/resources to empty on every connect.
      await this.fetchServerInfo();
      await this.attachTaskSession();

      // Set initial logging level if configured and server supports it.
      //
      // Era-gated (#1990): `logging/setLevel` is a legacy-era method, and the
      // modern wire era rejects it outright — so an unconditional call here
      // failed the *connect* of every modern server advertising `logging`,
      // taking down commands that have nothing to do with logging. Modern has
      // no session-scoped level at all: the equivalent is the per-request
      // `io.modelcontextprotocol/logLevel` `_meta` opt-in, which
      // `modernLogLevel` already drives from the server settings (see
      // {@link setModernLogLevel}). So the right behavior on modern is to skip
      // this call rather than translate it — `initialLoggingLevel` names a
      // mechanism that era does not have.
      if (
        this.initialLoggingLevel &&
        this.capabilities?.logging &&
        this.protocolEra !== "modern"
      ) {
        await this.client.setLoggingLevel(
          this.initialLoggingLevel,
          this.getRequestOptions(),
        );
      }

      // Set up listChanged notification handlers based on config
      if (this.client) {
        // Tools listChanged handler
        // Only register if both client config and server capability are enabled
        if (
          this.listChangedNotifications.tools &&
          this.capabilities?.tools?.listChanged
        ) {
          this.client.setNotificationHandler(
            "notifications/tools/list_changed",
            async () => {
              // Always fire notification event (for tracking)
              this.dispatchTypedEvent("toolsListChanged");
              // Tools are managed by state managers; they can listen to toolsListChanged and refresh
            },
          );
        }
        // Note: If handler should not be registered, we don't set it
        // The SDK client will ignore notifications for which no handler is registered

        // Resources listChanged handler (state managers listen and refresh)
        if (
          this.listChangedNotifications.resources &&
          this.capabilities?.resources?.listChanged
        ) {
          this.client.setNotificationHandler(
            "notifications/resources/list_changed",
            async () => {
              this.dispatchTypedEvent("resourcesListChanged");
              this.dispatchTypedEvent("resourceTemplatesListChanged");
            },
          );
        }

        // Prompts listChanged handler (state managers listen and refresh)
        if (
          this.listChangedNotifications.prompts &&
          this.capabilities?.prompts?.listChanged
        ) {
          this.client.setNotificationHandler(
            "notifications/prompts/list_changed",
            async () => {
              this.dispatchTypedEvent("promptsListChanged");
            },
          );
        }

        // Tasks list_changed and status handlers (when server advertises tasks
        // capability). Both are custom (2025-11-25) notification methods absent
        // from v2's spec-notification set, so they register through the 3-arg
        // custom form with an explicit params schema.
        if (this.capabilities?.tasks) {
          this.client.setNotificationHandler(
            "notifications/tasks/list_changed",
            { params: TasksListChangedNotificationSchema.shape.params },
            async () => {
              this.dispatchTypedEvent("tasksListChanged");
            },
          );
          this.client.setNotificationHandler(
            "notifications/tasks/status",
            { params: TaskStatusNotificationSchema.shape.params },
            async (params) => {
              const task = params as Task;
              this.dispatchTypedEvent("taskStatusChange", {
                taskId: task.taskId,
                task,
              });
            },
          );
        }

        // Events list_changed (SEP-3415, #3028). Registered only when the
        // server's Events settings declare `listChanged` on a connection that
        // may use the extension at all — the same config ∩ capability rule the
        // three core lists follow. Custom (3-arg) form: the method is not one
        // the SDK's codecs define.
        if (
          this.listChangedNotifications.events &&
          this.getEventsExtension()?.listChanged
        ) {
          this.client.setNotificationHandler(
            EVENTS_LIST_CHANGED_NOTIFICATION,
            { params: EventsListChangedNotificationParamsSchema },
            async () => {
              this.dispatchTypedEvent("eventsListChanged");
            },
          );
        }

        // Push-stream notifications (SEP-3415 `events/stream`, #3029). One
        // handler per method, each forwarding the params as an event the
        // subscription engine routes by subscription id. Registered whenever
        // the connection may use the extension — unlike `list_changed`, no
        // server setting gates them, and an `events/stream` can only be open
        // when the extension is offered.
        if (this.getEventsExtension()) {
          for (const method of EVENTS_STREAM_NOTIFICATIONS) {
            this.client.setNotificationHandler(
              method,
              { params: EventsStreamNotificationEnvelopeSchema },
              // The 3-argument form hands the handler the params the schema
              // parsed, not the notification.
              async (params) => {
                this.dispatchTypedEvent("eventsStreamNotification", {
                  method,
                  params,
                });
              },
            );
          }
        }

        // Resource updated notification handler (only if server supports subscriptions)
        if (this.capabilities?.resources?.subscribe === true) {
          this.client.setNotificationHandler(
            "notifications/resources/updated",
            async (notification) => {
              const uri = notification.params.uri;
              // Only process if we're subscribed to this resource
              if (this.subscribedResources.has(uri)) {
                this.dispatchTypedEvent("resourceUpdated", { uri });
              }
            },
          );
        }

        // Elicitation complete notification (URL mode only): server notifies when out-of-band
        // elicitation completes; we resolve the corresponding pending elicitation
        if (this.urlElicitationCapabilityAdvertised) {
          this.client.setNotificationHandler(
            "notifications/elicitation/complete",
            async (notification) => {
              const { elicitationId } = notification.params;
              const pending = this.pendingElicitations.find(
                (e) =>
                  e.request.params?.mode === "url" &&
                  e.request.params?.elicitationId === elicitationId,
              );
              if (pending) {
                // Resolve (not just remove): for the error-path retry loop this
                // unblocks `awaitUrlElicitation`, and for request-path it sends
                // the `accept` response the server is still awaiting. No-op once
                // the user already clicked "I've completed it".
                pending.completeIfPending();
              }
            },
          );
        }

        // Progress: we use per-request onprogress (see getRequestOptions). We do not register
        // a progress notification handler so the Protocol's _onprogress stays; timeout reset
        // and routing work, and we inject the caller's progressToken into dispatched events.
      }

      // Modern era: the handlers registered above only fire for notifications
      // that reach us, and on this era every server→client notification rides
      // the `subscriptions/listen` stream. Open it now when the filter says
      // there is something to listen for — otherwise a list-change opt-in on a
      // server with no resources would have no way in, since a subscribe click
      // was the only thing that ever opened the stream (#1920).
      await this.openModernListenStreamOnConnect();

      // Last, so the notification channel is established (or its retry armed)
      // before any consumer acts on the connection. The managed list states
      // start their initial `refresh()` from this event, so dispatching earlier
      // would let `tools/list` go out ahead of `subscriptions/listen` — and a
      // list the server changes in that window would notify nobody, leaving the
      // UI stale with no way to notice (#1920). The cost is one listen
      // round-trip added to connect on the modern era.
      //
      // …which is also why the announcement is conditional. Every await above
      // is a window for a `disconnect()` or a transport `onclose`/`onerror` to
      // overtake this connect, and the listen round-trip widened it. Announcing
      // then would restart every managed list refresh against a session being
      // torn down or already dead. `disconnecting` covers the teardown that has
      // claimed ownership but is still awaiting `client.close()` — the status is
      // whatever it was until that block finishes.
      if (this.status === "connected" && !this.disconnecting) {
        this.dispatchTypedEvent("connect");
      }
    } catch (error) {
      if (!isConnectAuthRecoveryError(error)) {
        this.status = "error";
        this.dispatchTypedEvent("statusChange", this.status);
      }
      await this.closeTaskSessionBestEffort();
      if (this.baseTransport && !this.transportHasAuthProvider) {
        await this.dropCachedTransport();
      }
      // The peer handlers are registered before the handshake (#1797), so a
      // server can queue a sampling/elicitation request during it — and this is
      // where that connect attempt dies. Drop the queue: otherwise the UI keeps
      // a live pending-request modal for a connection that never came up, and
      // answering it would route to a transport that is either torn down or —
      // when an auth provider holds it open, so the caller can re-authenticate
      // and retry over it — carrying a queue from an attempt that already
      // failed. Note the retention is gated on `transportHasAuthProvider`
      // alone, independently of `isConnectAuthRecoveryError` above, which gates
      // only the status hold. `disconnect()` does the same clearing, but
      // `connect()` only reaches it on the connect-timeout path.
      this.clearAndAnnouncePendingPeerRequests();
      // Deliberately do NOT dispatch the `error` event here: this is the
      // awaited `connect()` path, so re-throwing hands the reason straight to
      // the caller. The `error` event is reserved for non-awaited transitions
      // (the transport `onerror` above), where there is no promise to reject.
      // Dispatching here too would double-report a handshake failure.
      throw error;
    }
  }

  /**
   * Disconnect from the MCP server.
   * @param safeDisconnectTimeout If > 0, poll every 10ms until SDK _responseHandlers is empty or this many ms have elapsed, then close. Default 0 = close immediately.
   */
  async disconnect(safeDisconnectTimeout = 0): Promise<void> {
    // Claim ownership of the teardown so a synchronous onclose (fired from
    // within close() below) defers its status set + `disconnect` event to the
    // canonical block at the end of this method. Reset before that block so
    // its dispatch is unaffected; any later async onclose early-returns on the
    // "disconnected" status guard. Guarantees a single `disconnect` event even
    // when disconnecting from a held-"error" status (#1490 re-review).
    this.disconnecting = true;
    try {
      if (this.client) {
        if (safeDisconnectTimeout > 0) {
          // This is pretty creepy, but there are test cases where client calls return but there
          // are still response handlers pending. Usually a single macrotask delay is enough to
          // clear them, but not always (it's been >10ms in some cases). The pending handlers
          // themselves get the error (and in cases where those aren't awaited, the errors fly
          // out of the test). This workaround where we directly access the handlers (otherwise
          // private member of the SDK client) is creepy, but the least ugly working solution.
          // We will re-valuate this with the v2 SDK. Currenly only tests that do quick disconnects
          // use this setting.
          //
          const protocol = this.client as unknown as {
            _responseHandlers?: Map<unknown, unknown>;
          };
          const handlers = protocol._responseHandlers;
          const deadline = Date.now() + safeDisconnectTimeout;
          while (
            handlers?.size !== undefined &&
            handlers.size > 0 &&
            Date.now() < deadline
          ) {
            await new Promise((r) => setTimeout(r, 10));
          }
        }
        await this.closeTaskSessionBestEffort();
        // End the server-side session before closing (#2924): over Streamable
        // HTTP with a session id this sends the spec's `DELETE`, through the
        // same fetch stack and auth headers as the session's other requests.
        // Best-effort and bounded — a refusal or a hang must not stop the
        // local teardown below. It runs while `disconnecting` is set, so the
        // `onerror` the SDK raises on a failed DELETE is ignored rather than
        // flipping status to "error". In the browser `baseTransport` is the
        // RemoteClientTransport, which has no session of its own; the web
        // backend terminates the upstream one when it handles the disconnect.
        await terminateSessionBestEffort(this.baseTransport);
        try {
          await this.client.close();
        } catch {
          // Ignore errors on close
        }
      }
    } finally {
      // Release ownership before the canonical dispatch below so it runs
      // normally; the "disconnected" status it sets makes any later async
      // onclose early-return.
      this.disconnecting = false;
    }
    // Null out transport so next connect() creates a fresh one.
    this.baseTransport = null;
    this.transport = null;
    this.transportSettings = undefined;
    this.transportHasAuthProvider = false;
    // Drop anything the server had queued with us before announcing the
    // teardown, so a `disconnect` consumer sees an empty queue here as it does
    // on the crash path. The change events stay batched with the other teardown
    // dispatches below.
    this.clearPendingPeerRequests();
    // Update status - any onclose fired during close() above deferred to us
    // (see `disconnecting`), so this is the single place the explicit-disconnect
    // path settles the status and emits `disconnect`.
    if (this.status !== "disconnected") {
      this.status = "disconnected";
      this.dispatchTypedEvent("statusChange", this.status);
      this.dispatchTypedEvent("disconnect");
    }

    // Clear the rest of the server state (list state is in state managers).
    // Clear resource subscriptions on disconnect. Tear down the modern listen
    // stream (best-effort — the transport is already going away) and bump the
    // generation so any in-flight re-listen/reconnect bails (#1630).
    this.resetSubscriptionStream();
    // Settle any pending raw-wire (modern tasks/*) requests so their callers
    // don't hang past teardown. Rejected outright on every disconnect: the
    // drain above polls the SDK's own response-handler map, which never holds
    // raw-wire ids (those frames go straight through the transport), and it is
    // opt-in anyway — every production caller leaves `safeDisconnectTimeout` at
    // 0, so nothing is drained for anyone.
    this.rejectPendingRawWireRequests("Disconnected");
    // Abort any in-flight ordinary tool call so its promise settles instead of
    // hanging past teardown; drop the controller reference either way.
    this.activeToolCallAbortController?.abort("Disconnected");
    this.activeToolCallAbortController = undefined;
    this.closeTaskReceiver();
    this.capabilities = undefined;
    this.serverInfo = undefined;
    this.instructions = undefined;
    this.protocolVersion = undefined;
    this.protocolEra = undefined;
    this.discoverResult = undefined;
    this.excludedTools = [];
    this.excludedEventTypes = [];
    this.malformedListItems.clear();
    // Read as "not opted in" while disconnected. This is no longer what stops
    // it leaking into the next connection — `resetSessionState()` re-derives it
    // at connect, so removing this would leak nothing (#1629). Note the web
    // Logs control deliberately shows the *configured* level in this window
    // (`resetSessionScopedUiState`), so the two disagree until the next
    // connect re-seeds both; harmless, since nothing is sent meanwhile.
    this.modernLogLevel = undefined;
    this.dispatchTypedEvent("pendingSamplesChange", this.pendingSamples);
    this.dispatchTypedEvent(
      "pendingElicitationsChange",
      this.pendingElicitations,
    );
    this.dispatchTypedEvent("capabilitiesChange", this.capabilities);
    this.dispatchTypedEvent("serverInfoChange", this.serverInfo);
    this.dispatchTypedEvent("instructionsChange", this.instructions);
    this.dispatchTypedEvent("protocolVersionChange", this.protocolVersion);
    this.dispatchTypedEvent("protocolEraChange", this.protocolEra);
    this.dispatchTypedEvent("discoverResultChange", this.discoverResult);
    this.dispatchTypedEvent("excludedToolsChange", this.excludedTools);
    this.dispatchTypedEvent(
      "excludedEventTypesChange",
      this.excludedEventTypes,
    );
    this.dispatchTypedEvent("malformedListItemsChange", []);
  }

  /**
   * The SDK client for the MCP Apps host bridge, or null when not connected.
   *
   * ext-apps' `AppBridge` (2.0.0+, an SDK v2 peer) takes the v2 `Client`
   * directly and registers its list-changed forwarding on it in the
   * method-string form, so this hands out the real client. The Proxy that
   * translated the 1.x peer's schema-first `setNotificationHandler(Schema,
   * handler)` into that form is gone with it (#1745). Kept as the seam rather
   * than exposing the field so the connected-status gate lives in one place
   * and hooks, fakes and tests depend on the protocol, not the class.
   */
  /**
   * Destination-guard refusals seen on this client's fetch chains (#2846) —
   * including those OAuth discovery recovered from by trying another URL.
   * A copy; listen for `fetchRefused` to hear about new ones.
   */
  /**
   * The fetch for this server's Server Card and AI Catalog requests (#3368):
   * credential-free, on the destination-guarded base, reporting refusals
   * through `fetchRefused`, and recorded in the Network tab under the
   * `discovery` category. Pass it as `ServerCardFetchSetup.fetch`.
   */
  getServerCardFetch(): typeof fetch {
    return this.serverCardFetch;
  }

  getFetchRefusals(): FetchRefusal[] {
    return [...this.fetchRefusals];
  }

  private recordFetchRefusal(refusal: FetchRefusal): void {
    const seen = this.fetchRefusals.some(
      (r) => r.url === refusal.url && r.reason === refusal.reason,
    );
    if (seen) return;
    this.fetchRefusals = [...this.fetchRefusals, refusal].slice(
      -MAX_FETCH_REFUSALS,
    );
    this.dispatchTypedEvent("fetchRefused", refusal);
  }

  getAppRendererClient(): AppRendererClient | null {
    if (!this.client || this.status !== "connected") return null;
    return this.client;
  }

  /**
   * Send a ping request to the server. Resolves when the server responds.
   */
  async ping(): Promise<void> {
    if (!this.client) {
      throw new Error("Client not initialized");
    }
    await this.client.request(
      { method: "ping" },
      EmptyResultSchema,
      this.getRequestOptions(),
    );
  }

  /**
   * Get the current connection status
   */
  getStatus(): ConnectionStatus {
    return this.status;
  }

  /**
   * Get the MCP server configuration used to create this client
   */
  getTransportConfig(): MCPServerConfig {
    return this.transportConfig;
  }

  /**
   * Get the server type (stdio, sse, or streamable-http)
   */
  getServerType(): ServerType {
    return getServerTypeFromConfig(this.transportConfig);
  }

  /**
   * Get task capabilities from server
   * @returns Task capabilities or undefined if not supported
   */
  getTaskCapabilities(): { list: boolean; cancel: boolean } | undefined {
    if (!this.capabilities?.tasks) {
      return undefined;
    }
    return {
      list: !!this.capabilities.tasks.list,
      cancel: !!this.capabilities.tasks.cancel,
    };
  }

  /** Authoritative generation-neutral capabilities for requester task behavior. */
  getTaskSessionCapabilities(): TaskCapabilities | undefined {
    return this.taskSession?.capabilities;
  }
  /**
   * True when the connection is modern (2026-07-28) AND the server advertised
   * the `io.modelcontextprotocol/tasks` extension (SEP-2663) in its
   * `server/discover` capabilities. Modern task methods (`tasks/get`,
   * `tasks/update`, `tasks/cancel`) and the "unsolicited task handle" behavior
   * are gated on this — legacy servers use `capabilities.tasks` and the
   * `tasks/list`-backed flow instead. Exposed so the Tasks tab and the modern
   * task store gate on the extension rather than the legacy capability.
   */
  isTasksExtensionNegotiated(): boolean {
    return isTasksExtensionNegotiated(this.protocolEra, this.capabilities);
  }

  /**
   * Stamp the `_meta` envelope every raw-wire request needs on the modern leg:
   * the negotiated protocol version, the client identity, and the client
   * capabilities.
   *
   * Split out of {@link withModernTaskEnvelope} so the list-salvage re-walk
   * (#1909) can reuse it WITHOUT that method's force-stamped tasks extension —
   * a `tools/list` has no business claiming an extension the user may have
   * deliberately turned off (#1738).
   *
   * The NEGOTIATED protocol version is used so the envelope agrees with the
   * `MCP-Protocol-Version` header the transport stamps from the same source — a
   * future modern-family revision would negotiate a different string, and the
   * two must not disagree. The raw channel only runs on a connected modern
   * session, so this is always set; the constant is a defensive fallback.
   */
  private withModernEnvelope(
    params: Record<string, unknown>,
    clientCapabilities: ClientCapabilities = this.clientCapabilities,
  ): Record<string, unknown> {
    const existingMeta =
      (params._meta as Record<string, unknown> | undefined) ?? {};
    /* v8 ignore start -- fallback only if getProtocolVersion() is unset, which
       can't happen on the connected modern session this runs on. Bracketed so
       the ignore is reflow-proof however prettier splits the statement. */
    const protocolVersion =
      this.getProtocolVersion() ?? MODERN_PROTOCOL_VERSION;
    /* v8 ignore stop */
    return {
      ...params,
      _meta: {
        ...existingMeta,
        [PROTOCOL_VERSION_META_KEY]: protocolVersion,
        [CLIENT_INFO_META_KEY]: this.clientInfo,
        [CLIENT_CAPABILITIES_META_KEY]: clientCapabilities,
      },
    };
  }

  private async rawWireRequest<T>(
    method: string,
    params: Record<string, unknown>,
    resultSchema: { parse: (value: unknown) => T },
    options: {
      readonly signal?: AbortSignal;
      readonly timeoutMs?: number;
    } = {},
  ): Promise<T> {
    let response: JsonRpcResponse;
    try {
      response = await this.rawWire.dispatch(
        toJsonValue({ method, params }),
        { signal: options.signal },
        options.timeoutMs,
      );
    } catch (error) {
      // This caller is the Inspector's own, not ext-tasks, so nothing above it
      // unwraps the port-level DispatchError: hand back the annotated timeout
      // (#2318) or the transport's own failure, as an SDK request would.
      throw unwrapTaskDispatchError(error);
    }
    if (response.kind === "error") {
      throw new ProtocolError(
        response.error.code,
        response.error.message,
        response.error.data,
      );
    }
    return resultSchema.parse(response.result);
  }

  private consumeRawWireResponse(
    message: JSONRPCResultResponse | JSONRPCErrorResponse,
  ): boolean {
    return this.rawWire.consume(message);
  }

  private rejectPendingRawWireRequests(reason: string): void {
    this.rawWire.rejectAll(reason);
  }

  /** Fetch a task created by this client and publish its latest state. */
  async getRequestorTask(taskId: string): Promise<InspectorTask> {
    const view = await this.runTaskSessionOperation((session) =>
      session.task(extTaskId(taskId)).snapshot(),
    );
    const task = toInspectorTask(view);
    this.dispatchTypedEvent("requestorTaskUpdated", {
      taskId: task.taskId,
      task,
    });
    return task;
  }

  /** Fetch the terminal result of a task created by this client. */
  async getRequestorTaskResult(taskId: string): Promise<CallToolResult> {
    const outcome = await this.runTaskSessionOperation((session) =>
      session.task(extTaskId(taskId)).result({
        resultCodec: taskToolResultCodec,
      }),
    );
    return this.unwrapTaskOutcome(outcome);
  }

  /** Cancel a running task created by this client. */
  async cancelRequestorTask(taskId: string): Promise<void> {
    await this.runTaskSessionOperation((session) =>
      session.cancelTask(extTaskId(taskId)),
    );
    this.cancelPendingTaskInput(taskId);
    this.dispatchTypedEvent("taskCancelled", { taskId });
  }

  /**
   * Fulfil the outstanding `inputRequests` of a modern (SEP-2663)
   * `input_required` task by sending `tasks/update` with the collected
   * `inputResponses`. The server acks with an empty result; the task's
   * observable status advances on a subsequent `tasks/get` poll (the update is
   * eventually consistent). Modern-only — legacy tasks surface input through the
   * server→client request channel, not `tasks/update`.
   */
  async updateRequestorTask(
    taskId: string,
    inputResponses: Record<string, unknown>,
  ): Promise<void> {
    await this.runTaskSessionOperation((session) =>
      session.task(extTaskId(taskId)).updateJson(inputResponses),
    );
  }

  /**
   * Cancel the in-flight ordinary (non-task) tool call started by
   * {@link callTool}. Aborting its request runs the MCP cancellation flow and
   * rejects the pending call, which `callTool` surfaces as a
   * {@link ToolCallCancelledError}. The SDK chooses the wire signal from the
   * transport: on a 2026-era Streamable HTTP connection it aborts that
   * request's own SSE response stream — the spec's cancellation signal —
   * rather than sending `notifications/cancelled`, which is the stdio
   * mechanism and remains in use there (#2140).
   *
   * Task-augmented calls have a server-side task and are cancelled via
   * {@link cancelRequestorTask} instead — this is a no-op for them (and whenever
   * no ordinary call is in flight).
   *
   * @returns `true` if a call was in flight to cancel, `false` otherwise.
   */
  cancelToolCall(): boolean {
    const controller = this.activeToolCallAbortController;
    if (!controller) {
      return false;
    }
    // Drop the reference up front so a rapid second cancel is a clean no-op and
    // can't re-abort a call that's already terminating.
    this.activeToolCallAbortController = undefined;
    // The reason string rides along on the `notifications/cancelled` the SDK
    // sends to the server (and lets the call's catch distinguish this deliberate
    // cancel from other aborts of the same controller, e.g. a disconnect).
    controller.abort(TOOL_CALL_CANCELLED_REASON);
    return true;
  }

  /**
   * Set the ambient abort signal that {@link getRequestOptions} folds into every
   * request made while it is set, and return a disposer that restores the prior
   * value (#1783). The daemon wraps a single serialized command in this so a
   * caller disconnect cancels whatever request is in flight — for any method,
   * not just tool calls — and the per-connection rpc queue frees instead of
   * wedging behind a request the server never answers.
   *
   * It composes with a per-call `signal` via {@link combineAbortSignals}, so a
   * tool call still runs its own {@link cancelToolCall} flow; this only adds
   * coverage for the methods that pass no signal of their own. Pass `undefined`
   * to clear. Nested scopes restore correctly because the disposer puts back
   * exactly the value it replaced.
   */
  setAmbientRequestSignal(signal: AbortSignal | undefined): () => void {
    const previous = this.ambientRequestSignal;
    this.ambientRequestSignal = signal;
    return () => {
      this.ambientRequestSignal = previous;
    };
  }

  /** List server-held tasks created by this client. */
  async listRequestorTasks(
    cursor?: string,
  ): Promise<{ tasks: InspectorTask[]; nextCursor?: string }> {
    const result = await this.runTaskSessionOperation((session) =>
      session.listTasks(cursor),
    );
    return {
      tasks: result.tasks.map((task) => toInspectorTask(task)),
      nextCursor: result.nextCursor,
    };
  }

  /** Run a task operation through auth recovery against the current session. */
  private async runTaskSessionOperation<T>(
    operation: (session: TaskEnabledSession) => Promise<T>,
  ): Promise<T> {
    try {
      return await this.withDirectAuthRecovery(() => {
        const session = this.taskSession;
        if (!session) throw new Error("Client is not connected");
        return operation(session);
      });
    } catch (error) {
      throw unwrapTaskDispatchError(error);
    }
  }

  /**
   * Surface a sampling request through the pending-request UI and resolve with
   * the user's answer. Shared by the inbound `sampling/createMessage` handler
   * (legacy server→client request) and the MRTR driver (a modern
   * `input_required` round embeds the request in a tool-call result). `origin`
   * tags which of the two so the UI can show era-accurate semantics.
   *
   * Sampling has no decline/cancel action (unlike elicitation): the panel
   * either sends a `CreateMessageResult` (resolve — echoed to the server) or
   * Rejects (reject — which fails the tool call). A `signal` abort likewise
   * rejects so the MRTR driver can abort the originating call. `signal` is only
   * passed by the MRTR driver (the tool call's abort signal) — while the driver
   * awaits an answer there is no in-flight SDK request to carry it.
   */
  private enqueuePendingSample(
    request: CreateMessageRequest,
    origin: PendingRequestOrigin,
    signal?: AbortSignal,
  ): Promise<CreateMessageResult> {
    // A Promise's resolve/reject is idempotent (first settle wins, later ones
    // no-op), so the respond/reject/abort paths need no extra guard against a
    // double settle.
    return new Promise<CreateMessageResult>((resolvePromise, rejectPromise) => {
      const sample = new SamplingCreateMessage(
        request,
        resolvePromise,
        rejectPromise,
        (id) => this.removePendingSample(id),
        origin,
      );
      this.addPendingSample(sample);
      this.wirePendingAbort(signal, () => {
        this.removePendingSample(sample.id);
        rejectPromise(createPendingAbortError());
      });
    });
  }

  /**
   * Surface an elicitation request through the pending-request UI and resolve
   * with the user's answer. Shared by the inbound `elicitation/create` handler
   * and the MRTR driver — see {@link enqueuePendingSample} for the `origin` /
   * `signal` semantics. A declined/cancelled elicitation resolves with the
   * corresponding `ElicitResult` (echoed to the server on retry); only a
   * genuine failure or a `signal` abort rejects.
   */
  private async enqueuePendingElicitation(
    request: ElicitRequest,
    origin: PendingRequestOrigin,
    signal?: AbortSignal,
  ): Promise<ElicitResult> {
    // App-rendered form elicitation (#1854) is offered first and falls back to
    // the native queue below on every failure. Both entry points — the inbound
    // `elicitation/create` handler and the MRTR driver's embedded requests —
    // funnel through here, so neither can miss the routing.
    const appResult = await this.tryAppElicitation(request, signal);
    if (appResult) return appResult;
    // See {@link enqueuePendingSample} — Promise settle is idempotent.
    return new Promise<ElicitResult>((resolvePromise, rejectPromise) => {
      const elicitation = new ElicitationCreateMessage(
        request,
        resolvePromise,
        (id) => this.removePendingElicitation(id),
        rejectPromise,
        origin,
      );
      this.addPendingElicitation(elicitation);
      this.wirePendingAbort(signal, () => {
        this.removePendingElicitation(elicitation.id);
        rejectPromise(createPendingAbortError());
      });
    });
  }

  /**
   * Attempt to resolve an `elicitation/create` request by rendering the MCP App
   * the server attached to it (#1854), returning the app's standard
   * `ElicitResult`.
   *
   * Returns `null` for "not app-rendered — use the native UI", which covers
   * every negotiation gate and every failure mode the contract lists: either
   * peer did not negotiate the capability, the metadata is absent or unusable,
   * the mode is not `form`, the renderer failed (resource read, sandbox/bridge
   * init, missing app capability, timeout), or the app returned something that
   * is not a valid result for this request. An explicit `decline` or `cancel`
   * is a *completed* elicitation and is returned, not fallen back on.
   *
   * The one case that does not fall back is an abort of the originating
   * request: the caller is cancelling the whole elicitation, so re-opening it
   * in the native queue would resurrect work the user just abandoned.
   */
  private async tryAppElicitation(
    request: ElicitRequest,
    signal?: AbortSignal,
  ): Promise<ElicitResult | null> {
    const renderer = this.appElicitationRenderer;
    if (!renderer) return null;
    // Gate 1-3 (client) + 4 (server), from the negotiated capabilities of this
    // connection — `this.capabilities` is populated at initialize.
    if (!supportsAppElicitation(this.clientCapabilities, this.capabilities)) {
      return null;
    }
    // Only form mode is app-renderable; `url` keeps its existing path.
    if (!isFormElicitation(request.params)) return null;
    let resourceUri: string | undefined;
    try {
      resourceUri = getElicitationUiResourceUri(request.params);
    } catch (error) {
      this.logger.warn(
        { error },
        "Elicitation carried unusable _meta.ui.resourceUri; using the native elicitation UI",
      );
      return null;
    }
    if (!resourceUri) return null;

    // Request-scoped abort: forwards the caller's signal (MRTR cancellation)
    // and is aborted by `settleAndDropPendingPeerRequests` on disconnect, so a
    // rendered app cannot outlive the connection that asked for it.
    // Already cancelled before we got here (the caller aborted while an earlier
    // MRTR round was in flight): don't mount an app nobody is waiting on.
    if (signal?.aborted) throw createPendingAbortError();
    const controller = new AbortController();
    const forwardAbort = () => controller.abort(signal?.reason);
    signal?.addEventListener("abort", forwardAbort, { once: true });
    this.activeAppElicitations.add(controller);
    try {
      const result = await renderer({
        requestId: `${this.appElicitationPrefix}-${++this.appElicitationSeq}`,
        resourceUri,
        params: request.params,
        signal: controller.signal,
      });
      this.outputValidator ??= new LinearPatternJsonSchemaValidator();
      const invalid = validateAppElicitResult(
        this.outputValidator,
        request.params,
        result,
      );
      if (invalid) {
        this.logger.warn(
          { resourceUri, reason: invalid },
          "App-rendered elicitation returned an invalid result; using the native elicitation UI",
        );
        return null;
      }
      return result;
    } catch (error) {
      if (controller.signal.aborted) throw createPendingAbortError();
      this.logger.warn(
        { error, resourceUri },
        "App-rendered elicitation failed; using the native elicitation UI",
      );
      return null;
    } finally {
      this.activeAppElicitations.delete(controller);
      signal?.removeEventListener("abort", forwardAbort);
    }
  }

  /**
   * Reject a still-pending request when `signal` aborts (e.g. the user cancels
   * the tool call while its MRTR round is awaiting an answer). No-op when
   * `signal` is absent — the legacy inbound-handler path passes none.
   */
  private wirePendingAbort(
    signal: AbortSignal | undefined,
    onAbort: () => void,
  ): void {
    if (!signal) return;
    /* v8 ignore next 4 -- unreachable in the MRTR flow: an abort during the
       SDK request leg rejects `client.request` before we reach the pending
       enqueue, so the signal is never already-aborted here; kept as a defensive
       guard because addEventListener("abort") would not fire on a pre-aborted
       signal. */
    if (signal.aborted) {
      onAbort();
      return;
    }
    signal.addEventListener("abort", onAbort, { once: true });
  }

  /**
   * Drive a multi-round-trip request (SEP-2322 "MRTR") for one of the modern
   * multi-round-trip methods (`tools/call`, `prompts/get`, `resources/read`).
   *
   * The client is constructed with `inputRequired: { autoFulfill: false }`, so
   * an `input_required` result is handed back here (via `allowInputRequired`)
   * instead of the SDK silently fulfilling and retrying. We surface each
   * embedded request through the SAME pending-request UI the legacy
   * server→client path uses (`fulfilInputRequests`), gather the bare results,
   * and retry the ORIGINAL request with `inputResponses` + the echoed
   * `requestState` on a fresh JSON-RPC id (`client.request` mints it). The loop
   * runs until the server returns a complete result, bounded by
   * {@link MRTR_MAX_ROUNDS}.
   *
   * On legacy connections a server never returns `input_required`, so the first
   * response is always complete and this is a single `client.request` call.
   */

  private async requestWithInputRequired<TSchema extends StandardSchemaV1>(
    method: "tools/call" | "prompts/get" | "resources/read",
    params: Record<string, unknown>,
    resultSchema: TSchema,
    requestOptions: RequestOptions,
  ): Promise<StandardSchemaV1.InferOutput<TSchema>> {
    const client = this.client;
    /* v8 ignore next 3 -- defensive: every caller (callTool/getPrompt/
       readResource) already verified this.client is non-null before reaching
       here, so this guard cannot trip in practice. */
    if (!client) {
      throw new Error("Client is not connected");
    }
    const wrapped = withInputRequired(resultSchema);
    const signal = requestOptions.signal;
    let round = 0;
    let nextParams = params;
    while (true) {
      const outcome = await client.request(
        { method, params: nextParams },
        wrapped,
        {
          ...requestOptions,
          allowInputRequired: true,
        },
      );
      if (!isInputRequiredResult(outcome)) {
        return outcome;
      }
      round += 1;
      if (round > InspectorClient.MRTR_MAX_ROUNDS) {
        throw new Error(
          `Multi-round-trip "${method}" exceeded ${InspectorClient.MRTR_MAX_ROUNDS} input_required rounds without completing.`,
        );
      }
      const inputResponses = await this.fulfilInputRequests(
        outcome.inputRequests,
        signal,
      );
      // Retry re-issues the ORIGINAL params plus THIS round's answers and the
      // server's opaque state token; the SDK assigns a fresh JSON-RPC id.
      nextParams = {
        ...params,
        ...(inputResponses ? { inputResponses } : {}),
        ...(outcome.requestState !== undefined
          ? { requestState: outcome.requestState }
          : {}),
      };
    }
  }

  /**
   * Fulfil the embedded requests of one MRTR `input_required` round, keyed by
   * the server-assigned identifiers echoed back in `inputResponses`. Sequential
   * (one modal at a time) to keep the single-slot pending UI coherent. Returns
   * `undefined` for a `requestState`-only round (no embedded requests); an empty
   * `inputRequests` map yields an empty `{}`, which the retry echoes harmlessly.
   */
  private async fulfilInputRequests(
    inputRequests: InputRequests | undefined,
    signal?: AbortSignal,
    origin: PendingRequestOrigin = "input-required",
  ): Promise<Record<string, unknown> | undefined> {
    if (!inputRequests) return undefined;
    const responses: Record<string, unknown> = {};
    for (const [key, embedded] of Object.entries(inputRequests)) {
      responses[key] = await this.fulfilEmbeddedInputRequest(
        embedded,
        signal,
        origin,
      );
    }
    return responses;
  }

  /**
   * Fulfil a single embedded input request. `roots/list` is auto-answered from
   * the configured roots (consistent with the legacy `roots/list` handler — no
   * pending UX); `elicitation/create` and `sampling/createMessage` surface
   * through the pending-request UI tagged with `origin`. `origin` distinguishes
   * an MRTR round (`"input-required"`, answer echoed as a retry) from a modern
   * task round (`"task-input-required"`, answer submitted via `tasks/update`).
   */
  private async fulfilEmbeddedInputRequest(
    request: CreateMessageRequest | ElicitRequest | ListRootsRequest,
    signal?: AbortSignal,
    origin: PendingRequestOrigin = "input-required",
  ): Promise<unknown> {
    switch (request.method) {
      case "roots/list":
        return { roots: this.roots ?? [] };
      case "elicitation/create":
        return this.enqueuePendingElicitation(request, origin, signal);
      case "sampling/createMessage":
        return this.enqueuePendingSample(request, origin, signal);
      /* v8 ignore next 6 -- defensive: an SDK server rejects an unknown embedded
         method before it reaches the wire, so this only guards against a
         non-conformant hand-rolled server; not reproducible against the
         SDK-based test servers. */
      default:
        throw new Error(
          `Unsupported embedded input_required request method: ${
            (request as { method: string }).method
          }`,
        );
    }
  }

  /**
   * Get all pending sampling requests
   */
  getPendingSamples(): SamplingCreateMessage[] {
    return [...this.pendingSamples];
  }

  /**
   * Add a pending sampling request
   */
  private addPendingSample(sample: SamplingCreateMessage): void {
    this.pendingSamples.push(sample);
    this.dispatchTypedEvent("pendingSamplesChange", this.pendingSamples);
    this.dispatchTypedEvent("newPendingSample", sample);
  }

  /**
   * Remove a pending sampling request by ID
   */
  removePendingSample(id: string): void {
    const index = this.pendingSamples.findIndex((s) => s.id === id);
    if (index !== -1) {
      this.pendingSamples.splice(index, 1);
      this.dispatchTypedEvent("pendingSamplesChange", this.pendingSamples);
    }
  }

  /**
   * Get all pending elicitation requests
   */
  getPendingElicitations(): ElicitationCreateMessage[] {
    return [...this.pendingElicitations];
  }

  /**
   * Add a pending elicitation request
   */
  private addPendingElicitation(elicitation: ElicitationCreateMessage): void {
    this.pendingElicitations.push(elicitation);
    this.dispatchTypedEvent(
      "pendingElicitationsChange",
      this.pendingElicitations,
    );
    this.dispatchTypedEvent("newPendingElicitation", elicitation);
  }

  /**
   * Remove a pending elicitation request by ID
   */
  removePendingElicitation(id: string): void {
    const index = this.pendingElicitations.findIndex((e) => e.id === id);
    if (index !== -1) {
      this.pendingElicitations.splice(index, 1);
      this.dispatchTypedEvent(
        "pendingElicitationsChange",
        this.pendingElicitations,
      );
    }
  }

  /**
   * Get server capabilities
   */
  getCapabilities(): ServerCapabilities | undefined {
    return this.capabilities;
  }

  /**
   * Get the capabilities this client advertises to the server. Snapshotted
   * from the initialize-time build in setupClient(); does not reflect later
   * registerCapabilities() calls on the underlying SDK Client.
   */
  getClientCapabilities(): ClientCapabilities {
    return this.clientCapabilities;
  }

  /**
   * Get the client identity (name, version) this client reports to servers —
   * the caller's `clientIdentity`, or core's neutral fallback without one.
   */
  getClientInfo(): Implementation {
    return this.clientInfo;
  }

  /**
   * Get server info (name, version)
   */
  getServerInfo(): Implementation | undefined {
    return this.serverInfo;
  }

  /**
   * Get server instructions
   */
  getInstructions(): string | undefined {
    return this.instructions;
  }

  /**
   * Get the MCP protocol version negotiated with the server. On a legacy
   * connect this is the version from the initialize handshake (e.g.
   * "2025-06-18"); on a modern connect it's the negotiated modern revision.
   * Undefined when not connected.
   */
  getProtocolVersion(): string | undefined {
    return this.protocolVersion;
  }

  /**
   * The protocol era negotiated with the server (SEP §7.8): `"legacy"` for the
   * 2025-11-25 initialize handshake, `"modern"` for the 2026-era sessionless
   * model. Populated for every era once connected — including a plain legacy
   * (`mode: "legacy"`) connect, which the SDK reports as `"legacy"`. Undefined
   * only when not connected (before connect / after disconnect). (#1626)
   */
  getProtocolEra(): ProtocolEra | undefined {
    return this.protocolEra;
  }

  /**
   * The `server/discover` result captured on a probed (`"auto"`) or pinned
   * (`"modern"`) connect — server identity, capabilities, and supported
   * versions learned up front without an initialize handshake. Undefined when
   * not connected or on a plain legacy connect. Persistable and feedable back
   * to the SDK as `connect(transport, { prior })` for a zero-round-trip
   * reconnect. (#1626)
   */
  getDiscoverResult(): DiscoverResult | undefined {
    return this.discoverResult;
  }

  /**
   * The per-server settings this client was constructed with (headers,
   * timeouts, roots, OAuth, the auto-refresh-on-list-changed option, etc.).
   * Read by the managed list state to decide whether to auto-refresh on
   * `list_changed` notifications (#1402).
   */
  getServerSettings(): InspectorServerSettings | undefined {
    return this.serverSettings;
  }

  /**
   * The settings the current transport was built from, or `undefined` when no
   * transport exists. Unlike {@link getServerSettings}, a live settings edit
   * does not change this: transport-level inputs (custom headers) apply only
   * when the next transport is created, so comparing the two tells a caller
   * whether an edit is still waiting on a reconnect (#2460).
   */
  getTransportSettings(): InspectorServerSettings | undefined {
    return this.transportSettings;
  }

  /**
   * Replace the in-memory per-server settings on a live client. Lets a settings
   * edit (e.g. toggling auto-refresh-on-list-changed) take effect on the
   * current connection without a reconnect — the managed list state reads
   * `getServerSettings()` at notification time, so the next `list_changed`
   * notification honors the new value (#1444). Connection-time inputs
   * (transport, OAuth, timeouts) still only apply on the next connect.
   */
  setServerSettings(settings: InspectorServerSettings): void {
    this.serverSettings = settings;
  }

  /**
   * Set the logging level for the MCP server (legacy era only).
   *
   * On legacy servers logging is session-scoped: one `logging/setLevel` request
   * sets the level for all subsequent `notifications/message`. Modern servers
   * removed this method — use {@link setModernLogLevel} there instead.
   *
   * @param level Logging level to set
   * @throws Error if client is not connected or server doesn't support logging
   */
  async setLoggingLevel(level: LoggingLevel): Promise<void> {
    if (!this.client) {
      throw new Error("Client is not connected");
    }
    if (!this.capabilities?.logging) {
      throw new Error("Server does not support logging");
    }
    await this.client.setLoggingLevel(level, this.getRequestOptions());
  }

  /**
   * Set (or clear) the modern-era per-request log level (#1629).
   *
   * On 2026-07-28 servers `logging/setLevel` is gone and there is no
   * session-scoped level: the client opts into logs per request by stamping the
   * `io.modelcontextprotocol/logLevel` `_meta` key, and the server MUST NOT emit
   * `notifications/message` for requests that omit it. This stores the level so
   * {@link mergeMeta} stamps it on every subsequent request; pass `undefined` to
   * stop opting in (logs then stay silently absent). Takes effect immediately —
   * no request is sent, and it is a no-op on the wire until the next request.
   *
   * @param level Level to stamp on every request, or `undefined` to opt out.
   */
  setModernLogLevel(level: LoggingLevel | undefined): void {
    this.modernLogLevel = level;
  }

  /** The modern-era per-request log level, or `undefined` when not opted in. */
  getModernLogLevel(): LoggingLevel | undefined {
    return this.modernLogLevel;
  }

  /**
   * Fetch a single page of tools without updating the client's internal list.
   *
   * The page leaves out the tools the SEP-2243 rule excludes and returns them
   * in `excluded` with their reason, so a page reader shows the same list the
   * aggregate does (#3343). The client's own excluded set is not touched: it
   * describes the aggregate, and only the caller knows which pages it still
   * holds.
   */
  async listTools(
    cursor?: string,
    metadata?: RequestMetadata,
  ): Promise<{
    tools: Tool[];
    nextCursor?: string;
    excluded: ExcludedTool[];
  }> {
    const page = await this.requestToolsPage(cursor, metadata);
    const { kept, excluded } = this.partitionXMcpHeaderTools(page.tools);
    return { tools: kept, nextCursor: page.nextCursor, excluded };
  }

  /** One strict page of `tools/list` exactly as the server sent it. */
  private async requestToolsPage(
    cursor: string | undefined,
    metadata: RequestMetadata | undefined,
  ): Promise<{ tools: Tool[]; nextCursor?: string }> {
    if (!this.client) {
      throw new Error("Client is not connected");
    }
    const effectiveMeta = this.mergeMeta(metadata);
    const params: ListToolsRequest["params"] = {
      ...(effectiveMeta ? { _meta: effectiveMeta } : {}),
      // `!== undefined`, not truthiness: "" is a valid cursor. Dropping it asks
      // for page one again — and `listToolsForScan` pairs this call with a
      // fallback that already preserves it, so the two legs of one scan page
      // would otherwise disagree about which page they fetched.
      ...(cursor !== undefined && { cursor }),
    };
    const response = await this.invokeMcpClient(() =>
      this.client!.request(
        { method: "tools/list", params },
        ListToolsResultSchema,
        this.getRequestOptions(this.progressTokenOf(metadata)),
      ),
    );
    const tools = [...(response.tools || [])];
    return { tools, nextCursor: response.nextCursor };
  }

  /**
   * Aggregate ALL pages of `tools/list` via the SDK's high-level
   * `client.listTools()` — the cache-aware verb. Unlike the single-page
   * {@link listTools} (one `client.request`, for pagination debugging), this is
   * the path the managed tool list uses on refresh: the SDK walks every page,
   * applies the SEP-2243 `x-mcp-header` exclusion, and consults/writes its
   * response cache. `cacheMode` selects the disposition (`'use'` serves a
   * still-fresh cached list without a round trip; `'refresh'` always fetches
   * and re-stores; `'bypass'` fetches without touching the cache) — only
   * meaningful on modern servers that send `ttlMs` hints; a no-op on legacy
   * (nothing is cached, so every call hits the wire regardless).
   */
  async listAllTools(options?: {
    cacheMode?: CacheMode;
    metadata?: RequestMetadata;
  }): Promise<{ tools: Tool[] }> {
    if (!this.client) {
      throw new Error("Client is not connected");
    }
    const tools = await this.listAllSalvaging({
      method: "tools/list",
      itemsKey: "tools",
      resultSchema: ListToolsResultSchema,
      // Era-aware: the neutral `ToolSchema` is more permissive than the
      // negotiated era's wire schema — see `toolItemSchemaForEra`.
      itemSchema: toolItemSchemaForEra(this.isModernEra()),
      metadata: options?.metadata,
      // The SDK filters the strict aggregate before we see it, so the salvage
      // path reapplies the rule itself: otherwise one ordinary malformed tool
      // anywhere in the list would trip the fallback and quietly readmit every
      // invalid-header tool alongside it. `refreshExcludedTools` reports them.
      finalize: (salvaged) => this.partitionXMcpHeaderTools(salvaged).kept,
      aggregate: async () => [
        ...(
          await this.client!.listTools(
            this.aggregateListParams(options?.metadata),
            this.getCacheableRequestOptions(options?.cacheMode),
          )
        ).tools,
      ],
    });
    // Recompute the SEP-2243 excluded-tools set alongside the aggregate. The
    // SDK already filtered `response.tools`, so it can't tell us what it
    // dropped — {@link refreshExcludedTools} re-lists the RAW `tools/list` to
    // find out. This is a SECOND, deliberately un-cached walk: on a modern
    // non-stdio connection it roughly doubles the list round-trips per refresh
    // (and runs even when the aggregate above was served from cache), because
    // the raw per-page path has no response cache and the excluded set must
    // reflect the current wire truth. Accepted for a debugging tool where the
    // list is small and correctness of "why did this tool vanish" matters more
    // than the extra request; it's a no-op (no round trip) on legacy/stdio.
    // Kept best-effort: an error here must never fail the tools list itself —
    // but it is logged rather than dropped on the floor, so a failing
    // excluded-tools walk is diagnosable instead of silently leaving the
    // "Excluded (SEP-2243)" section empty and looking like a clean server
    // (#1953).
    await this.refreshExcludedTools(options?.metadata).catch((err: unknown) => {
      this.logger.warn(
        { err },
        "Excluded-tools walk failed; the SEP-2243 excluded list may be incomplete",
      );
    });
    return { tools };
  }

  /**
   * Whether this connection excludes tools with invalid `x-mcp-header`
   * annotations from `tools/list`, matching the SDK's gate: only the modern
   * (2026-07-28) era on a non-stdio (Streamable HTTP / SSE) transport. Legacy
   * and stdio keep such tools in the list, so there is nothing to surface.
   */
  private excludesInvalidXMcpHeaderTools(): boolean {
    return this.isModernEra() && this.getServerType() !== "stdio";
  }

  /**
   * Mark the response that most recently answered `method` as rejected by the
   * client, so its Protocol entry shows why instead of rendering as a clean
   * success (#1953).
   *
   * The SDK gives no request id with a decode failure — `SdkError` carries the
   * method and nothing else — so the id is recovered by correlation: the last
   * response received for that method. That is exact rather than approximate,
   * because the SDK rejects synchronously while decoding the response (inside
   * the transport's `onmessage`) and the caller's `catch` runs in the very next
   * microtask. Delivering another response for the same method in that window
   * would take a macrotask (a socket read), which cannot interleave there.
   *
   * A no-op when nothing has answered `method` this session.
   */
  markResponseRejected(method: string, reason: string): void {
    const id = this.lastAnsweredRequestByMethod.get(method);
    if (id === undefined) return;
    this.dispatchTypedEvent("responseRejected", { id, reason });
  }

  /**
   * Put the method's response correlation back where it was before a salvage
   * re-walk, so a caller that goes on to mark the failure still marks the
   * ORIGINAL rejected response.
   *
   * The re-walk answers the same method, so on any rethrow path the map points
   * at a lenient page that succeeded. `ManagedListState.refresh()` catches the
   * rethrown error and calls `markResponseRejected(method, ...)`, which would
   * then stamp "Rejected by the Inspector" onto that page and leave the real
   * one rendering clean — the same misattribution the capture inside
   * `salvageList` exists to prevent, just one frame further out. Deleting when
   * nothing had answered before makes the outer mark a no-op rather than a lie.
   */
  private restoreResponseCorrelation(
    method: string,
    id: string | number | undefined,
  ): void {
    if (id === undefined) this.lastAnsweredRequestByMethod.delete(method);
    else this.lastAnsweredRequestByMethod.set(method, id);
  }

  /** Every entry dropped from a list result as malformed, across methods (#1909). */
  getMalformedListItems(): MalformedListItem[] {
    return [...this.malformedListItems.values()].flat();
  }

  /**
   * Record (or clear) the malformed entries for one list method and notify.
   *
   * A no-op when the method had none and still has none, so the common case —
   * every conforming refresh, of which there are many — costs no event and no
   * re-render.
   */
  private setMalformedListItems(
    method: string,
    malformed: MalformedListItem[],
  ): void {
    const previous = this.malformedListItems.get(method) ?? [];
    if (previous.length === 0 && malformed.length === 0) return;
    if (malformed.length === 0) this.malformedListItems.delete(method);
    else this.malformedListItems.set(method, malformed);
    this.dispatchTypedEvent(
      "malformedListItemsChange",
      this.getMalformedListItems(),
    );
  }

  /**
   * Run a list aggregate, falling back to a per-item salvage when the SDK
   * rejects the result it received (#1909).
   *
   * The strict aggregate runs first and unchanged, so a conforming server pays
   * nothing: no extra request, no extra parse, and the SDK's response cache
   * still serves it. Only an `InvalidResult` rejection — a response in hand
   * that failed validation — reaches {@link salvageList}; every other failure
   * (transport drop, timeout, server-sent error) rethrows untouched, because
   * re-listing would not produce anything to salvage.
   */
  private async listAllSalvaging<T>({
    method,
    itemsKey,
    itemSchema,
    resultSchema,
    aggregate,
    metadata,
    finalize,
  }: {
    method: string;
    itemsKey: string;
    itemSchema: z.ZodType<T>;
    /** The method's real result schema — the salvage page schema is derived
     *  from it so every field except the entries is still validated. */
    resultSchema: z.ZodObject;
    aggregate: () => Promise<T[]>;
    metadata?: RequestMetadata;
    /**
     * Filter applied to SALVAGED entries only, to reproduce a filter the SDK's
     * strict aggregate applies for us. Without it the fallback would return a
     * longer list than the strict path — see the `tools/list` caller.
     */
    finalize?: (items: T[]) => T[];
  }): Promise<T[]> {
    try {
      const items = await this.invokeMcpClient(aggregate, { method });
      this.setMalformedListItems(method, []);
      return items;
    } catch (err) {
      // Deliberately narrower than the Protocol-marking predicate — see
      // `isSalvageableRejection`: an unrecognized result KIND is not a list
      // with a bad entry in it.
      if (!isSalvageableRejection(err)) throw err;
      const salvaged = await this.salvageList({
        method,
        itemsKey,
        itemSchema,
        resultSchema,
        metadata,
        err,
      });
      return finalize ? finalize(salvaged) : salvaged;
    }
  }

  /**
   * Split tools the way the SDK's own `tools/list` filter does: those kept, and
   * those excluded for invalid `x-mcp-header` annotations (SEP-2243), each with
   * its reason. Keeps everything on a connection that does not exclude.
   */
  private partitionXMcpHeaderTools(tools: Tool[]): {
    kept: Tool[];
    excluded: ExcludedTool[];
  } {
    if (!this.excludesInvalidXMcpHeaderTools()) {
      return { kept: tools, excluded: [] };
    }
    const kept: Tool[] = [];
    const excluded: ExcludedTool[] = [];
    for (const tool of tools) {
      const scan = scanXMcpHeaderDeclarations(tool.inputSchema);
      if (scan.valid) kept.push(tool);
      else excluded.push({ tool, reason: scan.reason });
    }
    return { kept, excluded };
  }

  /**
   * Re-walk a list method with pagination validated but entries left raw, then
   * validate each entry on its own — keeping the good ones and reporting the
   * rest (#1909).
   *
   * Two deliberate properties:
   *
   * - **The original error wins when nothing is salvageable.** If every entry
   *   validates here, the strict rejection was about something else (a
   *   top-level field, an era codec decision), so there is no per-item story to
   *   tell and swallowing it would hide a real failure. Rethrow the original.
   * - **A salvaged response is still a rejected response.** The Protocol entry
   *   is marked (#1953) with what was dropped, so the wire truth survives even
   *   though the list now renders.
   *
   * This walk is deliberately un-cached (it uses the raw per-page path), which
   * is fine: it only runs against a server that just returned a non-conforming
   * result.
   */
  private async salvageList<T>({
    method,
    itemsKey,
    itemSchema,
    resultSchema,
    metadata,
    err,
  }: {
    method: string;
    itemsKey: string;
    itemSchema: z.ZodType<T>;
    resultSchema: z.ZodObject;
    metadata?: RequestMetadata;
    err: unknown;
  }): Promise<T[]> {
    const pageSchema = lenientListPageSchema(resultSchema, itemsKey);
    // Capture the correlation id BEFORE re-walking. `markResponseRejected`
    // resolves "the last response received for this method", and the re-walk
    // below answers that same method one or more times — so marking afterwards
    // would stamp the rejection onto a salvage page that succeeded and leave
    // the actually-invalid response rendering as a clean success, which is the
    // precise lie #1953 exists to remove.
    const rejectedResponseId = this.lastAnsweredRequestByMethod.get(method);
    const valid: T[] = [];
    const malformed: MalformedListItem[] = [];
    const seenCursors = new Set<string>();
    let cursor: string | undefined;
    let pages = 0;
    try {
      do {
        // Bounded like the SDK aggregate this stands in for: a server emitting
        // endlessly UNIQUE cursors never trips the repeated-cursor guard below,
        // so without this the walk would run forever. Aborting surfaces the
        // original validation error rather than a truncated list.
        if (pages >= LIST_MAX_PAGES) throw listPaginationExceeded(method);
        pages += 1;
        const effectiveMeta = this.mergeMeta(metadata);
        const params = {
          ...(effectiveMeta ? { _meta: effectiveMeta } : {}),
          // `!== undefined`, not truthiness: "" is a valid cursor, and dropping it
          // would re-request page one and duplicate its entries until the
          // repeated-cursor guard below stopped the walk.
          ...(cursor !== undefined && { cursor }),
        };
        // The modern (2026-07-28) codec validates a result against the SPEC
        // schema for the method before the caller's schema is consulted, so a
        // lenient `client.request` is rejected exactly as the strict one was —
        // there is no salvage without going around it. The raw-wire channel that
        // exists for the modern `tasks/*` methods does precisely that: the frame
        // goes straight through the transport (still logged for the Protocol /
        // Network tabs) and only the caller's schema is applied. Legacy keeps the
        // ordinary SDK path, which honors request options and `_meta` for us.
        const requestOptions = this.getRequestOptions(
          this.progressTokenOf(metadata),
        );
        const page = await this.invokeMcpClient(
          () =>
            this.isModernEra()
              ? this.rawWireRequest(
                  method,
                  this.withModernEnvelope(params),
                  pageSchema,
                  {
                    signal: requestOptions.signal,
                    timeoutMs: requestOptions.timeout,
                  },
                )
              : this.client!.request(
                  { method, params },
                  pageSchema,
                  requestOptions,
                ),
          { method },
        );
        // The raw-wire path skips the era codec, so the envelope it would have
        // enforced is checked here; a violation is not salvageable.
        if (
          this.isModernEra() &&
          !ModernResultEnvelopeSchema.safeParse(page).success
        ) {
          throw err;
        }
        const items = rawItemsOf(page, itemsKey);
        // The page's list member is missing or isn't a list: a top-level
        // violation, not a per-item one. Reading it as "no entries" would return
        // a silently truncated list and discard the strict error that was right
        // about it.
        if (items === undefined) throw err;
        const salvaged = salvageListItems({
          method,
          items,
          schema: itemSchema,
          startIndex: valid.length + malformed.length,
        });
        valid.push(...salvaged.valid);
        malformed.push(...salvaged.malformed);
        cursor = nextCursorOf(page);
        if (cursor !== undefined) {
          /* v8 ignore next -- defensive: a spec-compliant server never repeats a cursor; this guards a non-converging server from an infinite walk (mirrors the SDK's drainList guard) */
          if (seenCursors.has(cursor)) break;
          seenCursors.add(cursor);
        }
      } while (cursor !== undefined);
    } catch (walkErr) {
      // The re-walk itself failed — its own decode rejection (a malformed
      // `nextCursor`, an unsalvageable page), or the connection going away
      // mid-walk. Either way the ORIGINAL error is the one to surface: it is
      // what the caller's list actually failed on, and `rejectedResponseId`
      // above was captured for that response, not this one. The secondary
      // failure is logged so it stays diagnosable rather than vanishing.
      if (walkErr !== err) {
        this.logger.warn(
          { err: walkErr, method },
          "Salvage re-walk failed; surfacing the original list error",
        );
      }
      this.restoreResponseCorrelation(method, rejectedResponseId);
      throw err;
    }

    // Nothing per-item was wrong, so the strict rejection was about something
    // this fallback cannot explain — surface it rather than hide it.
    if (malformed.length === 0) {
      this.restoreResponseCorrelation(method, rejectedResponseId);
      throw err;
    }

    if (rejectedResponseId !== undefined) {
      this.dispatchTypedEvent("responseRejected", {
        id: rejectedResponseId,
        reason: summarizeMalformed(malformed),
      });
    }
    this.setMalformedListItems(method, malformed);
    this.logger.warn(
      { method, malformed },
      "Dropped malformed entries from a list result; the rest of the list was kept",
    );
    return valid;
  }

  /** The current SEP-2243 excluded-tools set (empty on legacy/stdio). */
  getExcludedTools(): ExcludedTool[] {
    return this.excludedTools;
  }

  /**
   * Recompute the tools the SDK excludes from `tools/list` for invalid
   * `x-mcp-header` annotations (SEP-2243), and emit `excludedToolsChange`.
   * Returns `[]` without any round trip on connections that don't exclude
   * (legacy/stdio). Otherwise walks every page of the RAW `tools/list` (which,
   * unlike the SDK's high-level `listTools()`, is NOT filtered) and keeps the
   * tools whose annotation scan fails, each with its reason. A repeating cursor
   * stops the walk (non-converging-server guard, mirroring the SDK).
   */
  async refreshExcludedTools(
    metadata?: RequestMetadata,
  ): Promise<ExcludedTool[]> {
    const excluded: ExcludedTool[] = [];
    // Gated to connections that actually exclude; otherwise this is a pure
    // no-op (no round trip). The raw page request below guards the connection.
    if (this.excludesInvalidXMcpHeaderTools()) {
      const seenCursors = new Set<string>();
      let cursor: string | undefined;
      let pages = 0;
      do {
        // Same bound as `salvageList`, for the same reason: this walk is also
        // outside the SDK aggregate's `listMaxPages` cap. Throwing (rather than
        // committing a partial set) keeps the caller's "the excluded list may
        // be incomplete" warning the honest description of what happened.
        if (pages >= LIST_MAX_PAGES) throw listPaginationExceeded("tools/list");
        pages += 1;
        const page = await this.listToolsForScan(cursor, metadata);
        excluded.push(...this.partitionXMcpHeaderTools(page.tools).excluded);
        cursor = page.nextCursor;
        if (cursor !== undefined) {
          /* v8 ignore next -- defensive: a spec-compliant server never repeats a cursor; this guards a non-converging server from an infinite walk (mirrors the SDK's drainList guard) */
          if (seenCursors.has(cursor)) break;
          seenCursors.add(cursor);
        }
      } while (cursor !== undefined);
    }
    // The scan deliberately does NOT publish what it dropped into the
    // `tools/list` report. That report is rendered above the Tools list as
    // "entries dropped from this list", and the aggregate is what that list
    // is — so only the aggregate's salvage may write it.
    //
    // The reason is stronger than "these are two different requests". A
    // successful strict aggregate means every entry parsed, so the rendered
    // list has no malformed entries in it at all; and a FAILED aggregate runs
    // salvage, which writes the report itself. So by the time this walk finds
    // something, either the aggregate already reported it (with the indices
    // that match what is on screen), or the aggregate succeeded and whatever
    // this walk just found is provably not in the list being displayed — the
    // server changed, or the aggregate came from cache. Publishing here can
    // therefore only ever name entries the user cannot see.
    //
    // The finding is not lost: `listToolsForScan` marks the scan's own refused
    // response, so it surfaces on the Protocol entry for the exchange that
    // actually carried it, which is where it is true.
    this.excludedTools = excluded;
    this.dispatchTypedEvent("excludedToolsChange", excluded);
    return excluded;
  }

  /**
   * One page of `tools/list` with pagination validated but every entry left
   * raw, or `null` when a modern page lacks the era envelope the SDK codec would
   * have enforced (the raw-wire path goes around that codec).
   *
   * Modern pages travel the raw-wire channel because the modern codec validates
   * against the strict spec schema before the caller's lenient one is
   * consulted; legacy pages keep ordinary SDK request semantics. Both go through
   * `invokeMcpClient`, so direct auth recovery applies.
   */
  private async requestLenientToolsPage(
    cursor: string | undefined,
    metadata: RequestMetadata | undefined,
    signal?: AbortSignal,
  ): Promise<unknown> {
    const effectiveMeta = this.mergeMeta(metadata);
    const params = {
      ...(effectiveMeta ? { _meta: effectiveMeta } : {}),
      // See `salvageList`: "" is a valid cursor.
      ...(cursor !== undefined && { cursor }),
    };
    const pageSchema = lenientListPageSchema(ListToolsResultSchema, "tools");
    const requestOptions = this.getRequestOptions(
      this.progressTokenOf(metadata),
      signal,
    );
    const page = await this.invokeMcpClient(
      () =>
        this.isModernEra()
          ? this.rawWireRequest(
              "tools/list",
              this.withModernEnvelope(params),
              pageSchema,
              {
                signal: requestOptions.signal,
                timeoutMs: requestOptions.timeout,
              },
            )
          : this.client!.request(
              { method: "tools/list", params },
              pageSchema,
              requestOptions,
            ),
      { method: "tools/list" },
    );
    if (
      this.isModernEra() &&
      !ModernResultEnvelopeSchema.safeParse(page).success
    ) {
      return null;
    }
    return page;
  }

  /**
   * The server's own `tools/list` entry for `name`, exactly as listed, or
   * `undefined` when no listed entry has that name. Used by the MCP Apps host
   * to decide whether an app may call a tool (`_meta.ui.visibility`).
   *
   * Every call walks the server's listing fresh, page by page, rather than
   * reading the managed tool list or the SDK's response cache: a stale listing
   * could wrongly admit a tool whose visibility the server has since narrowed,
   * and the managed list may hold only the pages loaded so far.
   *
   * Entries are matched RAW, for two reasons. The strict aggregate rejects the
   * whole listing when any one entry fails the schema, which would make every
   * lookup fail on a server with a single malformed tool. And it silently
   * drops tools with invalid `x-mcp-header` declarations, which would then look
   * as though the server did not list them at all. The caller reads only the
   * fields it needs, from the server's own entry.
   *
   * Bounded by {@link LIST_MAX_PAGES} like every other walk; hitting the cap
   * throws rather than reporting "not found" from a partial listing. A page the
   * lenient schema still rejects (a bad `nextCursor`, a `tools` that is not a
   * list, a modern page without its envelope) throws too.
   */
  async findListedTool(
    name: string,
    signal?: AbortSignal,
  ): Promise<Record<string, unknown> | undefined> {
    if (!this.client) {
      throw new Error("Client is not connected");
    }
    const seenCursors = new Set<string>();
    let cursor: string | undefined;
    let pages = 0;
    do {
      if (pages >= LIST_MAX_PAGES) throw listPaginationExceeded("tools/list");
      pages += 1;
      const page = await this.requestLenientToolsPage(
        cursor,
        undefined,
        signal,
      );
      if (page === null) {
        throw new Error(
          "tools/list result is missing the modern result envelope",
        );
      }
      const items = rawItemsOf(page, "tools");
      /* v8 ignore next 3 -- the lenient page schema already requires `tools`
         to be an array, so this only narrows the type */
      if (items === undefined) {
        throw new Error("tools/list result has no tools array");
      }
      const match = items.find(
        (item): item is Record<string, unknown> =>
          isRecord(item) && item.name === name,
      );
      if (match) return match;
      cursor = nextCursorOf(page);
      if (cursor !== undefined) {
        // A repeated cursor would re-serve entries already searched.
        if (seenCursors.has(cursor)) return undefined;
        seenCursors.add(cursor);
      }
    } while (cursor !== undefined);
    return undefined;
  }

  /**
   * One page of the RAW `tools/list` for the SEP-2243 scan, tolerating a
   * malformed sibling entry (#1632 + #1909).
   *
   * The scan needs the unfiltered list, so it uses the strict single-page call
   * — but that call rejects the whole page when any entry is non-conforming,
   * which would blank the excluded set and leave a tool that vanished for an
   * invalid header with no explanation at all. That is the same failure #1909
   * is about, one level down. So on a decode rejection the page is re-fetched
   * leniently and scanned entry by entry.
   *
   * The malformed ones are not "excluded tools" and are not returned: they
   * describe THIS exchange, not the aggregate the Tools panel renders, so they
   * surface as the rejection reason on this response's own Protocol entry and
   * go no further (see `refreshExcludedTools`).
   */
  private async listToolsForScan(
    cursor: string | undefined,
    metadata: RequestMetadata | undefined,
  ): Promise<{
    tools: Tool[];
    nextCursor?: string;
  }> {
    try {
      return await this.requestToolsPage(cursor, metadata);
    } catch (err) {
      if (!isSalvageableRejection(err)) throw err;
      // Capture before the re-fetch, for the reason `salvageList` documents:
      // this refused response is a distinct exchange from the aggregate's, and
      // the re-fetch below moves the method's correlation off it. Without this
      // the scan's Protocol entry renders as a clean success even though the
      // client refused the result.
      const rejectedResponseId =
        this.lastAnsweredRequestByMethod.get("tools/list");
      try {
        const page = await this.requestLenientToolsPage(cursor, metadata);
        // Same era-envelope check as `salvageList`: the raw-wire path bypasses
        // the codec that would otherwise enforce it.
        if (page === null) throw err;
        const items = rawItemsOf(page, "tools");
        // Not a list at all — a top-level violation the per-item pass can't
        // explain, so the strict error stands (mirrors `salvageList`).
        if (items === undefined) throw err;
        const { valid, malformed } = salvageListItems({
          method: "tools/list",
          items,
          schema: toolItemSchemaForEra(this.isModernEra()),
        });
        // Mark regardless of what the re-fetch found. The list can change
        // between the two requests, so a conforming re-fetch is possible — and
        // it says nothing about the response that was actually refused. Leaving
        // that one unmarked because the SECOND request came back clean would
        // render a rejected exchange as a clean success, which is the lie
        // #1953 removes. With nothing per-item to name, the original decode
        // error is the reason.
        if (rejectedResponseId !== undefined) {
          this.dispatchTypedEvent("responseRejected", {
            id: rejectedResponseId,
            reason:
              malformed.length > 0
                ? summarizeMalformed(malformed)
                : err instanceof Error
                  ? err.message
                  : String(err),
          });
        }
        const nextCursor = nextCursorOf(page);
        return {
          tools: valid,
          ...(nextCursor !== undefined && { nextCursor }),
        };
      } catch (fallbackErr) {
        // The fallback could not explain the rejection — the re-fetch itself
        // failed, or the page carried a violation that is not per-item (a bad
        // modern envelope, a `tools` that is not a list).
        //
        // `salvageList` can simply rethrow here, because ITS caller
        // (`ManagedListState.refresh`) marks the Protocol entry from the error
        // it receives. This walk has no such backstop: `listAllTools` catches
        // and LOGS a failing scan so it can never fail the tools list, so an
        // unmarked rethrow leaves the response the client demonstrably refused
        // (`isSalvageableRejection` above proves it was an `InvalidResult`)
        // rendering as a clean exchange — the exact lie #1953 removes and the
        // one this method's own capture above exists to prevent. So mark it
        // here, with the ORIGINAL decode error as the reason: the fallback's
        // own failure is a different event, and the response being marked is
        // the one `err` was raised for.
        if (rejectedResponseId !== undefined) {
          this.dispatchTypedEvent("responseRejected", {
            id: rejectedResponseId,
            reason: err instanceof Error ? err.message : String(err),
          });
        }
        if (fallbackErr !== err) {
          this.logger.warn(
            { err: fallbackErr },
            "Excluded-tools salvage re-fetch failed; surfacing the original list error",
          );
        }
        // Restore the correlation the re-fetch moved, so a later mark for this
        // method does not land on a lenient page that succeeded.
        this.restoreResponseCorrelation("tools/list", rejectedResponseId);
        throw err;
      }
    }
  }

  /**
   * Call a tool. Caller must provide the Tool (e.g. from a state manager).
   * @param tool The tool to call (use tool.name for the request)
   * @param args Tool arguments
   * @param generalMetadata Optional general metadata
   * @param toolSpecificMetadata Optional tool-specific metadata (takes precedence over general)
   * @param taskOptions Optional task options (e.g. ttl) for task-augmented requests
   * @param options Optional call behavior; see {@link ToolCallOptions}
   * @returns Tool call response
   */
  async callTool(
    tool: Tool,
    args: Record<string, JsonValue>,
    generalMetadata?: RequestMetadata,
    toolSpecificMetadata?: RequestMetadata,
    taskOptions?: { ttl?: number },
    options?: ToolCallOptions,
  ): Promise<ToolCallInvocation> {
    if (!this.client) {
      throw new Error("Client is not connected");
    }

    if (tool.execution?.taskSupport === "required") {
      throw new Error(
        `Tool "${tool.name}" requires task support. Use callToolStream() instead of callTool().`,
      );
    }

    const request: ToolCallRequest = {
      tool,
      args,
      generalMetadata,
      toolSpecificMetadata,
      taskOptions,
      options,
    };
    // Track this call so `cancelToolCall()` can abort it. Aborting makes the SDK
    // send a `notifications/cancelled` to the server (the MCP cancellation flow)
    // and reject the pending request, which we surface as a
    // `ToolCallCancelledError`. This single slot is shared by *every* `callTool`
    // caller (last-writer-wins), so `cancelToolCall()` targets the most recently
    // started ordinary call — fine today since the Cancel button only surfaces
    // for the single Tools-screen call. Cleared in `finally`, but only if still
    // ours so a later overlapping call's controller isn't clobbered (#1458).
    const abortController = new AbortController();
    this.activeToolCallAbortController = abortController;
    try {
      return await this.callToolWithRetries(request, abortController);
    } finally {
      if (this.activeToolCallAbortController === abortController) {
        this.activeToolCallAbortController = undefined;
      }
    }
  }

  /**
   * The URL-elicitation retry loop for {@link callTool}, factored out so the
   * caller can wrap it in the abort-controller lifecycle (`try`/`finally`). On a
   * user cancellation (the call's abort signal fired with the cancel reason) the
   * SDK has already sent `notifications/cancelled`, so we throw a
   * {@link ToolCallCancelledError} without recording a failed call — the cancel
   * was intentional, not a failure.
   */
  private async callToolWithRetries(
    request: ToolCallRequest,
    abortController: AbortController,
  ): Promise<ToolCallInvocation> {
    const { tool, args, generalMetadata, toolSpecificMetadata } = request;
    // Retry-loop state for the URL-elicitation error path: a `-32042`
    // (UrlElicitationRequired) response means the server needs the user to
    // complete one or more URL elicitations before the call can succeed. We
    // surface them, wait for completion, then re-issue the same call. The
    // counter bounds a server that keeps returning `-32042` so we can't spin
    // forever (each accepted round is one attempt). `presentedUrls` guards the
    // loop: a retry that re-requests a URL we already handled can't progress, so
    // we abort with a UrlElicitationLoopError rather than re-prompt.
    let urlElicitationAttempt = 0;
    const presentedUrls = new Set<string>();
    while (true) {
      try {
        return await this.attemptToolCall(request, abortController.signal);
      } catch (error) {
        const operationError = unwrapTaskDispatchError(error);
        if (operationError instanceof ToolCallCancelledError)
          throw operationError;
        // The controller was aborted. A deliberate `cancelToolCall()` (matched
        // by reason) means the SDK already sent `notifications/cancelled` if the
        // abort landed during a `client.request` leg — so surface a clean
        // cancellation, not a generic failure, and don't record it in history.
        // If instead the abort lands while an MRTR round is awaiting an embedded
        // pending request (between `client.request` legs), there is no in-flight
        // SDK request, so nothing is sent on the wire — `wirePendingAbort` just
        // rejects the pending request and the driver abandons the retry; the
        // outcome here is identical. Any other abort (e.g. a disconnect, which
        // aborts with a different reason) falls through to the normal error path
        // (#1458).
        if (
          abortController.signal.aborted &&
          abortController.signal.reason === TOOL_CALL_CANCELLED_REASON
        ) {
          throw new ToolCallCancelledError(tool.name);
        }
        const urlElicitations = getUrlElicitationsFromError(operationError);
        if (
          urlElicitations &&
          urlElicitations.length > 0 &&
          urlElicitationAttempt < MAX_URL_ELICITATION_RETRIES
        ) {
          // Loop guard: the server repeated a URL we already handled this call.
          const repeated = urlElicitations.find((e) =>
            presentedUrls.has(e.url),
          );
          if (repeated) {
            const loopError = new UrlElicitationLoopError(repeated.url);
            this.dispatchFailedToolCall(
              tool,
              args,
              generalMetadata,
              toolSpecificMetadata,
              loopError.message,
            );
            throw loopError;
          }
          urlElicitationAttempt++;
          for (const e of urlElicitations) {
            presentedUrls.add(e.url);
          }
          const action = await this.runUrlElicitations(urlElicitations);
          if (action === "accept") {
            continue;
          }
          // The user declined/cancelled a required URL elicitation, so the
          // original call can't proceed. Surface it as a failed call with a
          // clear reason instead of the raw "-32042" message.
          const abortError = new Error(
            `Tool call cancelled: required URL elicitation was ${
              action === "decline" ? "declined" : "cancelled"
            }.`,
          );
          this.dispatchFailedToolCall(
            tool,
            args,
            generalMetadata,
            toolSpecificMetadata,
            abortError.message,
          );
          throw abortError;
        }
        // Not a URL-elicitation error (or the non-spec no-list variant, or
        // retries exhausted): record + rethrow so the caller can surface it.
        // The App distinguishes the no-list `-32042` case (a dedicated toast)
        // via getUrlElicitationsFromError on the thrown error.
        if (urlElicitations && urlElicitations.length > 0) {
          // A non-empty list here means the retry cap was hit (the live path
          // returns or continues). Log the give-up so a server that keeps
          // demanding new URL elicitations is diagnosable rather than looking
          // like an ordinary failure.
          this.logger.warn(
            { tool: tool.name, attempts: urlElicitationAttempt },
            `Tool "${tool.name}" still required URL elicitations after ${MAX_URL_ELICITATION_RETRIES} attempts; giving up.`,
          );
        }
        this.dispatchFailedToolCall(
          tool,
          args,
          generalMetadata,
          toolSpecificMetadata,
          operationError instanceof Error
            ? operationError.message
            : String(operationError),
        );
        throw operationError;
      }
    }
  }

  /**
   * Coerce the string-valued entries of a tool's arguments to the types its
   * `inputSchema` declares (the Tools form hands everything over as text).
   * Shared by the two `tools/call` entry points — {@link attemptToolCall} and
   * {@link callToolStream} — so both put the SAME arguments on the wire.
   * `options.verbatimArgs` skips it, for arguments that are already typed JSON.
   */
  private convertStringToolArgs(
    tool: Tool,
    args: Record<string, JsonValue>,
    options: ToolCallOptions | undefined,
  ): Record<string, JsonValue> {
    if (options?.verbatimArgs) return args;
    const stringArgs: Record<string, string> = {};
    for (const [key, value] of Object.entries(args)) {
      if (typeof value === "string") {
        stringArgs[key] = value;
      }
    }
    if (Object.keys(stringArgs).length === 0) return args;
    return { ...args, ...convertToolParameters(tool, stringArgs) };
  }

  /** Add modern x-mcp-* parameter mirrors without dropping caller headers. */
  private applyMirroredParamHeaders(
    requestOptions: RequestOptions,
    tool: Tool,
    args: Record<string, JsonValue>,
  ): void {
    if (!this.isModernEra()) return;
    const mirroredHeaders = mcpParamHeadersForTool(tool, args);
    if (Object.keys(mirroredHeaders).length === 0) return;
    requestOptions.headers = {
      ...requestOptions.headers,
      ...mirroredHeaders,
    };
  }

  /**
   * Return only the headers the ext-tasks raw call supports. The package/raw
   * channel owns its fixed request timeout, and task progress is observed from
   * transport events; ordinary SDK calls continue to use getRequestOptions().
   */
  private mirroredTaskParamHeaders(
    tool: Tool,
    args: Record<string, JsonValue>,
  ): Readonly<Record<string, string>> | undefined {
    if (!this.isModernEra()) return undefined;
    const headers = mcpParamHeadersForTool(tool, args);
    return Object.keys(headers).length === 0 ? undefined : headers;
  }

  private async callTaskToolAndSettle(
    tool: Tool,
    args: Record<string, JsonValue>,
    metadata: RequestMetadata | undefined,
    preference: "allow" | "prefer",
    retentionMs: number | undefined,
    signal?: AbortSignal,
    progressToken?: ProgressToken,
    recovery?: { reference?: SerializedTaskReference },
  ): Promise<CallToolResult> {
    const session = this.taskSession;
    if (!session) throw new Error("Client is not connected");
    // This path calls the task session directly rather than through
    // `getRequestOptions`, so it folds in the ambient request signal itself
    // (#1783): a modern-era or task-required call must abort with its caller
    // too, or a daemon caller's hang-up leaves it holding the connection.
    signal = combineAbortSignals(signal, this.ambientRequestSignal);
    const headers = this.mirroredTaskParamHeaders(tool, args);
    let lastTask: InspectorTask | undefined;
    let outcomeEmitted = false;
    if (progressToken !== undefined) this.taskProgress.acquire(progressToken);
    try {
      // On an auth-recovery rerun, resume the task the first attempt created
      // (its reference is captured below), because repeating tools/call would
      // start a duplicate task on the server.
      const execution = recovery?.reference
        ? await session.resumeTask<CallToolResult>(recovery.reference, {
            resultCodec: taskToolResultCodec,
            declaration: toolDeclarationFromMcpTool(tool),
            signal,
          })
        : await session.callTool<CallToolResult>(
            tool.name,
            toJsonValue(args) as Readonly<Record<string, TasksJsonValue>>,
            {
              resultCodec: taskToolResultCodec,
              declaration: toolDeclarationFromMcpTool(tool),
              signal,
              requestTimeoutMs: this.requestTimeout,
              // Forwarded so legacy calls routed through the SDK adapter keep
              // the inactivity-timeout semantics of the old direct
              // client.request path (modern raw dispatch re-arms on its own).
              resetTimeoutOnProgress: this.resetTimeoutOnProgress,
              task: { preference, retentionMs },
              ...(metadata === undefined
                ? {}
                : {
                    metadata: toJsonValue(metadata) as Readonly<
                      Record<string, TasksJsonValue>
                    >,
                  }),
              ...(headers === undefined ? {} : { headers }),
            },
          );
      if (recovery !== undefined && execution.kind === "task") {
        recovery.reference = execution.serializeReference();
      }
      const settlement = await execution.settle({
        signal,
        onEvent: (event) => {
          const emitted = this.emitTaskExecutionEvent(event, progressToken);
          // A dispatched outcome event already carried the terminal error,
          // so the catch below must not re-emit the same failure.
          if (event.type === "outcome" && emitted !== undefined)
            outcomeEmitted = true;
          lastTask = emitted ?? lastTask;
        },
      });
      if (settlement.outcome.status === "cancelled") {
        // Synthesize the terminal "cancelled" update when none was observed,
        // because the cancel ack ends the local task lifetime immediately —
        // often before the server publishes a cancelled snapshot — and the
        // UI must land on the true state without a refresh (#1455).
        if (settlement.outcome.task === undefined && lastTask !== undefined) {
          const task: InspectorTask = { ...lastTask, status: "cancelled" };
          const detail = { taskId: task.taskId, task };
          this.dispatchTypedEvent("toolCallTaskUpdated", detail);
          this.dispatchTypedEvent("requestorTaskUpdated", detail);
        }
        throw new ToolCallCancelledError(tool.name);
      }
      return this.unwrapTaskOutcome(settlement.outcome);
    } catch (error) {
      const operationError = unwrapTaskDispatchError(error);
      if (
        !(operationError instanceof ToolCallCancelledError) &&
        !outcomeEmitted
      ) {
        this.emitTaskError(lastTask, operationError);
      }
      throw operationError;
    } finally {
      if (progressToken !== undefined)
        this.taskProgress.release(progressToken, lastTask?.taskId);
    }
  }

  /**
   * Run a single tools/call attempt: convert args, issue the request, validate,
   * and return a successful {@link ToolCallInvocation}. Throws on any error
   * (including a `-32042` UrlElicitationRequired response); {@link callTool}'s
   * retry loop owns the elicitation handling and failure bookkeeping.
   */
  private async attemptToolCall(
    request: ToolCallRequest,
    signal?: AbortSignal,
  ): Promise<ToolCallInvocation> {
    const {
      tool,
      args,
      generalMetadata,
      toolSpecificMetadata,
      taskOptions,
      options,
    } = request;
    if (!this.client) throw new Error("Client is not connected");
    const convertedArgs = this.convertStringToolArgs(tool, args, options);
    const callMetadata =
      generalMetadata || toolSpecificMetadata
        ? { ...(generalMetadata || {}), ...(toolSpecificMetadata || {}) }
        : undefined;
    const metadata = this.mergeMeta(callMetadata);
    let invocationMetadata = metadata;
    const timestamp = new Date();

    let result: CallToolResult;
    if (taskOptions === undefined && !this.isModernEra()) {
      const params = {
        name: tool.name,
        arguments: convertedArgs,
        ...(metadata ? { _meta: metadata } : {}),
      };
      const requestOptions = this.getRequestOptions(
        this.progressTokenOf(metadata),
        signal,
      );
      this.applyMirroredParamHeaders(requestOptions, tool, convertedArgs);
      result = await this.invokeMcpClient(
        () =>
          this.requestWithInputRequired(
            "tools/call",
            params,
            CallToolResultSchema,
            requestOptions,
          ),
        { method: "tools/call", toolName: tool.name },
      );
    } else {
      const progressToken = this.progress
        ? (this.progressTokenOf(metadata) ?? crypto.randomUUID())
        : undefined;
      invocationMetadata =
        progressToken === undefined
          ? metadata
          : { ...(metadata ?? {}), progressToken };
      // Shared across recovery reruns because a rerun must resume the task the
      // first attempt already created rather than start a duplicate.
      const recovery: { reference?: SerializedTaskReference } = {};
      result = await this.withDirectAuthRecovery(
        () =>
          this.callTaskToolAndSettle(
            tool,
            convertedArgs,
            invocationMetadata,
            taskOptions === undefined ? "allow" : "prefer",
            taskOptions?.ttl,
            signal,
            progressToken,
            recovery,
          ),
        { method: "tools/call", toolName: tool.name },
      );
    }

    const outputValidationError = this.validateToolOutput(tool, result);
    if (outputValidationError && !options?.skipOutputValidation) {
      throw new ToolOutputValidationError(outputValidationError);
    }
    const invocation: ToolCallInvocation = {
      toolName: tool.name,
      params: args,
      result,
      timestamp,
      success: true,
      metadata: invocationMetadata,
      outputValidationError,
    };
    this.dispatchTypedEvent("toolCallResultChange", invocation);
    return invocation;
  }

  /**
   * Record a failed tools/call as a `toolCallResultChange` event (history + the
   * Tools panel) without throwing. {@link callTool} calls this before rethrowing
   * so a failure — whether a transport error, a declined URL elicitation, or a
   * non-spec `-32042` — lands in the request history exactly once.
   */
  private dispatchFailedToolCall(
    tool: Tool,
    args: Record<string, JsonValue>,
    generalMetadata: RequestMetadata | undefined,
    toolSpecificMetadata: RequestMetadata | undefined,
    errorMessage: string,
  ): void {
    const callMetadata: RequestMetadata | undefined =
      generalMetadata || toolSpecificMetadata
        ? { ...(generalMetadata || {}), ...(toolSpecificMetadata || {}) }
        : undefined;
    const metadata = this.mergeMeta(callMetadata);
    this.dispatchTypedEvent("toolCallResultChange", {
      toolName: tool.name,
      params: args,
      result: null,
      timestamp: new Date(),
      success: false,
      error: errorMessage,
      metadata,
    });
  }

  /**
   * Surface the URL elicitations carried by a `-32042` error, one at a time and
   * in order (per the spec's "URL mode with elicitation required error" flow),
   * returning as soon as the user declines/cancels one. Returns `"accept"` only
   * when every elicitation was accepted, which is {@link callTool}'s signal to
   * retry the original call.
   */
  private async runUrlElicitations(
    elicitations: ElicitRequestURLParams[],
  ): Promise<ElicitResult["action"]> {
    for (const params of elicitations) {
      const action = await this.awaitUrlElicitation(params);
      if (action !== "accept") {
        return action;
      }
    }
    return "accept";
  }

  /**
   * Add one error-path URL elicitation to the pending queue (so it renders in
   * the same modal as request-path elicitations) and resolve with the user's
   * action. Unlike the request-path handler there is no server request to
   * answer — accepting it just unblocks the retry; the server's optional
   * `notifications/elicitation/complete` resolves it as accepted too (via
   * `completeIfPending`).
   */
  private awaitUrlElicitation(
    params: ElicitRequestURLParams,
  ): Promise<ElicitResult["action"]> {
    return new Promise<ElicitResult["action"]>((resolve) => {
      const request = {
        method: "elicitation/create",
        params,
      } as ElicitRequest;
      const message = new ElicitationCreateMessage(
        request,
        (result) => resolve(result.action),
        (id) => this.removePendingElicitation(id),
      );
      this.addPendingElicitation(message);
    });
  }

  /**
   * Non-fatally validate a delivered tool result against the tool's outputSchema
   * (used by the skipOutputValidation path). Delegates to the pure
   * {@link validateToolOutput} helper with this client's lazily-built
   * bounded-time validator. Returns an advisory message, or undefined when valid.
   */
  private validateToolOutput(
    tool: Tool,
    result: CallToolResult,
  ): string | undefined {
    this.outputValidator ??= new LinearPatternJsonSchemaValidator();
    return validateToolOutput(this.outputValidator, tool, result);
  }

  private cancelPendingTaskInput(taskId: string): void {
    for (const request of [
      ...this.pendingElicitations,
      ...this.pendingSamples,
    ]) {
      if (request.taskId === taskId) request.cancel();
    }
    this.pendingElicitations = this.pendingElicitations.filter(
      (request) => request.taskId !== taskId,
    );
    this.pendingSamples = this.pendingSamples.filter(
      (request) => request.taskId !== taskId,
    );
    this.dispatchTypedEvent(
      "pendingElicitationsChange",
      this.pendingElicitations,
    );
    this.dispatchTypedEvent("pendingSamplesChange", this.pendingSamples);
  }

  /** Attach ext-tasks to the negotiated SDK session without taking over tool discovery. */
  private async attachTaskSession(): Promise<void> {
    const client = this.client;
    if (!client) return;
    const endpointId = await taskSessionEndpointId(
      this.transportConfig,
      this.clientInfo,
    );
    await this.closeTaskSession();
    // Re-check session ownership because disconnect() (or a transport crash)
    // can overtake either await above: it closes the current task session
    // while this method is suspended, and installing a new session on the
    // torn-down client would leave extension-owned callbacks and state alive
    // until a later reconnect/disconnect. `disconnecting` covers a teardown
    // that claimed ownership but has not yet settled the status.
    if (
      this.client !== client ||
      this.disconnecting ||
      this.status !== "connected"
    )
      return;
    this.taskSession = createTaskSessionFromClient(client, {
      endpointId,
      // ext-tasks is unbounded by default; the Inspector opts into the same
      // runaway budget its own raw MRTR path enforces (MRTR_MAX_ROUNDS).
      maxInputRounds: InspectorClient.MRTR_MAX_ROUNDS,
      rawDispatch: this.dispatchTaskRequest,
      v2RequestFraming: {
        protocolVersion: this.protocolVersion!,
        clientInfo: toJsonValue(this.clientInfo) as Readonly<
          Record<string, TasksJsonValue>
        >,
        clientCapabilities: toJsonValue(this.clientCapabilities) as Readonly<
          Record<string, TasksJsonValue>
        >,
      },
      // declaration. A no-op recovery fallback prevents duplicate tools/list traffic.
      tools: { currentTool: () => undefined },
      onInputRequest: createApplicationInputHandler({
        elicitation: async (request, context) => {
          const result = await this.enqueuePendingElicitation(
            {
              method: "elicitation/create",
              params: request.params,
            } as ElicitRequest,
            taskInputOrigin(context.delivery),
            context.signal,
          );
          return {
            ...jsonObject(result),
            action: result.action,
            ...(result.content === undefined
              ? {}
              : {
                  // Narrowing cast (subset of JsonValue): the elicitation UI
                  // produces schema-constrained scalars/string arrays, and
                  // the ext-tasks wire schema re-validates on send.
                  content: jsonObject(result.content) as Readonly<
                    Record<string, ApplicationElicitContentValue>
                  >,
                }),
          };
        },
        sampling: async (request, context) => {
          const result = await this.enqueuePendingSample(
            {
              method: "sampling/createMessage",
              params: request.params,
            } as CreateMessageRequest,
            taskInputOrigin(context.delivery),
            context.signal,
          );
          return {
            ...jsonObject(result),
            model: result.model,
            role: result.role,
            // Narrowing cast (subset of JsonValue): the SDK sampling result
            // carries protocol content blocks, and the ext-tasks wire schema
            // re-validates on send — same shape as the elicitation cast above.
            content: toJsonValue(result.content) as
              | ApplicationSamplingContentBlock
              | readonly ApplicationSamplingContentBlock[],
          };
        },
        roots: async () => ({ roots: this.applicationRoots() }),
      }),
      onError: (error) =>
        this.logger.error({ error }, "ext-tasks background error"),
    });
  }

  /**
   * Project configured roots to the ext-tasks handler shape. Mapped
   * field-by-field because ApplicationRoot requires a typed string uri,
   * which a JSON-record projection would erase.
   */
  private applicationRoots(): readonly ApplicationRoot[] {
    return (
      this.roots?.map((root) => ({
        uri: root.uri,
        ...(root.name === undefined ? {} : { name: root.name }),
        ...(root._meta === undefined ? {} : { _meta: jsonObject(root._meta) }),
      })) ?? []
    );
  }

  /** Release extension-owned state without ever leaving the SDK adapter installed. */
  private async closeTaskSession(): Promise<void> {
    const session = this.taskSession;
    this.taskSession = null;
    await session?.close();
  }

  private async closeTaskSessionBestEffort(): Promise<void> {
    try {
      await this.closeTaskSession();
    } catch (error) {
      this.logger.warn({ error }, "Failed to close ext-tasks session");
    }
  }

  private emitTaskExecutionEvent(
    event: TaskExecutionEvent<CallToolResult>,
    progressToken?: ProgressToken,
  ): InspectorTask | undefined {
    const view = taskViewFromExecutionEvent(event);
    if (view === undefined) return undefined;
    const task = toInspectorTask(view);
    if (progressToken !== undefined)
      this.taskProgress.correlate(progressToken, task.taskId);
    const outcomeDetail =
      event.type !== "outcome" || event.outcome.status === "cancelled"
        ? {}
        : event.outcome.status === "completed"
          ? { result: event.outcome.result }
          : { error: toProtocolError(event.outcome.error) };
    const detail = { taskId: task.taskId, task, ...outcomeDetail };
    this.dispatchTypedEvent("toolCallTaskUpdated", detail);
    this.dispatchTypedEvent("requestorTaskUpdated", detail);
    return task;
  }

  private unwrapTaskOutcome(
    outcome: Parameters<typeof resultFromTaskOutcome<CallToolResult>>[0],
  ): CallToolResult {
    try {
      return resultFromTaskOutcome(outcome);
    } catch (error) {
      throw toProtocolError(error);
    }
  }

  private emitTaskError(
    lastTask: InspectorTask | undefined,
    reason: unknown,
  ): void {
    if (!lastTask) return;
    const error = toProtocolError(reason);
    const detail = { taskId: lastTask.taskId, task: lastTask, error };
    this.dispatchTypedEvent("toolCallTaskUpdated", detail);
    this.dispatchTypedEvent("requestorTaskUpdated", detail);
  }

  /**
   * Call a tool with task support (streaming).
   * Caller must provide the Tool (e.g. from a state manager).
   * @param tool The tool to call (use tool.name for the request)
   * @param args Tool arguments
   * @param generalMetadata Optional general metadata
   * @param toolSpecificMetadata Optional tool-specific metadata (takes precedence over general)
   * @param taskOptions Optional task options (e.g. ttl) for task-augmented requests
   * @param options Optional call behavior; see {@link ToolCallOptions}
   * @returns Tool call response
   */
  async callToolStream(
    tool: Tool,
    args: Record<string, JsonValue>,
    generalMetadata?: RequestMetadata,
    toolSpecificMetadata?: RequestMetadata,
    taskOptions?: { ttl?: number },
    options?: ToolCallOptions,
  ): Promise<ToolCallInvocation> {
    const convertedArgs = this.convertStringToolArgs(tool, args, options);
    const callMetadata =
      generalMetadata || toolSpecificMetadata
        ? { ...(generalMetadata || {}), ...(toolSpecificMetadata || {}) }
        : undefined;
    const metadata = this.mergeMeta(callMetadata);
    const progressToken = this.progress
      ? (this.progressTokenOf(metadata) ?? crypto.randomUUID())
      : undefined;
    const taskCallMetadata =
      progressToken === undefined
        ? metadata
        : { ...(metadata ?? {}), progressToken };
    const timestamp = new Date();
    try {
      // Shared across recovery reruns because a rerun must resume the task the
      // first attempt already created rather than start a duplicate.
      const recovery: { reference?: SerializedTaskReference } = {};
      const result = await this.withDirectAuthRecovery(
        () =>
          this.callTaskToolAndSettle(
            tool,
            convertedArgs,
            taskCallMetadata,
            "prefer",
            taskOptions?.ttl,
            undefined,
            progressToken,
            recovery,
          ),
        { method: "tools/call", toolName: tool.name },
      );
      const outputValidationError = this.validateToolOutput(tool, result);
      if (outputValidationError && !options?.skipOutputValidation) {
        throw new ToolOutputValidationError(outputValidationError);
      }
      const invocation: ToolCallInvocation = {
        toolName: tool.name,
        params: args,
        result,
        timestamp,
        success: true,
        metadata: taskCallMetadata,
        outputValidationError,
      };
      this.dispatchTypedEvent("toolCallResultChange", invocation);
      return invocation;
    } catch (error) {
      const operationError = unwrapTaskDispatchError(error);
      if (!(operationError instanceof ToolCallCancelledError)) {
        this.dispatchFailedToolCall(
          tool,
          args,
          generalMetadata,
          toolSpecificMetadata,
          operationError instanceof Error
            ? operationError.message
            : String(operationError),
        );
      }
      throw operationError;
    }
  }

  /**
   * List available resources with pagination support (stateless; state managers hold the list).
   * @param cursor Optional cursor for pagination
   * @param metadata Optional metadata to include in the request
   * @returns Object containing resources array and optional nextCursor
   */
  async listResources(
    cursor?: string,
    metadata?: RequestMetadata,
  ): Promise<{ resources: Resource[]; nextCursor?: string }> {
    if (!this.client) {
      throw new Error("Client is not connected");
    }
    const effectiveMeta = this.mergeMeta(metadata);
    const params: ListResourcesRequest["params"] = {
      ...(effectiveMeta ? { _meta: effectiveMeta } : {}),
      // `!== undefined`, not truthiness: a cursor is opaque and `""` is a
      // legal value a server may hand back. Dropping it asks for page one
      // again, so a caller walking pages would loop on the first page.
      ...(cursor !== undefined ? { cursor } : {}),
    };
    const response = await this.invokeMcpClient(() =>
      this.client!.request(
        { method: "resources/list", params },
        ListResourcesResultSchema,
        this.getRequestOptions(this.progressTokenOf(metadata)),
      ),
    );
    return {
      resources: response.resources || [],
      nextCursor: response.nextCursor,
    };
  }

  /**
   * Aggregate ALL pages of `resources/list` via the SDK's high-level
   * cache-aware `client.listResources()`. See {@link listAllTools} for the
   * `cacheMode` semantics; this is the path the managed resource list uses on
   * refresh.
   */
  async listAllResources(options?: {
    cacheMode?: CacheMode;
    metadata?: RequestMetadata;
  }): Promise<{ resources: Resource[] }> {
    if (!this.client) {
      throw new Error("Client is not connected");
    }
    const resources = await this.listAllSalvaging({
      method: "resources/list",
      itemsKey: "resources",
      resultSchema: ListResourcesResultSchema,
      itemSchema: ResourceSchema,
      metadata: options?.metadata,
      aggregate: async () => [
        ...(
          await this.client!.listResources(
            this.aggregateListParams(options?.metadata),
            this.getCacheableRequestOptions(options?.cacheMode),
          )
        ).resources,
      ],
    });
    return { resources };
  }

  /**
   * Read a resource by URI
   * @param uri Resource URI
   * @param metadata Optional metadata to include in the request
   * @returns Resource content
   */
  async readResource(
    uri: string,
    metadata?: RequestMetadata,
  ): Promise<ResourceReadInvocation> {
    if (!this.client) {
      throw new Error("Client is not connected");
    }
    const effectiveMeta = this.mergeMeta(metadata);
    const params: ReadResourceRequest["params"] = {
      uri,
      ...(effectiveMeta ? { _meta: effectiveMeta } : {}),
    };
    // MRTR-driven (#1704): a modern `resources/read` can return `input_required`
    // (embedding an elicitation/sampling request); the driver pauses at the
    // pending-request UI and retries with the answer. Legacy is a single round.
    const result = await this.invokeMcpClient(
      () =>
        this.requestWithInputRequired(
          "resources/read",
          params,
          ReadResourceResultSchema,
          this.getRequestOptions(this.progressTokenOf(metadata)),
        ),
      { method: "resources/read" },
    );
    const invocation: ResourceReadInvocation = {
      result,
      timestamp: new Date(),
      uri,
      metadata: effectiveMeta,
    };
    this.dispatchTypedEvent("resourceContentChange", {
      uri,
      content: invocation,
      timestamp: invocation.timestamp,
    });
    return invocation;
  }

  /**
   * Read a resource from a template by expanding the template URI with parameters
   * This encapsulates the business logic of template expansion and associates the
   * loaded resource with its template in InspectorClient state
   * @param templateName The name/ID of the resource template
   * @param params Parameters to fill in the template variables
   * @param metadata Optional metadata to include in the request
   * @returns The resource content along with expanded URI and template name
   * @throws Error if template is not found or URI expansion fails
   */
  async readResourceFromTemplate(
    uriTemplate: string,
    params: Record<string, string>,
    metadata?: RequestMetadata,
  ): Promise<ResourceTemplateReadInvocation> {
    if (!this.client) {
      throw new Error("Client is not connected");
    }

    const uriTemplateString = uriTemplate;

    // Expand through the shared helper in ./uriTemplate.js so this and the web
    // Resources form cannot disagree. It covers the expression shapes the SDK's
    // own expander gets wrong -- `{a,b}`, `{;id}`, and the `{id:3}` prefix
    // modifier (#1919).
    //
    // `params` is passed through AS GIVEN. Only an *absent* key omits its
    // expression; a key present with `""` is a defined RFC 6570 value and
    // expands (`{?q}` -> `?q=`, `{;q}` -> `;q`), which is what lets a caller
    // request those URIs deliberately. A caller whose values come from a form
    // -- where an untouched field is indistinguishable from a deliberately
    // empty one -- drops its blanks with `definedValues` first, as the TUI's
    // ResourceTestModal does.
    let expandedUri: string;
    try {
      expandedUri = expandUriTemplateStrict(uriTemplateString, params);
    } catch (error) {
      throw new Error(
        `Failed to expand URI template "${uriTemplate}": ${error instanceof Error ? error.message : String(error)}`,
        { cause: error },
      );
    }

    // Always fetch fresh content: Call readResource with expanded URI
    const readInvocation = await this.readResource(expandedUri, metadata);

    // Create the template invocation object. Use the merged metadata recorded
    // by readResource so the template-level history matches what was sent.
    const invocation: ResourceTemplateReadInvocation = {
      uriTemplate: uriTemplateString,
      expandedUri,
      result: readInvocation.result,
      timestamp: readInvocation.timestamp,
      params,
      metadata: readInvocation.metadata,
    };

    this.dispatchTypedEvent("resourceTemplateContentChange", {
      uriTemplate: uriTemplateString,
      content: invocation,
      params,
      timestamp: invocation.timestamp,
    });

    return invocation;
  }

  /**
   * List resource templates with pagination support (stateless; state managers hold the list).
   * @param cursor Optional cursor for pagination
   * @param metadata Optional metadata to include in the request
   * @returns Object containing resourceTemplates array and optional nextCursor
   */
  async listResourceTemplates(
    cursor?: string,
    metadata?: RequestMetadata,
  ): Promise<{ resourceTemplates: ResourceTemplate[]; nextCursor?: string }> {
    if (!this.client) {
      throw new Error("Client is not connected");
    }
    const effectiveMeta = this.mergeMeta(metadata);
    const params: ListResourceTemplatesRequest["params"] = {
      ...(effectiveMeta ? { _meta: effectiveMeta } : {}),
      // `!== undefined`, not truthiness: a cursor is opaque and `""` is a
      // legal value a server may hand back. Dropping it asks for page one
      // again, so a caller walking pages would loop on the first page.
      ...(cursor !== undefined ? { cursor } : {}),
    };
    const response = await this.invokeMcpClient(
      () =>
        this.client!.request(
          { method: "resources/templates/list", params },
          ListResourceTemplatesResultSchema,
          this.getRequestOptions(this.progressTokenOf(metadata)),
        ),
      { method: "resources/templates/list" },
    );
    return {
      resourceTemplates: response.resourceTemplates || [],
      nextCursor: response.nextCursor,
    };
  }

  /**
   * Aggregate ALL pages of `resources/templates/list` via the SDK's high-level
   * cache-aware `client.listResourceTemplates()`. See {@link listAllTools} for
   * the `cacheMode` semantics; this is the path the managed resource-template
   * list uses on refresh.
   */
  async listAllResourceTemplates(options?: {
    cacheMode?: CacheMode;
    metadata?: RequestMetadata;
  }): Promise<{ resourceTemplates: ResourceTemplate[] }> {
    if (!this.client) {
      throw new Error("Client is not connected");
    }
    const resourceTemplates = await this.listAllSalvaging({
      method: "resources/templates/list",
      itemsKey: "resourceTemplates",
      resultSchema: ListResourceTemplatesResultSchema,
      itemSchema: ResourceTemplateSchema,
      metadata: options?.metadata,
      aggregate: async () => [
        ...(
          await this.client!.listResourceTemplates(
            this.aggregateListParams(options?.metadata),
            this.getCacheableRequestOptions(options?.cacheMode),
          )
        ).resourceTemplates,
      ],
    });
    return { resourceTemplates };
  }

  /**
   * List available prompts with pagination support
   * @param cursor Optional cursor for pagination
   * @param metadata Optional metadata to include in the request
   * @returns Object containing prompts array and optional nextCursor
   */
  async listPrompts(
    cursor?: string,
    metadata?: RequestMetadata,
  ): Promise<{ prompts: Prompt[]; nextCursor?: string }> {
    if (!this.client) {
      throw new Error("Client is not connected");
    }
    const effectiveMeta = this.mergeMeta(metadata);
    const params: ListPromptsRequest["params"] = {
      ...(effectiveMeta ? { _meta: effectiveMeta } : {}),
      // `!== undefined`, not truthiness: a cursor is opaque and `""` is a
      // legal value a server may hand back. Dropping it asks for page one
      // again, so a caller walking pages would loop on the first page.
      ...(cursor !== undefined ? { cursor } : {}),
    };
    const response = await this.invokeMcpClient(() =>
      this.client!.request(
        { method: "prompts/list", params },
        ListPromptsResultSchema,
        this.getRequestOptions(this.progressTokenOf(metadata)),
      ),
    );
    return {
      prompts: response.prompts || [],
      nextCursor: response.nextCursor,
    };
  }

  /**
   * Aggregate ALL pages of `prompts/list` via the SDK's high-level
   * cache-aware `client.listPrompts()`. See {@link listAllTools} for the
   * `cacheMode` semantics; this is the path the managed prompt list uses on
   * refresh.
   */
  async listAllPrompts(options?: {
    cacheMode?: CacheMode;
    metadata?: RequestMetadata;
  }): Promise<{ prompts: Prompt[] }> {
    if (!this.client) {
      throw new Error("Client is not connected");
    }
    const prompts = await this.listAllSalvaging({
      method: "prompts/list",
      itemsKey: "prompts",
      resultSchema: ListPromptsResultSchema,
      itemSchema: PromptSchema,
      metadata: options?.metadata,
      aggregate: async () => [
        ...(
          await this.client!.listPrompts(
            this.aggregateListParams(options?.metadata),
            this.getCacheableRequestOptions(options?.cacheMode),
          )
        ).prompts,
      ],
    });
    return { prompts };
  }

  /**
   * The Skills extension (SEP-2640) the server declared, or `undefined` when it
   * declared none. Gates the Skills tab and the skills store the same way
   * {@link isTasksExtensionNegotiated} gates Tasks — but deliberately without an
   * era check: `skills/*` are not spec method names in either codec, so a
   * legacy-era server that declares the extension is serving it (#2234).
   */
  getSkillsExtension(): SkillsExtensionSupport | undefined {
    return getSkillsExtension(this.capabilities);
  }

  /**
   * One page of `skills/list` (SEP-2640).
   *
   * An ordinary `client.request` with an explicit result schema — the SDK's era
   * gate skips methods neither codec defines, and `assertCapabilityForMethod`
   * falls through to a no-op for them, so this is all the extension needs. The
   * raw-wire path modern `tasks/*` uses would be wrong here: it exists for spec
   * names the 2026 codec deleted, and taking it would bypass the SDK's response
   * correlation for nothing (#2234).
   */
  async listSkills(
    cursor?: string,
    metadata?: RequestMetadata,
  ): Promise<{ skills: SkillEntry[]; nextCursor?: string }> {
    if (!this.client) {
      throw new Error("Client is not connected");
    }
    const effectiveMeta = this.mergeMeta(metadata);
    const params: Record<string, unknown> = {
      ...(effectiveMeta ? { _meta: effectiveMeta } : {}),
      // `!== undefined`, not truthiness: a cursor is opaque and the empty
      // string is a legal value. Dropping `""` would silently re-request page
      // one, which the store then reports as a repeated-cursor failure — a
      // conforming server made to look broken.
      ...(cursor !== undefined ? { cursor } : {}),
    };
    // Era-aware: a modern (2026-07-28+) `skills/list` result also carries the
    // base list envelope (`resultType` / `ttlMs` / `cacheScope`). The two halves
    // are checked in different places: the SDK codec checks `resultType` on
    // every modern result and removes it before this schema runs (#2373), but
    // `skills/*` is consumer-owned, so it checks neither caching attribute —
    // without picking the schema here a modern server could answer
    // `{ skills: [] }` and the conformance UI would show a clean list. Legacy
    // stays permissive: those are 2026-era attributes.
    const resultSchema = this.isModernEra()
      ? ModernListSkillsResultSchema
      : ListSkillsResultSchema;
    const response = await this.invokeMcpClient(
      () =>
        this.client!.request(
          { method: SKILLS_LIST_METHOD, params },
          resultSchema,
          this.getRequestOptions(this.progressTokenOf(metadata)),
        ),
      { method: SKILLS_LIST_METHOD },
    );
    return {
      skills: response.skills,
      nextCursor: response.nextCursor,
    };
  }

  /**
   * One skill entry by URI (`skills/get`, SEP-2640). The result envelope is
   * required — `GetSkillEnvelopeSchema` requires `{ skill }` and rejects an entry
   * returned inline, so a non-conforming shape fails here rather than being
   * silently normalized past the conformance checks.
   */
  async getSkill(uri: string, metadata?: RequestMetadata): Promise<SkillEntry> {
    return (await this.getSkillResult(uri, metadata)).skill;
  }

  /**
   * `skills/get` as the SDK decoded it — the `{ skill }` envelope **and any
   * other members the server sent**, such as the caching attributes. On a
   * modern connection `resultType` is not among them: the codec checks it and
   * removes it before the result gets here (#2373).
   *
   * Separate from {@link getSkill} because the callers differ: the UIs want the
   * entry, while the CLI prints the result and must not reshape it. A modern
   * result carries `ttlMs` / `cacheScope` (#2404), and unwrapping to the entry
   * discards exactly those (Copilot).
   */
  async getSkillResult(
    uri: string,
    metadata?: RequestMetadata,
  ): Promise<GetSkillEnvelope> {
    if (!this.client) {
      throw new Error("Client is not connected");
    }
    const effectiveMeta = this.mergeMeta(metadata);
    const params: Record<string, unknown> = {
      uri,
      ...(effectiveMeta ? { _meta: effectiveMeta } : {}),
    };
    // Era-aware, like `listSkills` (#2404): the stable ext-skills spec makes
    // `GetSkillResult` a `CacheableResult`, so a modern result must carry
    // `ttlMs` / `cacheScope`. The SDK codec checks and lifts `resultType`
    // (#2373) but, for a consumer-owned method, neither caching attribute —
    // so this schema is the only thing that does. Legacy stays permissive.
    // The envelope is returned whole; `getSkill` unwraps.
    const resultSchema = this.isModernEra()
      ? ModernGetSkillEnvelopeSchema
      : GetSkillEnvelopeSchema;
    try {
      return await this.invokeMcpClient(
        () =>
          this.client!.request(
            { method: SKILLS_GET_METHOD, params },
            resultSchema,
            this.getRequestOptions(this.progressTokenOf(metadata)),
          ),
        { method: SKILLS_GET_METHOD },
      );
    } catch (err) {
      // Attribute a rejected envelope to the exchange it came from, so the
      // Protocol tab stops rendering it as a clean success while the Skills
      // screen shows an error — the same handling every managed list gets
      // (#1953). Done here rather than in a store because `skills/get` has
      // none: the screen calls it directly. Must happen in this catch, while
      // the correlation window is still current, and ONLY for a decode
      // rejection — a request that never produced a response would otherwise
      // stamp an earlier, successful exchange.
      if (isClientDecodeRejection(err)) {
        this.markResponseRejected(
          SKILLS_GET_METHOD,
          err instanceof Error ? err.message : String(err),
        );
      }
      throw err;
    }
  }

  /**
   * One page of `resources/directory/read` (SEP-2640): the direct children of
   * a directory resource.
   *
   * **Gated on the server's own declaration, and the gate throws rather than
   * asks.** SEP-2640 is explicit that *"clients MUST NOT call
   * `resources/directory/read` against a server that has not declared
   * `directoryRead: true`"*, so this refuses locally instead of sending a call
   * the spec forbids and letting the server answer `-32601`. Refusing here also
   * keeps the Protocol tab honest: a request we were never allowed to make
   * should not appear in the exchange log as a server-side failure.
   *
   * Not recursive — the SEP says clients descend by calling the method again on
   * a child directory, so the walking is the caller's, not this method's.
   */
  async readResourceDirectory(
    uri: string,
    cursor?: string,
    metadata?: RequestMetadata,
  ): Promise<DirectoryReadResult> {
    if (!this.client) {
      throw new Error("Client is not connected");
    }
    const extension = this.getSkillsExtension();
    if (!extension?.directoryRead) {
      throw new Error(
        `Server did not declare directoryRead in ${SKILLS_EXTENSION_KEY}; ${RESOURCES_DIRECTORY_READ_METHOD} must not be called.`,
      );
    }
    const effectiveMeta = this.mergeMeta(metadata);
    const params: Record<string, unknown> = {
      uri,
      ...(effectiveMeta ? { _meta: effectiveMeta } : {}),
      // `!== undefined` for the same reason `listSkills` uses it: a cursor is
      // opaque and `""` is a legal value, so truthiness would silently re-ask
      // for page one.
      ...(cursor !== undefined ? { cursor } : {}),
    };
    // Era-aware, like `listSkills` and `getSkillResult` (#2740): the stable
    // ext-skills spec makes `ReadResourceDirectoryResult` a `CacheableResult`,
    // so a modern result must carry `ttlMs` / `cacheScope`. The SDK codec
    // checks and lifts `resultType` (#2373) but, for a consumer-owned method,
    // neither caching attribute — so this schema is the only thing that does.
    // Legacy stays permissive. The result is returned whole: the CLI prints it
    // as received, so the attributes reach its output.
    const resultSchema = this.isModernEra()
      ? ModernDirectoryReadResultSchema
      : DirectoryReadResultSchema;
    try {
      return await this.invokeMcpClient(
        () =>
          this.client!.request(
            { method: RESOURCES_DIRECTORY_READ_METHOD, params },
            resultSchema,
            this.getRequestOptions(this.progressTokenOf(metadata)),
          ),
        { method: RESOURCES_DIRECTORY_READ_METHOD },
      );
    } catch (err) {
      // Same attribution `getSkill` does, and for the same reason: there is no
      // managed store behind this method, so without this a rejected decode
      // would render in the Protocol tab as a clean success while the caller
      // showed an error. Only for a decode rejection — a request that never
      // produced a response would otherwise stamp an earlier exchange.
      if (isClientDecodeRejection(err)) {
        this.markResponseRejected(
          RESOURCES_DIRECTORY_READ_METHOD,
          err instanceof Error ? err.message : String(err),
        );
      }
      throw err;
    }
  }

  /**
   * The Events extension settings (SEP-3415) when this connection may use it —
   * a modern era AND the server's advertisement — otherwise `undefined`. Every
   * `events/*` request below is gated on it, which is how the Inspector keeps
   * the spec's "MUST NOT send `events/*` to a server that has not advertised
   * the extension" on every path, legacy connections included (#3028).
   */
  getEventsExtension(): EventsExtensionSupport | undefined {
    return getEventsExtension(this.capabilities, this.protocolEra);
  }

  /**
   * Event types the last full `events/list` walk left out for invalid
   * `x-mcp-header` annotations, each with its reason (#3028).
   */
  getExcludedEventTypes(): ExcludedEventType[] {
    return this.excludedEventTypes;
  }

  /**
   * Whether the server echoed `eventsListChanged` in the last
   * `subscriptions/listen` acknowledgement, i.e. agreed to send
   * `notifications/events/list_changed` on the stream (#3028). `false` until a
   * stream is acknowledged, and after the stream is reset.
   */
  isEventsListChangedHonored(): boolean {
    return this.eventsListChangedHonored;
  }

  /** Hand an outgoing request's id to the caller that claimed it, once. */
  private takeRequestIdClaim(message: JSONRPCRequest): void {
    const claim = this.requestIdClaim;
    if (claim === undefined || claim.method !== message.method) return;
    this.requestIdClaim = undefined;
    claim.onRequestId(message.id);
  }

  /** Record the `eventsListChanged` echo from a raw acknowledgement frame. */
  private noteSubscriptionAck(message: JSONRPCNotification): void {
    const honored = ackedEventsListChanged(message);
    if (honored !== undefined) this.eventsListChangedHonored = honored;
  }

  /**
   * Refuse locally, before anything reaches the wire, an `events/*` request the
   * spec forbids on this connection. Throwing rather than letting the server
   * answer `-32601` also keeps the Protocol tab honest: a request the Inspector
   * was never allowed to send must not appear there as a server failure.
   */
  private assertEventsAllowed(method: string): void {
    if (!this.client) {
      throw new Error("Client is not connected");
    }
    if (!this.getEventsExtension()) {
      throw new Error(
        `Server did not advertise ${EVENTS_EXTENSION_KEY} on a modern-era connection; ${method} must not be sent.`,
      );
    }
  }

  /**
   * Drop the event types a Streamable HTTP client MUST exclude from
   * `events/list` for invalid `x-mcp-header` annotations, logging a warning for
   * each (SEP-3415 applies SEP-2243's tool rule to event types). Applied on the
   * same connections the tools rule is — modern, not stdio — since the spec
   * scopes the annotation to the HTTP transport and lets other transports
   * ignore it.
   */
  private partitionEventTypes(eventTypes: EventType[]): {
    kept: EventType[];
    excluded: ExcludedEventType[];
  } {
    if (!this.excludesInvalidXMcpHeaderTools()) {
      return { kept: eventTypes, excluded: [] };
    }
    const result = partitionEventTypesByHeaderValidity(eventTypes);
    for (const { eventType, reason } of result.excluded) {
      this.logger.warn(
        { eventType: eventType.name, reason },
        "Excluded an event type from events/list: invalid x-mcp-header annotation",
      );
    }
    return result;
  }

  /**
   * One page of `events/list` (SEP-3415), with the event types that violate the
   * `x-mcp-header` rules already removed and reported in `excluded`.
   *
   * An ordinary `client.request` with an explicit result schema, like
   * `skills/list`: the SDK's era gate and capability assertion both fall
   * through for a method neither codec defines. `events/list` carries no
   * `Mcp-Name` (it has no `params.name`).
   */
  async listEvents(
    cursor?: string,
    metadata?: RequestMetadata,
  ): Promise<{
    events: EventType[];
    nextCursor?: string;
    excluded: ExcludedEventType[];
  }> {
    this.assertEventsAllowed(EVENTS_LIST_METHOD);
    const effectiveMeta = this.mergeMeta(metadata);
    const params: Record<string, unknown> = {
      ...(effectiveMeta ? { _meta: effectiveMeta } : {}),
      // `!== undefined`, not truthiness: a cursor is opaque and `""` is legal.
      ...(cursor !== undefined ? { cursor } : {}),
    };
    let response: z.infer<typeof ListEventsResultSchema>;
    try {
      response = await this.invokeMcpClient(
        () => {
          // Re-checked inside the callback because `invokeMcpClient` runs it
          // again after an auth-recovery reconnect, and the new connection may
          // no longer offer the extension (or may have negotiated legacy).
          this.assertEventsAllowed(EVENTS_LIST_METHOD);
          return this.client!.request(
            { method: EVENTS_LIST_METHOD, params },
            ListEventsResultSchema,
            this.getRequestOptions(this.progressTokenOf(metadata)),
          );
        },
        { method: EVENTS_LIST_METHOD },
      );
    } catch (err) {
      // Attribute a rejected decode to its Protocol entry (#1953), while the
      // correlation window is still current — the same handling `skills/get`
      // gets, and only for a decode rejection.
      if (isClientDecodeRejection(err)) {
        this.markResponseRejected(
          EVENTS_LIST_METHOD,
          err instanceof Error ? err.message : String(err),
        );
      }
      throw err;
    }
    const { kept, excluded } = this.partitionEventTypes(response.events);
    return {
      events: kept,
      ...(response.nextCursor !== undefined && {
        nextCursor: response.nextCursor,
      }),
      excluded,
    };
  }

  /**
   * Every page of `events/list`, walked here because the SDK has no aggregate
   * verb for a consumer-owned method. Commits the excluded set
   * (`excludedEventTypesChange`) only once the whole walk succeeded, so a
   * failed walk never publishes a partial one.
   *
   * Bounded the same two ways the other hand-rolled walks are: `LIST_MAX_PAGES`
   * for a server whose cursors never converge, and a repeated cursor for one
   * stuck on a single page. Both throw rather than return a partial list.
   */
  async listAllEvents(options?: {
    metadata?: RequestMetadata;
  }): Promise<{ events: EventType[] }> {
    this.assertEventsAllowed(EVENTS_LIST_METHOD);
    const events: EventType[] = [];
    const excluded: ExcludedEventType[] = [];
    const seen = new Set<string>();
    let cursor: string | undefined;
    let pages = 0;
    for (;;) {
      if (pages >= LIST_MAX_PAGES) {
        throw listPaginationExceeded(EVENTS_LIST_METHOD);
      }
      pages += 1;
      const page = await this.listEvents(cursor, options?.metadata);
      events.push(...page.events);
      excluded.push(...page.excluded);
      if (page.nextCursor === undefined) break;
      if (seen.has(page.nextCursor)) {
        throw new Error(
          `Server repeated a pagination cursor in ${EVENTS_LIST_METHOD}; stopped to avoid an infinite walk.`,
        );
      }
      seen.add(page.nextCursor);
      cursor = page.nextCursor;
    }
    this.excludedEventTypes = excluded;
    this.dispatchTypedEvent("excludedEventTypesChange", excluded);
    return { events };
  }

  /**
   * Send one `events/*` request that names an event type (`events/poll`,
   * `events/stream`, `events/subscribe`, `events/unsubscribe`).
   *
   * The shared path every subscription request goes through, so the rules the
   * spec attaches to all four live in one place:
   *
   * - the connection gate ({@link assertEventsAllowed});
   * - `params.name` taken from the event type, so the `Mcp-Name` header the SDK
   *   transport derives from it always names the type the `Mcp-Param-*` headers
   *   were built from;
   * - the `Mcp-Param-*` headers for annotated arguments, on the per-request
   *   `headers` option the tools path uses. Only on a modern connection — the
   *   gate already guarantees that — and harmlessly ignored on stdio.
   *
   * `requestOptions` lets a caller adjust the SDK options (an abort signal, or
   * no timeout for a long-lived `events/stream`); the headers are merged in, not
   * replaced.
   *
   * `onRequestId` is called with the JSON-RPC id the SDK assigned, as the
   * request goes out and before any response or notification for it can
   * arrive — and again, with the new id, if an auth recovery re-sends it. A
   * push stream needs it: the server echoes that id as the subscription id on
   * every notification of the stream (#3029).
   */
  async sendEventsRequest<T>(
    method: string,
    eventType: EventType,
    params: Record<string, unknown>,
    resultSchema: z.ZodType<T>,
    options?: {
      metadata?: RequestMetadata;
      requestOptions?: Partial<RequestOptions>;
      onRequestId?: (id: RequestId) => void;
    },
  ): Promise<T> {
    this.assertEventsAllowed(method);
    const effectiveMeta = this.mergeMeta(options?.metadata);
    const args = params.arguments;
    const argsRecord =
      args !== null && typeof args === "object" && !Array.isArray(args)
        ? (args as Record<string, unknown>)
        : undefined;
    const requestParams: Record<string, unknown> = {
      ...params,
      name: eventType.name,
      ...(effectiveMeta ? { _meta: effectiveMeta } : {}),
    };
    // A caller's `signal` goes through `getRequestOptions`, which combines it
    // with the ambient request signal (#1783); spreading it over the result
    // would replace the ambient one, and a request with its timeout disabled
    // (a push stream) could then outlive the caller that started it.
    const { signal: callerSignal, ...overrides } =
      options?.requestOptions ?? {};
    const requestOptions: RequestOptions = {
      ...this.getRequestOptions(
        this.progressTokenOf(options?.metadata),
        callerSignal,
      ),
      ...overrides,
    };
    const mirrored = mcpParamHeadersForEvent(eventType, argsRecord);
    if (Object.keys(mirrored).length > 0) {
      requestOptions.headers = { ...requestOptions.headers, ...mirrored };
    }
    try {
      return await this.invokeMcpClient(
        () => {
          // Re-gated on every attempt, as in `listEvents`: a retry after an
          // auth-recovery reconnect must not reach a connection without Events.
          this.assertEventsAllowed(method);
          const onRequestId = options?.onRequestId;
          this.requestIdClaim = onRequestId && { method, onRequestId };
          try {
            return this.client!.request(
              { method, params: requestParams },
              resultSchema,
              requestOptions,
            );
          } finally {
            this.requestIdClaim = undefined;
          }
        },
        { method },
      );
    } catch (err) {
      if (isClientDecodeRejection(err)) {
        this.markResponseRejected(
          method,
          err instanceof Error ? err.message : String(err),
        );
      }
      throw err;
    }
  }

  /**
   * One `events/poll` (SEP-3415, Poll-Based Delivery): a single request, no
   * loop. The poll runner with `nextPollMs`, the floor and the `hasMore` drain
   * is the subscription engine's (#3026 phase 2); this is the one-shot the CLI
   * and that engine both build on. `cursor` defaults to `null` ("start from
   * now"), sent explicitly so the Protocol tab shows what was asked for.
   */
  async pollEvents(
    eventType: EventType,
    params: Omit<PollEventsParams, "name"> = {},
    metadata?: RequestMetadata,
    options: { signal?: AbortSignal } = {},
  ): Promise<PollEventsResult> {
    return this.sendEventsRequest(
      EVENTS_POLL_METHOD,
      eventType,
      {
        arguments: params.arguments ?? {},
        cursor: params.cursor ?? null,
        ...(params.maxAgeMs !== undefined && { maxAgeMs: params.maxAgeMs }),
        ...(params.maxEvents !== undefined && { maxEvents: params.maxEvents }),
      },
      PollEventsResultSchema,
      {
        metadata,
        // The poll runner cancels an in-flight poll when its subscription is
        // stopped (#3029).
        ...(options.signal && { requestOptions: { signal: options.signal } }),
      },
    );
  }

  /**
   * One `events/stream` (SEP-3415, Push-Based Delivery): a request that stays
   * open for the life of a push subscription. It resolves only when the server
   * closes the stream (the empty `StreamEventsResult`), and rejects when it is
   * refused (`NotFound`, `Forbidden`, …), when the connection drops, or when
   * `signal` aborts it.
   *
   * - **No request timeout.** The spec says a client SHOULD NOT apply its
   *   default timeout here — the heartbeat is the liveness signal, and the
   *   subscription engine owns that check. The SDK has no "never" value and
   *   arms a real timer with whatever it is given (`setTimeout` treats
   *   `Infinity` as 1 ms), so the largest delay a timer accepts stands in for
   *   it, and `maxTotalTimeout` and progress resets are switched off.
   * - **Cancellation is the abort.** Aborting `signal` is all a caller does:
   *   the SDK turns it into the transport's own signal — closing the request's
   *   SSE stream on Streamable HTTP, `notifications/cancelled` on stdio.
   * - **The notifications are not returned here.** They reach the client's
   *   notification handlers and are re-dispatched as `eventsStreamNotification`;
   *   `onSubscriptionId` tells the caller which of them are this stream's.
   *   `cursor` defaults to `null` ("start from now"), sent explicitly.
   */
  async streamEvents(
    eventType: EventType,
    params: Omit<StreamEventsParams, "name"> = {},
    options: {
      signal?: AbortSignal;
      onSubscriptionId?: (id: RequestId) => void;
      metadata?: RequestMetadata;
    } = {},
  ): Promise<StreamEventsResult> {
    return this.sendEventsRequest(
      EVENTS_STREAM_METHOD,
      eventType,
      {
        arguments: params.arguments ?? {},
        cursor: params.cursor ?? null,
        ...(params.maxAgeMs !== undefined && { maxAgeMs: params.maxAgeMs }),
        ...(params.heartbeatMs !== undefined && {
          heartbeatMs: params.heartbeatMs,
        }),
      },
      StreamEventsResultSchema,
      {
        metadata: options.metadata,
        onRequestId: options.onSubscriptionId,
        requestOptions: {
          timeout: UNBOUNDED_REQUEST_TIMEOUT_MS,
          maxTotalTimeout: undefined,
          resetTimeoutOnProgress: false,
          ...(options.signal && { signal: options.signal }),
        },
      },
    );
  }

  /**
   * One `events/subscribe` (SEP-3415, Webhook-Based Delivery): create a
   * webhook subscription, or refresh the one with the same key — the call is
   * idempotent, which is how its TTL is kept alive. Management only: the
   * Inspector never receives the deliveries (#3031).
   *
   * Every field is sent as given. `cursor` defaults to `null` ("start from
   * now"), sent explicitly as for poll and push; `ttlMs` is sent only when the
   * caller set it, because absent ("server default") and `null` ("no expiry")
   * mean different things. `delivery.secret` reaches the wire and nothing else:
   * the Protocol and Network tabs record it masked.
   */
  async subscribeEvents(
    eventType: EventType,
    params: Omit<SubscribeEventsParams, "name">,
    options: { signal?: AbortSignal; metadata?: RequestMetadata } = {},
  ): Promise<SubscribeEventsResult> {
    return this.sendEventsRequest(
      EVENTS_SUBSCRIBE_METHOD,
      eventType,
      {
        arguments: params.arguments ?? {},
        delivery: params.delivery,
        cursor: params.cursor ?? null,
        ...(params.maxAgeMs !== undefined && { maxAgeMs: params.maxAgeMs }),
        ...(params.ttlMs !== undefined && { ttlMs: params.ttlMs }),
      },
      SubscribeEventsResultSchema,
      {
        metadata: options.metadata,
        ...(options.signal && { requestOptions: { signal: options.signal } }),
      },
    );
  }

  /**
   * One `events/unsubscribe`: tear a webhook subscription down now rather than
   * letting its TTL lapse. Resolved by the same key as the subscribe —
   * `(name, arguments, delivery.url)` plus the server's principal — never by
   * the server-derived id, which the spec does not accept as input.
   */
  async unsubscribeEvents(
    eventType: EventType,
    params: Omit<UnsubscribeEventsParams, "name">,
    options: { metadata?: RequestMetadata } = {},
  ): Promise<void> {
    await this.sendEventsRequest(
      EVENTS_UNSUBSCRIBE_METHOD,
      eventType,
      {
        arguments: params.arguments ?? {},
        delivery: { url: params.delivery.url },
      },
      UnsubscribeEventsResultSchema,
      { metadata: options.metadata },
    );
  }

  /**
   * Get a prompt by name
   * @param name Prompt name
   * @param args Optional prompt arguments
   * @param metadata Optional metadata to include in the request
   * @returns Prompt content
   */
  async getPrompt(
    name: string,
    args?: Record<string, JsonValue>,
    metadata?: RequestMetadata,
  ): Promise<PromptGetInvocation> {
    if (!this.client) {
      throw new Error("Client is not connected");
    }
    // Convert all arguments to strings for prompt arguments
    const stringArgs = args ? convertPromptArguments(args) : {};

    const effectiveMeta = this.mergeMeta(metadata);
    const params: GetPromptRequest["params"] = {
      name,
      arguments: stringArgs,
      ...(effectiveMeta ? { _meta: effectiveMeta } : {}),
    };

    // MRTR-driven (#1704): a modern `prompts/get` can return `input_required`;
    // the driver pauses at the pending-request UI and retries with the answer.
    // Legacy is a single round.
    const result = await this.invokeMcpClient(
      () =>
        this.requestWithInputRequired(
          "prompts/get",
          params,
          GetPromptResultSchema,
          this.getRequestOptions(this.progressTokenOf(metadata)),
        ),
      { method: "prompts/get", toolName: name },
    );

    const invocation: PromptGetInvocation = {
      result,
      timestamp: new Date(),
      name,
      params: Object.keys(stringArgs).length > 0 ? stringArgs : undefined,
      metadata: effectiveMeta,
    };

    this.dispatchTypedEvent("promptContentChange", {
      name,
      content: invocation,
      timestamp: invocation.timestamp,
    });

    return invocation;
  }

  /**
   * Request completions for a resource template variable or prompt argument
   * @param ref Resource template reference or prompt reference
   * @param argumentName Name of the argument/variable to complete
   * @param argumentValue Current (partial) value of the argument
   * @param context Optional context with other argument values
   * @param metadata Optional metadata to include in the request
   * @returns Completion result with values array
   * @throws Error if client is not connected or request fails (except MethodNotFound)
   */
  async getCompletions(
    ref:
      | { type: "ref/resource"; uri: string }
      | { type: "ref/prompt"; name: string },
    argumentName: string,
    argumentValue: string,
    context?: Record<string, string>,
    metadata?: RequestMetadata,
  ): Promise<{ values: string[]; total?: number; hasMore?: boolean }> {
    if (!this.client) {
      return { values: [] };
    }

    try {
      const effectiveMeta = this.mergeMeta(metadata);
      const params: CompleteRequest["params"] = {
        ref,
        argument: {
          name: argumentName,
          value: argumentValue,
        },
        ...(context ? { context: { arguments: context } } : {}),
        ...(effectiveMeta ? { _meta: effectiveMeta } : {}),
      };

      const response = await this.invokeMcpClient(
        () =>
          this.client!.complete(
            params,
            this.getRequestOptions(this.progressTokenOf(metadata)),
          ),
        {
          method: "completion/complete",
          toolName: ref.type === "ref/prompt" ? ref.name : ref.uri,
        },
      );

      return {
        values: response.completion.values || [],
        total: response.completion.total,
        hasMore: response.completion.hasMore,
      };
    } catch (error) {
      // Handle MethodNotFound gracefully (server doesn't support completions)
      if (
        (error instanceof ProtocolError &&
          error.code === ProtocolErrorCode.MethodNotFound) ||
        (error instanceof Error &&
          (error.message.includes("Method not found") ||
            error.message.includes("does not support completions")))
      ) {
        return { values: [] };
      }

      // Re-throw other errors. A server's rejection stays a ProtocolError so
      // the CLI reports it as server_error with its code and data (#3155).
      throw prefixedFailure(
        `Failed to get completions: ${error instanceof Error ? error.message : String(error)}`,
        error,
      );
    }
  }

  /**
   * Fetch server info (capabilities, serverInfo, instructions) from cached initialize response
   * This does not send any additional MCP requests - it just reads cached data
   * Always called on connect
   */
  private async fetchServerInfo(): Promise<void> {
    if (!this.client) {
      return;
    }

    try {
      // Get server capabilities (cached from initialize response)
      this.capabilities = this.client.getServerCapabilities();
      this.dispatchTypedEvent("capabilitiesChange", this.capabilities);

      // Get server info (name, version) and instructions (cached from initialize response)
      this.serverInfo = this.client.getServerVersion();
      this.instructions = this.client.getInstructions();
      this.dispatchTypedEvent("serverInfoChange", this.serverInfo);
      if (this.instructions !== undefined) {
        this.dispatchTypedEvent("instructionsChange", this.instructions);
      }

      // Era model (SEP §7.8): the SDK Client owns negotiation and exposes the
      // outcome. `getProtocolEra()` is populated for every era once connected —
      // a plain legacy connect reports `"legacy"`. `getDiscoverResult()` is
      // populated only when "auto"/"modern" actually probed server/discover.
      this.protocolEra = this.client.getProtocolEra();
      this.dispatchTypedEvent("protocolEraChange", this.protocolEra);
      this.discoverResult = this.client.getDiscoverResult();
      this.dispatchTypedEvent("discoverResultChange", this.discoverResult);

      // The SDK's negotiated-version accessor works for both eras (the
      // initialize handshake on legacy, the discover/pin on modern), so it
      // supersedes the older MessageTrackingTransport capture.
      this.protocolVersion = this.client.getNegotiatedProtocolVersion();
      this.dispatchTypedEvent("protocolVersionChange", this.protocolVersion);
    } catch {
      // Ignore errors in fetching server info
    }
  }

  private dispatchStderrLog(entry: StderrLogEntry): void {
    this.dispatchTypedEvent("stderrLog", entry);
  }

  private dispatchFetchRequest(entry: FetchRequestEntry): void {
    // The event carries the entry as recorded — real values, masked for
    // display by the Network tab — but a log line leaves memory, so it gets
    // the redacted copy (#3023).
    const logged = redactFetchRequestEntry(entry);
    this.logger.info(
      {
        component: "InspectorClient",
        category: logged.category,
        fetchRequest: {
          url: logged.url,
          method: logged.method,
          headers: logged.requestHeaders,
          body: logged.requestBody ?? "[no body]",
        },
        fetchResponse: logged.error
          ? { error: logged.error }
          : {
              status: logged.responseStatus,
              statusText: logged.responseStatusText,
              headers: logged.responseHeaders,
              body: logged.responseBody,
            },
      },
      `${entry.category} fetch`,
    );
    this.dispatchTypedEvent("fetchRequest", entry);
  }

  private dispatchFetchRequestBodyUpdate(
    id: string,
    responseBody: string,
  ): void {
    this.dispatchTypedEvent("fetchRequestBodyUpdate", { id, responseBody });
  }

  private dispatchFetchRequestStreamUpdate(
    id: string,
    stream: FetchStreamState,
  ): void {
    this.dispatchTypedEvent("fetchRequestStreamUpdate", { id, stream });
    // The diagnostics follow only the stream they are currently watching;
    // an update for an older one (a reconnected stream's predecessor
    // closing late) changes nothing they report.
    if (this.notificationStream?.id !== id) return;
    this.notificationStream = {
      ...this.notificationStream,
      eventCount: stream.eventCount,
      ...(stream.closedAt && { closedAt: stream.closedAt.getTime() }),
    };
    this.dispatchConnectionDiagnosticsChange();
  }

  /**
   * Adopt a transport fetch as the notification stream when it is one — a
   * `GET` answered with an unbounded event stream — so the diagnostics can
   * say how long it has been open and what it has delivered (#2318). The
   * newest such stream wins: the SDK reopens the standalone `GET` after a
   * drop, and the current one is the one a stalled request is queued behind.
   */
  private noteTransportStream(entry: FetchRequestEntryBase): void {
    if (
      // An error status is no stream, whatever content type it came with.
      (entry.responseStatus !== undefined && entry.responseStatus >= 400) ||
      !isLongLivedStreamResponse(
        entry.method,
        findHeader(entry.responseHeaders, "content-type"),
      )
    ) {
      this.noteRefusedStream(entry);
      return;
    }
    this.notificationStreamRefused = false;
    this.notificationStream = {
      id: entry.id,
      url: entry.url,
      // The entry's `timestamp` is when the request went out; the stream is
      // open from when the response headers arrived, `duration` later.
      openedAt: entry.timestamp.getTime() + (entry.duration ?? 0),
      eventCount: 0,
    };
    this.dispatchConnectionDiagnosticsChange();
  }

  /**
   * Record that a stream `GET` got no stream (#3302). The `Accept` header tells
   * it from the OAuth metadata `GET`s the transport sends through the same
   * fetch. A 401 or 403 is left out: the transport may authorize and send the
   * `GET` again, and that answer is the one that counts.
   */
  private noteRefusedStream(entry: FetchRequestEntryBase): void {
    if (
      entry.method === "GET" &&
      findHeader(entry.requestHeaders, "accept")?.includes(
        "text/event-stream",
      ) &&
      entry.responseStatus !== 401 &&
      entry.responseStatus !== 403
    ) {
      this.notificationStreamRefused = true;
    }
  }

  /**
   * Whether the standalone notification stream is still on its way: the client
   * is connected, but the `GET` that carries server-initiated notifications has
   * been neither opened nor refused yet, or its stream dropped and the SDK is
   * reopening it. A notification the server sends meanwhile may never arrive
   * (#3302).
   *
   * Only legacy-era Streamable HTTP has the gap: the SDK sends that `GET`
   * after `initialize` without waiting for it, so `connect()` resolves first.
   * stdio and legacy SSE have their one channel before they connect, and a
   * modern `subscribeToResource` resolves on the server's acknowledgement,
   * which arrives on the stream itself.
   */
  isNotificationStreamPending(): boolean {
    if (
      this.status !== "connected" ||
      this.isModernEra() ||
      this.getServerType() !== "streamable-http" ||
      this.serverSettings?.suppressNotificationStream === true ||
      this.notificationStreamRefused
    ) {
      return false;
    }
    return (
      this.notificationStream === undefined ||
      this.notificationStream.closedAt !== undefined
    );
  }

  /**
   * What this client is still waiting on, when it last heard back, and the
   * state of the notification stream (#2318). A fresh snapshot per call —
   * the same one `annotateRequestTimeout` writes a timeout message from, and
   * the one `connectionDiagnosticsChange` carries.
   */
  getConnectionDiagnostics(): ConnectionDiagnostics {
    return {
      capturedAt: Date.now(),
      // Copies, not the tracked records: the snapshot is handed to callers
      // and carried on errors, and a mutation there must not reach the
      // correlation state.
      outstandingRequests: [...this.outstandingRequests.values()].map(
        (request) => ({ ...request }),
      ),
      ...(this.lastResponse && { lastResponse: { ...this.lastResponse } }),
      ...(this.notificationStream && {
        notificationStream: this.publicStreamState(this.notificationStream),
      }),
    };
  }

  /** The stream state minus the entry id, which is bookkeeping, not a fact. */
  private publicStreamState(
    stream: TrackedNotificationStream,
  ): NotificationStreamState {
    const { id: _id, ...state } = stream;
    return state;
  }

  private dispatchConnectionDiagnosticsChange(): void {
    this.dispatchTypedEvent(
      "connectionDiagnosticsChange",
      this.getConnectionDiagnostics(),
    );
  }

  /**
   * Get current session ID (from OAuth state authId)
   */
  getSessionId(): string | undefined {
    return this.sessionId;
  }

  /**
   * Set session ID (typically extracted from OAuth state)
   */
  setSessionId(sessionId: string): void {
    this.sessionId = sessionId;
  }

  /**
   * Dispatch saveSession so FetchRequestLogState (or other listeners) can persist.
   * Call before OAuth redirect; listeners use sessionStorage with this sessionId.
   */
  saveSession(): void {
    if (!this.sessionId) return;
    this.dispatchTypedEvent("saveSession", { sessionId: this.sessionId });
  }

  /**
   * Get current roots
   */
  getRoots(): Root[] {
    return this.roots !== undefined ? [...this.roots] : [];
  }

  /**
   * Set roots and announce the change to the server.
   *
   * Note this does **not** enable the roots capability on a client that was
   * built without the constructor's `roots` option. `capabilities.roots` is
   * negotiated at `initialize` and the SDK refuses `registerCapabilities`
   * after connect, so such a client has no `roots/list` handler (see {@link
   * registerPeerRequestHandlers}) and would have to answer `-32601` if a
   * server asked. So on such a client the roots set here are stored and
   * readable via {@link getRoots}, but no server can ask for them and the
   * change is not announced — the SDK refuses `roots/list_changed` from a
   * client that never declared `roots.listChanged`, so the notification could
   * not have gone out anyway. Pass `roots` at construction — `[]` is enough —
   * in any client that may call this (#1797).
   *
   * The argument runs through `cleanRoots`, the same normalizer the
   * connect-time and settings-save paths use, so all three ways roots enter the
   * client agree and no caller can advertise a `Root` with no `uri` (the CLI's
   * `--roots-json` only checks that the JSON is an array). It is idempotent, so
   * a caller that already cleaned loses nothing.
   */
  async setRoots(roots: Root[]): Promise<void> {
    if (!this.client) {
      throw new Error("Client is not connected");
    }

    this.roots = cleanRoots(roots);
    // Copy, as `getRoots()` does — a listener must not be able to push into the
    // list we advertise.
    this.dispatchTypedEvent("rootsChange", [...this.roots]);

    // The *server* needn't advertise support for this notification, but the
    // *client* must have declared `roots.listChanged` to send it. The SDK
    // enforces that itself — `notification()` rejects with "Client does not
    // support roots list changed notifications" — so nothing reaches the wire
    // on a client built without `roots`, and the server is never invited to
    // re-fetch something we'd answer `-32601`. Returning early only avoids
    // provoking that rejection and logging it as a *failure*: it isn't one, it
    // is a client that was never able to announce (#1797).
    if (!this.rootsListChangedCapabilityAdvertised) {
      this.logger.warn(
        "setRoots() on a client that did not advertise `roots.listChanged`; " +
          "roots are stored locally but the change is not announced",
      );
      return;
    }
    try {
      await this.client.notification({
        method: "notifications/roots/list_changed",
      });
    } catch (error) {
      // Log but don't throw - roots were updated locally even if notification failed
      this.logger.error(
        { error },
        "Failed to send roots/list_changed notification",
      );
    }
  }

  /**
   * Get list of currently subscribed resource URIs
   */
  getSubscribedResources(): string[] {
    return Array.from(this.subscribedResources);
  }

  /**
   * Check if a resource is currently subscribed
   */
  isSubscribedToResource(uri: string): boolean {
    return this.subscribedResources.has(uri);
  }

  /**
   * Check if the server supports resource subscriptions
   */
  supportsResourceSubscriptions(): boolean {
    return this.capabilities?.resources?.subscribe === true;
  }

  /**
   * The negotiated protocol era once connected (SEP §7.8). Modern (2026-07-28)
   * connections manage resource subscriptions through a `subscriptions/listen`
   * stream instead of `resources/subscribe`; every other era is legacy.
   */
  private isModernEra(): boolean {
    return this.protocolEra === "modern";
  }

  /**
   * Current state of the modern-era `subscriptions/listen` stream (#1630).
   * `active: false` on the legacy era (there is no persistent stream).
   */
  getResourceSubscriptionStreamState(): ResourceSubscriptionStreamState {
    return this.modernStreamState;
  }

  private setModernStreamState(next: ResourceSubscriptionStreamState): void {
    this.modernStreamState = next;
    this.dispatchTypedEvent("resourceSubscriptionStreamChange", next);
  }

  private dispatchSubscriptionsChange(): void {
    this.dispatchTypedEvent(
      "resourceSubscriptionsChange",
      Array.from(this.subscribedResources),
    );
  }

  /**
   * The `subscriptions/listen` filter for the current modern subscriptions:
   * the subscribed URIs, plus the list-change opt-ins the Inspector already
   * tracks (config ∩ server capability) so the single stream also carries
   * list-change notifications — the spec models one listen stream for every
   * opted-in notification type (SEP §7.4).
   */
  private buildSubscriptionFilter(): EventsSubscriptionFilter {
    const filter: EventsSubscriptionFilter = {};
    // Omitted rather than sent empty: a listChanged-only stream (#1920) is not
    // subscribing to any resource, and `[]` would say it asked for none of a set
    // it is participating in.
    if (this.subscribedResources.size > 0) {
      filter.resourceSubscriptions = Array.from(this.subscribedResources);
    }
    if (
      this.listChangedNotifications.tools &&
      this.capabilities?.tools?.listChanged
    ) {
      filter.toolsListChanged = true;
    }
    if (
      this.listChangedNotifications.resources &&
      this.capabilities?.resources?.listChanged
    ) {
      filter.resourcesListChanged = true;
    }
    if (
      this.listChangedNotifications.prompts &&
      this.capabilities?.prompts?.listChanged
    ) {
      filter.promptsListChanged = true;
    }
    // SEP-3415's filter field (#3028): opt in only where the server declared
    // `listChanged` on its Events settings — "a server that did not declare
    // `listChanged: true` omits it from the acknowledged filter", so asking
    // anyway would only make the stream open for nothing.
    if (
      this.listChangedNotifications.events &&
      this.getEventsExtension()?.listChanged
    ) {
      filter.eventsListChanged = true;
    }
    return filter;
  }

  /**
   * Whether the modern listen stream should be open: the built filter carries
   * something to listen for (#1920). Before #1920 this was "at least one URI is
   * subscribed", which made the stream unreachable on a server with no resources
   * — a tools-only server advertising `tools.listChanged` had no way to open it,
   * so `notifications/tools/list_changed` could never arrive. The filter already
   * modelled the list-change opt-ins; only the trigger was narrower than the
   * filter it built. This matches the SDK's own `ClientOptions.listChanged`
   * auto-open, which opens whenever the effective (config ∩ capability)
   * intersection is non-empty.
   *
   * Note this is deliberately *not* the same predicate as the stream state's
   * `active` — see `modernStreamActive()`.
   */
  private wantsModernStream(): boolean {
    const filter = this.buildSubscriptionFilter();
    return (
      (filter.resourceSubscriptions?.length ?? 0) > 0 ||
      filter.toolsListChanged === true ||
      filter.resourcesListChanged === true ||
      filter.promptsListChanged === true ||
      filter.eventsListChanged === true
    );
  }

  /**
   * Whether the stream state reports `active` — i.e. whether the *Subscriptions*
   * UI has a stream to describe. That is a narrower question than
   * `wantsModernStream()`: `ResourceSubscriptionStreamState` drives the
   * Subscriptions section's badge, so a stream open purely for list-change
   * notifications (no subscribed URI) has nothing to report there and stays
   * `active: false` (#1920). Keeping the two apart also preserves the invariant
   * the rest of this file is written against — an empty subscribed set is never
   * announced alongside an `active` stream.
   */
  private modernStreamActive(): boolean {
    return this.subscribedResources.size > 0;
  }

  /**
   * Open the modern listen stream at the end of a successful connect, when the
   * filter is non-empty (#1920). Only the list-change opt-ins can make it
   * non-empty here — the subscribed set is emptied by `resetSessionState()` on
   * the way in — so this is exactly the "server advertises a listChanged the
   * Inspector wants" case that had no trigger before.
   *
   * A failure is not allowed to fail the connect: the handshake succeeded and
   * every request-scoped feature works without this stream. It is reported the
   * way a lost stream is — hand it to the reconnect machinery, which retries
   * with backoff and settles on `"ended"` past the cap.
   *
   * Gated on the same generation test as `subscribeToResource` — see the long
   * comment there. The `connect` event has deliberately *not* been dispatched
   * yet (that is the point of running here), so a list-state consumer is not the
   * risk; what is, is anything else that bumps the generation while this
   * `listen()` is in flight. `statusChange` has already fired, and any
   * concurrent call on this instance qualifies: a `subscribeToResource` from a
   * caller restoring subscriptions, or a `disconnect()` — whose
   * `resetSubscriptionStream` bumps the generation too, making a reconcile here
   * arm a reconnect for a session that is already gone.
   */
  private async openModernListenStreamOnConnect(): Promise<void> {
    if (!this.isModernEra() || !this.wantsModernStream()) return;
    const generationBefore = this.modernListenGeneration;
    try {
      await this.refreshModernSubscription();
    } catch (error) {
      this.logger.error(
        { error },
        "Failed to open the modern subscriptions/listen stream on connect",
      );
      if (this.modernListenGeneration === generationBefore + 1) {
        this.reconcileModernStreamStateAfterFailedRefresh();
      }
    }
  }

  /** Cancel a pending reconnect re-listen, if any (#1630). */
  private clearModernReconnectTimer(): void {
    if (this.modernReconnectTimer !== undefined) {
      clearTimeout(this.modernReconnectTimer);
      this.modernReconnectTimer = undefined;
    }
  }

  /**
   * (Re-)establish the modern `subscriptions/listen` stream to match the current
   * filter (#1630). Because the stream is not resumable, every filter change
   * re-lists: the existing stream is closed and a fresh `listen()` opened. With
   * an empty filter — no subscribed URIs *and* no enabled list-change opt-in the
   * server advertises — the stream is left closed (#1920).
   *
   * `modernListenGeneration` guards against races — if a newer refresh starts
   * while this one awaits its acknowledgement, the just-opened stream is
   * discarded rather than overwriting the newer one.
   */
  private async refreshModernSubscription(
    fromReconnect = false,
  ): Promise<void> {
    if (!this.client) return;
    // A user-initiated (subscribe/unsubscribe) refresh is a clean slate: clear
    // any pending reconnect and reset the backoff run so the next drop starts
    // from the base delay.
    if (!fromReconnect) {
      this.clearModernReconnectTimer();
      this.modernReconnectAttempts = 0;
      this.modernNeverAcknowledged = false;
      this.modernListenRefusal = null;
    }
    const generation = ++this.modernListenGeneration;

    // Tear down the current stream before opening a replacement (re-listen).
    const previous = this.modernSubscription;
    this.modernSubscription = null;
    if (previous) {
      await closeSubscriptionBestEffort(previous);
    }

    // Nothing to listen for → keep the stream closed.
    if (!this.wantsModernStream()) {
      this.setModernStreamState(INACTIVE_SUBSCRIPTION_STREAM_STATE);
      return;
    }

    let subscription: McpSubscription;
    try {
      subscription = await this.client.listen(
        this.buildSubscriptionFilter(),
        this.getRequestOptions(),
      );
    } catch (error) {
      // Record the one rejection that must not be retried, so the failure
      // handlers can tell it from a drop (#2097). Recorded rather than acted on
      // here because *which* state to write depends on whether this caller still
      // owns the stream, which only they know — see
      // `reconcileModernStreamStateAfterFailedRefresh`.
      //
      // Gated on the same generation test the callers use: a newer refresh has
      // already cleared the flag for its own attempt, and a stale caller writing
      // to it afterwards would make that attempt's *unrelated* failure look
      // deterministic and end a stream that deserved a retry.
      if (generation === this.modernListenGeneration) {
        if (isNeverAcknowledgedSubscriptionClose(error)) {
          this.modernNeverAcknowledged = true;
        }
        // The HTTP-refusal sibling (#2722), recorded under the same gate.
        this.modernListenRefusal = subscriptionListenRefusal(error) ?? null;
      }
      throw error;
    }

    // A newer refresh superseded us while awaiting the ack — discard this one.
    if (generation !== this.modernListenGeneration) {
      await closeSubscriptionBestEffort(subscription);
      return;
    }

    this.modernSubscription = subscription;
    // A successful acknowledgement ends any reconnect run: the backoff counts
    // only *consecutive* failed re-lists, so a stream that recovers and holds
    // starts fresh next time (#1630).
    this.modernReconnectAttempts = 0;
    this.setModernStreamState({
      active: this.modernStreamActive(),
      status: "acknowledged",
      honoredUris: subscription.honoredFilter.resourceSubscriptions ?? [],
    });

    // Observe termination; an unexpected drop reconnects by re-listing.
    void subscription.closed.then(
      (reason) =>
        this.onModernSubscriptionClosed(subscription, reason, generation),
      // The rejection arm exists because a `closed` that rejects carries no
      // reason to act on, and an unhandled rejection ends a Node process by
      // default. It is scoped to the rejection rather than chained after the
      // handler because the handler cannot throw today — it only assigns state,
      // dispatches on a native `EventTarget` (which reports listener throws
      // rather than propagating them) and arms a timer — and chaining a
      // `.catch` after it would silently abandon a re-listen if that ever
      // changed. (Closing a stream *resolves* `closed`; what the connect-path
      // close newly reaches is the handler running at all, where the reference
      // used to be dropped with `closed` pending forever.)
      () => {},
    );
  }

  /**
   * Handle termination of a modern listen stream (#1630). `"remote"` is an
   * unexpected drop — reconnect by re-listing (no resumability, so the re-listen
   * re-establishes the full filter). `"local"` (we closed it) and `"graceful"`
   * (server shutdown) are expected and leave the stream ended.
   */
  private onModernSubscriptionClosed(
    subscription: McpSubscription,
    reason: "local" | "graceful" | "remote",
    generation: number,
  ): void {
    // Ignore a superseded stream (a newer refresh already replaced it).
    if (
      generation !== this.modernListenGeneration ||
      this.modernSubscription !== subscription
    ) {
      return;
    }
    this.modernSubscription = null;

    const shouldReconnect =
      reason === "remote" &&
      !isTerminalStatus(this.status) &&
      this.wantsModernStream();
    if (!shouldReconnect) {
      // "stream gone but subscriptions remain" renders the same whether we gave
      // up after failed reconnects or the server closed it gracefully: keep the
      // ended badge while URIs are still subscribed. (A `disconnect()` clears
      // the set and forces the inactive state; a *crash* leaves both in place
      // until the next `connect()` calls `resetSubscriptionStream`, which moves
      // them together — so "active with an empty set" is never observable.)
      this.setModernStreamState({
        active: this.modernStreamActive(),
        status: "ended",
        honoredUris: [],
      });
      return;
    }

    // A drop of an established stream is not itself a failure — schedule a
    // re-listen at the current backoff (0 after a healthy stream, so the base
    // delay). The counter only advances when a re-listen actually fails.
    this.scheduleModernReconnect();
  }

  /**
   * Reconcile the stream state after a re-listen *this* call owned and lost
   * (#1797). Only correct for a caller that has not been superseded — a newer
   * refresh owns the state as well as the filter — so both call sites gate on
   * the generation first.
   *
   * The two branches are the empty and non-empty *filter* (#1920) — which is
   * "nothing subscribed" only when no list-change opt-in is live. The empty case
   * is the ordinary one: nothing to listen for, no stream, inactive. The
   * non-empty one exists because a failed re-listen leaves `modernSubscription`
   * null with the filter still wanting a stream, and nothing else will notice: the reconnect machinery is reachable only from a stream that closed
   * or a reconnect that failed, and neither happened here. Left alone, the state
   * keeps whatever the last success (or the optimistic `"connecting"`) wrote — a
   * badge that will never change over subscriptions the server may never have
   * honored, recoverable only by an Unsubscribe/Subscribe toggle (a fresh
   * Subscribe early-returns on the URI already being in the set).
   *
   * So it reconnects rather than settling for an honest-but-dead `"ended"`:
   * every other route to "stream gone, filter live" either expects the close or
   * has exhausted the retry cap, and this is the one that has made no attempt
   * at all. `scheduleModernReconnect` fits as-is — a user-initiated refresh
   * already reset `modernReconnectAttempts`, so it starts at the base delay; the
   * timer bails on a terminal status or an emptied filter; and past the cap
   * `onModernReconnectFailed` lands on the same `"ended"` badge. The state
   * therefore becomes true or ends after a real attempt. The caller still sees
   * its error either way — the retry is about the subscriptions, not the call.
   */
  private reconcileModernStreamStateAfterFailedRefresh(): void {
    // Ahead of the empty-filter test, unlike the never-acknowledged case below:
    // a refused subscribe is rolled back, and on a server with no list-change
    // opt-in that rollback empties the filter — reporting it inactive would
    // swallow the refusal the same way the retry run did (#2722).
    if (this.modernListenRefusal) {
      this.endModernStreamRefused(this.modernListenRefusal);
      return;
    }
    if (!this.wantsModernStream()) {
      this.setModernStreamState(INACTIVE_SUBSCRIPTION_STREAM_STATE);
      return;
    }
    // The one failure a retry cannot fix (#2097) — end the stream here rather
    // than spending the whole backoff run on a server that will answer the same
    // way every time.
    if (this.modernNeverAcknowledged) {
      this.endModernStreamNeverAcknowledged();
      return;
    }
    this.scheduleModernReconnect();
  }

  /**
   * Settle the stream on the never-acknowledged close (#2097): a status of its
   * own so the UI can say what happened, no reconnect, and a log line carrying
   * the same sentence the UI shows.
   *
   * The state is *not* `"ended"` — that badge covers the two expected closes (a
   * server shutting an established stream down, and reconnection abandoned after
   * repeated failures), and reading this case as either of them is exactly the
   * silence #2063 reported.
   */
  private endModernStreamNeverAcknowledged(): void {
    this.clearModernReconnectTimer();
    this.logger.warn(
      { message: NEVER_ACKNOWLEDGED_SUBSCRIPTION_MESSAGE },
      "subscriptions/listen closed without an acknowledgement",
    );
    this.setModernStreamState({
      active: this.modernStreamActive(),
      status: "never-acknowledged",
      honoredUris: [],
    });
  }

  /**
   * Settle the stream on an HTTP refusal of the listen (#2722): the
   * `"refused"` status carrying the HTTP answer, no reconnect, and a log line
   * with the sentence the UI shows. Reported whatever `active` says — see
   * `ResourceSubscriptionStreamState`.
   */
  private endModernStreamRefused(refusal: SubscriptionListenRefusal): void {
    this.clearModernReconnectTimer();
    const message = subscriptionListenRefusalMessage(refusal);
    this.logger.warn({ message }, "subscriptions/listen refused over HTTP");
    this.setModernStreamState({
      active: this.modernStreamActive(),
      status: "refused",
      honoredUris: [],
      refusal,
    });
  }

  /**
   * Schedule a reconnect re-listen after the current backoff delay (#1630).
   * `modernReconnectAttempts` reflects the number of *consecutive failed*
   * re-lists (reset to 0 on any successful acknowledgement), so the delay grows
   * only while re-listing keeps failing.
   */
  private scheduleModernReconnect(): void {
    this.setModernStreamState({
      active: this.modernStreamActive(),
      status: "reconnecting",
      honoredUris: [],
    });
    const delay = Math.min(
      MODERN_RECONNECT_BASE_MS * 2 ** this.modernReconnectAttempts,
      MODERN_RECONNECT_MAX_MS,
    );
    this.clearModernReconnectTimer();
    this.modernReconnectTimer = setTimeout(() => {
      this.modernReconnectTimer = undefined;
      // Disconnect/unsubscribe may have raced the timer — bail if the reconnect
      // is no longer wanted.
      if (isTerminalStatus(this.status) || !this.wantsModernStream()) {
        return;
      }
      this.refreshModernSubscription(true).catch(() =>
        this.onModernReconnectFailed(),
      );
    }, delay);
  }

  /**
   * A reconnect re-listen failed (#1630). Count it and either retry with a
   * longer backoff or, past the consecutive-failure cap, give up and mark the
   * stream ended (re-subscribing resets the run and tries again).
   */
  private onModernReconnectFailed(): void {
    // A reconnect that lost to the never-acknowledged close (#2097) ends the run
    // immediately: the remaining attempts would each buy the same answer. This
    // is reachable when a stream that *had* been acknowledged dropped and the
    // server has since started refusing to acknowledge.
    if (
      this.modernNeverAcknowledged &&
      !isTerminalStatus(this.status) &&
      this.wantsModernStream()
    ) {
      this.endModernStreamNeverAcknowledged();
      return;
    }
    // Likewise a re-listen the server refused over HTTP (#2722) — the observed
    // shape: a stream reconnecting after its URI was rolled back, kept alive by
    // the list-change opt-ins, re-sent until the cap.
    if (this.modernListenRefusal && !isTerminalStatus(this.status)) {
      this.endModernStreamRefused(this.modernListenRefusal);
      return;
    }
    this.modernReconnectAttempts += 1;
    if (
      this.modernReconnectAttempts > MODERN_RECONNECT_MAX_ATTEMPTS ||
      isTerminalStatus(this.status) ||
      !this.wantsModernStream()
    ) {
      this.setModernStreamState({
        active: this.modernStreamActive(),
        status: "ended",
        honoredUris: [],
      });
      return;
    }
    this.scheduleModernReconnect();
  }

  /**
   * Subscribe to a resource to receive update notifications.
   *
   * Legacy era: sends `resources/subscribe`. Modern era (2026-07-28): adds the
   * URI to the `subscriptions/listen` filter and re-lists (#1630). In both eras
   * `notifications/resources/updated` is delivered through the same handler.
   *
   * @param uri - The URI of the resource to subscribe to
   * @throws Error if client is not connected or server doesn't support subscriptions
   */
  async subscribeToResource(uri: string): Promise<void> {
    if (!this.client) {
      throw new Error("Client is not connected");
    }
    if (!this.supportsResourceSubscriptions()) {
      throw new Error("Server does not support resource subscriptions");
    }
    try {
      if (this.isModernEra()) {
        // Already subscribed → the filter is unchanged, so skip the re-listen
        // (which would needlessly tear down and reopen the server stream).
        if (this.subscribedResources.has(uri)) return;
        this.subscribedResources.add(uri);
        // Reflect the subscription optimistically so the UI responds to the
        // click immediately, and show the stream as "connecting" until the
        // `listen()` acknowledgement lands (which can be a visible round-trip on
        // the modern era, unlike the single-shot legacy `resources/subscribe`).
        this.dispatchSubscriptionsChange();
        this.setModernStreamState({
          active: true,
          status: "connecting",
          honoredUris: this.modernStreamState.honoredUris,
        });
        // Read before the call, to tell "our refresh failed" from "someone else
        // took over" in the catch — see there.
        const generationBefore = this.modernListenGeneration;
        try {
          await this.refreshModernSubscription();
        } catch (error) {
          // Roll back the optimistic add + stream state so both stay consistent
          // with the server filter — but only while this call still owns that
          // filter. A refresh bumps the generation exactly once, synchronously,
          // so anything past that bump means something else advanced it, and
          // both bumpers make the rollback wrong:
          //
          // - a newer `refreshModernSubscription` built its filter from the set
          //   *including* this URI, so if it succeeded the server is honoring
          //   the subscription; deleting it here would leave the set missing a
          //   URI the live stream carries, the UI showing it unsubscribed while
          //   its `resources/updated` keep arriving.
          // - `resetSubscriptionStream` (a `disconnect()`, or the start-clean
          //   reset in `connect()`) already cleared the set and set the state,
          //   so there is nothing to roll back — and if the caller has since
          //   re-subscribed on the new session, this stale catch would delete a
          //   URI that session legitimately holds.
          //
          // Either way the state is no longer ours to correct. The error is
          // still the caller's to see.
          if (this.modernListenGeneration === generationBefore + 1) {
            // State before the announce, for `resetSubscriptionStream`'s
            // reason: on a last-URI rollback, dispatching first would expose an
            // empty set with a stream still reading `"connecting"` — the pair
            // this file treats as impossible. The reverse intermediate is the
            // benign one (and the optimistic add above already exposes it).
            this.subscribedResources.delete(uri);
            this.reconcileModernStreamStateAfterFailedRefresh();
            this.dispatchSubscriptionsChange();
          }
          throw error;
        }
        return;
      }
      await this.client.subscribeResource({ uri }, this.getRequestOptions());
      this.subscribedResources.add(uri);
      this.dispatchSubscriptionsChange();
    } catch (error) {
      throw subscriptionFailure("Failed to subscribe to resource", error);
    }
  }

  /**
   * Unsubscribe from a resource.
   *
   * Legacy era: sends `resources/unsubscribe`. Modern era: drops the URI from
   * the `subscriptions/listen` filter and re-lists (closing the stream once the
   * last URI is removed) (#1630).
   *
   * @param uri - The URI of the resource to unsubscribe from
   * @throws Error if client is not connected
   */
  async unsubscribeFromResource(uri: string): Promise<void> {
    if (!this.client) {
      throw new Error("Client is not connected");
    }
    try {
      if (this.isModernEra()) {
        // Not subscribed → the filter is unchanged, so skip the re-listen.
        if (!this.subscribedResources.delete(uri)) return;
        // The removal is the user's intent; keep it even if the re-listen fails
        // (the stale URI simply lingers in the server's honored filter).
        //
        // Removing the last URI moves the stream to inactive before announcing
        // the set, rather than letting the re-listen below do it a round-trip
        // later: dispatching first would expose an empty set with an `active`
        // stream, which is the pair `resetSubscriptionStream` orders its own
        // writes to prevent. The re-listen sets the same state on arrival, and
        // sets it on the failure path too (see the catch).
        if (this.subscribedResources.size === 0) {
          this.setModernStreamState(INACTIVE_SUBSCRIPTION_STREAM_STATE);
        }
        this.dispatchSubscriptionsChange();
        // Same ownership test as `subscribeToResource` — see the long comment
        // there. Nothing to undo on this path (the removal is kept
        // deliberately), but the *state* still needs reconciling when this call
        // owned the re-listen that failed: it leaves no stream behind, and the
        // badge would otherwise keep reporting the last success.
        const generationBefore = this.modernListenGeneration;
        try {
          await this.refreshModernSubscription();
        } catch (error) {
          if (this.modernListenGeneration === generationBefore + 1) {
            this.reconcileModernStreamStateAfterFailedRefresh();
          }
          throw error;
        }
      } else {
        await this.client.unsubscribeResource(
          { uri },
          this.getRequestOptions(),
        );
        this.subscribedResources.delete(uri);
        this.dispatchSubscriptionsChange();
      }
    } catch (error) {
      throw subscriptionFailure("Failed to unsubscribe from resource", error);
    }
  }

  // ============================================================================
  // OAuth Support (delegated to oauthManager)
  // ============================================================================

  private ensureOAuthManager(): OAuthManager {
    if (!this.oauthManager) {
      throw new Error("OAuth not configured. Call setOAuthConfig() first.");
    }
    return this.oauthManager;
  }

  /**
   * Get server URL from transport config (full URL including path, for OAuth discovery)
   */
  private getServerUrl(): string {
    if (
      this.transportConfig.type === "sse" ||
      this.transportConfig.type === "streamable-http"
    ) {
      return this.transportConfig.url;
    }
    // Stdio transports don't have a URL - OAuth not applicable
    throw new Error(
      "OAuth is only supported for HTTP-based transports (SSE, streamable-http)",
    );
  }

  /**
   * Set OAuth configuration
   */
  setOAuthConfig(config: {
    clientId?: string;
    clientSecret?: string;
    /** EMA leg 3 `private_key_jwt` key (#2989). */
    clientPrivateKey?: string;
    /** EMA: the resource authorization server's expected `issuer`. */
    expectedIssuer?: string;
    clientMetadataUrl?: string;
    scope?: string;
    /** Custom authorization-request parameters (#2018). Authorize URL only. */
    authorizationParams?: Record<string, string>;
    /** Endpoint overrides applied to the discovered AS metadata (#1906). */
    authorizationUrl?: string;
    tokenUrl?: string;
    /** Declare the `refresh_token` grant in client metadata (#2068). */
    requestRefreshToken?: boolean;
    /** Send `scope` on the refresh-token request (#2805). */
    scopeOnRefresh?: boolean;
    /** Skip the RFC 8414 §3.3 issuer check on AS metadata (#2983). */
    skipIssuerMetadataValidation?: boolean;
    /** Sender-constrain tokens with DPoP (#2981). */
    dpop?: boolean;
  }): void {
    if (!this.oauthManager) {
      throw new Error(
        "OAuth config must be set at creation. Pass oauth in constructor.",
      );
    }
    this.oauthManager.setOAuthConfig(config);
  }

  /**
   * Initiates OAuth flow. Can be called directly by user or automatically
   * triggered by 401 errors. See {@link OAuthManager.authenticate} for
   * `options.navigate`.
   */
  async authenticate(options?: AuthenticateOptions): Promise<URL | undefined> {
    return this.ensureOAuthManager().authenticate(options);
  }

  /**
   * Satisfy a mid-session auth challenge (token refresh, step-up, or interactive re-auth).
   */
  async handleAuthChallenge(
    challenge: AuthChallenge,
    options?: HandleAuthChallengeOptions,
  ): Promise<AuthChallengeOutcome> {
    return this.ensureOAuthManager().handleAuthChallenge(challenge, options);
  }

  /**
   * Re-read OAuth storage and test whether a challenge is already satisfied.
   * See {@link OAuthManager.checkAuthChallengeSatisfied}.
   */
  async checkAuthChallengeSatisfied(
    challenge: AuthChallenge,
    options?: CheckAuthChallengeSatisfiedOptions,
  ): Promise<boolean> {
    return this.ensureOAuthManager().checkAuthChallengeSatisfied(
      challenge,
      options,
    );
  }

  /**
   * Push recovered OAuth auth state to the remote backend (same MCP session).
   */
  async pushRemoteAuthState(): Promise<void> {
    if (!(this.baseTransport instanceof RemoteClientTransport)) {
      return;
    }
    await this.baseTransport.pushAuthState();
    this.oauthManager?.noteTokensPresented();
  }

  /**
   * Handle an ambient (SSE) auth challenge: one that answered no send of ours.
   * Recovers session tokens on the remote backend; does not retry RPCs.
   */
  async handleAmbientAuthChallenge(challenge: AuthChallenge): Promise<void> {
    const key = this.ambientAuthChallengeKey(challenge);
    const existing = this.ambientAuthChallengeInFlight.get(key);
    if (existing) {
      return existing;
    }

    const promise = this.runAmbientAuthChallenge(challenge);
    this.ambientAuthChallengeInFlight.set(key, promise);
    try {
      await promise;
    } finally {
      if (this.ambientAuthChallengeInFlight.get(key) === promise) {
        this.ambientAuthChallengeInFlight.delete(key);
      }
    }
  }

  private async runAmbientAuthChallenge(
    challenge: AuthChallenge,
  ): Promise<void> {
    try {
      this.dispatchTypedEvent("authChallengeAmbient", { challenge });
      const oauthManager = this.oauthManager;
      if (!oauthManager) {
        return;
      }

      const outcome = await oauthManager.handleAuthChallenge(challenge);
      if (outcome.kind === "satisfied") {
        if (this.baseTransport instanceof RemoteClientTransport) {
          await this.pushRemoteAuthState();
        } else if (this.canKeepSession()) {
          this.oauthManager?.noteTokensPresented();
        } else {
          await this.reconnectAfterAuthRecovery();
        }
        this.dispatchTypedEvent("authChallengeRecovered", { challenge });
      } else if (outcome.kind === "step_up_confirm") {
        this.dispatchTypedEvent("authChallengeInteractive", {
          challenge: outcome.challenge,
          authorizationUrl: EMA_STEP_UP_PENDING_URL,
        });
      } else if (outcome.kind === "interactive") {
        this.dispatchTypedEvent("authChallengeInteractive", {
          challenge: outcome.challenge,
          authorizationUrl: outcome.authorizationUrl,
        });
      } else {
        this.dispatchTypedEvent("oauthError", { error: outcome.error });
      }
    } catch (error) {
      this.dispatchTypedEvent("oauthError", {
        error: error instanceof Error ? error : new Error(String(error)),
      });
    }
  }

  private ambientAuthChallengeKey(challenge: AuthChallenge): string {
    const requiredScopes = [...(challenge.requiredScopes ?? [])]
      .sort()
      .join(" ");
    const authorizationScopes = [...(challenge.authorizationScopes ?? [])]
      .sort()
      .join(" ");
    return `${challenge.reason}:${requiredScopes}:${authorizationScopes}`;
  }

  /**
   * Whether a silent recovery can carry on with the running session. The
   * transport asks its auth provider for the token on every request, so the
   * recovered one goes out with the next; reconnecting would only end what the
   * session holds: event and resource subscriptions, the log, other requests in
   * flight (#3317).
   *
   * `false` when there is no such session and it takes a reconnect: the
   * handshake itself was refused, the connection failed meanwhile, or the
   * transport was built before there was a token and so has no auth provider.
   */
  private canKeepSession(): boolean {
    return (
      this.status === "connected" &&
      !this.disconnecting &&
      this.baseTransport !== null &&
      this.transportHasAuthProvider
    );
  }

  /**
   * Full disconnect + reconnect, for an auth recovery on a direct transport
   * that has no running session to carry on with.
   */
  private async reconnectAfterAuthRecovery(): Promise<void> {
    await this.disconnect().catch(() => {});
    await this.dropCachedTransport();
    await this.connect();
  }

  /** Direct (non-remote) OAuth transports recover via fetch intercept + handleAuthChallenge. */
  private usesDirectAuthRecovery(): boolean {
    return this.directAuthRecovery && this.directAuthRecoveryActive === true;
  }

  /**
   * True when connect() sends the SDK's `server/discover` negotiation probe —
   * i.e. `protocolEra` is "auto", or "modern" (`{ pin: MODERN_PROTOCOL_VERSION }`).
   * Legacy is the default for an absent `mode`, matching the SDK.
   *
   * `versionNegotiation` is a public option, so a caller can pin a revision the
   * repo's own {@link eraToVersionNegotiation} never produces (it only ever
   * pins {@link MODERN_PROTOCOL_VERSION}). That is still "probing" and
   * deliberately reports true: per the SDK, *any* `{ pin }` sends the
   * connect-time `server/discover` — "the connect-time `server/discover` must
   * offer it. No fallback" — so the pinned revision doesn't change whether the
   * probe (and hence the buried-401 problem) happens. Only "legacy" skips it.
   */
  private probesProtocolEra(): boolean {
    const mode = this.versionNegotiation.mode;
    return mode !== undefined && mode !== "legacy";
  }

  /**
   * Run `operation`, recovering once from an auth challenge.
   *
   * `onRecoveredCredentials` says this leg presents credentials a recovery just
   * obtained: the retry after one, or the reconnect underneath one. It is
   * passed per call because {@link authRecoveryDepth} is shared — another
   * request whose old token is refused meanwhile is not such a leg.
   * `keptTransport` is the one the retry runs on when its session is older than
   * its token ({@link canKeepSession}).
   */
  private async withDirectAuthRecovery<T>(
    operation: (attempt: number) => Promise<T>,
    context?: { method?: string; toolName?: string },
    attempt = 0,
    onRecoveredCredentials = false,
    keptTransport: Transport | null = null,
  ): Promise<T> {
    const kept =
      keptTransport ??
      (this.keptBySignIn === this.baseTransport ? this.keptBySignIn : null);
    const signIns = this.keptSignIns;
    try {
      // `attempt` is passed through so an operation can tell the first leg from
      // the post-recovery retry leg — `connect()` needs that distinction, and
      // live connection status is a racy proxy for it.
      const result = await operation(attempt);
      // Not before: should the kept session refuse it, the reconnect that
      // follows still has this token to present and must not mint another.
      if (kept) {
        this.oauthManager?.noteTokensPresented();
        if (this.keptBySignIn === kept) this.keptBySignIn = null;
      }
      return result;
    } catch (err) {
      if (!this.usesDirectAuthRecovery() || !isAuthChallengeError(err)) {
        throw err;
      }
      // Sent with the token a sign-in has replaced since, which the server may
      // have revoked. The new one has not been refused.
      if (
        signIns !== this.keptSignIns &&
        isRequestTokenRefusal(err) &&
        this.canKeepSession()
      ) {
        this.settleTokenRefusal(err, true);
        return await this.withDirectAuthRecovery(
          operation,
          context,
          attempt + 1,
          true,
          this.baseTransport,
        );
      }
      return await this.recoverFromAuthChallenge(
        err,
        operation,
        context,
        attempt,
        onRecoveredCredentials,
        kept,
      );
    }
  }

  /**
   * Open a new session in place of the one on `refused`, which would not take
   * the new token. Requests refused together share one reconnect: a second
   * would end the session the first has just opened.
   */
  private async replaceKeptSession(refused: Transport): Promise<void> {
    if (!this.keptSessionReplacement) {
      if (this.baseTransport !== refused) return;
      this.keptSessionReplacement = this.reconnectUnderRecovery().finally(
        () => {
          this.keptSessionReplacement = null;
        },
      );
    }
    await this.keptSessionReplacement;
  }

  /** {@link reconnectAfterAuthRecovery} on behalf of a request that will retry. */
  private async reconnectUnderRecovery(): Promise<void> {
    // Reconnect aborts activeToolCallAbortController; clear it so callTool
    // retries are not immediately rejected with "Disconnected".
    this.activeToolCallAbortController = undefined;
    this.authRecoveryDepth += 1;
    try {
      await this.reconnectAfterAuthRecovery();
    } finally {
      this.authRecoveryDepth -= 1;
    }
  }

  /** The recovery half of {@link withDirectAuthRecovery}: `err` is a challenge. */
  private async recoverFromAuthChallenge<T>(
    err: unknown,
    operation: (attempt: number) => Promise<T>,
    context: { method?: string; toolName?: string } | undefined,
    attempt: number,
    onRecoveredCredentials: boolean,
    kept: Transport | null,
  ): Promise<T> {
    this.claimTokenRefusal(err);
    try {
      // A server may tie a session to the token that opened it, and then only a
      // new session can tell whether the new token is any good.
      if (kept && isRequestTokenRefusal(err)) {
        await this.replaceKeptSession(kept);
        this.settleTokenRefusal(err, true);
        return await this.withDirectAuthRecovery(
          operation,
          context,
          attempt + 1,
          true,
        );
      }
      const challenge = parseAuthChallengeFromError(err, context);
      /* v8 ignore next 3 -- defensive: parseAuthChallengeFromError shares isAuthChallengeError's checks, so it always returns a truthy challenge once that guard passes */
      if (!challenge) {
        throw err;
      }
      // Under EMA, where another token can always be minted, a refusal of the
      // one just minted ends the recovery instead of starting the next (#3256).
      const rejection = onRecoveredCredentials
        ? this.oauthManager?.freshTokenRejection(challenge)
        : undefined;
      if (rejection) {
        throw rejection;
      }
      if (attempt >= 1) {
        throw err;
      }
      if (
        this.authRecoveryDepth >= InspectorClient.MAX_NESTED_AUTH_RECOVERIES
      ) {
        // Refreshed credentials are not satisfying the server: recovering again
        // would just re-enter the nested connect() below. Surface the challenge.
        throw err;
      }

      if (context?.method || context?.toolName) {
        this.dispatchTypedEvent("authChallengeCommand", { challenge });
      } else {
        this.dispatchTypedEvent("authChallengeAmbient", { challenge });
      }
      const outcome = await this.handleAuthChallenge(challenge);
      if (outcome.kind === "satisfied") {
        const keptSession = this.canKeepSession();
        if (!keptSession) await this.reconnectUnderRecovery();
        // Before the retry, whose own 401 is a new refusal.
        this.settleTokenRefusal(err, true);
        this.dispatchTypedEvent("authChallengeRecovered", { challenge });
        return this.withDirectAuthRecovery(
          operation,
          context,
          attempt + 1,
          true,
          keptSession ? this.baseTransport : null,
        );
      }
      if (outcome.kind === "step_up_confirm") {
        throw new AuthRecoveryRequiredError(
          EMA_STEP_UP_PENDING_URL,
          outcome.challenge,
          { emaStepUpConfirm: true },
        );
      }
      if (outcome.kind === "interactive") {
        throw new AuthRecoveryRequiredError(
          outcome.authorizationUrl,
          outcome.challenge,
        );
      }
      this.dispatchTypedEvent("oauthError", { error: outcome.error });
      throw outcome.error;
    } finally {
      // A no-op when the recovery worked, which settled it above.
      this.settleTokenRefusal(err, false);
    }
  }

  private async invokeMcpClient<T>(
    operation: (attempt: number) => Promise<T>,
    context?: { method?: string; toolName?: string },
    onRecoveredCredentials = false,
  ): Promise<T> {
    if (!this.usesDirectAuthRecovery()) {
      return operation(0);
    }
    return this.withDirectAuthRecovery(
      operation,
      context,
      0,
      onRecoveredCredentials,
    );
  }

  /**
   * Completes OAuth flow with authorization code from the redirect callback.
   *
   * On a direct transport a running session carries on, as it does after a
   * silent recovery ({@link canKeepSession}), when the new token is shown to be
   * the same user's, by way of the same client and authorization server: a
   * step-up then only adds scope (#3322). Otherwise it reconnects. The browser
   * may have been signed in as someone else, and what the session holds was
   * listed for and opened by the user before.
   */
  async completeOAuthFlow(
    authorizationCode: string,
    iss?: string,
    state?: string,
  ): Promise<void> {
    const oauthManager = this.ensureOAuthManager();
    await oauthManager.completeOAuthFlow(authorizationCode, iss, state);
    if (!this.usesDirectAuthRecovery()) return;
    const signedIn = await this.storedTokenIdentity();
    const opened = await this.sessionIdentity;
    if (
      signedIn !== undefined &&
      signedIn === opened &&
      this.canKeepSession()
    ) {
      this.keptBySignIn = this.baseTransport;
      this.keptSignIns += 1;
      this.dispatchTypedEvent("sessionReauthorized");
      return;
    }
    await this.reconnectAfterAuthRecovery();
  }

  private async storedTokenIdentity(): Promise<string | undefined> {
    const tokens = await this.getOAuthTokens().catch(() => undefined);
    return tokens && accessTokenIdentity(tokens.access_token);
  }

  /**
   * Navigate to the authorization server for interactive recovery.
   */
  async beginInteractiveAuthorization(authorizationUrl: URL): Promise<void> {
    return this.ensureOAuthManager().beginInteractiveAuthorization(
      authorizationUrl,
    );
  }

  /** Remote Hono session id when using {@link RemoteClientTransport}. */
  getRemoteBackendSessionId(): string | undefined {
    if (this.baseTransport instanceof RemoteClientTransport) {
      return this.baseTransport.getRemoteBackendSessionId();
    }
    return undefined;
  }

  /**
   * Best-effort release of the remote backend session as the page unloads
   * (#2824) — see {@link RemoteClientTransport.releaseOnPageHide}. Returns
   * whether a release was sent; `false` for any non-remote transport.
   */
  releaseRemoteSessionOnPageHide(): boolean {
    if (this.baseTransport instanceof RemoteClientTransport) {
      return this.baseTransport.releaseOnPageHide();
    }
    return false;
  }

  /**
   * Finish OAuth after a full-page redirect and reconnect (or reattach) the MCP session.
   */
  async resumeAfterOAuth(
    authorizationCode: string,
    options?: { remoteSessionId?: string; iss?: string; state?: string },
  ): Promise<void> {
    await this.completeOAuthFlow(
      authorizationCode,
      options?.iss,
      options?.state,
    );

    const remoteSessionId = options?.remoteSessionId;
    const transport = this.baseTransport;

    if (remoteSessionId && transport instanceof RemoteClientTransport) {
      try {
        await transport.attachToSession(remoteSessionId);
        await transport.pushAuthState();
        if (this.status !== "connected") {
          await this.connect();
        }
        return;
      } catch {
        // Session expired during OAuth round trip — fall back to fresh connect.
      }
    }

    if (this.status !== "connected") {
      await this.connect();
    }
  }

  /**
   * Gets current OAuth tokens (if authorized)
   */
  async getOAuthTokens(): Promise<OAuthTokens | undefined> {
    if (!this.oauthManager) {
      return undefined;
    }
    return this.oauthManager.getOAuthTokens();
  }

  /**
   * Drop this server's stored OAuth state and revoke the grant at the
   * authorization server (RFC 7009, #2144).
   *
   * The request is planned from the stored state, the state is cleared, and
   * only then is the request sent — so the clear never waits on the network.
   *
   * The revocation is best-effort — an authorization server that advertises no
   * `revocation_endpoint` is left behaving exactly as before, and a network
   * error, a non-2xx or a timeout is reported in the returned outcome rather
   * than thrown — so the local clear always completes. Pass
   * `{ revoke: false }` to skip it.
   */
  async clearOAuthTokens(options?: {
    revoke?: boolean;
  }): Promise<TokenRevocationOutcome> {
    return (
      (await this.oauthManager?.clearOAuthTokens(options)) ?? {
        status: "skipped",
        reason: "no_tokens",
      }
    );
  }

  /**
   * Checks if client is currently OAuth authorized
   */
  async isOAuthAuthorized(): Promise<boolean> {
    if (!this.oauthManager) {
      return false;
    }
    return this.oauthManager.isOAuthAuthorized();
  }

  /**
   * In-memory OAuth flow snapshot. Undefined when no flow has run on this
   * client instance; use {@link getOAuthState} for persisted authorization state.
   */
  getOAuthFlowState(): OAuthFlowState | undefined {
    return this.oauthManager?.getOAuthFlowState();
  }

  /** Current step when an OAuth flow is active. */
  getOAuthFlowStep(): OAuthStep | undefined {
    return this.oauthManager?.getOAuthFlowStep();
  }

  /**
   * Persisted OAuth authorization snapshot for this HTTP server (storage +
   * config). Undefined for stdio transports or when OAuth is not configured.
   */
  async getOAuthState(): Promise<OAuthConnectionState | undefined> {
    if (!this.isHttpOAuthConfig() || !this.oauthManager) {
      return undefined;
    }
    return this.oauthManager.getOAuthState();
  }
}
