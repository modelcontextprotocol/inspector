/**
 * Composable Test Server
 *
 * Provides types and functions for creating MCP test servers from configuration.
 * This allows composing MCP test servers with different capabilities, tools, resources, and prompts.
 */

import * as z from "zod/v4";
import type { ServerCardConfig } from "./server-card.js";
import {
  McpServer,
  ResourceTemplate as SdkResourceTemplate,
  completable,
  isCompletable,
  isInputRequiredResult,
} from "@modelcontextprotocol/server";
import {
  setResourceText,
  type ResourceUpdateBroadcast,
} from "./resource-update-broadcast.js";
import type {
  Implementation,
  Tool,
  Resource,
  ResourceTemplateType as ResourceTemplate,
  Prompt,
  CallToolResult,
  InputRequiredResult,
  PromptArgument,
  RegisteredTool,
  RegisteredResource,
  RegisteredPrompt,
  RegisteredResourceTemplate,
  ServerContext,
  ServerCapabilities,
  Task,
  GetTaskResult,
  ListTasksResult,
  ListToolsResult,
  ListResourcesResult,
  ListResourceTemplatesResult,
  ListPromptsResult,
} from "@modelcontextprotocol/server";
import {
  GetTaskRequestSchema,
  GetTaskPayloadRequestSchema,
  CancelTaskRequestSchema,
  ListTasksRequestSchema,
  TaskStatusNotificationSchema,
} from "@modelcontextprotocol/core";
import {
  TASKS_EXTENSION_KEY,
  ModernTaskRuntime,
  createModernTaskTools,
  wireModernTaskHandlers,
} from "./modern-tasks.js";
import { SKILLS_EXTENSION_KEY, wireSkillsHandlers } from "./skills.js";
import {
  EVENTS_EXTENSION_KEY,
  EventsRuntime,
  createEventsControlTools,
  type EventsConfig,
} from "./events.js";
import type { StallableOAuthEndpoint } from "./test-server-oauth.js";

/**
 * MCP Apps extension id. Hardcoded for the same reason the Inspector's
 * `core/mcp/extensions.ts` hardcodes it: the constant lives on ext-apps'
 * `/server` subpath, and the test servers have no reason to depend on it.
 */
const UI_EXTENSION_KEY = "io.modelcontextprotocol/ui";

// Empty object JSON schema constant (from SDK's mcp.js)
const EMPTY_OBJECT_JSON_SCHEMA = {
  type: "object",
  properties: {},
} as const;

// A raw arg shape: field name → zod schema. Using the full `z.ZodType` (not
// `z.ZodRawShape`, which is a readonly `$ZodType` map) keeps it assignable to the
// SDK's `registerTool`/`registerPrompt` raw-shape overloads and mutable for the
// completable() wrapping below.
type ToolInputSchema = Record<string, z.ZodType>;
type PromptArgsSchema = Record<string, z.ZodType>;

/**
 * Back-compat handler `extra` shape.
 *
 * SDK v2 removed `RequestHandlerExtra`; low-level handlers now receive a
 * {@link ServerContext} whose per-request data lives under `ctx.mcpReq`. This
 * type is the flattened view the composable test-server tool/resource/task
 * handlers consume, rebuilt from `ctx.mcpReq` by {@link toHandlerExtra}.
 */
export interface HandlerExtra {
  /** `_meta` sent with the request params (e.g. `_meta.progressToken`). */
  _meta?: Record<string, unknown>;
  /** The inbound JSON-RPC request id (for `relatedRequestId` on notifications). */
  requestId?: string | number;
  /** Abort signal for the in-flight request. */
  signal?: AbortSignal;
  /** Send a server→client request (`sampling/createMessage`, `elicitation/create`, `tasks/*`, …). */
  sendRequest?: <T extends z.core.$ZodType>(
    request: { method: string; params?: Record<string, unknown> },
    resultSchema: T,
  ) => Promise<z.output<T>>;
  /** Send a server→client notification. */
  sendNotification?: (notification: {
    method: string;
    params?: Record<string, unknown>;
  }) => Promise<void>;
  /**
   * Request-scoped, threshold-gated logging (the SDK's `ctx.mcpReq.log`). Emits
   * a `notifications/message` only when the connection's negotiated level admits
   * it — the modern per-request `logLevel` opt-in, or the legacy session level —
   * and streams it on this request's response. Prefer over {@link sendNotification}
   * for server logs so the era-correct gating is applied for you.
   */
  log?: (level: string, data: unknown, logger?: string) => Promise<void> | void;
  /**
   * MRTR (2026-07-28): the bare input responses a retried request echoes back,
   * keyed by the identifiers the server assigned in `inputRequests`. Present
   * only on the retry round, so an MRTR tool branches on it to distinguish the
   * original call (return `inputRequired(...)`) from the retry (return the final
   * result). Undefined on legacy connections and on the first round.
   */
  inputResponses?: Record<string, unknown>;
  /** MRTR: the opaque `requestState` the client echoed on retry (resolved value). */
  requestState?: unknown;
  /**
   * The inbound HTTP request's headers, on an HTTP transport (`ctx.http.req`).
   * Undefined on stdio. Lets a fixture report what actually arrived on the
   * wire — e.g. whether a SEP-2792 `Accept-Language` mirror agrees with the
   * request's `_meta` (#2979).
   */
  requestHeaders?: Headers;
}

/** Minimal structural view of `ctx.mcpReq` for building {@link HandlerExtra}. */
interface McpReqContext {
  mcpReq?: {
    id?: string | number;
    _meta?: Record<string, unknown>;
    signal?: AbortSignal;
    send?: HandlerExtra["sendRequest"];
    notify?: HandlerExtra["sendNotification"];
    /**
     * Request-scoped logging helper the SDK adds in `McpServer.buildContext`.
     * It applies the era-correct threshold gating for us: on the modern
     * (2026-07-28) leg it reads the per-request `logLevel` opt-in from the
     * request envelope and drops the message when the client didn't opt in or
     * the level is below the requested severity; on legacy it honors the
     * session level from `logging/setLevel`. Emits through `notify`, so on the
     * modern leg the response upgrades to SSE and the log rides this request's
     * stream. Prefer this over a raw `notify`/`notification` for logs.
     */
    log?: HandlerExtra["log"];
    /** MRTR input responses on a retried request (2026-07-28). */
    inputResponses?: Record<string, unknown>;
    /** MRTR request-state accessor (resolves the echoed opaque token). */
    requestState?: () => unknown;
  };
}

/** Rebuild the legacy flattened `extra` object from a v2 {@link ServerContext}. */
function toHandlerExtra(ctx: ServerContext | undefined): HandlerExtra {
  const mcpReq = (ctx as McpReqContext | undefined)?.mcpReq;
  return {
    _meta: mcpReq?._meta,
    requestId: mcpReq?.id,
    signal: mcpReq?.signal,
    sendRequest: mcpReq?.send,
    sendNotification: mcpReq?.notify,
    log: mcpReq?.log?.bind(mcpReq),
    inputResponses: mcpReq?.inputResponses,
    requestState: mcpReq?.requestState?.(),
    requestHeaders: ctx?.http?.req?.headers,
  };
}

/**
 * Derive `prompts/list` argument descriptors from a raw zod arg shape.
 * Replaces the SDK's removed `getObjectShape` / `getSchemaDescription` /
 * `isSchemaOptional` compat helpers. A field is `required` unless it accepts
 * `undefined` (i.e. it is `.optional()` / `.default()` / nullish).
 */
function promptArgumentsFromRawShape(
  shape: Record<string, z.ZodType> | undefined,
): PromptArgument[] | undefined {
  if (!shape) return undefined;
  return Object.entries(shape).map(([name, field]) => {
    const schema = field as z.ZodType;
    const acceptsUndefined = schema.safeParse(undefined).success;
    return {
      name,
      description: schema.description,
      required: !acceptsUndefined,
    } as PromptArgument;
  });
}

interface ServerState {
  registeredTools: Map<string, RegisteredTool>; // Keyed by name
  registeredResources: Map<string, RegisteredResource>; // Keyed by URI
  registeredPrompts: Map<string, RegisteredPrompt>; // Keyed by name
  registeredResourceTemplates: Map<string, RegisteredResourceTemplate>; // Keyed by uriTemplate
  listChangedConfig: {
    tools?: boolean;
    resources?: boolean;
    prompts?: boolean;
  };
  resourceSubscriptions: Set<string>; // Set of subscribed resource URIs
}

/**
 * Context object passed to tool handlers containing both server and state
 */
export interface TestServerContext {
  server: McpServer;
  state: ServerState;
  serverControl?: { isClosing(): boolean };
  /** The cross-session hub, when {@link ServerConfig.resourceUpdateBroadcast} is set. */
  resourceUpdateBroadcast?: ResourceUpdateBroadcast;
}

// ---------------------------------------------------------------------------
// Legacy (2025-11-25) tasks — re-implemented by hand.
//
// SDK v2 deleted the experimental tasks runtime (`InMemoryTaskStore`,
// `registerToolTask`, `client/server.experimental.tasks.*`). The Inspector still
// exercises the 2025-11-25 task wire methods end to end, so the composable
// server keeps answering them with a small in-memory store plus low-level
// custom-method handlers wired up in `createMcpServer`.
// ---------------------------------------------------------------------------

/** Task lifecycle status (2025-11-25 vocabulary). */
export type TaskStatus = Task["status"];

/** Loosely-typed argument bag handed to a task tool's `getTask`/`getTaskResult`. */
export type ShapeOutput<_Shape> = Record<string, unknown>;

