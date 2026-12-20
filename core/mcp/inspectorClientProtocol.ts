/**
 * InspectorClientProtocol: the minimal surface that state managers (core/mcp/state/)
 * and React hooks (core/react/) consume.
 *
 * v1.5 has a single concrete `InspectorClient` class (~2k LOC) bundling the transport,
 * SDK client, OAuth flow, pending-request queues, and fetch tracking. Porting the full
 * class requires first porting the auth subsystem (core/auth/, ~12 files) — that's
 * deferred to a follow-up issue.
 *
 * This interface captures just what the state+hooks layer needs to function,
 * so the layer is decoupled from how (or whether) the runtime is wired up.
 * The real `InspectorClient` will implement this interface in the follow-up port.
 */

import type {
  ConnectionStatus,
  InspectorServerSettings,
  ResourceReadInvocation,
  ResourceTemplateReadInvocation,
  PromptGetInvocation,
  ToolCallInvocation,
  ResourceSubscriptionStreamState,
  ExcludedTool,
  RequestMetadata,
  InspectorTask,
  AppRendererClient,
} from "./types.js";
import type {
  CacheMode,
  ClientCapabilities,
  DiscoverResult,
  Implementation,
  LoggingLevel,
  Prompt,
  ProtocolEra,
  Resource,
  ResourceTemplateType as ResourceTemplate,
  ServerCapabilities,
  Tool,
} from "@modelcontextprotocol/client";
import type { JsonValue } from "../json/jsonUtils.js";
import type { MalformedListItem } from "./listSalvage.js";
import type { ConnectionDiagnostics } from "./connectionDiagnostics.js";
import type { InspectorClientEventTarget } from "./inspectorClientEventTarget.js";
import type { SkillEntry } from "../extension/skills/schemas.js";
import type { SkillsExtensionSupport } from "../extension/skills/conformance.js";
import type {
  EventType,
  PollEventsParams,
  PollEventsResult,
  StreamEventsParams,
  StreamEventsResult,
  SubscribeEventsParams,
  SubscribeEventsResult,
  UnsubscribeEventsParams,
} from "../extension/events/schemas.js";
import type { EventsExtensionSupport } from "../extension/events/support.js";
import type { ExcludedEventType } from "../extension/events/headers.js";
import type { DirectoryReadResult } from "../extension/skills/schemas.js";
import type { TaskCapabilities } from "@modelcontextprotocol/ext-tasks/client";
import type { SamplingCreateMessage } from "./samplingCreateMessage.js";
import type { ElicitationCreateMessage } from "./elicitationCreateMessage.js";

/**
 * Re-exported from `./types.js`, where it is defined and documented, so hook
 * code that types against this protocol (`core/react/useInspectorClient.ts`)
 * can import it here without a second, drift-prone definition (#1745).
 */
export type { AppRendererClient } from "./types.js";

/**
 * The contract every state manager and hook depends on. Anything that holds
 * a reference to "an Inspector client" — including tests and fixtures —
 * should depend on this protocol rather than the concrete class.
 */
export interface InspectorClientProtocol extends InspectorClientEventTarget {
  // Connection state accessors
  getStatus(): ConnectionStatus;
  getCapabilities(): ServerCapabilities | undefined;
  getClientCapabilities(): ClientCapabilities;
  getServerInfo(): Implementation | undefined;
  getInstructions(): string | undefined;
  getProtocolVersion(): string | undefined;
  getProtocolEra(): ProtocolEra | undefined;
  /** Tools excluded from `tools/list` for invalid `x-mcp-header` annotations
   * (SEP-2243); empty on legacy/stdio connections (#1632). */
  getExcludedTools(): ExcludedTool[];
  /** Entries dropped from a list result as malformed, across every list method;
   * empty against a conforming server (#1909). */
  getMalformedListItems(): MalformedListItem[];
  getResourceSubscriptionStreamState(): ResourceSubscriptionStreamState;
  getDiscoverResult(): DiscoverResult | undefined;
  getServerSettings(): InspectorServerSettings | undefined;
  setServerSettings(settings: InspectorServerSettings): void;
  /**
   * What the client is still waiting on, when it last heard back, and the
   * state of the notification stream — the snapshot a request timeout is
   * annotated with (#2318). Optional so existing test doubles satisfy the
   * interface without implementing it; `connectionDiagnosticsChange` fires
   * whenever it changes.
   */
  getConnectionDiagnostics?(): ConnectionDiagnostics;
  getAppRendererClient(): AppRendererClient | null;

