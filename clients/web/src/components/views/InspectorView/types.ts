// Domain prop bundles for `InspectorView` (#2130).
//
// The view used to take ~130 flat props, which made App.tsx's JSX a prop wall
// rather than a component tree. Each bundle below groups one domain's data,
// UI state, and actions into a single object, so the call site reads as the
// tree it is and a hook can hand over exactly one bundle.
//
// Two conventions keep the change reviewable and keep it from rippling
// downward:
//
//   - **Field names are unchanged.** Every field carries the exact name it had
//     as a flat prop, so the bundles are a regrouping, not a rename.
//   - **The bundles stop here.** `InspectorView` destructures them back into
//     the same locals and passes them down to the screens as before, so
//     nothing below the view knows they exist.
import type { Ref } from "react";
import type { RunLoadTest } from "../../../lib/loadTest";
import type {
  InitializeResult,
  LoggingLevel,
  Prompt,
  ProtocolEra,
  ReadResourceResult,
  Resource,
  ResourceTemplateType as ResourceTemplate,
  Task,
  Tool,
} from "@modelcontextprotocol/client";
import type { MalformedListItem } from "@inspector/core/mcp";
import type {
  ConnectionStatus,
  ExcludedTool,
  FetchRequestEntry,
  InspectorResourceSubscription,
  MessageEntry,
  ResourceSubscriptionStreamState,
  ServerEntry,
  StderrLogEntry,
} from "@inspector/core/mcp/types.js";
import type { ReplayParamsOverride } from "../../../lib/protocolReplay";
import type { DeepLink, DeepLinkParseStatus } from "../../../utils/deepLink";
import type { ProtocolEraMismatch } from "../../../utils/protocolEraMismatch";
import type { ToolRunHistory } from "../../../utils/toolRunHistory";
import type { ListPaginationControlsProps } from "../../elements/ListPaginationControls/ListPaginationControls";
import type {
  AppRendererHandle,
  BridgeFactory,
} from "../../elements/AppRenderer/AppRenderer";
import type { LogEntryData } from "../../elements/LogEntry/LogEntry";
import type { TaskProgress } from "../../groups/TaskCard/TaskCard";
import type {
  ToolCallState,
  ToolsUiState,
} from "../../screens/ToolsScreen/ToolsScreen";
import type { AppsUiState } from "../../screens/AppsScreen/AppsScreen";
import type {
  GetPromptState,
  PromptsUiState,
} from "../../screens/PromptsScreen/PromptsScreen";
import type {
  ReadResourceState,
  ResourcesUiState,
} from "../../screens/ResourcesScreen/ResourcesScreen";
import type { LogsUiState } from "../../screens/LoggingScreen/LoggingScreen";
import type { SkillsUiState } from "../../screens/SkillsScreen/SkillsScreen";
import type { SkillEntry } from "@inspector/core/extension/skills/schemas.js";
import type { SkillFileContents } from "@inspector/core/extension/skills/conformance.js";
import type { DirectoryReadResult } from "@inspector/core/extension/skills/schemas.js";
import type { TasksUiState } from "../../screens/TasksScreen/TasksScreen";
import type { EventsUiState } from "../../screens/EventsScreen/EventsScreen";
import type { EventType } from "@inspector/core/extension/events/schemas.js";
import type { ExcludedEventType } from "@inspector/core/extension/events/headers.js";
import type {
  EventLogEntry,
  EventSubscribeOptions,
  EventSubscription,
} from "@inspector/core/mcp/state/eventSubscriptionsState.js";
import type { ProtocolUiState } from "../../screens/ProtocolScreen/ProtocolScreen";
import type { NetworkUiState } from "../../screens/NetworkScreen/NetworkScreen";
import type { ConsoleUiState } from "../../screens/ConsoleScreen/ConsoleScreen";
import type { CardWebhookIdentity } from "@inspector/core/extension/events/serverIdentity.js";

/**
 * App chrome and the few things that belong to no single screen: the active
 * tab, the theme/client-settings entry points, the footer version, the
 * deep-link parameters, and the malformed-list-item log that three separate
 * screens each filter for their own entries.
 */