/** Payload a task stores as its result (for `tasks/result`). */
export type StoredTaskResult = CallToolResult & Record<string, unknown>;

/**
 * In-memory task store. Replaces the deleted SDK `InMemoryTaskStore`; keeps the
 * subset of methods the composable fixtures use plus list/cancel for the
 * `tasks/list` and `tasks/cancel` wire handlers.
 */
export class InMemoryTaskStore {
  private tasks = new Map<string, Task>();
  private results = new Map<string, StoredTaskResult>();
  /** Optional hook fired on every status change (wired to `notifications/tasks/status`). */
  onTaskStatusChanged?: (task: Task) => void;

  private touch(task: Task): Task {
    task.lastUpdatedAt = new Date().toISOString();
    return task;
  }

  async createTask(options: { ttl?: number } = {}): Promise<Task> {
    const now = new Date().toISOString();
    const task: Task = {
      taskId:
        globalThis.crypto?.randomUUID?.() ??
        `task-${Date.now()}-${Math.random().toString(36).slice(2, 11)}`,
      status: "working",
      ttl: options.ttl ?? null,
      createdAt: now,
      lastUpdatedAt: now,
    };
    this.tasks.set(task.taskId, task);
    this.onTaskStatusChanged?.(task);
    return task;
  }

  async getTask(taskId: string): Promise<Task | undefined> {
    return this.tasks.get(taskId);
  }

  async updateTaskStatus(
    taskId: string,
    status: TaskStatus,
    statusMessage?: string,
  ): Promise<Task | undefined> {
    const task = this.tasks.get(taskId);
    if (!task) return undefined;
    task.status = status;
    if (statusMessage !== undefined) {
      task.statusMessage = statusMessage;
    }
    this.touch(task);
    this.onTaskStatusChanged?.(task);
    return task;
  }

  async storeTaskResult(
    taskId: string,
    status: TaskStatus,
    result: StoredTaskResult,
  ): Promise<void> {
    this.results.set(taskId, result);
    await this.updateTaskStatus(taskId, status);
  }

  async getTaskResult(taskId: string): Promise<StoredTaskResult> {
    const result = this.results.get(taskId);
    if (!result) {
      throw new Error(`No result stored for task ${taskId}`);
    }
    return result;
  }

  async listTasks(): Promise<Task[]> {
    return [...this.tasks.values()];
  }
}

/** `extra` handed to a task tool's `createTask` (server→client requests + the store). */
export interface CreateTaskRequestHandlerExtra {
  taskStore: InMemoryTaskStore;
  /** `_meta` from the augmenting `tools/call` (e.g. `_meta.progressToken`). */
  _meta?: Record<string, unknown>;
  /** The inbound request id. */
  requestId?: string | number;
  /** Send a server→client request (`elicitation/create`, `sampling/createMessage`, `tasks/*`). */
  sendRequest: <T extends z.core.$ZodType>(
    request: { method: string; params?: Record<string, unknown> },
    resultSchema: T,
  ) => Promise<z.output<T>>;
  /** Send a server→client notification (`notifications/progress`, …). */
  sendNotification: (notification: {
    method: string;
    params?: Record<string, unknown>;
  }) => Promise<void>;
}

/** `extra` handed to a task tool's `getTask`/`getTaskResult`. */
export interface TaskRequestHandlerExtra {
  taskId: string;
  taskStore: InMemoryTaskStore;
}

/** Handler triplet for a task-augmented tool (replaces the SDK's `ToolTaskHandler`). */
export interface ToolTaskHandler {
  createTask: (
    args: Record<string, unknown>,
    extra: CreateTaskRequestHandlerExtra,
  ) => Promise<{ task: Task }>;
  getTask: (
    args: Record<string, unknown>,
    extra: TaskRequestHandlerExtra,
  ) => Promise<GetTaskResult>;
  getTaskResult: (
    args: Record<string, unknown>,
    extra: TaskRequestHandlerExtra,
  ) => Promise<CallToolResult>;
}

export interface ToolDefinition {
  name: string;
  description: string;
  inputSchema?: ToolInputSchema;
  /** OAuth scopes required to invoke this tool (enforced at HTTP layer). */
  requiredScopes?: string[];
  /** Optional Zod object schema for tool output; when set, handler must return structuredContent. */
  outputSchema?: unknown;
  /** Passed through to the SDK so clients can read tool-level `_meta` (e.g. `_meta.ui.resourceUri` for MCP App tools). */
  _meta?: Record<string, unknown>;
  handler: (
    params: Record<string, unknown>,
    context?: TestServerContext,
    extra?: HandlerExtra,
    // A handler may return an `InputRequiredResult` (via `inputRequired(...)`)
    // on the 2026-07-28 leg to drive an MRTR round-trip; the wrapper forwards it
    // verbatim rather than coercing it to a `CallToolResult`.
  ) => Promise<CallToolResult | InputRequiredResult>;
}

export interface TaskToolDefinition {
  name: string;
  description: string;
  inputSchema?: ToolInputSchema;
  /** OAuth scopes required to invoke this tool (enforced at HTTP layer). */
  requiredScopes?: string[];
  execution?: { taskSupport: "required" | "optional" };
  /** Passed through to the SDK so clients can read tool-level `_meta` (e.g. `_meta.ui.resourceUri` for an App-flavored task tool). Mirrors {@link ToolDefinition._meta}. */
  _meta?: Record<string, unknown>;
  handler: ToolTaskHandler;
}

export interface ResourceDefinition {
  uri: string;
  name: string;
  description?: string;
  mimeType?: string;
  text?: string;
  /**
   * Included on the returned content item so clients can read resource-level `_meta` (e.g. `_meta.ui.csp` for MCP App UI resources).
   * Only the default read handler applies this; a `customHandler` from `config.onRegisterResource` replaces the `contents` wholesale, so such a handler must re-add `_meta` itself if the resource needs it on the read response.
   */
  _meta?: Record<string, unknown>;
  /** OAuth scopes required to read this resource (enforced at HTTP layer). */
  requiredScopes?: string[];
}

export interface PromptDefinition {
  name: string;
  description?: string;
  /** OAuth scopes required to fetch this prompt (enforced at HTTP layer). */
  requiredScopes?: string[];
  promptString: string; // The prompt text with optional {argName} placeholders
  argsSchema?: PromptArgsSchema; // Can include completable() schemas
  // Optional completion callbacks keyed by argument name
  // This is a convenience - users can also use completable() directly in argsSchema
  completions?: Record<
    string,
    (
      argumentValue: string,
      context?: Record<string, string>,
    ) => Promise<string[]> | string[]
  >;
}

export interface ResourceTemplateDefinition {
  name: string;
  uriTemplate: string; // URI template with {variable} placeholders (RFC 6570)
  description?: string;
  /** OAuth scopes required to read resources from this template (enforced at HTTP layer). */
  requiredScopes?: string[];
  inputSchema?: Record<string, z.ZodType>; // Schema for template variables
  handler: (
    uri: URL,
    params: Record<string, unknown>,
    context?: TestServerContext,
    extra?: HandlerExtra,
  ) => Promise<{
    contents: Array<{ uri: string; mimeType?: string; text: string }>;
  }>;
  // Optional callbacks for resource template operations
  // list: Can return either:
  //   - string[] (convenience - will be converted to ListResourcesResult with uri and name)
  //   - ListResourcesResult (full control - includes uri, name, description, mimeType, etc.)
  list?:
    | (() => Promise<string[]> | string[])
    | (() => Promise<ListResourcesResult> | ListResourcesResult);
  // complete: Map of variable names to completion callbacks
  // OR a single callback function that will be used for all variables
  complete?:
    | Record<
        string,
        (
          value: string,
          context?: Record<string, string>,
        ) => Promise<string[]> | string[]
      >
    | ((
        argumentName: string,
        argumentValue: string,
        context?: Record<string, string>,
      ) => Promise<string[]> | string[]);
}

/**
 * Configuration for composing an MCP server
 */