  // Connection control
  connect(): Promise<void>;
  disconnect(safeDisconnectTimeout?: number): Promise<void>;

  // Paginated list methods used by managed/paged state stores
  listTools(
    cursor?: string,
    metadata?: RequestMetadata,
  ): Promise<{
    tools: Tool[];
    nextCursor?: string;
    /** This page's tools left out of `tools` for invalid `x-mcp-header`s. */
    excluded: ExcludedTool[];
  }>;
  listPrompts(
    cursor?: string,
    metadata?: RequestMetadata,
  ): Promise<{ prompts: Prompt[]; nextCursor?: string }>;
  listResources(
    cursor?: string,
    metadata?: RequestMetadata,
  ): Promise<{ resources: Resource[]; nextCursor?: string }>;
  listResourceTemplates(
    cursor?: string,
    metadata?: RequestMetadata,
  ): Promise<{ resourceTemplates: ResourceTemplate[]; nextCursor?: string }>;
  listRequestorTasks(
    cursor?: string,
  ): Promise<{ tasks: InspectorTask[]; nextCursor?: string }>;
  /** Poll one requestor task's current status through the neutral task façade. */
  getRequestorTask(taskId: string): Promise<InspectorTask>;
  /**
   * Authoritative generation-neutral capabilities for requester task
   * behavior. Required (not optional) because the managed task store gates
   * refresh routing on `inventory` — an unimplemented method would silently
   * fall back to `tasks/list` against sessions that reject it.
   */
  getTaskSessionCapabilities(): TaskCapabilities | undefined;
  /** Compatibility predicate for consumers that distinguish known-handle tasks. */
  isTasksExtensionNegotiated(): boolean;

  /** The Skills extension (SEP-2640) the server declared, or `undefined`.
   * Gates the Skills tab and the managed skills store (#2234). */
  getSkillsExtension(): SkillsExtensionSupport | undefined;
  /** One page of `skills/list`; the managed skills store walks the cursor. */
  listSkills(
    cursor?: string,
    metadata?: RequestMetadata,
  ): Promise<{ skills: SkillEntry[]; nextCursor?: string }>;
  /** One skill entry by URI (`skills/get`). */
  getSkill(uri: string, metadata?: RequestMetadata): Promise<SkillEntry>;
  /**
   * One page of `resources/directory/read` — the direct children of a directory
   * resource (#2248). Optional on this interface, unlike the two methods above:
   * declaring the extension commits a server to `skills/list` and `skills/get`,
   * while this one is separately gated on `directoryRead`, so a caller has to
   * check for it anyway and the many test doubles that satisfy this interface
   * should not all have to grow a method most of them never reach.
   */
  readResourceDirectory?(
    uri: string,
    cursor?: string,
    metadata?: RequestMetadata,
  ): Promise<DirectoryReadResult>;

  /**
   * The Events extension (SEP-3415) settings when this connection may use it —
   * modern era and the server's advertisement — or `undefined` (#3028).
   *
   * The events surface is optional on this interface for the reason
   * `readResourceDirectory` is: the stores treat an absent method as "not
   * supported", and the many test doubles that satisfy this interface should
   * not all have to grow methods they never reach.
   */
  getEventsExtension?(): EventsExtensionSupport | undefined;
  /** One page of `events/list`, invalid-annotation types already excluded. */
  listEvents?(
    cursor?: string,
    metadata?: RequestMetadata,
  ): Promise<{
    events: EventType[];
    nextCursor?: string;
    excluded: ExcludedEventType[];
  }>;
  /** Every page of `events/list`; the managed events store refreshes with it. */
  listAllEvents?(options?: {
    metadata?: RequestMetadata;
  }): Promise<{ events: EventType[] }>;
  /** Event types the last full walk excluded for invalid annotations. */
  getExcludedEventTypes?(): ExcludedEventType[];
  /** One `events/poll`; the subscription engine's poll runner loops on it. */
  pollEvents?(
    eventType: EventType,
    params?: Omit<PollEventsParams, "name">,
    metadata?: RequestMetadata,
    options?: { signal?: AbortSignal },
  ): Promise<PollEventsResult>;
  /**
   * One `events/stream`, open until the server closes it or `signal` aborts
   * it; `onSubscriptionId` names the id its notifications carry (#3029).
   */
  streamEvents?(
    eventType: EventType,
    params?: Omit<StreamEventsParams, "name">,
    options?: {
      signal?: AbortSignal;
      onSubscriptionId?: (id: string | number) => void;
      metadata?: RequestMetadata;
    },
  ): Promise<StreamEventsResult>;
  /**
   * One `events/subscribe`: create or refresh a webhook subscription; the
   * subscription engine's webhook runner re-sends it before each expiry (#3031).
   */
  subscribeEvents?(
    eventType: EventType,
    params: Omit<SubscribeEventsParams, "name">,
    options?: { signal?: AbortSignal; metadata?: RequestMetadata },
  ): Promise<SubscribeEventsResult>;
  /** One `events/unsubscribe`: tear a webhook subscription down now. */
  unsubscribeEvents?(
    eventType: EventType,
    params: Omit<UnsubscribeEventsParams, "name">,
    options?: { metadata?: RequestMetadata },
  ): Promise<void>;