export interface ShellProps {
  /**
   * Validated deep-link parameters from the page URL. When present and
   * `openApp` is set, the parent switches to the Apps tab and pre-selects that
   * app (with `appArgs` as the form values) once the connection is up and the
   * app list contains it. The connect itself is driven by the parent.
   */
  deepLink?: DeepLink;
  /**
   * Outcome of parsing the initial-URL deep link, surfaced as `data-deeplink`
   * on the `connection-status` testid. Distinguishes "no deep link" from
   * "rejected" (token mismatch / bad serverUrl) — both leave `data-status`
   * idle, so an automated driver otherwise cannot tell them apart.
   */
  deepLinkStatus?: DeepLinkParseStatus;
  /**
   * The Inspector build version (root `package.json`), shown at the left of the
   * footer row (#1682). Absent on a legacy backend that omits it — the version
   * label then renders nothing.
   */
  version?: string;
  /**
   * Entries dropped from a list result as malformed, across every list method.
   * Each list panel filters for its own and warns about them (#1909). It spans
   * three screens, so it has no single domain owner.
   */
  malformedListItems?: MalformedListItem[];
  /** Active inspector tab (lifted to App for OAuth resume). */
  activeTab: string;
  onActiveTabChange: (tab: string) => void;
  /**
   * Theme toggle (lives in the parent so the color scheme can also flow into
   * other top-level UI later).
   */
  onToggleTheme: () => void;
  /** Open install-level client settings (client.json / EMA IdP). */
  onOpenClientSettings: () => void;
  /** Open the backend's active session list (#2831). */
  onOpenActiveSessions: () => void;
}

/**
 * Live connection state and the capability facts more than one screen reads.
 * Driven by the parent via `useInspectorClient`.
 */
export interface ConnectionProps {
  activeServer?: string;
  /**
   * Id of the server whose last connection attempt failed (#1621). Its card in
   * the Servers screen draws a red border until another server is connected or
   * a new connection is attempted. Independent of `activeServer`, which the
   * parent clears on the failure's `disconnect` event.
   *
   * It is also the sole signal that opens the monitoring sidebar onto the
   * failure's diagnostics (#2108). That used to be gated on the `"error"`
   * connection status, which an OAuth failure never reaches — the parent drives
   * that leg and tears the client down itself, settling the session at
   * `"disconnected"`. So the parent must set this for *every* connect-attempt
   * failure, auth legs included, and clear it as each new attempt starts.
   */
  erroredServerId?: string;
  /**
   * Id of the server that just connected successfully (#1682). Its card draws
   * the green highlight border and scrolls into view once the monitoring
   * sidebar has opened — the success mirror of `erroredServerId`.
   */
  connectedServerId?: string;
  connectionStatus: ConnectionStatus;
  /**
   * Last connection-level error message (handshake failure, OAuth start
   * failure, deep-link automation failure). Surfaced as `data-error-message`
   * on the header's `connection-status` testid so an automated driver can read
   * *why* a connect failed without scraping a transient toast, and — for the
   * same reason, but for people — on the `erroredServerId` card (#2783).
   */
  connectErrorMessage?: string;
  /**
   * Set when that error was the server refusing the connection's protocol
   * version and another era would reach it (#3274), for the advice on the
   * `erroredServerId` card.
   */
  connectEraMismatch?: ProtocolEraMismatch;
  initializeResult?: InitializeResult;
  latencyMs?: number;
  /** Negotiated protocol era (SEP §7.8), for the Protocol view's era badge. */
  protocolEra?: ProtocolEra;
  /**
   * Argument completion, shared by the Prompts and Resources screens — hence
   * here rather than in either one.
   */
  onCompleteArgument?: (
    ref:
      | { type: "ref/resource"; uri: string }
      | { type: "ref/prompt"; name: string },
    argumentName: string,
    argumentValue: string,
    context: Record<string, string>,
  ) => Promise<string[]>;
  completionsSupported?: boolean;
  // Connection lifecycle (dispatched to `useInspectorClient.connect/disconnect`).
  onToggleConnection: (id: string) => void;
  onDisconnect: () => void;
  /**
   * Clears the active server's stored OAuth state from the header (#3065).
   * Omit when there is nothing to clear (not connected, a stdio transport, or
   * no stored OAuth credentials for the server) and the header shows no icon.
   */
  onClearOAuth?: () => void;
  /**
   * While disconnected, clears the selected server's stored OAuth state from
   * the header (#3099), naming it in the confirmation. Omit when nothing is
   * selected or the selected server has no stored OAuth credentials, and the
   * header shows no icon.
   */
  clearSelectedOAuth?: {
    serverName: string;
    revokes: boolean;
    onClear: () => void;
  };
  /**
   * Whether the connected header's clear also revokes the grant (the active
   * server's `oauth.revokeOnClear`), for its confirmation (#3099).
   */
  clearOAuthRevokes?: boolean;
}