export interface ServerConfig {
  serverInfo: Implementation; // Server metadata (name, version, etc.) - required
  tools?: (ToolDefinition | TaskToolDefinition)[]; // Tools to register (optional, empty array means no tools, but tools capability is still advertised)
  resources?: ResourceDefinition[]; // Resources to register (optional, empty array means no resources, but resources capability is still advertised)
  resourceTemplates?: ResourceTemplateDefinition[]; // Resource templates to register (optional, empty array means no templates, but resources capability is still advertised)
  prompts?: PromptDefinition[]; // Prompts to register (optional, empty array means no prompts, but prompts capability is still advertised)
  logging?: boolean; // Whether to advertise logging capability (default: false)
  onLogLevelSet?: (level: string) => void; // Optional callback when log level is set (for testing)
  onRegisterResource?: (resource: ResourceDefinition) =>
    | (() => Promise<{
        contents: Array<{ uri: string; mimeType?: string; text: string }>;
      }>)
    | undefined; // Optional callback to customize resource handler during registration
  serverType?: "sse" | "streamable-http"; // Transport type (default: "streamable-http")
  port?: number; // Port to use (optional, will find available port if not specified)
  /**
   * Whether to advertise listChanged capability for each list type
   * If enabled, modification tools will send list_changed notifications
   */
  listChanged?: {
    tools?: boolean; // default: false
    resources?: boolean; // default: false
    prompts?: boolean; // default: false
  };
  /**
   * Whether to advertise resource subscriptions capability
   * If enabled, server will advertise resources.subscribe capability
   */
  subscriptions?: boolean; // default: false
  /**
   * Maximum page size for pagination (optional, undefined means no pagination)
   * When set, custom list handlers will paginate results using this page size
   */
  maxPageSize?: {
    tools?: number;
    resources?: number;
    resourceTemplates?: number;
    prompts?: number;
  };
  /**
   * Hand out the **empty string** as the cursor for page two of every
   * paginated list, instead of the usual numeric index (#2220).
   *
   * An MCP cursor is opaque: the spec constrains neither its content nor its
   * length, so `""` is a legal `nextCursor` and a conforming client has to send
   * it back verbatim. A client that builds its request params with a
   * truthiness check cannot tell `""` from "no cursor", so it drops it and
   * silently re-requests page one — a list that stops after one page, or a
   * walk that loops on it forever, with no error anywhere because the request
   * is perfectly well-formed.
   *
   * Nothing else in this repo produces that shape: every other fixture's
   * cursor is a non-empty index string, which the buggy guard happens to carry
   * correctly. Off by default so the existing pagination fixtures keep their
   * numeric cursors.
   */
  emptyStringCursor?: boolean; // default: false
  /**
   * Emit the named registered tools **twice** in `tools/list`, with the same
   * `name` on both entries and " (duplicate)" appended to the second's title.
   *
   * Nothing else in this repo can produce this shape: every preset registers a
   * unique name, and the SDK's `registerTool` rejects a repeat. But a real
   * server can and does return duplicates, and the Inspector has to render that
   * faithfully rather than break on it (#1957 — duplicate names collided in the
   * Tools sidebar's React keys, so filtering left unrelated rows on screen).
   *
   * Deliberately a list of names rather than a blanket flag, so a config can
   * duplicate part of its tool set and leave the rest alone — that mix is what
   * makes a search filter's behavior legible. A name that isn't registered is
   * ignored.
   */
  duplicateToolNames?: string[];
  /**
   * URIs to emit **twice** in `resources/list` (same `uri`, the second's title
   * marked "(duplicate)").
   *
   * The `resources/list` analogue of {@link duplicateToolNames}, and
   * unreachable the same way: `registerResource` keys on the URI, so no preset
   * can produce a repeat. A real server can — two resource sources
   * concatenated — and the Inspector has to render that faithfully rather than
   * collide on the React key (#2206).
   *
   * Matched against **everything the list actually carries**, which is the
   * static registrations *and* whatever a resource template's `list` callback
   * contributes — not `state.registeredResources` alone (Copilot). Both land in
   * the same Resources sidebar list and collide on the same React key, so
   * scoping this to static registrations only would leave half the surface
   * unreproducible. A URI that appears in neither is ignored.
   *
   * The copies go **after** the whole list rather than beside their twin, for
   * the reason spelled out on `duplicateToolNames`: a head-adjacent pair
   * happens to survive reconciliation, so only a separated pair exposes the
   * defect.
   */
  duplicateResourceUris?: string[];
  /**
   * Replace a registered tool's `inputSchema` / `outputSchema` in `tools/list`
   * with a **raw** JSON Schema document (#1005).
   *
   * The presets build their schemas from Zod, which by construction cannot
   * emit the constructs the schema-portability lint exists to find — a bare
   * `true` in a `properties` map, an array-form `type`, a remote `$ref`. Those
   * come from other generators (Go's `jsonschema` package emits `true` for
   * `interface{}`), so reproducing them needs a hand-written document. Only the
   * *advertised* schema is replaced; the tool's handler and its real Zod
   * validation are untouched, so calling it still behaves as its preset does.
   *
   * ⚠️ **Overriding `outputSchema` changes what a client will accept.** A
   * conforming client validates a tool result against the advertised output
   * schema, so putting one on a preset whose handler returns no
   * `structuredContent` makes every call to it fail — the Inspector rejects it
   * with "declares an output schema but returned no structured content". Put an
   * `outputSchema` override only on a tool that actually returns structured
   * content (`get_temp`, `list_items`), and keep the override permissive enough
   * that the real payload still validates.
   *
   * A name that isn't registered is ignored.
   */
  rawToolSchemas?: Record<
    string,
    { inputSchema?: unknown; outputSchema?: unknown }
  >;
  /**
   * Gate a tool's visibility in `tools/list` on a client-declared extension
   * (SEP-2133 `capabilities.extensions`). Maps extension id → tool name (the
   * tool must be among the registered presets). The named tool is registered
   * but starts disabled; on `notifications/initialized`, if the connected
   * client declared that extension, it is enabled and appears in `tools/list`.
   *
   * Demonstrates that advertised client extensions change server tool
   * registration (#1739 / #1633). Legacy stateful leg only — the modern
   * per-request leg builds a fresh server per request with no persistent
   * `oninitialized`, so a gated tool stays disabled there.
   */
  extensionGatedTools?: Record<string, string>;
  /**
   * Whether to advertise tasks capability
   * If enabled, server will advertise tasks capability with list and cancel support
   */
  tasks?: {
    list?: boolean; // default: true
    cancel?: boolean; // default: true
  };
  /**
   * Task store implementation (optional, defaults to a fresh {@link InMemoryTaskStore}).
   * Only used if tasks capability is enabled.
   */
  taskStore?: InMemoryTaskStore;
  /**
   * Advertise the modern (2026-07-28) `io.modelcontextprotocol/tasks` extension
   * (SEP-2663) and wire its raw `tasks/get` / `tasks/update` / `tasks/cancel`
   * handlers plus the `modern_task` / `modern_input_task` tools. Distinct from
   * the legacy {@link ServerConfig.tasks} capability — meant to be paired with
   * `modern: true`. See `modern-tasks.ts`.
   */
  tasksExtension?: boolean;
  /**
   * Advertise the Skills extension (SEP-2640) and serve `skills/list` /
   * `skills/get` plus the `skill://` files those entries name. The fixture set
   * deliberately includes non-conforming skills — see `skills.ts`.
   *
   * Turning this on also declares **`directoryRead: true`** and serves
   * `resources/directory/read` over the same `skill://` tree (#2248). The two
   * are one switch rather than two on purpose: the sub-flag's whole hazard is
   * advertising a method nothing answers — Connection Info reporting
   * "Supported" for a call that returns `-32601` — and a config that cannot
   * express the declaration without the handler cannot reach it. A fixture for
   * the *undeclared* case is still available and is the more useful one:
   * any config without `skills` at all, against which the Inspector must
   * refuse to send the call locally.
   */
  skills?: boolean;
  /**
   * With {@link ServerConfig.skills}, refuse `skills/list`, `skills/get` and
   * `resources/directory/read` unless the client declared
   * `io.modelcontextprotocol/skills` in its own capabilities — a strict
   * SEP-2133 server (#2373). A modern request is refused with `-32021`
   * MissingRequiredClientCapability carrying `data.requiredCapabilities`; a
   * legacy one, whose era has no such code, with `-32601`. Off by default so
   * the existing skills fixtures keep serving any client. Ignored without
   * `skills`.
   */
  skillsRequireClientExtension?: boolean;
  /**
   * Serve the Events extension (SEP-3415, `io.modelcontextprotocol/events`):
   * advertise it to a **modern** `server/discover` only, serve `events/*` and
   * the `eventsListChanged` listen filter over HTTP, and register the control
   * tools (`emit_event`, `add_event_type`, `remove_event_type`,
   * `inject_event_failure`, `get_event_stats`). `true` takes every default.
   * HTTP only — see `events.ts`.
   */
  events?: boolean | EventsConfig;
  /**
   * Serve a Server Card (SEP-2127) at `<mcp-url>/server-card`, an AI Catalog at
   * `/.well-known/ai-catalog.json`, and one broken card per hosting check under
   * `/server-card-variants/` — see `server-card.ts` (#3371). `true` takes every
   * default. Streamable HTTP only, both eras. The card's `name` is
   * `serverInfo.name`, so that must be reverse-DNS with exactly one slash.
   */
  serverCard?: boolean | ServerCardConfig;
  /**
   * Shared Events runtime. Created lazily and cached here, like
   * {@link ServerConfig.modernTaskRuntime}, so every per-request server on the
   * modern leg sees one occurrence log. Do not set by hand.
   */
  eventsRuntime?: EventsRuntime;
  /**
   * Advertise the MCP Apps `io.modelcontextprotocol/ui` extension with the
   * nested `elicitation` setting — the server-side half of the app-rendered
   * form elicitation negotiation (#1854, ext-apps#733).
   *
   * A client that also advertises it may render a `ui://` app for any
   * `elicitation/create` this server attaches `_meta.ui.resourceUri` to; one
   * that does not simply shows its own form, which is why this is safe to
   * advertise unconditionally on a server that offers such a tool.
   */
  appElicitation?: boolean;
  /**
   * Shared modern task runtime. Created lazily on first `createMcpServer` call
   * and cached here so the stateless modern leg's per-request server instances
   * share one task store (a task created by a `tools/call` must be visible to a
   * later `tasks/get`). Do not set by hand.
   */
  modernTaskRuntime?: ModernTaskRuntime;
  /**
   * OAuth 2.1 configuration for test server.
   * - **combined** (default): this server is both MCP resource and authorization server.
   * - **protected-resource**: MCP resource only; metadata points at external authorization server(s).
   */
  oauth?: {
    enabled: boolean;

    /**
     * combined — local AS + resource (existing behavior).
     * protected-resource — external AS; JWT bearer validation against AS JWKS.
     */
    mode?: "combined" | "protected-resource";

    /**
     * External authorization server URLs for protected-resource metadata
     * (`authorization_servers` in RFC 9728). Required when mode is protected-resource.
     */
    authorizationServers?: string[];

    /**
     * Protected resource identifier override for RFC 9728 metadata.
     * Defaults to the MCP server base URL when omitted.
     */
    resource?: string;

    /**
     * Serve the RFC 9728 protected-resource metadata document from this
     * non-default path *instead of* `/.well-known/oauth-protected-resource`,
     * and advertise it via `WWW-Authenticate: Bearer resource_metadata="…"`
     * on every 401.
     *
     * The default well-known routes are deliberately left unserved, so a
     * client that ignores the advertised URL cannot discover the document at
     * all — which is what makes this a regression test for #2071 rather than
     * a path that merely happens to work.
     */
    resourceMetadataPath?: string;

    /**
     * Serve the RFC 8414 authorization-server metadata document from this
     * non-default path *instead of* `/.well-known/oauth-authorization-server`
     * (combined mode only).
     *
     * Set it to `/.well-known/openid-configuration` to reproduce #2172: a
     * plain OAuth 2.0 authorization server — no `jwks_uri`, no
     * `subject_types_supported`, no `id_token_signing_alg_values_supported` —
     * publishing RFC 8414 metadata at the OIDC well-known path, which RFC 8414
     * §5 permits. As with `resourceMetadataPath`, the default route is left
     * unserved, so a client that cannot read the document where it actually
     * lives fails outright rather than quietly succeeding elsewhere.
     */
    asMetadataPath?: string;

    /**
     * OAuth authorization server issuer URL (combined mode AS metadata).
     * If not provided, defaults to the test server's base URL.
     */
    issuerUrl?: URL;

    /**
     * Allowed JWT `iss` values for access tokens (protected-resource mode).
     * Defaults to authorizationServers plus issuer from AS metadata discovery.
     */
    accessTokenIssuers?: string[];

    /**
     * JWKS URI override for access-token signature verification.
     * When omitted, discovered from authorization server metadata.
     */
    jwksUri?: string;

    /**
     * When set, require JWT `aud` to match this resource identifier.
     */
    resourceAudience?: string;

    scopesSupported?: string[];
    requireAuth?: boolean;

    /**
     * Static/preregistered clients for testing
     * These clients are pre-configured and don't require DCR
     */
    staticClients?: Array<{
      clientId: string;
      clientSecret?: string;
      redirectUris?: string[];
    }>;

    /**
     * Whether to support Dynamic Client Registration (DCR)
     * If true, exposes /register endpoint for client registration
     */
    supportDCR?: boolean;

    /**
     * Whether to support CIMD (Client ID Metadata Documents)
     * If true, server will fetch client metadata from clientMetadataUrl
     */
    supportCIMD?: boolean;

    /**
     * Serve a CIMD client metadata document from this server, so a CIMD
     * fixture is self-contained.
     *
     * CIMD makes the `client_id` a URL that the authorization server fetches
     * to learn the client's metadata (SEP-991). Nothing in this repo served
     * such a document, so exercising CIMD meant standing up a second host by
     * hand — which is why #2242 shipped verified only by its tests. With this
     * set, the server hosts the document at `clientMetadataPath` (default
     * `/client-metadata.json`) and that URL is a usable `client_id`.
     *
     * `redirectUris` MUST list the Inspector's callback for the port you run
     * it on (`<web origin>/oauth/callback`) — the authorization server checks
     * the incoming `redirect_uri` against this list, and a mismatch fails the
     * flow with `Invalid redirect_uri` rather than anything CIMD-specific.
     *
     * Only served when `supportCIMD` is true: a document advertising a client
     * the server would then refuse is a worse fixture than none.
     */
    clientMetadata?: {
      redirectUris: string[];
      clientName?: string;
      scope?: string;
    };

    /**
     * Where to serve `clientMetadata` (default `/client-metadata.json`).
     *
     * Must be origin-relative with no query or fragment, and is validated as
     * such — both by `loadConfig` and again at server setup for a config built
     * in code. Unlike the other metadata paths this one is not merely
     * advertised: it becomes the document's own `client_id`, so an off-origin
     * or query-bearing value would publish a client id this server cannot
     * honour (Copilot).
     */
    clientMetadataPath?: string;

    /**
     * Token expiration time in seconds (default: 3600)
     */
    tokenExpirationSeconds?: number;

    /**
     * Whether to support refresh tokens (default: true)
     */
    supportRefreshTokens?: boolean;

    /**
     * Issue JWT access tokens carrying these claims, read per token, plus the
     * `client_id` and `scope` (#3322). The signature is a placeholder: this
     * server recognizes the tokens it issued. Default: opaque tokens, which
     * say nothing about who they were issued to.
     */
    accessTokenClaims?: () => Record<string, unknown>;

    /**
     * Endpoints that accept the request and then withhold the response, so the
     * `AbortSignal.timeout` #2319 put on the OAuth path can be driven against a
     * real, established, idle socket (#2382).
     *
     * A `fetch` stub cannot reproduce that state — it settles on the client
     * side — which is why the five timeouts shipped covered only by unit tests.
     * Name the *call*, not the path: exchange and refresh share `/oauth/token`,
     * and two of the documents sit at configurable paths.
     *
     * Per endpoint rather than global, so a test can tell "discovery timed out"
     * from "token exchange timed out" — the distinction the five separate
     * timeouts exist to make.
     */
    stallEndpoints?: StallableOAuthEndpoint[];

    /**
     * Answer a stalled endpoint after this many ms instead of never
     * (default: 0, never). Lets one fixture cover both "slower than the
     * client's budget" and "no answer at all".
     */
    stallMs?: number;

    /**
     * Whether to advertise and serve the RFC 7009 `revocation_endpoint`
     * (default: true). Set to `false` to reproduce an authorization server that
     * offers no revocation, where the Inspector must send nothing and clear
     * local state exactly as it always has. (#2144)
     */
    supportRevocation?: boolean;

    /**
     * Speak DPoP (RFC 9449, #2981): advertise ES256, bind the tokens of a
     * token request that carries a valid proof (`token_type: DPoP`), and
     * require the `DPoP` scheme plus a matching proof for those tokens. A
     * request without a proof still gets Bearer tokens. See
     * `test-server-dpop.ts`. In `protected-resource` mode there is no token
     * endpoint here: the external AS binds a token through its `cnf.jkt`
     * claim, and this server checks the proof against it (#3227).
     */
    dpop?: boolean;

    /**
     * With {@link dpop}, demand the server nonce on every proof, so the
     * client has to complete a `use_dpop_nonce` round trip at the token
     * endpoint and at the resource.
     */
    dpopRequireNonce?: boolean;
  };
  /**
   * Serve the modern (2026-07-28) protocol era via the SDK's
   * `createMcpHandler` instead of the 2025 session-based streamable transport.
   * Only meaningful for `serverType: "streamable-http"` (the modern model is
   * HTTP-centric: per-request POST + `server/discover`).
   *
   * When present, the HTTP server mounts `createMcpHandler(factory, { legacy })`
   * so an SDK v2 client negotiating `protocolEra: "auto" | "modern"` reaches the
   * modern leg end-to-end (populated `server/discover` result, sessionless).
   *
   * - `legacy: "stateless"` (default) — dual-era: modern envelope requests use
   *   the modern leg; legacy-classified requests (e.g. a plain `initialize`
   *   handshake) fall back to per-request stateless 2025 serving, so a
   *   `protocolEra: "legacy"` client still connects.
   * - `legacy: "reject"` — modern-only strict: legacy-classified requests get
   *   the unsupported-protocol-version error, exercising the pin-failure and
   *   `server/discover` surfaces.
   */
  modern?: {
    legacy?: "stateless" | "reject";
    /**
     * When true, the modern HTTP leg installs a middleware that returns the
     * SEP-2243 / SEP-2575 spec error codes for specially-named trigger tool
     * calls (see `SPEC_ERROR_TRIGGERS` in test-server-http.ts). Used by the
     * `modern-network-http` showcase to exercise the Inspector's Network-tab
     * error rendering (a conformant server never produces these on demand).
     */
    injectSpecErrors?: boolean;
    /**
     * When true, the modern HTTP leg installs a middleware that answers every
     * `subscriptions/listen` with a bare JSON-RPC `result` — the spec's
     * graceful-closure marker — instead of acknowledging it. That is the
     * non-conformant server shape from #2097: "acknowledged and closed in the
     * same breath". Used by the `subscriptions-never-acknowledged-http`
     * showcase; a conformant server never does this on an opening listen.
     *
     * `"after-first"` acknowledges the first listen that **subscribes to a
     * resource** and refuses every resource-subscription listen after it — the
     * *reconnect* shape, and the only way to reach the Inspector's
     * never-acknowledged badge by hand (it is gated on a live subscription,
     * which a server refusing from the outset never lets you hold).
     *
     * A listen carrying no `resourceSubscriptions` is always acknowledged under
     * this mode and does not consume the allowance. That exemption is what makes
     * the mode reproducible: the Inspector already opens a listen at connect
     * time when a list-change opt-in is live (#1920), so counting listens rather
     * than resource-subscription listens would spend the allowance before the
     * user clicks anything, refusing the very first Subscribe.
     *
     * `true` refuses every listen unconditionally, list-change-only ones
     * included — the literal shape in the report.
     */
    neverAcknowledgeSubscriptions?: boolean | "after-first";
    /**
     * When set, the modern HTTP leg answers every `subscriptions/listen` with
     * this bare HTTP status — no JSON-RPC body, no `WWW-Authenticate` — the
     * shape a proxy or gateway produces (#2722). Used by the
     * `subscriptions-listen-refused-http` showcase (403). A transient status
     * (503, 429) exercises the other half: the Inspector keeps retrying those.
     */
    refuseSubscriptionsListen?: number;
  };
  /**
   * Optional server control for orderly shutdown (test HTTP server).
   * When present, progress-sending tools check isClosing() before sending and skip/break if closing.
   */
  serverControl?: { isClosing(): boolean };
  /**
   * Called on every `resources/subscribe` (with `subscriptions: true`), with
   * the subscribing session's context. Each HTTP session is its own server,
   * so a test that must notify every session — a fan-out load test (#2913) —
   * collects the contexts here and sends to each.
   */
  onResourceSubscribe?: (uri: string, context: TestServerContext) => void;
  /**
   * Share resource updates across every session this config builds (#2964).
   * Each session joins the hub and leaves when its connection closes, and
   * `update_resource` publishes through it — so one call changes the resource
   * in every session and notifies each one subscribed, the shape a
   * `--load-subscribe` fan-out run needs. Pass one hub per server: a config
   * file sets `broadcastResourceUpdates: true` and `resolveConfig` creates it.
   */
  resourceUpdateBroadcast?: ResourceUpdateBroadcast;
}