  /**
   * Mark the response that most recently answered `method` as rejected by the
   * client, so its Protocol entry shows the reason instead of rendering as a
   * clean success (#1953). Optional so existing test doubles satisfy the
   * interface without implementing it; see `InspectorClient` for how the id is
   * correlated and why that correlation is exact.
   */
  markResponseRejected?(method: string, reason: string): void;

  // Aggregate (all-page) list methods used by the managed state stores on
  // refresh. Unlike the single-page methods above, these route through the
  // SDK's cache-aware high-level verbs so `cacheMode` ('use' | 'refresh' |
  // 'bypass') is honored — a manual refresh forces a cache-bypassing round trip
  // on modern servers that send `ttlMs` hints. Options are optional; omitting
  // `cacheMode` uses the SDK default ('use').
  listAllTools(options?: {
    cacheMode?: CacheMode;
    metadata?: RequestMetadata;
  }): Promise<{ tools: Tool[] }>;
  listAllPrompts(options?: {
    cacheMode?: CacheMode;
    metadata?: RequestMetadata;
  }): Promise<{ prompts: Prompt[] }>;
  listAllResources(options?: {
    cacheMode?: CacheMode;
    metadata?: RequestMetadata;
  }): Promise<{ resources: Resource[] }>;
  listAllResourceTemplates(options?: {
    cacheMode?: CacheMode;
    metadata?: RequestMetadata;
  }): Promise<{ resourceTemplates: ResourceTemplate[] }>;

  // Invocation methods used by paged result panels
  callTool(
    tool: Tool,
    args: Record<string, JsonValue>,
    generalMetadata?: RequestMetadata,
    toolSpecificMetadata?: RequestMetadata,
  ): Promise<ToolCallInvocation>;
  readResource(
    uri: string,
    metadata?: RequestMetadata,
  ): Promise<ResourceReadInvocation>;
  readResourceFromTemplate(
    uriTemplate: string,
    params: Record<string, string>,
    metadata?: RequestMetadata,
  ): Promise<ResourceTemplateReadInvocation>;
  getPrompt(
    name: string,
    params?: Record<string, string>,
    metadata?: RequestMetadata,
  ): Promise<PromptGetInvocation>;

  // Misc surface required by hooks/state
  setLoggingLevel(level: LoggingLevel): Promise<void>;
  getSessionId(): string | undefined;

  // Server-initiated request queues. Each entry exposes `respond()` / `reject()`
  // (and `remove()`), which resolve the handler Promise that left the originating
  // call (e.g. a tool execution) in flight. The `pendingSamplesChange` /
  // `pendingElicitationsChange` events fire whenever these arrays mutate.
  getPendingSamples(): SamplingCreateMessage[];
  getPendingElicitations(): ElicitationCreateMessage[];

  // Completions (resource templates / prompt arguments)
  getCompletions(
    ref:
      | { type: "ref/resource"; uri: string }
      | { type: "ref/prompt"; name: string },
    argumentName: string,
    argumentValue: string,
    context?: Record<string, string>,
    metadata?: RequestMetadata,
  ): Promise<{ values: string[]; total?: number; hasMore?: boolean }>;
}