/**
 * The server catalog and every action on it. Static config only — the runtime
 * connection state comes from {@link ConnectionProps} and is merged into each
 * card by the view.
 */
export interface ServerListProps {
  servers: ServerEntry[];
  /**
   * Whether the server list is writable (catalog) or read-only (a `--config`
   * session file / ad-hoc launch). When false, the Servers screen hides all
   * catalog mutation controls. Defaults to true.
   */
  serverListWritable?: boolean;
  /** Ids of freshly-added servers to highlight on the list (first is scrolled to). */
  highlightedServerIds?: string[];
  /** Clears the freshly-added highlight for a server (on click of its card). */
  onClearHighlight?: (id: string) => void;
  onServerAdd: () => void;
  onServerImportConfig: () => void;
  onServerImportJson: () => void;
  /** Opens the Server Card import (#3367). */
  onServerImportCard: () => void;
  /** Download the current server list as a canonical `mcp.json` file. */
  onServerExport: () => void;
  onConnectionInfo: (id: string) => void;
  onServerSettings: (id: string) => void;
  onServerEdit: (id: string) => void;
  onServerClone: (id: string) => void;
  onServerRemove: (id: string) => void;
  /**
   * Ids of the servers with stored OAuth credentials, connected or not
   * (#3099); their cards offer Clear OAuth.
   */
  clearableOAuthServerIds?: readonly string[];
  /** Asks to clear a server's stored OAuth state (the wiring layer confirms). */
  onServerClearOAuth?: (id: string) => void;
  /**
   * The selected server (#3099): the card last clicked, or the server last
   * connected. While disconnected, the header's Clear OAuth acts on it.
   */
  selectedServerId?: string;
  /** Selects a server, from a click anywhere on its card. */
  onServerSelect?: (id: string) => void;
  /** Persist a new server ordering (drag-and-drop / keyboard reorder). */
  onServerReorder: (orderedIds: string[]) => void;
}

/** The Tools screen: its list, lifted UI state, and actions. */
export interface ToolsPanelProps {
  tools: Tool[];
  /**
   * Tools excluded from `tools/list` for invalid `x-mcp-header` annotations
   * (SEP-2243); shown in the Tools sidebar with the reason (#1632).
   */
  excludedTools?: ExcludedTool[];
  /** "List changed since last refresh", from the managed-state layer (#1402). */
  toolsListChanged: boolean;
  /**
   * Last list-load failure, rendered above the sidebar list so a failed load
   * (including the connect-time one) can't read as "this server has none"
   * (#1953).
   */
  toolsLoadError?: Error | null;
  /**
   * Lifted selection / search / filter state. Owned by the parent so it
   * persists across tab navigation within a live session — the screens unmount
   * on tab switch, so screen-local state would be lost (#1417).
   */
  toolsUi: ToolsUiState;
  /** Panel-level "operation in flight" state. */
  toolCallState?: ToolCallState;
  /** Every completed tool call this session, per tool name (#2830). */
  toolRunHistory?: ToolRunHistory;
  /** Pagination controls for the Tools list (#1721). */
  toolsPagination: ListPaginationControlsProps;
  /**
   * Whether to offer the per-call "Run as task" choice: a legacy server that
   * advertises `tasks.requests.tools.call`. Always false on a modern
   * connection, where task creation is server-directed (#2674).
   */
  serverSupportsTaskToolCalls: boolean;
  onToolsUiChange: (next: ToolsUiState) => void;
  onCallTool: (
    name: string,
    args: Record<string, unknown>,
    runAsTask?: boolean,
  ) => void;
  onCancelToolCall?: () => void;
  onClearToolResult?: () => void;
  onRefreshTools: () => void;
  /**
   * Read-on-demand handler for `resource_link` blocks in a tool result.
   * Returns the linked resource's contents so the result panel can inline them.
   */
  onReadResourceContents?: (uri: string) => Promise<ReadResourceResult>;
  /** Run a load test over the current connection (#2911). */
  onRunLoadTest?: RunLoadTest;
}