/**
 * Create and configure an McpServer instance from ServerConfig
 * This centralizes the setup logic shared between HTTP and stdio test servers
 */
/**
 * The shared Events runtime for a config, created on first use. `undefined`
 * when the config does not turn the extension on.
 */
export function getEventsRuntime(
  config: ServerConfig,
): EventsRuntime | undefined {
  if (!config.events) return undefined;
  return (config.eventsRuntime ??= new EventsRuntime(
    config.events === true ? {} : config.events,
  ));
}

/**
 * @param era The protocol era the instance will serve, when the caller knows
 *   it (the modern HTTP leg's factory passes it). Only the Events extension
 *   reads it: that extension is advertised to a modern `server/discover` and,
 *   absent `advertiseOnLegacy`, to nothing else.
 */
export function createMcpServer(
  config: ServerConfig,
  era?: "legacy" | "modern",
): McpServer {
  // Build capabilities based on config
  const capabilities: {
    tools?: object;
    resources?: { subscribe?: boolean };
    prompts?: object;
    logging?: object;
    tasks?: {
      list?: object;
      cancel?: object;
      requests?: { tools?: { call?: object } };
    };
    extensions?: Record<string, object>;
  } = {};

  // The modern tasks extension (SEP-2663) needs the tools capability too (its
  // task-augmented tools list via `tools/list`), even when no `config.tools`
  // were supplied.
  if (config.tools !== undefined || config.tasksExtension || config.events) {
    capabilities.tools = {};
  }
  if (
    config.resources !== undefined ||
    config.resourceTemplates !== undefined
  ) {
    capabilities.resources = {};
    // Add subscribe capability if subscriptions are enabled
    if (config.subscriptions === true) {
      capabilities.resources.subscribe = true;
    }
  }
  if (config.prompts !== undefined) {
    capabilities.prompts = {};
  }
  if (config.logging === true) {
    capabilities.logging = {};
  }
  if (config.tasks !== undefined) {
    capabilities.tasks = {
      list: config.tasks.list !== false ? {} : undefined,
      cancel: config.tasks.cancel !== false ? {} : undefined,
      requests: { tools: { call: {} } },
    };
    // Remove undefined values
    if (capabilities.tasks.list === undefined) {
      delete capabilities.tasks.list;
    }
    if (capabilities.tasks.cancel === undefined) {
      delete capabilities.tasks.cancel;
    }
  }

  // Modern tasks extension (SEP-2663): advertise it in server/discover and reuse
  // (or lazily create + cache) the shared runtime so the stateless modern leg's
  // per-request servers all answer against the same task store.
  const modernTaskRuntime = config.tasksExtension
    ? (config.modernTaskRuntime ??= new ModernTaskRuntime())
    : undefined;
  if (config.tasksExtension) {
    capabilities.extensions = {
      ...(capabilities.extensions ?? {}),
      [TASKS_EXTENSION_KEY]: {},
    };
  }

  // Skills extension (SEP-2640): a server-declared extension. `directoryRead`
  // is declared because `wireSkillsHandlers` registers the handler for it in
  // the same `config.skills` branch below — see `ServerConfig.skills` for why
  // the declaration and the handler are one switch.
  if (config.skills) {
    capabilities.extensions = {
      ...(capabilities.extensions ?? {}),
      [SKILLS_EXTENSION_KEY]: { directoryRead: true },
    };
    // Skill files are fetched through ordinary `resources/read`, so the
    // resources capability has to be advertised even when the config registers
    // no ordinary resources of its own.
    capabilities.resources = capabilities.resources ?? {};
  }

  // Events extension (SEP-3415): defined for 2026-07-28+ only, so it is
  // declared to a modern instance and — unless a config deliberately opts into
  // the non-conformant legacy advertisement — to nothing else.
  const eventsRuntime = getEventsRuntime(config);
  if (eventsRuntime && (era === "modern" || eventsRuntime.advertiseOnLegacy)) {
    capabilities.extensions = {
      ...(capabilities.extensions ?? {}),
      [EVENTS_EXTENSION_KEY]: eventsRuntime.capabilitySettings(),
    };
  }

  // MCP Apps app-rendered elicitation (#1854): the server-side half of the
  // negotiation, on the same extension the Apps work already uses.
  if (config.appElicitation) {
    capabilities.extensions = {
      ...(capabilities.extensions ?? {}),
      [UI_EXTENSION_KEY]: { elicitation: {} },
    };
  }

  // Create the in-memory task store if tasks are enabled. SDK v2 has no built-in
  // task runtime, so the store is owned here and its methods answer the wire.
  const taskStore =
    config.tasks !== undefined
      ? config.taskStore || new InMemoryTaskStore()
      : undefined;

  // Create the server with capabilities
  const mcpServer = new McpServer(config.serverInfo, {
    capabilities: capabilities as ServerCapabilities,
  });

  // Emit `notifications/tasks/status` whenever a task changes status, mirroring
  // the deleted SDK task runtime. Best-effort: notifications need a live stream,
  // so a send failure (e.g. no active SSE stream) must not break task execution.
  if (taskStore) {
    taskStore.onTaskStatusChanged = (task: Task) => {
      const notification = TaskStatusNotificationSchema.parse({
        method: "notifications/tasks/status",
        params: { ...task },
      });
      void mcpServer.server.notification(notification).catch(() => {});
    };
  }

  // Create state (this is really session state, which is what we'll call it if we implement sessions at some point)
  const state: ServerState = {
    registeredTools: new Map(), // Keyed by name
    registeredResources: new Map(), // Keyed by URI
    registeredPrompts: new Map(), // Keyed by name
    registeredResourceTemplates: new Map(), // Keyed by uriTemplate
    listChangedConfig: config.listChanged || {},
    resourceSubscriptions: new Set<string>(), // Track subscribed resource URIs
  };

  // Create context object
  const context: TestServerContext = {
    server: mcpServer,
    state,
    ...(config.serverControl && { serverControl: config.serverControl }),
    ...(config.resourceUpdateBroadcast && {
      resourceUpdateBroadcast: config.resourceUpdateBroadcast,
    }),
  };

  // Set up logging handler if logging is enabled. `logging/setLevel` is a spec
  // method, so v2's `setRequestHandler` takes the method string (2-arg form).
  if (config.logging === true) {
    mcpServer.server.setRequestHandler("logging/setLevel", async (request) => {
      // Call optional callback if provided (for testing)
      if (config.onLogLevelSet) {
        config.onLogLevelSet(request.params.level);
      }
      // Return empty result as per MCP spec
      return {};
    });
  }

  // Set up resource subscription handlers if subscriptions are enabled
  if (config.subscriptions === true) {
    mcpServer.server.setRequestHandler(
      "resources/subscribe",
      async (request) => {
        // Track subscription in state (accessible via closure)
        const uri = request.params.uri;
        state.resourceSubscriptions.add(uri);
        config.onResourceSubscribe?.(uri, context);
        return {};
      },
    );

    mcpServer.server.setRequestHandler(
      "resources/unsubscribe",
      async (request) => {
        // Remove subscription from state (accessible via closure)
        const uri = request.params.uri;
        state.resourceSubscriptions.delete(uri);
        return {};
      },
    );
  }

  // Type guard to check if a tool is a task tool
  function isTaskTool(
    tool: ToolDefinition | TaskToolDefinition,
  ): tool is TaskToolDefinition {
    return (
      "handler" in tool &&
      typeof tool.handler === "object" &&
      tool.handler !== null &&
      "createTask" in tool.handler
    );
  }

  // Task tools registered on this server, keyed by name. The `tools/call`
  // override below routes calls to these through their `createTask` handler
  // (returning a task handle), reproducing the deleted SDK task runtime.
  const taskTools = new Map<string, TaskToolDefinition>();

  // Set up tools. The modern tasks extension contributes its task-augmented
  // tools (registered as ordinary tools so they surface in `tools/list`; their
  // `tools/call` is intercepted by `wireModernTaskHandlers` below).
  const effectiveTools: (ToolDefinition | TaskToolDefinition)[] = [
    ...(config.tools ?? []),
    ...(config.tasksExtension ? createModernTaskTools() : []),
    // The Events control tools close over the shared runtime, so they are
    // registered with the extension rather than listed as config presets.
    ...(eventsRuntime ? createEventsControlTools(eventsRuntime) : []),
  ];
  if (effectiveTools.length > 0) {
    for (const tool of effectiveTools) {
      if (isTaskTool(tool)) {
        // Register the task tool as an ordinary tool so it surfaces in
        // `tools/list` with its input schema, `_meta`, and `execution` support.
        // Its callback is a defensive placeholder: the `tools/call` override
        // intercepts task tools before the SDK handler ever runs it.
        const registered = mcpServer.registerTool(
          tool.name,
          {
            description: tool.description,
            ...(tool.inputSchema && { inputSchema: tool.inputSchema }),
            ...(tool._meta != null && { _meta: tool._meta }),
          },
          async () => ({
            content: [
              {
                type: "text" as const,
                text: `Task tool ${tool.name} must be invoked as a task`,
              },
            ],
            isError: true,
          }),
        );
        // `execution` is not a `registerTool` config field; set it directly so
        // `tools/list` advertises task support (matches the old registerToolTask).
        registered.execution = tool.execution ?? { taskSupport: "required" };
        state.registeredTools.set(tool.name, registered);
        taskTools.set(tool.name, tool);
      } else {
        // Register regular tool
        const registered = mcpServer.registerTool(
          tool.name,
          {
            inputSchema: tool.inputSchema ?? {},
            description: tool.description,
            ...(tool.outputSchema != null && {
              outputSchema: tool.outputSchema as z.ZodType,
            }),
            ...(tool._meta != null && { _meta: tool._meta }),
          },
          async (args, ctx) => {
            const result = await tool.handler(
              args as Record<string, unknown>,
              context,
              toHandlerExtra(ctx),
            );
            // MRTR (2026-07-28): a handler may return an `input_required` result
            // to request input before completing. Forward it verbatim — the SDK
            // serves it as the modern input_required result and the client
            // retries. (Coercing it into a CallToolResult below would strip
            // `resultType`/`inputRequests`/`requestState`.)
            if (isInputRequiredResult(result)) {
              return result;
            }
            const rawStructured =
              result &&
              typeof result === "object" &&
              "structuredContent" in result
                ? (result as { structuredContent?: unknown }).structuredContent
                : undefined;
            const structuredContent =
              rawStructured !== undefined && rawStructured !== null
                ? (rawStructured as Record<string, unknown>)
                : undefined;
            // If handler returns content array, use it; otherwise build content from message or stringify
            let content: Array<{ type: "text"; text: string }>;
            if (result && Array.isArray(result.content)) {
              content = result.content as Array<{ type: "text"; text: string }>;
            } else if (result && typeof result.message === "string") {
              content = [{ type: "text" as const, text: result.message }];
            } else {
              content = [
                {
                  type: "text" as const,
                  text: JSON.stringify(result ?? {}),
                },
              ];
            }
            // Carry a handler's `isError` and result `_meta` through, so a
            // fixture can return a tool-level error or report result metadata
            // (e.g. SEP-2792 `contentLanguage`, #2979).
            return {
              content,
              ...(structuredContent !== undefined && { structuredContent }),
              ...(result?.isError === true && { isError: true }),
              ...(result?._meta != null && { _meta: result._meta }),
            };
          },
        );
        state.registeredTools.set(tool.name, registered);
      }
    }
  }

  // Set up resources
  if (config.resources && config.resources.length > 0) {
    for (const resource of config.resources) {
      // Check if there's a custom handler from the callback
      const customHandler = config.onRegisterResource
        ? config.onRegisterResource(resource)
        : undefined;

      const registered = mcpServer.registerResource(
        resource.name,
        resource.uri,
        {
          description: resource.description,
          mimeType: resource.mimeType,
        },
        customHandler ||
          (async () => {
            return {
              contents: [
                {
                  uri: resource.uri,
                  mimeType: resource.mimeType || "text/plain",
                  text: resource.text ?? "",
                  ...(resource._meta != null && { _meta: resource._meta }),
                },
              ],
            };
          }),
      );
      state.registeredResources.set(resource.uri, registered);
    }
  }

  // Set up resource templates
  if (config.resourceTemplates && config.resourceTemplates.length > 0) {
    for (const template of config.resourceTemplates) {
      // ResourceTemplate is a class - create an instance with the URI template string and callbacks
      // Convert list callback: SDK expects ListResourcesResult
      // We support both string[] (convenience) and ListResourcesResult (full control)
      const listCallback = template.list
        ? async () => {
            const result = template.list!();
            const resolved = await result;
            // Check if it's already a ListResourcesResult (has resources array)
            if (
              resolved &&
              typeof resolved === "object" &&
              "resources" in resolved
            ) {
              return resolved as ListResourcesResult;
            }
            // Otherwise, it's string[] - convert to ListResourcesResult
            const uriArray = resolved as string[];
            return {
              resources: uriArray.map((uri) => ({
                uri,
                name: uri, // Use URI as name if not provided
              })),
            };
          }
        : undefined;

      // Convert complete callback: SDK expects {[variable: string]: callback}
      // We support either a map or a single function
      let completeCallbacks:
        | {
            [variable: string]: (
              value: string,
              context?: { arguments?: Record<string, string> },
            ) => Promise<string[]> | string[];
          }
        | undefined = undefined;

      if (template.complete) {
        if (typeof template.complete === "function") {
          // Single function - extract variable names from URI template and use for all
          // Parse URI template to find variables (e.g., {file} from "file://{file}")
          const variableMatches = template.uriTemplate.match(/\{([^}]+)\}/g);
          if (variableMatches) {
            completeCallbacks = {};
            const completeFn = template.complete;
            for (const match of variableMatches) {
              const variableName = match.slice(1, -1); // Remove { and }
              completeCallbacks[variableName] = async (
                value: string,
                context?: { arguments?: Record<string, string> },
              ) => {
                const result = completeFn(
                  variableName,
                  value,
                  context?.arguments,
                );
                return Array.isArray(result) ? result : await result;
              };
            }
          }
        } else {
          // Map of variable names to callbacks
          completeCallbacks = {};
          for (const [variableName, callback] of Object.entries(
            template.complete,
          )) {
            completeCallbacks[variableName] = async (
              value: string,
              context?: { arguments?: Record<string, string> },
            ) => {
              const result = callback(value, context?.arguments);
              return Array.isArray(result) ? result : await result;
            };
          }
        }
      }

      const resourceTemplate = new SdkResourceTemplate(template.uriTemplate, {
        list: listCallback,
        complete: completeCallbacks,
      });

      const registered = mcpServer.registerResource(
        template.name,
        resourceTemplate,
        {
          description: template.description,
        },
        async (uri: URL, variables: Record<string, unknown>, ctx) => {
          const result = await template.handler(
            uri,
            variables,
            context,
            toHandlerExtra(ctx),
          );
          return result;
        },
      );
      state.registeredResourceTemplates.set(template.uriTemplate, registered);
    }
  }

  // Set up prompts
  if (config.prompts && config.prompts.length > 0) {
    for (const prompt of config.prompts) {
      // Build argsSchema with completion support if provided
      let argsSchema = prompt.argsSchema;

      // If completions callbacks are provided, wrap the corresponding schemas
      if (prompt.completions && argsSchema) {
        const enhancedSchema: Record<string, z.ZodType> = { ...argsSchema };
        for (const [argName, completeCallback] of Object.entries(
          prompt.completions,
        )) {
          if (enhancedSchema[argName]) {
            // Wrap with completable only if not already wrapped (avoids "Cannot redefine property" when createMcpServer is called multiple times with shared config)
            if (!isCompletable(enhancedSchema[argName])) {
              enhancedSchema[argName] = completable(
                enhancedSchema[argName],
                async (
                  value: unknown,
                  context?: { arguments?: Record<string, string> },
                ) => {
                  const result = completeCallback(
                    String(value),
                    context?.arguments,
                  );
                  return Array.isArray(result) ? result : await result;
                },
              );
            }
          }
        }
        argsSchema = enhancedSchema;
      }

      const registered = mcpServer.registerPrompt(
        prompt.name,
        {
          description: prompt.description,
          argsSchema: argsSchema,
        },
        async (args) => {
          let text = prompt.promptString;

          // If args are provided, substitute them into the prompt string
          // Replace {argName} with the actual value
          if (args && typeof args === "object") {
            for (const [key, value] of Object.entries(args)) {
              const placeholder = `{${key}}`;
              text = text.replace(
                new RegExp(placeholder.replace(/[{}]/g, "\\$&"), "g"),
                String(value),
              );
            }
          }

          return {
            messages: [
              {
                role: "user",
                content: {
                  type: "text",
                  text,
                },
              },
            ],
          };
        },
      );
      state.registeredPrompts.set(prompt.name, registered);
    }
  }

  // Set up pagination handlers if maxPageSize is configured
  const maxPageSize = config.maxPageSize || {};

  /**
   * The cursor codec every paginated list below shares.
   *
   * Ordinarily a cursor is the next page's start index rendered as a string.
   * Under {@link ServerConfig.emptyStringCursor} the *first* boundary — and
   * only that one — is handed out as `""` instead, which is what exercises a
   * client's ability to tell an empty cursor from an absent one (#2220). Later
   * boundaries stay numeric, so a fixture with more than two pages still walks
   * to the end.
   *
   * `decode` maps `""` back to that boundary only when the mode is on; with it
   * off an empty cursor means page one, exactly as the previous
   * `cursor ? parseInt(cursor, 10) : 0` did.
   */
  const emptyStringCursor = config.emptyStringCursor === true;
  const cursorCodec = (pageSize: number) => ({
    encode: (index: number): string =>
      emptyStringCursor && index === pageSize ? "" : index.toString(),
    decode: (cursor: string | undefined): number => {
      if (cursor === undefined || cursor === "") {
        return emptyStringCursor && cursor === "" ? pageSize : 0;
      }
      const parsed = parseInt(cursor, 10);
      return Number.isNaN(parsed) ? 0 : parsed;
    },
  });

  // Emit each named tool a second time, same `name`, title marked so the two
  // rows are told apart on screen. See ServerConfig.duplicateToolNames (#1957).
  //
  // The second copies go **after** the whole list rather than beside their
  // twin, which is both how a real server produces duplicates (two tool sources
  // concatenated) and what makes the defect observable: React's child
  // reconciliation walks a matching prefix first, so head-adjacent duplicates
  // happen to line up and survive. It is the *separated* pair that collides in
  // the keyed map and orphans a row.
  const duplicateToolNames = new Set(config.duplicateToolNames ?? []);
  const withDuplicates = (tools: Tool[]): Tool[] =>
    duplicateToolNames.size === 0
      ? tools
      : [
          ...tools,
          ...tools
            .filter((tool) => duplicateToolNames.has(tool.name))
            .map((tool) => ({
              ...tool,
              title: `${tool.title ?? tool.name} (duplicate)`,
            })),
        ];

  // Swap in hand-written JSON Schema documents for the named tools (#1005).
  // Applied before duplication so a duplicated row carries the same schema its
  // twin does, which is what a real concatenated tool list looks like.
  const rawToolSchemas = config.rawToolSchemas ?? {};
  const withRawSchemas = (tools: Tool[]): Tool[] =>
    Object.keys(rawToolSchemas).length === 0
      ? tools
      : tools.map((tool) => {
          const override = rawToolSchemas[tool.name];
          if (!override) return tool;
          const patched: Record<string, unknown> = { ...tool };
          if (override.inputSchema !== undefined) {
            patched.inputSchema = override.inputSchema;
          }
          if (override.outputSchema !== undefined) {
            patched.outputSchema = override.outputSchema;
          }
          return patched as Tool;
        });

  // Tools pagination, the duplicate-name override, and the raw-schema override
  // all need the same hand-built list, so the handler is installed when any of
  // them is configured.
  if (
    capabilities.tools &&
    (maxPageSize.tools !== undefined ||
      duplicateToolNames.size > 0 ||
      Object.keys(rawToolSchemas).length > 0)
  ) {
    mcpServer.server.setRequestHandler("tools/list", async (request) => {
      const cursor = request.params?.cursor;
      // No pagination configured: one page holding everything, so the duplicate
      // override can share this handler without inventing a page size.
      const pageSize = maxPageSize.tools ?? Number.MAX_SAFE_INTEGER;
      const codec = cursorCodec(pageSize);

      // Convert registered tools to Tool format, mirroring the SDK's tools/list.
      // The input-schema JSON comes from the SDK's memoised converter; the
      // output-schema JSON is the value the SDK cached at registration.
      const registeredTools: Tool[] = [];
      for (const [name, registered] of state.registeredTools.entries()) {
        if (registered.enabled) {
          const toolDefinition: Record<string, unknown> = {
            name,
            title: registered.title,
            description: registered.description,
            inputSchema:
              mcpServer.toolInputSchemaJson(name) ?? EMPTY_OBJECT_JSON_SCHEMA,
            annotations: registered.annotations,
            execution: registered.execution,
            _meta: registered._meta,
          };

          if (registered.outputSchema && registered.outputSchemaJson) {
            toolDefinition.outputSchema = registered.outputSchemaJson;
          }

          registeredTools.push(toolDefinition as Tool);
        }
      }
      // Duplicate before paginating, so a duplicated pair can straddle a page
      // boundary exactly as a real server's would.
      const allTools = withDuplicates(withRawSchemas(registeredTools));

      const startIndex = codec.decode(cursor);
      const endIndex = startIndex + pageSize;
      const page = allTools.slice(startIndex, endIndex);
      const nextCursor =
        endIndex < allTools.length ? codec.encode(endIndex) : undefined;

      return {
        tools: page,
        nextCursor,
      } as ListToolsResult;
    });
  }

  // Emit each named resource a second time, same `uri`, title marked so the two
  // rows are told apart on screen. Applied to the assembled list, so a URI a
  // resource template listed is duplicated exactly as a statically-registered
  // one is. See ServerConfig.duplicateResourceUris (#2206) — and the note there
  // on why the copies are appended.
  const duplicateResourceUris = new Set(config.duplicateResourceUris ?? []);
  const withDuplicateResources = (resources: Resource[]): Resource[] =>
    duplicateResourceUris.size === 0
      ? resources
      : [
          ...resources,
          ...resources
            .filter((resource) => duplicateResourceUris.has(resource.uri))
            .map((resource) => ({
              ...resource,
              title: `${resource.title ?? resource.name} (duplicate)`,
            })),
        ];

  // Resources pagination, and the duplicate-URI override, both need the same
  // hand-built list, so the handler is installed when either is configured.
  if (
    capabilities.resources &&
    (maxPageSize.resources !== undefined || duplicateResourceUris.size > 0)
  ) {
    mcpServer.server.setRequestHandler(
      "resources/list",
      async (request, ctx) => {
        const cursor = request.params?.cursor;
        // No pagination configured: one page holding everything, so the
        // duplicate override can share this handler without inventing a page
        // size — mirroring the `tools/list` handler above.
        const pageSize = maxPageSize.resources ?? Number.MAX_SAFE_INTEGER;
        const codec = cursorCodec(pageSize);

        // Collect all resources (static + from templates)
        const allResources: Resource[] = [];

        // Add static resources from registered resources
        for (const [uri, registered] of state.registeredResources.entries()) {
          if (registered.enabled) {
            allResources.push({
              uri,
              name: registered.name,
              title: registered.title,
              description: registered.metadata?.description,
              mimeType: registered.metadata?.mimeType,
              icons: registered.metadata?.icons,
            } as Resource);
          }
        }

        // Add resources from templates (if list callback exists)
        for (const template of state.registeredResourceTemplates.values()) {
          if (template.enabled && template.resourceTemplate.listCallback) {
            try {
              const result = await template.resourceTemplate.listCallback(ctx);
              for (const resource of result.resources) {
                allResources.push({
                  ...resource,
                  // Merge template metadata if resource doesn't have it
                  name: resource.name,
                  description:
                    resource.description || template.metadata?.description,
                  mimeType: resource.mimeType || template.metadata?.mimeType,
                  icons: resource.icons || template.metadata?.icons,
                } as Resource);
              }
            } catch {
              // Ignore errors from list callbacks
            }
          }
        }

        const listed = withDuplicateResources(allResources);
        const startIndex = codec.decode(cursor);
        const endIndex = startIndex + pageSize;
        const page = listed.slice(startIndex, endIndex);
        const nextCursor =
          endIndex < listed.length ? codec.encode(endIndex) : undefined;

        return {
          resources: page,
          nextCursor,
        } as ListResourcesResult;
      },
    );
  }

  // Resource templates pagination
  if (capabilities.resources && maxPageSize.resourceTemplates !== undefined) {
    mcpServer.server.setRequestHandler(
      "resources/templates/list",
      async (request) => {
        const cursor = request.params?.cursor;
        const pageSize = maxPageSize.resourceTemplates!;
        const codec = cursorCodec(pageSize);

        // Convert registered resource templates to ResourceTemplate format
        const allTemplates: Array<{
          uriTemplate: string;
          name: string;
          description?: string;
          mimeType?: string;
          icons?: Array<{
            src: string;
            mimeType?: string;
            sizes?: string[];
            theme?: "light" | "dark";
          }>;
          title?: string;
        }> = [];
        for (const [
          uriTemplate,
          registered,
        ] of state.registeredResourceTemplates.entries()) {
          if (registered.enabled) {
            // Find the name from config by matching uriTemplate
            const templateDef = config.resourceTemplates?.find(
              (t) => t.uriTemplate === uriTemplate,
            );
            allTemplates.push({
              uriTemplate: registered.resourceTemplate.uriTemplate.toString(),
              name: templateDef?.name || uriTemplate, // Fallback to uriTemplate if name not found
              title: registered.title,
              description:
                registered.metadata?.description || templateDef?.description,
              mimeType: registered.metadata?.mimeType,
              icons: registered.metadata?.icons,
            });
          }
        }

        const startIndex = codec.decode(cursor);
        const endIndex = startIndex + pageSize;
        const page = allTemplates.slice(startIndex, endIndex);
        const nextCursor =
          endIndex < allTemplates.length ? codec.encode(endIndex) : undefined;

        return {
          resourceTemplates: page as ResourceTemplate[],
          nextCursor,
        } as ListResourceTemplatesResult;
      },
    );
  }

  // Prompts pagination
  if (capabilities.prompts && maxPageSize.prompts !== undefined) {
    mcpServer.server.setRequestHandler("prompts/list", async (request) => {
      const cursor = request.params?.cursor;
      const pageSize = maxPageSize.prompts!;
      const codec = cursorCodec(pageSize);

      // Convert registered prompts to Prompt format. The argument descriptors
      // are derived from the config's raw arg shape (the SDK no longer exposes
      // a public shape-introspection helper).
      const allPrompts: Prompt[] = [];
      for (const [name, prompt] of state.registeredPrompts.entries()) {
        if (prompt.enabled) {
          const promptDef = config.prompts?.find((p) => p.name === name);
          const arguments_ = promptArgumentsFromRawShape(promptDef?.argsSchema);

          allPrompts.push({
            name,
            title: prompt.title,
            description: prompt.description,
            arguments: arguments_,
          } as Prompt);
        }
      }

      const startIndex = codec.decode(cursor);
      const endIndex = startIndex + pageSize;
      const page = allPrompts.slice(startIndex, endIndex);
      const nextCursor =
        endIndex < allPrompts.length ? codec.encode(endIndex) : undefined;

      return {
        prompts: page,
        nextCursor,
      } as ListPromptsResult;
    });
  }

  // --- Legacy tasks wiring (only when the tasks capability is enabled) ---
  if (taskStore) {
    wireTaskHandlers(mcpServer, taskStore, taskTools);
  }

  // Modern tasks extension (SEP-2663): raw tasks/get, tasks/update, tasks/cancel
  // (no tasks/list, no tasks/result) plus the CreateTaskResult tools/call seam.
  if (modernTaskRuntime) {
    wireModernTaskHandlers(mcpServer, modernTaskRuntime);
  }

  // Skills extension (SEP-2640): raw skills/list + skills/get, and the
  // `skill://` half of resources/read. Wired after the SDK's own handlers so
  // the resources/read wrapper can delegate non-skill URIs to them.
  if (config.skills) {
    wireSkillsHandlers(mcpServer, {
      requireClientExtension: config.skillsRequireClientExtension,
    });
  }

  // Extension-gated tools (#1739): start each gated tool disabled, then enable
  // it on `initialized` iff the connected client declared its extension.
  if (config.extensionGatedTools) {
    wireExtensionGatedTools(mcpServer, state, config.extensionGatedTools);
  }

  // Cross-session resource updates (#2964). Wired after the resources are
  // registered, so the hub's replay of earlier updates has copies to apply to.
  if (config.resourceUpdateBroadcast) {
    wireResourceUpdateBroadcast(
      mcpServer,
      state,
      config.resourceUpdateBroadcast,
    );
  }

  return mcpServer;
}

/**
 * Join `broadcast` as this session once the client completes initialization,
 * and leave it when the connection closes. Joining on `initialized` rather
 * than at construction keeps out a server that never becomes a session — a
 * sessionless HTTP POST the transport rejects builds one, registers it
 * nowhere and never closes it, so a hub joined at construction would hold it
 * forever. Nothing can subscribe before `initialized`, and the hub replays
 * the latest updates on join, so no update is lost by waiting. Chains any
 * `oninitialized` / `onclose` already set rather than replacing them.
 */
function wireResourceUpdateBroadcast(
  mcpServer: McpServer,
  state: ServerState,
  broadcast: ResourceUpdateBroadcast,
): void {
  let leave: (() => void) | undefined;
  const previousOnInitialized = mcpServer.server.oninitialized;
  mcpServer.server.oninitialized = () => {
    leave ??= broadcast.join({
      apply: (uri, text) => {
        setResourceText(state.registeredResources, uri, text);
      },
      notify: async (uri) => {
        if (!state.resourceSubscriptions.has(uri)) {
          return false;
        }
        await mcpServer.server.sendResourceUpdated({ uri });
        return true;
      },
    });
    previousOnInitialized?.();
  };
  const previousOnClose = mcpServer.server.onclose;
  mcpServer.server.onclose = () => {
    leave?.();
    leave = undefined;
    previousOnClose?.();
  };
}