/** The Prompts screen: its list, lifted UI state, and actions. */
export interface PromptsPanelProps {
  prompts: Prompt[];
  promptsListChanged: boolean;
  promptsLoadError?: Error | null;
  promptsUi: PromptsUiState;
  getPromptState?: GetPromptState;
  /** Pagination controls for the Prompts list (#1721). */
  promptsPagination: ListPaginationControlsProps;
  onPromptsUiChange: (next: PromptsUiState) => void;
  onGetPrompt: (name: string, args: Record<string, string>) => void;
  onCopyPromptMessages?: () => void;
  onRefreshPrompts: () => void;
}

/** The Resources screen: resources, templates, subscriptions, and actions. */
export interface ResourcesPanelProps {
  resources: Resource[];
  resourceTemplates: ResourceTemplate[];
  subscriptions: InspectorResourceSubscription[];
  /**
   * Modern-era `subscriptions/listen` stream state (#1630). Drives the
   * Resources screen's stream badge/dot; `active: false` (or omitted) on the
   * legacy era.
   */
  subscriptionStreamState?: ResourceSubscriptionStreamState;
  /**
   * Whether the connected server advertises the `resources.subscribe`
   * capability. When false, the Resources screen hides the Subscribe/
   * Unsubscribe button and the Subscriptions accordion section.
   */
  subscriptionsSupported?: boolean;
  resourcesListChanged: boolean;
  /**
   * The Resources sidebar lists resources AND templates behind a single
   * Refresh, so App passes whichever of the two loads failed.
   */
  resourcesLoadError?: Error | null;
  resourcesUi: ResourcesUiState;
  readResourceState?: ReadResourceState;
  /** Pagination controls for the Resources list (#1721). */
  resourcesPagination: ListPaginationControlsProps;
  onResourcesUiChange: (next: ResourcesUiState) => void;
  onReadResource: (uri: string) => void;
  onSubscribeResource: (uri: string) => void;
  onUnsubscribeResource: (uri: string) => void;
  onRefreshResources: () => void;
}

/**
 * The Apps screen and its sandbox wiring. The parent's web environment
 * provides the sandbox iframe URL (undefined when the sandbox controller is
 * unavailable), the per-app bridge factory, and the renderer handle the parent
 * uses to push tool input/result into the running app and tear it down.
 */
export interface AppsPanelProps {
  appsUi: AppsUiState;
  sandboxPath?: string;
  bridgeFactory: BridgeFactory;
  appRendererRef: Ref<AppRendererHandle>;
  onAppsUiChange: (next: AppsUiState) => void;
  onSelectApp: (name: string) => void;
  onOpenApp: (name: string, args: Record<string, unknown>) => void;
  onCloseApp: () => void;
  onAppError: (err: Error) => void;
  onRefreshApps: () => void;
}

/** The Skills screen (SEP-2640): the enumerated skills and their verification. */
export interface SkillsPanelProps {
  /**
   * Identity of the connected session. Part of the screen's invalidation key,
   * so async verification state can never cross a connection — see
   * `UseInspectorStoresResult.sessionNonce`.
   */
  skillsSessionKey: string;
  skills: SkillEntry[];
  /** Pages the last `skills/list` walk took. */
  skillsPageCount: number;
  skillsLoadError?: Error | null;
  skillsUi: SkillsUiState;
  onSkillsUiChange: (next: SkillsUiState) => void;
  onRefreshSkills: () => void;
  /** Read one skill file (`resources/read`) so its digest can be checked. */
  onReadSkillFile: (uri: string) => Promise<SkillFileContents>;
  /** Re-fetch the selected entry through `skills/get`. */
  onGetSkill: (uri: string) => Promise<SkillEntry>;
  /**
   * One page of `resources/directory/read`, or **`undefined` when the server
   * did not declare `directoryRead`** — which is what gates the Skills screen's
   * Directory section (SEP-2640 makes the call a MUST NOT otherwise).
   */
  onReadResourceDirectory?: (
    uri: string,
    cursor?: string,
  ) => Promise<DirectoryReadResult>;
}

/**
 * The Events screen (SEP-3415, #3030): the event-type list, the subscription
 * engine's subscriptions and occurrence log, and the actions on them.
 */