/**
 * Gate the named tools on a client-declared extension. Each gated tool is
 * disabled up front (so it is absent from `tools/list` by default), and the
 * server's `oninitialized` hook enables it only when the connected client
 * advertised the mapped extension id in `capabilities.extensions`. Because
 * `initialized` arrives before the client's first `tools/list`, the enable
 * lands in time for the list to reflect it. Chains any existing
 * `oninitialized` so this composes with other wiring.
 */
function wireExtensionGatedTools(
  mcpServer: McpServer,
  state: ServerState,
  gates: Record<string, string>,
): void {
  const entries = Object.entries(gates);
  for (const [, toolName] of entries) {
    state.registeredTools.get(toolName)?.disable();
  }
  const previous = mcpServer.server.oninitialized;
  mcpServer.server.oninitialized = () => {
    previous?.();
    const declared = mcpServer.server.getClientCapabilities()?.extensions ?? {};
    for (const [extensionId, toolName] of entries) {
      if (declared[extensionId] !== undefined) {
        state.registeredTools.get(toolName)?.enable();
      }
    }
  };
}

/** Structural view of the low-level `Server`'s request-handler registry. */
interface RawHandlerHost {
  _requestHandlers: Map<
    string,
    (request: unknown, ctx: unknown) => Promise<unknown>
  >;
}

/** Inbound `tools/call` request shape we read for task routing. */
interface ToolsCallRequest {
  params: {
    name: string;
    arguments?: Record<string, unknown>;
    _meta?: Record<string, unknown>;
  };
}

/**
 * Wire up the 2025-11-25 task methods by hand:
 *  - override `tools/call` so a task tool returns a `{ task }` handle
 *    (`CreateTaskResult`) and runs its `createTask`, while ordinary tools fall
 *    through to the SDK's own handler;
 *  - register low-level `tasks/get` / `tasks/result` / `tasks/cancel` /
 *    `tasks/list` handlers backed by the in-memory store.
 *
 * The `tools/call` override is installed directly into the handler registry
 * (not via `setRequestHandler`) so the `{ task }` result skips the `Server`'s
 * `tools/call` result-schema validation — a task handle is not a `CallToolResult`
 * but is a valid legacy `tools/call` response.
 */
function wireTaskHandlers(
  mcpServer: McpServer,
  taskStore: InMemoryTaskStore,
  taskTools: Map<string, TaskToolDefinition>,
): void {
  const lowLevel = mcpServer.server;
  // SDK gap (server side): `Server` exposes no public API to override an already
  // registered handler or to send a `tools/call` response that bypasses its
  // result-schema validation, so we reach the private `_requestHandlers` map via
  // a narrowed cast (`RawHandlerHost`). Mirrors the client-side bypass in
  // `core/mcp/inspectorClient.ts`; both go away when the SDK models task-augmented
  // results natively.
  const registry = (lowLevel as unknown as RawHandlerHost)._requestHandlers;
  const sdkToolsCall = registry.get("tools/call");
  // Map each created task back to the tool that owns it, so tasks/get and
  // tasks/result route through that tool's handler.
  const taskOwners = new Map<string, TaskToolDefinition>();

  registry.set("tools/call", async (request, ctx) => {
    const req = request as ToolsCallRequest;
    const taskTool = taskTools.get(req.params.name);
    if (taskTool) {
      const mcpReq = (ctx as McpReqContext).mcpReq;
      // Task execution is fire-and-forget: it runs AFTER this `tools/call`
      // request has already responded with the task handle. Its server→client
      // requests (elicitation/sampling) and notifications (progress) must
      // therefore go on the server's STANDALONE stream, not the per-request
      // stream (`mcpReq.send`/`mcpReq.notify` tag `relatedRequestId` to this
      // now-closed request, so the client never sees them). Route through the
      // server's own `request`/`notification` instead.
      const extra: CreateTaskRequestHandlerExtra = {
        taskStore,
        _meta: req.params._meta ?? mcpReq?._meta,
        requestId: mcpReq?.id,
        sendRequest: ((request, resultSchema) =>
          mcpServer.server.request(
            request,
            resultSchema,
          )) as CreateTaskRequestHandlerExtra["sendRequest"],
        sendNotification: (notification) =>
          mcpServer.server.notification(notification),
      };
      const { task } = await taskTool.handler.createTask(
        req.params.arguments ?? {},
        extra,
      );
      taskOwners.set(task.taskId, taskTool);
      // Return a result that is BOTH a valid legacy `CreateTaskResult` (carries
      // `task`) AND a valid wire `CallToolResult` (carries `content`). The
      // Inspector's task-augmented `tools/call` is validated on the client
      // against the tools/call wire schema, whose SEP-2106 guard rejects a body
      // that carries `task` but no `content`; including a placeholder `content`
      // satisfies that guard while the `task` handle drives the task flow (the
      // real payload is later fetched via `tasks/result`).
      return {
        content: [{ type: "text", text: `Task ${task.taskId} created` }],
        task,
      };
    }
    if (!sdkToolsCall) {
      throw new Error("tools/call handler is not initialized");
    }
    return sdkToolsCall(request, ctx);
  });

  mcpServer.server.setRequestHandler(
    "tasks/get",
    { params: GetTaskRequestSchema.shape.params },
    async (params): Promise<GetTaskResult> => {
      const taskId = params.taskId;
      const owner = taskOwners.get(taskId);
      if (owner) {
        return owner.handler.getTask({}, { taskId, taskStore });
      }
      const task = await taskStore.getTask(taskId);
      if (!task) {
        throw new Error(`Unknown taskId: ${taskId}`);
      }
      return task as GetTaskResult;
    },
  );

  mcpServer.server.setRequestHandler(
    "tasks/result",
    { params: GetTaskPayloadRequestSchema.shape.params },
    async (params): Promise<CallToolResult> => {
      const taskId = params.taskId;
      const owner = taskOwners.get(taskId);
      if (owner) {
        return owner.handler.getTaskResult({}, { taskId, taskStore });
      }
      return taskStore.getTaskResult(taskId);
    },
  );

  mcpServer.server.setRequestHandler(
    "tasks/cancel",
    { params: CancelTaskRequestSchema.shape.params },
    async (params): Promise<Task> => {
      const taskId = params.taskId;
      const task = await taskStore.updateTaskStatus(taskId, "cancelled");
      if (!task) {
        throw new Error(`Unknown taskId: ${taskId}`);
      }
      return task;
    },
  );

  mcpServer.server.setRequestHandler(
    "tasks/list",
    { params: ListTasksRequestSchema.shape.params },
    async (): Promise<ListTasksResult> => {
      const tasks = await taskStore.listTasks();
      return { tasks };
    },
  );
}