export interface EventsPanelProps {
  eventTypes: EventType[];
  /** Event types excluded for invalid `x-mcp-header` annotations. */
  excludedEventTypes?: ExcludedEventType[];
  /** A `notifications/events/list_changed` arrived since the last refresh. */
  eventsListChanged: boolean;
  eventsLoadError?: Error | null;
  eventsPagination: ListPaginationControlsProps;
  eventSubscriptions: EventSubscription[];
  eventLog: EventLogEntry[];
  eventsUi: EventsUiState;
  onEventsUiChange: (next: EventsUiState) => void;
  onRefreshEvents: () => void;
  /**
   * Start a subscription; throws, or returns a promise that rejects, when it
   * is refused (a webhook one first registers its secret with the receiver).
   */
  onSubscribeEvent: (
    eventType: EventType,
    options: EventSubscribeOptions,
  ) => void | Promise<void>;
  onStopEventSubscription: (id: string) => void;
  /** Resume a stopped or resumable subscription; refuses as above. */
  onResumeEventSubscription: (id: string) => void | Promise<void>;
  onRemoveEventSubscription: (id: string) => void;
  onClearEventLog: () => void;
  /** The secret the next webhook subscribe sends; see `EventsScreenProps`. */
  webhookSecret?: string;
  onRegenerateWebhookSecret?: () => void;
  getWebhookSecret?: (id: string) => string | undefined;
  onRefreshWebhook?: (id: string) => void;
  /** The backend's webhook receiver URL (#3064), when it runs one. */
  webhookReceiverUrl?: string;
  /**
   * What the connected server's Server Card says about webhook server
   * identity (#3370): the trusted keys the receiver checks `v1a,` against,
   * or why an entry is not used. Shown only with the Inspector's receiver.
   */
  webhookServerIdentity?: CardWebhookIdentity;
  /** Opens Client Settings at the webhook receiver section (#3137). */
  onSetWebhookReceiverAddress?: () => void;
}

/** The Tasks monitor: the task list, its progress map, and actions. */
export interface TasksPanelProps {
  tasks: Task[];
  progressByTaskId?: Record<string, TaskProgress>;
  tasksUi: TasksUiState;
  onTasksUiChange: (next: TasksUiState) => void;
  onCancelTask: (taskId: string) => void;
  onClearCompletedTasks: () => void;
  onRefreshTasks: () => void;
}

/** The Logs monitor, including both eras' log-level controls. */
export interface LogsPanelProps {
  logs: LogEntryData[];
  logsUi: LogsUiState;
  /**
   * The MCP `logging/setLevel` request has no echo notification, so the parent
   * keeps the optimistic current value.
   */
  currentLogLevel: LoggingLevel;
  /**
   * Modern-era per-request log level currently stamped, or `null` when opted
   * out (#1629). On modern connections the Logs sidebar shows a per-request
   * opt-in control instead of the legacy `logging/setLevel` selector.
   */
  modernLogLevel?: LoggingLevel | null;
  onSetLogLevel: (level: LoggingLevel) => void;
  /** Set (or clear, with `null`) the modern per-request log level. */
  onSetModernLogLevel?: (level: LoggingLevel | null) => void;
  onLogsUiChange: (next: LogsUiState) => void;
  onClearLogs: () => void;
  onExportLogs: () => void;
}

/** The Protocol monitor: the message log, pinning, replay, and exports. */
export interface ProtocolPanelProps {
  protocol: MessageEntry[];
  protocolUi: ProtocolUiState;
  /**
   * Pinned message ids. Optional because pin state isn't persisted yet (#1244
   * is single-PR; persistence is a separate concern).
   */
  pinnedProtocolIds?: Set<string>;
  onProtocolUiChange: (next: ProtocolUiState) => void;
  onClearProtocol: () => void;
  onExportProtocol: () => void;
  onClearProtocolSection: (section: "pinned" | "history") => void;
  onExportProtocolSection: (section: "pinned" | "history") => void;
  onReplayProtocol: (id: string, overrideParams?: ReplayParamsOverride) => void;
  onTogglePinProtocol: (id: string) => void;
}

/** The Network monitor: captured HTTP traffic and its actions. */
export interface NetworkPanelProps {
  network: FetchRequestEntry[];
  networkUi: NetworkUiState;
  onNetworkUiChange: (next: NetworkUiState) => void;
  onClearNetwork: () => void;
  onExportNetwork: () => void;
}

/** The Console monitor: captured stdio stderr. Empty for HTTP servers (#1621). */
export interface ConsolePanelProps {
  stderrLogs: StderrLogEntry[];
  consoleUi: ConsoleUiState;
  onConsoleUiChange: (next: ConsoleUiState) => void;
  onClearConsole: () => void;
  onExportConsole: () => void;
}
