/**
 * Root Ink component of the TUI and its composition root: owns one
 * InspectorClient and its state stores per configured server, the server list,
 * tab and pane focus, the test and details modals, and the OAuth flows the Auth
 * tab triggers. Stores are created with their client rather than per tab, so an
 * update that arrives while another tab is showing is not lost. The tabs and
 * modals under components/ only render state and call back into this file.
 */

import React, {
  useState,
  useMemo,
  useEffect,
  useCallback,
  useRef,
} from "react";
import { Box, useInput, useApp, type Key } from "ink";
import { Text } from "./components/Text.js";
import type {
  MessageEntry,
  FetchRequestEntry,
  InspectorClientOptions,
  InspectorClientEnvironment,
} from "@inspector/core/mcp/index.js";
import type {
  Tool,
  Resource,
  Prompt,
  PromptArgument,
  GetPromptResult,
  Root,
  Task,
  CallToolResult,
} from "@modelcontextprotocol/client";
import { InspectorClient } from "@inspector/core/mcp/index.js";
import { cleanRoots } from "@inspector/core/mcp/serverList.js";
import { eraToVersionNegotiation } from "@inspector/core/mcp/types.js";
import {
  ManagedToolsState,
  ManagedResourcesState,
  ManagedResourceTemplatesState,
  ManagedPromptsState,
  ManagedSkillsState,
  MessageLogState,
  FetchRequestLogState,
  StderrLogState,
  ManagedRequestorTasksState,
  ResourceSubscriptionsState,
  ManagedEventsState,
  EventSubscriptionsState,
} from "@inspector/core/mcp/state/index.js";
import type { EventType } from "@inspector/core/extension/events/schemas.js";
import {
  createGuardedFetch,
  createProxyFetch,
  createTransportNode,
} from "@inspector/core/mcp/node/index.js";
import { useInspectorClient } from "@inspector/core/react/useInspectorClient.js";
import { useServerCardDocument } from "@inspector/core/react/useServerCardDocument.js";
import { ServerCardDocument } from "@inspector/core/extension/server-card/serverCardDocument.js";
import { useManagedTools } from "@inspector/core/react/useManagedTools.js";
import { compareToolsByName } from "@inspector/core/mcp/toolOrder.js";
import { useManagedResources } from "@inspector/core/react/useManagedResources.js";
import { useManagedResourceTemplates } from "@inspector/core/react/useManagedResourceTemplates.js";
import { useManagedPrompts } from "@inspector/core/react/useManagedPrompts.js";
import { useManagedSkills } from "@inspector/core/react/useManagedSkills.js";
import { useMessageLog } from "@inspector/core/react/useMessageLog.js";
import { useFetchRequestLog } from "@inspector/core/react/useFetchRequestLog.js";
import { useStderrLog } from "@inspector/core/react/useStderrLog.js";
import { useManagedRequestorTasks } from "@inspector/core/react/useManagedRequestorTasks.js";
import { useResourceSubscriptions } from "@inspector/core/react/useResourceSubscriptions.js";
import { useStoreSnapshot } from "@inspector/core/react/useStoreSnapshot.js";
import { useValueChange } from "@inspector/core/react/useValueChange.js";
import { usePendingClientRequests } from "@inspector/core/react/usePendingClientRequests.js";
import {
  useEventLog,
  useEventSubscriptions,
} from "@inspector/core/react/useEventSubscriptions.js";
import { useListError } from "@inspector/core/react/useListError.js";
import {
  CallbackNavigation,
  MutableRedirectUrlProvider,
  isUnauthorizedError,
  AuthRecoveryRequiredError,
} from "@inspector/core/auth/index.js";
import type { AuthChallenge } from "@inspector/core/auth/challenge.js";
import type { TypedEvent } from "@inspector/core/mcp/inspectorClientEventTarget.js";
import { isEmaClientNotConfiguredError } from "@inspector/core/auth/ema/clientConfigError.js";
import type { ClientConfig } from "@inspector/core/client/types.js";
import {
  buildRunnerClientAuthOptions,
  isOAuthCapableServerConfig,
} from "@inspector/core/client/runner.js";
import { formatRunnerOAuthRedirectUrl } from "@inspector/core/auth/node/runner-oauth-callback.js";
import { readInspectorVersion } from "@inspector/core/node/version.js";
import {
  createOAuthCallbackServer,
  type OAuthCallbackServer,
  NodeOAuthStorage,
  runRunnerInteractiveOAuth,
} from "@inspector/core/auth/node/index.js";
import { oauthMessageToneFor } from "./oauthMessageTone.js";
import { getTuiLogger } from "./logger.js";
import { openUrl } from "./utils/openUrl.js";
import { tuiServerSettings } from "./utils/tuiServerSettings.js";
import { useTerminalDimensions } from "./hooks/useTerminalDimensions.js";
import {
  isStepUpConfirmation,
  stepUpInsufficientScopeMessage,
} from "./utils/tuiOAuth.js";
import { emaStepUpFailureMessage } from "@inspector/core/auth/oauthUx.js";
import { Tabs } from "./components/Tabs.js";
import { type TabType, tabs as tabList } from "./components/tabsConfig.js";
import { InfoTab } from "./components/InfoTab.js";
import { AuthTab } from "./components/AuthTab.js";
import { ResourcesTab } from "./components/ResourcesTab.js";
import { PromptsTab } from "./components/PromptsTab.js";
import { tabBarRows, visibleTabs } from "./components/tabsConfig.js";
import { SkillsTab } from "./components/SkillsTab.js";
import { ToolsTab } from "./components/ToolsTab.js";
import { NotificationsTab } from "./components/NotificationsTab.js";
import { HistoryTab } from "./components/HistoryTab.js";
import { RequestsTab } from "./components/RequestsTab.js";
import { ToolTestModal } from "./components/ToolTestModal.js";
import { ResourceTestModal } from "./components/ResourceTestModal.js";
import { PromptTestModal } from "./components/PromptTestModal.js";
import { DetailsModal } from "./components/DetailsModal.js";
import { toCopyText } from "./utils/clipboard.js";
import { HelpOverlay } from "./components/HelpOverlay.js";
import { keybindingSections } from "./utils/keybindings.js";
import { TasksTab } from "./components/TasksTab.js";
import { SubscriptionsTab } from "./components/SubscriptionsTab.js";
import { RootsModal } from "./components/RootsModal.js";
import { EventsTab } from "./components/EventsTab.js";
import { EventSubscribeModal } from "./components/EventSubscribeModal.js";
import { PendingRequestModal } from "./components/PendingRequestModal.js";
import { BodyLines } from "./components/BodyLines.js";
import type { TuiServer } from "./tui-servers.js";
import { errorMessage, redactErrorText } from "./utils/errorText.js";
import { redactedFetchRequests } from "./utils/redactedFetchRequests.js";

// Header branding. The version is the single source of truth — the root
// package.json — read via the shared core reader; the name/description are the
// TUI's own display strings (they live in code, not the npm manifest, which no
// longer carries them per-client).
const APP_NAME = "MCP Inspector TUI";
const APP_DESCRIPTION =
  "Terminal User Interface for the Model Context Protocol Inspector";
const APP_VERSION = readInspectorVersion(import.meta.url);

/** Client identity name the TUI reports to servers. */
const TUI_CLIENT_NAME = "inspector-tui";

/**
 * The TUI has no settings form and no per-run timeout flag, so a connect-time
 * timeout points at the one knob it does read: the server entry's
 * `connectionTimeout`. That entry may live in a `--catalog` or a `--config`
 * file at any path, or not exist yet for an ad-hoc target, so the wording
 * names neither a filename nor a single flag (#2615).
 */
export const TUI_CONNECTION_TIMEOUT_REMEDY =
  "To accommodate a slower server, set connectionTimeout on the server's entry in a catalog (--catalog) or config (--config) file.";

/**
 * Roots snapshot for `useStoreSnapshot`: module scope so both the reader and
 * the fallback are referentially stable across renders (#2432).
 */
const NO_ROOTS: Root[] = [];
const readRoots = (client: InspectorClient): Root[] => client.getRoots();

/** Event types snapshot (#3032), module scope for the same reason. */
const NO_EVENT_TYPES: EventType[] = [];
const readEventTypes = (state: ManagedEventsState): EventType[] =>
  state.getEventTypes();

/** Stops each of the given event subscriptions (the Events tab's `x` key). */
function stopSubscriptions(
  state: EventSubscriptionsState,
  ids: readonly string[],
): void {
  for (const id of ids) state.stop(id);
}

/** The details-modal title for a History entry: its method, where it has one. */
function messageDetailsLabel(message: MessageEntry): string {
  return message.direction === "request" && "method" in message.message
    ? message.message.method
    : message.direction === "response"
      ? "Response"
      : message.direction === "notification" && "method" in message.message
        ? message.message.method
        : "Message";
}

// Focus management types
type FocusArea =
  | "serverList"
  | "tabs"
  // Used by Resources/Prompts/Tools - list pane
  | "tabContentList"
  // Used by Resources/Prompts/Tools - details pane
  | "tabContentDetails"
  // Used only when activeTab === 'messages'
  | "messagesList"
  | "messagesDetail"
  // Used only when activeTab === 'requests'
  | "requestsList"
  | "requestsDetail"
  // What `focus` reads while the `?` help overlay (#2436) or a pending
  // sampling/elicitation request (#2829) is open. No pane matches it, so every
  // tab's own key handler goes inert underneath. Never stored in `paneFocus`.
  | "overlay";

/**
 * A tab's `focusedPane`: `"details"` while its details pane holds focus, the
 * tab's own list-pane name while its list does, and `null` otherwise.
 */
function focusedPaneFor<ListPane extends string>(
  focus: FocusArea,
  listArea: FocusArea,
  detailsArea: FocusArea,
  listPane: ListPane,
): ListPane | "details" | null {
  return focus === detailsArea
    ? "details"
    : focus === listArea
      ? listPane
      : null;
}

interface AppProps {
  mcpServers: Record<string, TuiServer>;
  clientConfig: ClientConfig;
  clientId?: string;
  clientSecret?: string;
  clientMetadataUrl?: string;
  callbackUrlConfig: {
    hostname: string;
    port: number;
    pathname: string;
  };
}

function App({
  mcpServers,
  clientConfig,
  clientId,
  clientSecret,
  clientMetadataUrl,
  callbackUrlConfig,
}: AppProps) {
  const { exit } = useApp();

  useEffect(() => {
    getTuiLogger().info(
      { serverNames: Object.keys(mcpServers) },
      "TUI started",
    );
  }, [mcpServers]);

  // Seeded with the first server rather than set by a mount effect (#3148),
  // so the first frame already shows a selection. After mount the user's
  // navigation owns it; `mcpServers` is fixed for the process.
  const [selectedServer, setSelectedServer] = useState<string | null>(
    () => Object.keys(mcpServers)[0] ?? null,
  );
  const [activeTab, setActiveTab] = useState<TabType>("info");
  const [paneFocus, setFocus] = useState<FocusArea>("serverList");
  const [helpOpen, setHelpOpen] = useState(false);
  // True while a list tab's `/` filter is capturing keystrokes (#2430). The
  // global accelerators below stand down then, or typing a query would switch
  // tabs, connect, or quit on Esc. Reported by `useListFilter`.
  const [listFilterEditing, setListFilterEditing] = useState(false);
  // True while a kept (non-empty, no longer edited) list filter has the
  // keyboard (#2647). Esc then clears the filter instead of quitting; only the
  // exit key stands down, since a kept filter exists so the rest still work.
  const [listFilterClaimsEscape, setListFilterClaimsEscape] = useState(false);
  const [tabCounts, setTabCounts] = useState<{
    info?: number;
    resources?: number;
    subscriptions?: number;
    prompts?: number;
    skills?: number;
    tools?: number;
    tasks?: number;
    events?: number;
    messages?: number;
    requests?: number;
    logging?: number;
  }>({});
  const [oauthStatus, setOauthStatus] = useState<
    "idle" | "authenticating" | "error"
  >("idle");
  const [oauthMessage, setOauthMessage] = useState<string | null>(null);
  // The tone is derived from the message rather than stored beside it, so it
  // cannot go stale — see `oauthMessageToneFor` for why that matters here.
  // Both stay plain `useState` setters on purpose: wrapping `setOauthMessage`
  // in a `useCallback` would make it a value `react-hooks/exhaustive-deps`
  // demands in seven dependency arrays, for an identity that never changes.
  const [oauthWarningText, setOauthWarningText] = useState<string | null>(null);
  const oauthMessageTone = oauthMessageToneFor(oauthMessage, oauthWarningText);
  const [oauthRevision, setOauthRevision] = useState(0);
  const [pendingStepUp, setPendingStepUp] = useState<{
    serverName: string;
    challenge: AuthChallenge;
    authorizationUrl: URL;
    enterpriseManaged?: boolean;
  } | null>(null);
  const pendingStepUpRef = useRef(pendingStepUp);
  useEffect(() => {
    pendingStepUpRef.current = pendingStepUp;
  }, [pendingStepUp]);
  const [connectError, setConnectError] = useState<string | null>(null);
  // Monotonic token for in-flight disconnects — see handleDisconnect.
  const disconnectAttemptRef = useRef(0);
  /** Retires a superseded "clear OAuth state" the way disconnects are (#2144). */
  const clearOAuthAttemptRef = useRef(0);
  // A failed disconnect is deliberately NOT folded into `connectError`. That
  // one is only rendered by InfoTab when the status is "error", which a
  // rejected disconnect leaves untouched (the status stays "connected"), so
  // the message would never be seen — and it feeds
  // `connectError ?? inspectorLastError`, where a stale value would go on
  // masking a later, real connection error. This renders in the header
  // regardless of status and is cleared on the next connect/disconnect
  // attempt and on a server switch.
  const [disconnectError, setDisconnectError] = useState<string | null>(null);
  const oauthInProgressRef = useRef(false);
  const callbackServerRef = useRef<OAuthCallbackServer | null>(null);
  const selectedServerRef = useRef<string | null>(null);
  const mcpServersRef = useRef(mcpServers);
  const inspectorClientsRef = useRef<Record<string, InspectorClient>>({});

  // Tool test modal state
  const [toolTestModal, setToolTestModal] = useState<{
    tool: Tool;
    inspectorClient: InspectorClient | null;
  } | null>(null);

  // Resource test modal state
  const [resourceTestModal, setResourceTestModal] = useState<{
    template: {
      name: string;
      uriTemplate: string;
      description?: string;
    };
    inspectorClient: InspectorClient | null;
  } | null>(null);

  // Prompt test modal state
  const [promptTestModal, setPromptTestModal] = useState<{
    prompt: Prompt;
    inspectorClient: InspectorClient | null;
  } | null>(null);

  // Details modal state
  const [detailsModal, setDetailsModal] = useState<{
    title: string;
    content: React.ReactNode;
    /** Raw value behind `content`, for the modal's copy keys (#2421). */
    copyText: string;
  } | null>(null);

  // Events subscribe dialog (#3032), opened from the Events tab.
  const [eventSubscribeModal, setEventSubscribeModal] =
    useState<EventType | null>(null);

  // Roots editor (#2432), opened from the Info tab.
  const [rootsModalOpen, setRootsModalOpen] = useState(false);

  // InspectorClient instances for each server
  const [inspectorClients, setInspectorClients] = useState<
    Record<string, InspectorClient>
  >({});
  // ManagedToolsState per server (tools list from manager, not client)
  const [managedToolsStates, setManagedToolsStates] = useState<
    Record<string, ManagedToolsState>
  >({});
  const [managedResourcesStates, setManagedResourcesStates] = useState<
    Record<string, ManagedResourcesState>
  >({});
  const [managedResourceTemplatesStates, setManagedResourceTemplatesStates] =
    useState<Record<string, ManagedResourceTemplatesState>>({});
  const [managedPromptsStates, setManagedPromptsStates] = useState<
    Record<string, ManagedPromptsState>
  >({});
  const [managedSkillsStates, setManagedSkillsStates] = useState<
    Record<string, ManagedSkillsState>
  >({});
  const [messageLogStates, setMessageLogStates] = useState<
    Record<string, MessageLogState>
  >({});
  const [fetchRequestLogStates, setFetchRequestLogStates] = useState<
    Record<string, FetchRequestLogState>
  >({});
  const [stderrLogStates, setStderrLogStates] = useState<
    Record<string, StderrLogState>
  >({});
  // Created with the client, like the stores above, so a task status update or
  // a resources/updated that lands while another tab is showing is not lost.
  const [requestorTasksStates, setRequestorTasksStates] = useState<
    Record<string, ManagedRequestorTasksState>
  >({});
  const [resourceSubscriptionsStates, setResourceSubscriptionsStates] =
    useState<Record<string, ResourceSubscriptionsState>>({});
  // Events (#3032): the event-type list and the subscription engine, per
  // server and created with the client like the stores above, so a push
  // occurrence that lands while another tab is showing is still logged.
  const [managedEventsStates, setManagedEventsStates] = useState<
    Record<string, ManagedEventsState>
  >({});
  const [eventSubscriptionsStates, setEventSubscriptionsStates] = useState<
    Record<string, EventSubscriptionsState>
  >({});
  const dimensions = useTerminalDimensions(80, 24);

  const serverNames = Object.keys(mcpServers);
  const selectedServerEntry = selectedServer
    ? mcpServers[selectedServer]
    : null;
  const selectedServerConfig = selectedServerEntry?.config ?? null;

  // Mutable redirect URL providers, keyed by server name (populated before authenticate)
  const redirectUrlProvidersRef = useRef<
    Record<string, MutableRedirectUrlProvider>
  >({});

  // Create InspectorClient and state managers for each server on mount.
  // An effect is right here (#3148): constructing clients and stores is
  // instantiating external subsystems, not deriving state from props, and the
  // `setState` calls only publish what was built.
  useEffect(() => {
    // The browser could not be launched for `serverName`'s authorization page
    // (#2533). Show the manual-open note on the Auth tab, raised as a warning
    // so it is coloured as one (see oauthMessageToneFor) — unless the user has
    // since selected another server, where that URL would be the wrong one.
    const showBrowserOpenFailure = (
      serverName: string,
      message: string,
    ): void => {
      if (selectedServerRef.current !== serverName) return;
      setOauthWarningText(message);
      setOauthMessage(message);
      setActiveTab("auth");
    };
    const newClients: Record<string, InspectorClient> = {};
    const newManagers: Record<string, ManagedToolsState> = {};
    const newManagedResourcesStates: Record<string, ManagedResourcesState> = {};
    const newManagedResourceTemplatesStates: Record<
      string,
      ManagedResourceTemplatesState
    > = {};
    const newManagedPromptsStates: Record<string, ManagedPromptsState> = {};
    const newManagedSkillsStates: Record<string, ManagedSkillsState> = {};
    const newMessageLogStates: Record<string, MessageLogState> = {};
    const newFetchRequestLogStates: Record<string, FetchRequestLogState> = {};
    const newStderrLogStates: Record<string, StderrLogState> = {};
    const newRequestorTasksStates: Record<string, ManagedRequestorTasksState> =
      {};
    const newResourceSubscriptionsStates: Record<
      string,
      ResourceSubscriptionsState
    > = {};
    const newManagedEventsStates: Record<string, ManagedEventsState> = {};
    const newEventSubscriptionsStates: Record<string, EventSubscriptionsState> =
      {};
    for (const serverName of serverNames) {
      if (!(serverName in inspectorClients)) {
        const { config: serverConfig, settings: savedSettings } =
          mcpServers[serverName]!;
        const environment: InspectorClientEnvironment = {
          transport: createTransportNode,
          logger: getTuiLogger(),
          // Bottom of the fetch stack, so InspectorClient's wrappers compose
          // over it and OAuth requests are proxied too (#2067). Undefined when
          // no proxy env var is set.
          fetch: createProxyFetch(),
          // OAuth on the destination-guarded base (#2749), which refuses
          // link-local and cloud-metadata targets; proxy-aware itself.
          oauthFetch: createGuardedFetch(),
        };
        // Per-server default `_meta` is already a JSON object (#1910) — no
        // pair-array flattening left to do; `{}` means "no defaults".
        const defaultMetadata = savedSettings?.metadata;
        const clientAuthOptions = buildRunnerClientAuthOptions(
          clientConfig,
          savedSettings,
          { clientId, clientSecret, clientMetadataUrl },
        );
        const opts: InspectorClientOptions = {
          environment,
          clientIdentity: { name: TUI_CLIENT_NAME, version: APP_VERSION },
          pipeStderr: true,
          connectionTimeoutRemedy: TUI_CONNECTION_TIMEOUT_REMEDY,
          ...(savedSettings &&
            savedSettings.requestTimeout > 0 && {
              timeout: savedSettings.requestTimeout,
            }),
          ...(defaultMetadata &&
            Object.keys(defaultMetadata).length > 0 && {
              defaultMetadata,
            }),
          // Page-at-a-time mode is a web-only setting; the TUI has no paged
          // list states, so it loads every list in full (#3041).
          ...(savedSettings && {
            serverSettings: tuiServerSettings(savedSettings),
          }),
          // Advertise the roots configured for this server in mcp.json, as web
          // and the CLI do (#1797). This is the starting list: the roots
          // editor (#2432, `e` on the Info tab) changes it for this session
          // through `InspectorClient.setRoots`, but never writes mcp.json, so
          // these configured roots return on the next launch.
          roots: cleanRoots(savedSettings?.roots ?? []),
          // Sampling and both elicitation modes, answered in
          // PendingRequestModal (#2829). Stated rather than left to core's
          // defaults, which advertise form-mode elicitation only.
          sample: true,
          elicit: { form: true, url: true },
          // Per-server protocol era (SEP §7.8) from mcp.json → SDK
          // versionNegotiation; absent era defaults to legacy (#1626).
          ...(savedSettings?.protocolEra && {
            versionNegotiation: eraToVersionNegotiation(
              savedSettings.protocolEra,
            ),
          }),
          ...clientAuthOptions,
        };
        if (isOAuthCapableServerConfig(serverConfig)) {
          const redirectUrlProvider =
            redirectUrlProvidersRef.current[serverName] ??
            (redirectUrlProvidersRef.current[serverName] =
              new MutableRedirectUrlProvider());
          redirectUrlProvider.redirectUrl =
            formatRunnerOAuthRedirectUrl(callbackUrlConfig);
          environment.oauth = {
            storage: new NodeOAuthStorage(),
            // openUrl never rejects; a browser that could not be launched
            // (#2533) surfaces as the manual-open note instead.
            navigation: new CallbackNavigation((url) =>
              openUrl(url, (message) =>
                showBrowserOpenFailure(serverName, message),
              ),
            ),
            redirectUrlProvider,
          };
        }
        const client = new InspectorClient(serverConfig, opts);
        newClients[serverName] = client;
        newManagers[serverName] = new ManagedToolsState(client);
        const resourcesState = new ManagedResourcesState(client);
        newManagedResourcesStates[serverName] = resourcesState;
        newManagedResourceTemplatesStates[serverName] =
          new ManagedResourceTemplatesState(client);
        newManagedPromptsStates[serverName] = new ManagedPromptsState(client);
        newManagedSkillsStates[serverName] = new ManagedSkillsState(client);
        newMessageLogStates[serverName] = new MessageLogState(client);
        newFetchRequestLogStates[serverName] = new FetchRequestLogState(client);
        newStderrLogStates[serverName] = new StderrLogState(client);
        newRequestorTasksStates[serverName] = new ManagedRequestorTasksState(
          client,
        );
        // Given the resources store so a subscription carries the listed
        // Resource's name rather than a bare URI.
        newResourceSubscriptionsStates[serverName] =
          new ResourceSubscriptionsState(client, resourcesState);
        // Given the managed list's refresh, so the list the tab shows is the
        // one a termination's resubscribe offer was based on.
        const eventsState = new ManagedEventsState(client);
        newManagedEventsStates[serverName] = eventsState;
        newEventSubscriptionsStates[serverName] = new EventSubscriptionsState(
          client,
          { relist: () => eventsState.refresh() },
        );
      }
    }
    if (Object.keys(newClients).length > 0) {
      // eslint-disable-next-line react-hooks/set-state-in-effect -- publishes subsystems this effect built; see the note above the effect (#3148)
      setInspectorClients((prev) => ({ ...prev, ...newClients }));
      setManagedToolsStates((prev) => ({ ...prev, ...newManagers }));
      setManagedResourcesStates((prev) => ({
        ...prev,
        ...newManagedResourcesStates,
      }));
      setManagedResourceTemplatesStates((prev) => ({
        ...prev,
        ...newManagedResourceTemplatesStates,
      }));
      setManagedPromptsStates((prev) => ({
        ...prev,
        ...newManagedPromptsStates,
      }));
      setManagedSkillsStates((prev) => ({
        ...prev,
        ...newManagedSkillsStates,
      }));
      setMessageLogStates((prev) => ({ ...prev, ...newMessageLogStates }));
      setFetchRequestLogStates((prev) => ({
        ...prev,
        ...newFetchRequestLogStates,
      }));
      setStderrLogStates((prev) => ({ ...prev, ...newStderrLogStates }));
      setRequestorTasksStates((prev) => ({
        ...prev,
        ...newRequestorTasksStates,
      }));
      setResourceSubscriptionsStates((prev) => ({
        ...prev,
        ...newResourceSubscriptionsStates,
      }));
      setManagedEventsStates((prev) => ({
        ...prev,
        ...newManagedEventsStates,
      }));
      setEventSubscriptionsStates((prev) => ({
        ...prev,
        ...newEventSubscriptionsStates,
      }));
    }
    // Omitted on purpose: `inspectorClients` is this effect's own output, so
    // depending on it would re-run the effect after every client it creates
    // (the `in` check above only skips clients that already exist).
    // `mcpServers` is loaded once in `tui.tsx` and rendered once, so it is
    // fixed for the process; `serverNames` is derived from it as a fresh
    // array every render and would re-run the effect on each one.
    // eslint-disable-next-line react-hooks/exhaustive-deps -- create clients once; mcpServers is fixed for the process
  }, [
    clientConfig,
    clientId,
    clientSecret,
    clientMetadataUrl,
    callbackUrlConfig,
  ]);

  // Cleanup: destroy managers and disconnect all clients on unmount
  useEffect(() => {
    return () => {
      // void: an effect cleanup cannot await; stop() never rejects.
      void callbackServerRef.current?.stop();
      callbackServerRef.current = null;
      Object.values(managedToolsStates).forEach((manager) => {
        manager.destroy();
      });
      Object.values(managedResourcesStates).forEach((manager) => {
        manager.destroy();
      });
      Object.values(managedResourceTemplatesStates).forEach((manager) => {
        manager.destroy();
      });
      Object.values(managedPromptsStates).forEach((manager) => {
        manager.destroy();
      });
      Object.values(managedSkillsStates).forEach((manager) => {
        manager.destroy();
      });
      Object.values(messageLogStates).forEach((manager) => {
        manager.destroy();
      });
      Object.values(fetchRequestLogStates).forEach((manager) => {
        manager.destroy();
      });
      Object.values(stderrLogStates).forEach((manager) => {
        manager.destroy();
      });
      Object.values(requestorTasksStates).forEach((manager) => {
        manager.destroy();
      });
      Object.values(resourceSubscriptionsStates).forEach((manager) => {
        manager.destroy();
      });
      Object.values(eventSubscriptionsStates).forEach((manager) => {
        manager.destroy();
      });
      Object.values(managedEventsStates).forEach((manager) => {
        manager.destroy();
      });
      Object.values(inspectorClients).forEach((client) => {
        client.disconnect().catch(() => {
          // Ignore errors during cleanup
        });
      });
    };
  }, [
    inspectorClients,
    managedToolsStates,
    managedResourcesStates,
    managedResourceTemplatesStates,
    managedPromptsStates,
    managedSkillsStates,
    messageLogStates,
    fetchRequestLogStates,
    stderrLogStates,
    requestorTasksStates,
    resourceSubscriptionsStates,
    eventSubscriptionsStates,
    managedEventsStates,
  ]);

  // Clear OAuth status when switching servers; drop step-up for other servers.
  // State, so it is adjusted during render and the newly selected server never
  // paints the previous one's OAuth status or disconnect error (#3148).
  useValueChange(selectedServer, (next) => {
    setOauthStatus("idle");
    setOauthMessage(null);
    setDisconnectError(null);
    if (pendingStepUp && next && pendingStepUp.serverName !== next) {
      setPendingStepUp(null);
    }
  });
  // The attempt tokens are refs, so retiring them is a side effect and stays
  // in an effect.
  useEffect(() => {
    // The header banner is server-scoped, so a failure from the server we just
    // left must not be read as this one's. Clearing is not enough: a switch
    // away and back (A → B → A) would leave both the attempt token and the
    // server name matching again, so the stale rejection would land on the
    // re-selected A. Retiring the token on every switch is what closes that.
    disconnectAttemptRef.current++;
    // Same reasoning for the clear (#2144): the A → B → A round trip would
    // otherwise leave both its attempt token and the captured server name
    // matching again, so a clear started on the first A could publish into the
    // re-selected one.
    clearOAuthAttemptRef.current++;
  }, [selectedServer]);

  useEffect(() => {
    selectedServerRef.current = selectedServer;
    mcpServersRef.current = mcpServers;
    inspectorClientsRef.current = inspectorClients;
  }, [selectedServer, mcpServers, inspectorClients]);

  // Switch away from Auth tab when server is not OAuth-capable. Every
  // "switch away" below is a guarded state adjustment made during render, not
  // in an effect (#3148), so the tab being left is never painted first; the
  // guard is false once `activeTab` is "info", which ends the re-render.
  if (
    activeTab === "auth" &&
    selectedServerConfig &&
    !isOAuthCapableServerConfig(selectedServerConfig)
  ) {
    setActiveTab("info");
  }

  // Get InspectorClient for selected server
  const selectedInspectorClient = useMemo(
    () => (selectedServer ? inspectorClients[selectedServer] : null),
    [selectedServer, inspectorClients],
  );

  // DPoP (#3193): the Auth tab's toggle, per server and for this session only
  // — like the roots editor, it never writes mcp.json, so the entry's own
  // `oauth.dpop` returns on the next launch. Unset means "as configured".
  const [dpopOverrides, setDpopOverrides] = useState<Record<string, boolean>>(
    {},
  );
  // The mode each client was last connected with, once the toggle has been
  // applied to it. A ref: it is bookkeeping for `handleConnect`, never shown.
  const appliedDpopRef = useRef<Record<string, boolean>>({});
  // The servers whose stale transport `handleConnect` is tearing down for a
  // DPoP change. The status still reads "error" then, so `C` would start a
  // second attempt whose teardown could close the transport the first is
  // about to dial. Per server, so it never holds up another server's connect.
  const dpopTeardownRef = useRef(new Set<string>());
  const selectedDpop = selectedServer
    ? (dpopOverrides[selectedServer] ??
      selectedServerEntry?.settings?.oauthDpop === true)
    : false;
  // Only recorded here. `handleConnect` hands it to the client, because the
  // OAuth manager reads its config afresh for every flow: applied now, a live
  // session's own refresh or re-authorization would switch modes under the
  // token it holds (a DPoP-bound token refreshed without a proof).
  const handleToggleDpop = useCallback(() => {
    if (!selectedServer) return;
    const next = !selectedDpop;
    setDpopOverrides((prev) => ({ ...prev, [selectedServer]: next }));
  }, [selectedServer, selectedDpop]);

  // Server-initiated sampling / elicitation requests (#2829). These arrive
  // while a call is in flight and block it until answered, so the modal that
  // renders them sits above every other overlay and takes the keyboard.
  const { pendingSamples, pendingElicitations } = usePendingClientRequests(
    selectedInspectorClient,
  );
  const pendingRequestOpen =
    pendingSamples.length + pendingElicitations.length > 0;

  // While the `?` help overlay or a pending request is open, every pane sees
  // focus as "overlay" — which none matches — so their key handlers go inert
  // underneath it. Derived rather than set, so a focus move made while it is
  // open (an async step-up landing on the Auth tab) updates `paneFocus` and
  // takes effect only once the overlay closes, instead of re-activating a
  // hidden pane (Copilot).
  const focus: FocusArea =
    helpOpen || pendingRequestOpen ? "overlay" : paneFocus;

  // Use the hook to get reactive state from InspectorClient
  const {
    status: inspectorStatus,
    capabilities: inspectorCapabilities,
    serverInfo: inspectorServerInfo,
    instructions: inspectorInstructions,
    connect: connectInspector,
    disconnect: disconnectInspector,
    lastError: inspectorLastError,
  } = useInspectorClient(selectedInspectorClient);

  // The connected server's Server Card (#3368): one store per client, shown
  // in the Info tab for a connected HTTP server. Loaded when that tab shows
  // one (a card is fetched from the server's host, so this effect syncs with
  // an external system), through the shared cache, so revisiting the tab
  // does not re-fetch a fresh card. Nothing polls.
  const serverCardDocument = useMemo(
    () =>
      selectedInspectorClient
        ? new ServerCardDocument(selectedInspectorClient)
        : null,
    [selectedInspectorClient],
  );
  const serverCardState = useServerCardDocument(serverCardDocument);
  const showServerCard =
    inspectorStatus === "connected" &&
    (selectedServerConfig?.type === "streamable-http" ||
      selectedServerConfig?.type === "sse");
  useEffect(() => {
    // void: `load` catches its own failures into the store's error state.
    if (activeTab === "info" && showServerCard) void serverCardDocument?.load();
  }, [activeTab, showServerCard, serverCardDocument]);
  const refreshServerCard = useCallback(() => {
    // void: `load` catches its own failures into the store's error state.
    void serverCardDocument?.load({ refresh: true });
  }, [serverCardDocument]);

  // Log state from managers (per-server)
  const selectedMessageLogState = useMemo(
    () =>
      selectedServer && messageLogStates[selectedServer]
        ? messageLogStates[selectedServer]
        : null,
    [selectedServer, messageLogStates],
  );
  const selectedFetchRequestLogState = useMemo(
    () =>
      selectedServer && fetchRequestLogStates[selectedServer]
        ? fetchRequestLogStates[selectedServer]
        : null,
    [selectedServer, fetchRequestLogStates],
  );
  const selectedStderrLogState = useMemo(
    () =>
      selectedServer && stderrLogStates[selectedServer]
        ? stderrLogStates[selectedServer]
        : null,
    [selectedServer, stderrLogStates],
  );
  const { messages: inspectorMessages } = useMessageLog(
    selectedMessageLogState,
  );
  const { fetchRequests: recordedFetchRequests } = useFetchRequestLog(
    selectedFetchRequestLogState,
  );
  // The TUI has no reveal control, so it shows — and copies — redacted
  // entries, each computed once (#3077; see `redactedFetchRequests`).
  const inspectorFetchRequests = useMemo(
    () => redactedFetchRequests(recordedFetchRequests),
    [recordedFetchRequests],
  );
  const { stderrLogs: inspectorStderrLogs } = useStderrLog(
    selectedStderrLogState,
  );

  // Tools from ManagedToolsState (full list, auto-load on connect)
  const selectedManagedToolsState = useMemo(
    () =>
      selectedServer && managedToolsStates[selectedServer]
        ? managedToolsStates[selectedServer]
        : null,
    [selectedServer, managedToolsStates],
  );
  const { tools: managedTools } = useManagedTools(
    selectedInspectorClient,
    selectedManagedToolsState,
  );
  // Alphabetical by the name each row shows, the order the web Tools sidebar
  // uses (#2782, #2827) — not the server's `tools/list` order. A copy (the
  // hook's array is the store's snapshot), memoized on that snapshot alone:
  // ToolsTab resets its selection when its list's identity changes, so a
  // fresh array on an unrelated update (a stderr line) would lose the cursor.
  const sortedTools = useMemo(
    () => [...managedTools].sort(compareToolsByName),
    [managedTools],
  );

  // Resources, resource templates, prompts from managed state managers
  const selectedManagedResourcesState = useMemo(
    () =>
      selectedServer && managedResourcesStates[selectedServer]
        ? managedResourcesStates[selectedServer]
        : null,
    [selectedServer, managedResourcesStates],
  );
  const selectedManagedResourceTemplatesState = useMemo(
    () =>
      selectedServer && managedResourceTemplatesStates[selectedServer]
        ? managedResourceTemplatesStates[selectedServer]
        : null,
    [selectedServer, managedResourceTemplatesStates],
  );
  const selectedManagedPromptsState = useMemo(
    () =>
      selectedServer && managedPromptsStates[selectedServer]
        ? managedPromptsStates[selectedServer]
        : null,
    [selectedServer, managedPromptsStates],
  );
  const { resources: managedResources } = useManagedResources(
    selectedInspectorClient,
    selectedManagedResourcesState,
  );
  const { resourceTemplates: managedResourceTemplates } =
    useManagedResourceTemplates(
      selectedInspectorClient,
      selectedManagedResourceTemplatesState,
    );
  const selectedManagedSkillsState = useMemo(
    () =>
      selectedServer && managedSkillsStates[selectedServer]
        ? managedSkillsStates[selectedServer]
        : null,
    [selectedServer, managedSkillsStates],
  );
  const { prompts: managedPrompts } = useManagedPrompts(
    selectedInspectorClient,
    selectedManagedPromptsState,
  );
  const {
    skills: managedSkills,
    pageCount: managedSkillsPageCount,
    error: managedSkillsError,
  } = useManagedSkills(selectedInspectorClient, selectedManagedSkillsState);
  // A *server-declared* extension, so it is only knowable after connecting —
  // unlike the transport-derived `showLoggingTab` / `showRequestsTab` above.
  const showSkillsTab =
    !!selectedServer &&
    !!selectedInspectorClient?.getSkillsExtension() &&
    inspectorStatus === "connected";

  // Switch away from the Skills tab when the selected server does not serve it.
  //
  // The same handling the Auth tab gets above, and needed for the same reason:
  // the tab disappears from the bar when the gate goes false, but `activeTab`
  // is independent of the bar, so the render branch would keep showing the pane
  // for a server that never declared the extension — content the user can see
  // but can no longer navigate back to (Copilot).
  //
  // Gated on `connected` rather than on the extension alone: the declaration is
  // only knowable after the handshake, so resetting while a reconnect is in
  // flight would bounce the user off the tab they were reading and not return
  // them to it.
  if (
    activeTab === "skills" &&
    inspectorStatus === "connected" &&
    !showSkillsTab
  ) {
    setActiveTab("info");
  }

  // Tasks, resource subscriptions and roots (#2432) — all read from core
  // stores, so nothing about their lifecycle is decided in the TUI.
  const selectedRequestorTasksState = useMemo(
    () =>
      selectedServer && requestorTasksStates[selectedServer]
        ? requestorTasksStates[selectedServer]
        : null,
    [selectedServer, requestorTasksStates],
  );
  const {
    tasks: requestorTasks,
    refresh: refreshRequestorTasks,
    clearCompleted: clearCompletedRequestorTasks,
  } = useManagedRequestorTasks(
    selectedInspectorClient,
    selectedRequestorTasksState,
  );
  const selectedResourceSubscriptionsState = useMemo(
    () =>
      selectedServer && resourceSubscriptionsStates[selectedServer]
        ? resourceSubscriptionsStates[selectedServer]
        : null,
    [selectedServer, resourceSubscriptionsStates],
  );
  const {
    subscriptions: resourceSubscriptions,
    streamState: subscriptionStreamState,
  } = useResourceSubscriptions(selectedResourceSubscriptionsState);
  const advertisedRoots = useStoreSnapshot(
    selectedInspectorClient ?? null,
    "rootsChange",
    readRoots,
    NO_ROOTS,
  );
  // Server-declared, so only knowable once connected — the same gate the web
  // client uses for its Resources subscribe control and its Tasks screen.
  const showSubscriptionsTab =
    inspectorStatus === "connected" &&
    inspectorCapabilities?.resources?.subscribe === true;
  const showTasksTab =
    inspectorStatus === "connected" &&
    (!!inspectorCapabilities?.tasks ||
      (selectedInspectorClient?.isTasksExtensionNegotiated() ?? false));

  // Switch away from a tab the server stops serving, for the Skills reason
  // above: the bar drops it, but `activeTab` would keep rendering its pane.
  if (
    inspectorStatus === "connected" &&
    ((activeTab === "subscriptions" && !showSubscriptionsTab) ||
      (activeTab === "tasks" && !showTasksTab))
  ) {
    setActiveTab("info");
  }

  // Events (#3032). Server-declared and modern-era only, so the gate is the
  // client's own (`getEventsExtension`), and only knowable once connected.
  const selectedManagedEventsState = useMemo(
    () =>
      selectedServer && managedEventsStates[selectedServer]
        ? managedEventsStates[selectedServer]
        : null,
    [selectedServer, managedEventsStates],
  );
  const selectedEventSubscriptionsState = useMemo(
    () =>
      selectedServer && eventSubscriptionsStates[selectedServer]
        ? eventSubscriptionsStates[selectedServer]
        : null,
    [selectedServer, eventSubscriptionsStates],
  );
  const eventTypes = useStoreSnapshot(
    selectedManagedEventsState,
    "eventTypesChange",
    readEventTypes,
    NO_EVENT_TYPES,
  );
  const eventTypesError = useListError(selectedManagedEventsState);
  const eventSubscriptions = useEventSubscriptions(
    selectedEventSubscriptionsState,
  );
  const eventLog = useEventLog(selectedEventSubscriptionsState);
  const showEventsTab =
    inspectorStatus === "connected" &&
    !!selectedInspectorClient?.getEventsExtension();

  // Switch away from the Events tab when the server does not offer it, for
  // the Skills reason above.
  if (
    activeTab === "events" &&
    inspectorStatus === "connected" &&
    !showEventsTab
  ) {
    setActiveTab("info");
  }

  // Connect — on 401 or mid-session auth recovery, run OAuth then retry.
  type TuiOAuthRunResult =
    | "success"
    | "already_authorized"
    | "insufficient_scope"
    | "skipped"
    | "unsupported";

  const runOAuthAuthentication = useCallback(
    async (options?: {
      challenge?: AuthChallenge;
      authorizationUrl?: URL;
      /** When set, run OAuth for this server (may differ from the selected server). */
      serverName?: string;
    }): Promise<TuiOAuthRunResult> => {
      const serverName = options?.serverName ?? selectedServer;
      if (!serverName) {
        return "unsupported";
      }
      const client = inspectorClientsRef.current[serverName];
      const serverEntry = mcpServersRef.current[serverName];
      const serverConfig = serverEntry?.config;
      if (
        !client ||
        !serverConfig ||
        !isOAuthCapableServerConfig(serverConfig)
      ) {
        return "unsupported";
      }
      if (oauthInProgressRef.current) {
        return "skipped";
      }
      oauthInProgressRef.current = true;
      getTuiLogger().info(
        { server: serverName },
        "OAuth authentication started",
      );
      const existing = callbackServerRef.current;
      if (existing) {
        await existing.stop();
        callbackServerRef.current = null;
      }
      const redirectUrlProvider = redirectUrlProvidersRef.current[serverName];
      if (!redirectUrlProvider) {
        oauthInProgressRef.current = false;
        return "unsupported";
      }
      try {
        const result = await runRunnerInteractiveOAuth({
          client,
          redirectUrlProvider,
          callbackListen: callbackUrlConfig,
          createCallbackServer: createOAuthCallbackServer,
          onCallbackServer: (server) => {
            callbackServerRef.current = server;
          },
          authorizationUrl: options?.authorizationUrl,
          authChallenge: options?.challenge,
        });

        if (result.kind === "insufficient_scope") {
          setOauthStatus("error");
          setOauthMessage(stepUpInsufficientScopeMessage(result.challenge));
          return "insufficient_scope";
        }
        if (result.kind === "success" || result.kind === "already_authorized") {
          setOauthRevision((n) => n + 1);
          return result.kind;
        }
        return "unsupported";
      } finally {
        oauthInProgressRef.current = false;
        callbackServerRef.current = null;
      }
    },
    [selectedServer, callbackUrlConfig],
  );

  const presentStepUpForServer = useCallback(
    (
      serverName: string,
      challenge: AuthChallenge,
      authorizationUrl: URL,
      enterpriseManaged?: boolean,
    ) => {
      const pending = pendingStepUpRef.current;
      if (pending && pending.serverName !== serverName) {
        setOauthMessage(
          "A step-up prompt is already open. Complete or decline it before continuing.",
        );
        return;
      }
      if (pending?.serverName === serverName) {
        setOauthMessage(
          "Updated step-up request — review the scopes on the Auth tab.",
        );
      } else {
        setOauthMessage(null);
      }
      setSelectedServer(serverName);
      setPendingStepUp({
        serverName,
        challenge,
        authorizationUrl,
        enterpriseManaged,
      });
      setActiveTab("auth");
      setOauthStatus("idle");
      setFocus("tabContentList");
    },
    [],
  );

  const handleAuthRecoveryRequired = useCallback(
    (serverName: string, error: AuthRecoveryRequiredError) => {
      const serverEntry = mcpServersRef.current[serverName];
      const settings = serverEntry?.settings;
      const client = inspectorClientsRef.current[serverName];
      const needsStepUpConfirm =
        error.emaStepUpConfirm ||
        isStepUpConfirmation(error.authChallenge, settings);
      // A rejected `checkAuthChallengeSatisfied` (or anything else escaping
      // either chain below) is shown on the Auth tab, not left unhandled
      // (#3190). It names the server: the check can settle after the
      // selection moved on, and the Auth tab then shows a different one.
      const reportRecoveryFailure = (err: unknown) => {
        setOauthStatus("error");
        setOauthMessage(
          `Authorization check for "${serverName}" failed: ${errorMessage(err)}`,
        );
      };
      if (needsStepUpConfirm) {
        (async () => {
          if (
            client &&
            (await client.checkAuthChallengeSatisfied(error.authChallenge))
          ) {
            setOauthStatus("idle");
            setOauthMessage("Authorization updated. Retry your action.");
            setOauthRevision((n) => n + 1);
            return;
          }
          presentStepUpForServer(
            serverName,
            error.authChallenge,
            error.authorizationUrl,
            settings?.enterpriseManaged,
          );
        })().catch(reportRecoveryFailure);
        return;
      }
      (async () => {
        if (
          client &&
          (await client.checkAuthChallengeSatisfied(error.authChallenge))
        ) {
          setOauthStatus("idle");
          setOauthMessage("Authorization updated. Retry your action.");
          setOauthRevision((n) => n + 1);
          return;
        }
        const needsSwitch = selectedServerRef.current !== serverName;
        if (needsSwitch) {
          setSelectedServer(serverName);
          setActiveTab("auth");
          setOauthMessage(
            `Authentication required for "${serverName}". Re-authenticating…`,
          );
        } else {
          setOauthMessage(null);
        }
        setOauthStatus("authenticating");
        try {
          const oauthResult = await runOAuthAuthentication({
            challenge: error.authChallenge,
            authorizationUrl: error.authorizationUrl,
            serverName,
          });
          if (
            oauthResult === "success" ||
            oauthResult === "already_authorized"
          ) {
            setOauthStatus("idle");
            setOauthMessage("Authorization updated. Retry your action.");
          } else if (oauthResult === "skipped") {
            setOauthStatus("idle");
            setOauthMessage("OAuth already in progress.");
          }
        } catch (authErr) {
          const authMsg = errorMessage(authErr);
          setOauthStatus("error");
          setOauthMessage(authMsg);
        }
      })().catch(reportRecoveryFailure);
    },
    [presentStepUpForServer, runOAuthAuthentication],
  );

  const onAuthRecoveryRequired = useCallback(
    (error: AuthRecoveryRequiredError) => {
      if (selectedServer) {
        handleAuthRecoveryRequired(selectedServer, error);
      }
    },
    [selectedServer, handleAuthRecoveryRequired],
  );

  const handleConnect = useCallback(async () => {
    if (!selectedServer || !selectedInspectorClient || !selectedServerConfig) {
      return;
    }
    if (dpopTeardownRef.current.has(selectedServer)) return;
    // A connect attempt supersedes whatever the last disconnect reported —
    // including one still in flight, which is what the counter bump retires.
    disconnectAttemptRef.current++;
    // And whatever a pending clear was going to do (#2144). The server-name
    // check alone does not cover disconnect/reconnect to the SAME server: the
    // name still matches on the other side of it, so a clear still in flight
    // would tear down the session this connect just established.
    clearOAuthAttemptRef.current++;
    setDisconnectError(null);
    // The Auth tab's DPoP toggle (#3193) takes effect here, on a connect the
    // user started, and not mid-session. Only an OAuth-capable server has
    // the OAuth manager `setOAuthConfig` writes to.
    const pendingDpop = dpopOverrides[selectedServer];
    const appliedDpop =
      appliedDpopRef.current[selectedServer] ??
      selectedServerEntry?.settings?.oauthDpop === true;
    if (
      pendingDpop !== undefined &&
      pendingDpop !== appliedDpop &&
      isOAuthCapableServerConfig(selectedServerConfig)
    ) {
      // A failed connect leaves its transport cached, and `connect()` reuses
      // one that already has an auth provider, built in the old mode. Only
      // `disconnect()` drops it, so tear it down first; if that fails, do not
      // dial in a mode other than the one the Auth tab shows.
      // The failure is a disconnect's, so it is reported where one is: the
      // header line, which shows whatever the connection status.
      // Claimed before awaiting, as `handleDisconnect` does: a rejection
      // that settles after the user moved to another server, or started
      // another attempt, is not published into that one's header.
      const attempt = disconnectAttemptRef.current;
      const attemptServer = selectedServer;
      dpopTeardownRef.current.add(selectedServer);
      try {
        await disconnectInspector();
      } catch (err) {
        if (
          disconnectAttemptRef.current === attempt &&
          selectedServerRef.current === attemptServer
        ) {
          setDisconnectError(errorMessage(err));
        }
        return;
      } finally {
        dpopTeardownRef.current.delete(selectedServer);
      }
      selectedInspectorClient.setOAuthConfig({ dpop: pendingDpop });
      appliedDpopRef.current[selectedServer] = pendingDpop;
    }

    const finishConnect = async () => {
      await connectInspector();
      setConnectError(null);
      setOauthStatus("idle");
      setOauthMessage(null);
      setOauthRevision((n) => n + 1);
    };

    try {
      await finishConnect();
    } catch (err) {
      const msg = errorMessage(err);
      setConnectError(msg);

      if (isEmaClientNotConfiguredError(err)) {
        setOauthStatus("error");
        setOauthMessage(errorMessage(err));
        return;
      }

      if (
        isOAuthCapableServerConfig(selectedServerConfig) &&
        isUnauthorizedError(err)
      ) {
        try {
          setOauthStatus("authenticating");
          setOauthMessage(null);
          await disconnectInspector();
          const oauthResult = await runOAuthAuthentication();
          if (
            oauthResult === "success" ||
            oauthResult === "already_authorized"
          ) {
            await finishConnect();
          } else if (oauthResult === "skipped") {
            setOauthStatus("idle");
            setOauthMessage("OAuth already in progress.");
          }
        } catch (authErr) {
          if (authErr instanceof AuthRecoveryRequiredError) {
            handleAuthRecoveryRequired(selectedServer, authErr);
            return;
          }
          const authMsg = errorMessage(authErr);
          setConnectError(authMsg);
          if (isEmaClientNotConfiguredError(authErr)) {
            setOauthStatus("error");
            setOauthMessage(authMsg);
            return;
          }
          setOauthStatus("error");
          setOauthMessage(authMsg);
        }
        return;
      }

      if (err instanceof AuthRecoveryRequiredError && selectedServer) {
        handleAuthRecoveryRequired(selectedServer, err);
        return;
      }
    }
  }, [
    selectedServer,
    selectedInspectorClient,
    selectedServerConfig,
    selectedServerEntry,
    dpopOverrides,
    connectInspector,
    disconnectInspector,
    runOAuthAuthentication,
    handleAuthRecoveryRequired,
  ]);

  useEffect(() => {
    const cleanups: Array<() => void> = [];

    for (const [serverName, client] of Object.entries(inspectorClients)) {
      const onAmbient = (): void => {
        if (selectedServerRef.current !== serverName) return;
        setOauthStatus("idle");
        setOauthMessage("Refreshing authorization…");
      };
      const onRecovered = (): void => {
        if (selectedServerRef.current !== serverName) return;
        setOauthMessage(null);
        setOauthRevision((n) => n + 1);
      };
      const onInteractive = (
        event: TypedEvent<"authChallengeInteractive">,
      ): void => {
        handleAuthRecoveryRequired(
          serverName,
          new AuthRecoveryRequiredError(
            event.detail.authorizationUrl,
            event.detail.challenge,
          ),
        );
      };
      const onOAuthError = (event: TypedEvent<"oauthError">): void => {
        if (selectedServerRef.current !== serverName) return;
        const message = errorMessage(event.detail.error);
        setOauthStatus("error");
        setOauthMessage(message);
      };

      client.addEventListener("authChallengeAmbient", onAmbient);
      client.addEventListener("authChallengeRecovered", onRecovered);
      client.addEventListener("authChallengeInteractive", onInteractive);
      client.addEventListener("oauthError", onOAuthError);
      cleanups.push(() => {
        client.removeEventListener("authChallengeAmbient", onAmbient);
        client.removeEventListener("authChallengeRecovered", onRecovered);
        client.removeEventListener("authChallengeInteractive", onInteractive);
        client.removeEventListener("oauthError", onOAuthError);
      });
    }

    return () => {
      for (const cleanup of cleanups) {
        cleanup();
      }
    };
  }, [inspectorClients, handleAuthRecoveryRequired]);

  // Disconnect handler
  const handleDisconnect = useCallback(async () => {
    if (!selectedServer) return;
    // Claim this attempt before awaiting. A disconnect can still be in flight
    // when the user switches servers or presses 'd' again, and it is the
    // *stale* one that usually rejects — so the catch below must be able to
    // tell "my failure" from "one that has since been superseded", or server
    // A's error lands in server B's header. `handleConnect` bumps the same
    // counter for the same reason.
    const attempt = ++disconnectAttemptRef.current;
    const attemptServer = selectedServer;
    // Clear first, so a retry that succeeds leaves no stale message behind.
    setDisconnectError(null);
    try {
      await disconnectInspector();
      // InspectorClient will update status automatically, and data is preserved
    } catch (err) {
      // Nothing above this catches: the only caller is the key handler, which
      // cannot await, so without this the rejection escapes unhandled. A
      // superseded one is still owned here — just not published.
      if (
        disconnectAttemptRef.current !== attempt ||
        selectedServerRef.current !== attemptServer
      ) {
        return;
      }
      setDisconnectError(errorMessage(err));
    }
  }, [selectedServer, disconnectInspector]);

  const handleClearOAuth = useCallback(async () => {
    if (!selectedInspectorClient) return;
    // Claim this attempt before awaiting, exactly as `handleDisconnect` does.
    // The RFC 7009 leg is a bounded network request, so this callback can now
    // stay suspended for seconds — long enough for the user to switch servers,
    // at which point publishing this result would put server A's outcome on
    // server B (and would race a second clear over the same state). (#2144)
    const attempt = ++clearOAuthAttemptRef.current;
    const attemptServer = selectedServer;
    // RFC 7009. Best-effort: the outcome is reported in the status line, never
    // thrown, so clearing always completes. The per-server `oauthRevokeOnClear`
    // opt-out is honored here the same way the web client honors it.
    const revocation = await selectedInspectorClient.clearOAuthTokens({
      revoke: selectedServerEntry?.settings?.oauthRevokeOnClear !== false,
    });
    // The local clear has happened either way — only the *reporting* is
    // retired, so a superseded attempt leaves no trace on the new selection.
    if (
      clearOAuthAttemptRef.current !== attempt ||
      selectedServerRef.current !== attemptServer
    ) {
      return;
    }
    setOauthStatus("idle");
    if (revocation.status === "failed") {
      // The detail is a caught revocation/network error's text, so it can quote
      // a secret-bearing URL (#2490).
      const warning = `Cleared locally, but revoking the grant at the authorization server failed: ${redactErrorText(revocation.detail)}. It may still be valid there.`;
      setOauthWarningText(warning);
      setOauthMessage(warning);
    } else {
      setOauthMessage(null);
    }
    setConnectError(null);
    if (inspectorStatus === "connected" || inspectorStatus === "connecting") {
      // The clear has already succeeded by here, so a disconnect failure must
      // not propagate as one: `AuthTab` would report "Could not clear OAuth
      // state", which is false. It goes to the disconnect error line instead,
      // where the same failure from the `d` key already lands.
      try {
        await disconnectInspector();
      } catch (err) {
        setDisconnectError(errorMessage(err));
      }
      // Revalidate: the disconnect is a second await, and a switch during it
      // would make the revision bump below land on the new selection.
      if (
        clearOAuthAttemptRef.current !== attempt ||
        selectedServerRef.current !== attemptServer
      ) {
        return;
      }
    }
    setOauthRevision((n) => n + 1);
  }, [
    selectedInspectorClient,
    selectedServer,
    selectedServerEntry,
    inspectorStatus,
    disconnectInspector,
  ]);

  // Build current server state from InspectorClient data (tools from ManagedToolsState)
  const currentServerState = useMemo(() => {
    if (!selectedServer) return null;
    return {
      status: inspectorStatus,
      // `connectError` is already redacted where it is set; `lastError` comes
      // from core's client event untouched, so it is redacted here, at the one
      // place it reaches the screen (#2490).
      error:
        connectError ??
        (inspectorLastError ? redactErrorText(inspectorLastError) : null),
      capabilities: inspectorCapabilities,
      serverInfo: inspectorServerInfo,
      instructions: inspectorInstructions,
      resources: managedResources,
      resourceTemplates: managedResourceTemplates,
      prompts: managedPrompts,
      tools: sortedTools,
      stderrLogs: inspectorStderrLogs, // InspectorClient manages this
    };
  }, [
    selectedServer,
    inspectorStatus,
    connectError,
    inspectorLastError,
    inspectorCapabilities,
    inspectorServerInfo,
    inspectorInstructions,
    managedResources,
    managedResourceTemplates,
    managedPrompts,
    sortedTools,
    inspectorStderrLogs,
  ]);

  // A step-up challenge leaves the session connected (#3259), so the header
  // says what the connection is waiting on instead of a plain "connected".
  const headerStatus =
    inspectorStatus === "connected" &&
    pendingStepUp?.serverName === selectedServer
      ? "authorization pending"
      : inspectorStatus;

  const renderResourceDetails = (
    resource:
      | Resource
      | {
          content: import("@modelcontextprotocol/client").ReadResourceResult;
        },
  ) => (
    <>
      {"uri" in resource && resource.description && (
        <>
          {resource.description.split("\n").map((line: string, idx: number) => (
            <Box
              key={`desc-${idx}`}
              marginTop={idx === 0 ? 0 : 0}
              flexShrink={0}
            >
              <Text dimColor>{line}</Text>
            </Box>
          ))}
        </>
      )}
      {"uri" in resource && resource.uri && (
        <Box marginTop={1} flexShrink={0}>
          <Text bold>URI:</Text>
          <Box paddingLeft={2}>
            <Text dimColor>{resource.uri}</Text>
          </Box>
        </Box>
      )}
      {"mimeType" in resource && resource.mimeType && (
        <Box marginTop={1} flexShrink={0}>
          <Text bold>MIME Type:</Text>
          <Box paddingLeft={2}>
            <Text dimColor>{resource.mimeType}</Text>
          </Box>
        </Box>
      )}
      <Box marginTop={1} flexShrink={0} flexDirection="column">
        <Text bold>Full JSON:</Text>
        <Box paddingLeft={2}>
          <Text dimColor>{JSON.stringify(resource, null, 2)}</Text>
        </Box>
      </Box>
    </>
  );

  const renderPromptDetails = (
    prompt: Prompt & { result?: GetPromptResult },
  ) => (
    <>
      {prompt.description && (
        <>
          {prompt.description.split("\n").map((line: string, idx: number) => (
            <Box
              key={`desc-${idx}`}
              marginTop={idx === 0 ? 0 : 0}
              flexShrink={0}
            >
              <Text dimColor>{line}</Text>
            </Box>
          ))}
        </>
      )}
      {prompt.arguments && prompt.arguments.length > 0 && (
        <>
          <Box marginTop={1} flexShrink={0}>
            <Text bold>Arguments:</Text>
          </Box>
          {prompt.arguments.map((arg: PromptArgument, idx: number) => (
            <Box
              key={`arg-${idx}`}
              marginTop={1}
              paddingLeft={2}
              flexShrink={0}
            >
              <Text dimColor>
                - {arg.name}:{" "}
                {arg.description ?? (arg as { type?: string }).type ?? "string"}
              </Text>
            </Box>
          ))}
        </>
      )}
      <Box marginTop={1} flexShrink={0} flexDirection="column">
        <Text bold>Full JSON:</Text>
        <Box paddingLeft={2}>
          <Text dimColor>{JSON.stringify(prompt, null, 2)}</Text>
        </Box>
      </Box>
    </>
  );

  const renderToolDetails = (tool: Tool) => (
    <>
      {tool.description && (
        <>
          {tool.description.split("\n").map((line: string, idx: number) => (
            <Box
              key={`desc-${idx}`}
              marginTop={idx === 0 ? 0 : 0}
              flexShrink={0}
            >
              <Text dimColor>{line}</Text>
            </Box>
          ))}
        </>
      )}
      {tool.inputSchema && (
        <Box marginTop={1} flexShrink={0} flexDirection="column">
          <Text bold>Input Schema:</Text>
          <Box paddingLeft={2}>
            <Text dimColor>{JSON.stringify(tool.inputSchema, null, 2)}</Text>
          </Box>
        </Box>
      )}
      <Box marginTop={1} flexShrink={0} flexDirection="column">
        <Text bold>Full JSON:</Text>
        <Box paddingLeft={2}>
          <Text dimColor>{JSON.stringify(tool, null, 2)}</Text>
        </Box>
      </Box>
    </>
  );

  const renderRequestDetails = (request: FetchRequestEntry) => (
    <>
      <Box flexShrink={0}>
        <Text bold>
          {request.method} {request.url}
        </Text>
      </Box>
      <Box marginTop={1} flexShrink={0}>
        <Text bold>
          Category: <Text>{request.category}</Text>
        </Text>
      </Box>
      {request.responseStatus !== undefined ? (
        <Box marginTop={1} flexShrink={0}>
          <Text bold>
            Status: {request.responseStatus} {request.responseStatusText || ""}
          </Text>
        </Box>
      ) : request.error ? (
        <Box marginTop={1} flexShrink={0}>
          <Text bold color="red">
            Error: {request.error}
          </Text>
        </Box>
      ) : null}
      {request.duration !== undefined && (
        <Box marginTop={1} flexShrink={0}>
          <Text dimColor>
            {request.timestamp.toLocaleTimeString()} ({request.duration}ms)
          </Text>
        </Box>
      )}
      <Box marginTop={1} flexShrink={0} flexDirection="column">
        <Text bold>Request Headers:</Text>
        {Object.entries(request.requestHeaders).map(([key, value]) => (
          <Box key={key} marginTop={0} paddingLeft={2} flexShrink={0}>
            <Text dimColor>
              {key}: {value}
            </Text>
          </Box>
        ))}
      </Box>
      {request.requestBody && (
        <>
          <Box marginTop={1} flexShrink={0}>
            <Text bold>Request Body:</Text>
          </Box>
          <BodyLines body={request.requestBody} keyPrefix="req-body" />
        </>
      )}
      {request.responseHeaders &&
        Object.keys(request.responseHeaders).length > 0 && (
          <>
            <Box marginTop={1} flexShrink={0}>
              <Text bold>Response Headers:</Text>
            </Box>
            {Object.entries(request.responseHeaders).map(([key, value]) => (
              <Box key={key} marginTop={0} paddingLeft={2} flexShrink={0}>
                <Text dimColor>
                  {key}: {value}
                </Text>
              </Box>
            ))}
          </>
        )}
      {request.responseBody && (
        <>
          <Box marginTop={1} flexShrink={0}>
            <Text bold>Response Body:</Text>
          </Box>
          <BodyLines body={request.responseBody} keyPrefix="resp-body" />
        </>
      )}
    </>
  );

  const renderTaskDetails = (task: Task, result: CallToolResult | null) => (
    <>
      <Box flexShrink={0} flexDirection="column">
        <Text bold>Task:</Text>
        <Box paddingLeft={2}>
          <Text dimColor>{JSON.stringify(task, null, 2)}</Text>
        </Box>
      </Box>
      {result && (
        <Box marginTop={1} flexShrink={0} flexDirection="column">
          <Text bold>Result:</Text>
          <Box paddingLeft={2}>
            <Text dimColor>{JSON.stringify(result, null, 2)}</Text>
          </Box>
        </Box>
      )}
    </>
  );

  const renderMessageDetails = (message: MessageEntry) => (
    <>
      <Box flexShrink={0}>
        <Text bold>Direction: {message.direction}</Text>
      </Box>
      <Box marginTop={1} flexShrink={0}>
        <Text dimColor>
          {message.timestamp.toLocaleTimeString()}
          {message.duration !== undefined && ` (${message.duration}ms)`}
        </Text>
      </Box>
      {/* Bodies go through the same capped BodyLines as the Network zoom
          above, so a huge payload cannot render unbounded here (#2539). */}
      {message.direction === "request" ? (
        <>
          <Box marginTop={1} flexShrink={0}>
            <Text bold>Request:</Text>
          </Box>
          <BodyLines
            body={JSON.stringify(message.message)}
            keyPrefix="zoom-req"
          />
          {message.response && (
            <>
              <Box marginTop={1} flexShrink={0}>
                <Text bold>Response:</Text>
              </Box>
              <BodyLines
                body={JSON.stringify(message.response)}
                keyPrefix="zoom-resp"
              />
            </>
          )}
        </>
      ) : (
        <>
          <Box marginTop={1} flexShrink={0}>
            <Text bold>
              {message.direction === "response" ? "Response:" : "Notification:"}
            </Text>
          </Box>
          <BodyLines
            body={JSON.stringify(message.message)}
            keyPrefix="zoom-msg"
          />
        </>
      )}
    </>
  );

  // Update tab counts when selected server changes or InspectorClient state changes
  // Just reflect InspectorClient state - don't try to be clever.
  // Kept as an effect deliberately (#3148): `tabCounts` is not derivable from
  // these values alone — each list tab also reports its *filtered* count
  // through `onCountChange`, and this only resets the baseline when the
  // underlying lists change. Deriving it would mean restructuring the two
  // writers into a baseline plus per-tab overrides.
  useEffect(() => {
    if (!selectedServer) {
      return;
    }

    // eslint-disable-next-line react-hooks/set-state-in-effect -- resets the per-tab count baseline; see the note above the effect (#3148)
    setTabCounts({
      resources: managedResources.length || 0,
      prompts: managedPrompts.length || 0,
      skills: managedSkills.length || 0,
      tools: managedTools.length || 0,
      subscriptions: resourceSubscriptions.length,
      tasks: requestorTasks.length,
      events: eventTypes.length,
      messages: inspectorMessages.length || 0,
      requests: inspectorFetchRequests.length || 0,
      logging: inspectorStderrLogs.length || 0,
    });
  }, [
    selectedServer,
    managedResources,
    managedPrompts,
    managedSkills,
    managedTools,
    resourceSubscriptions,
    requestorTasks,
    eventTypes,
    inspectorMessages,
    inspectorFetchRequests,
    inspectorStderrLogs,
  ]);

  // Keep focus state consistent when switching tabs (only adjust if focus is
  // already in tab content). Adjusted during render on a tab switch (#3148),
  // so the new tab never paints with focus still on the old tab's pane.
  // `paneFocus` is read, not reacted to: this is a one-time adjustment when
  // the tab changes, not a standing constraint on focus moves.
  useValueChange(activeTab, (tab) => {
    if (tab === "messages") {
      if (paneFocus === "tabContentList" || paneFocus === "tabContentDetails") {
        setFocus("messagesList");
      }
    } else if (tab === "requests") {
      if (paneFocus === "tabContentList" || paneFocus === "tabContentDetails") {
        setFocus("requestsList");
      }
    } else {
      if (
        paneFocus === "messagesList" ||
        paneFocus === "messagesDetail" ||
        paneFocus === "requestsList" ||
        paneFocus === "requestsDetail"
      ) {
        setFocus("tabContentList");
      }
    }
  });

  // Switch away from logging tab if server is not stdio (during render, as
  // the other "switch away" adjustments above).
  if (
    activeTab === "logging" &&
    selectedServer &&
    inspectorClients[selectedServer] &&
    inspectorClients[selectedServer].getServerType() !== "stdio"
  ) {
    setActiveTab("info");
  }

  useInput((input: string, key: Key) => {
    // Don't process input when modal is open
    if (
      toolTestModal ||
      resourceTestModal ||
      promptTestModal ||
      detailsModal ||
      helpOpen ||
      rootsModalOpen ||
      eventSubscribeModal ||
      pendingRequestOpen
    ) {
      return;
    }

    if (key.ctrl && input === "c") {
      exit();
    }

    // A list filter owns the keyboard while it is being edited (#2430) —
    // including `?`, which is a legitimate query character there.
    if (listFilterEditing) {
      return;
    }

    // Open the keybinding help. It closes itself (on `?` or Esc); see
    // `focus` above for how the panes underneath are kept inert meanwhile.
    if (input === "?") {
      setHelpOpen(true);
      return;
    }

    // Exit accelerators. A kept list filter takes Esc first — the tab clears
    // it — so quitting is the second press (#2647).
    if (key.escape) {
      if (listFilterClaimsEscape) return;
      exit();
    }

    // Tab switching with accelerator keys (letter from the tab label)
    const showAuthTab =
      !!selectedServer &&
      !!selectedServerConfig &&
      isOAuthCapableServerConfig(selectedServerConfig);
    const showLoggingTab =
      !!selectedServer &&
      inspectorClients[selectedServer]?.getServerType() === "stdio";
    const showRequestsTab =
      !!selectedServer &&
      (inspectorClients[selectedServer]?.getServerType() === "sse" ||
        inspectorClients[selectedServer]?.getServerType() ===
          "streamable-http");
    const tabAccelerators: Record<string, TabType> = Object.fromEntries(
      tabList
        .filter((tab: { id: TabType }) => {
          if (tab.id === "auth" && !showAuthTab) return false;
          if (tab.id === "logging" && !showLoggingTab) return false;
          if (tab.id === "requests" && !showRequestsTab) return false;
          if (tab.id === "skills" && !showSkillsTab) return false;
          if (tab.id === "subscriptions" && !showSubscriptionsTab) return false;
          if (tab.id === "tasks" && !showTasksTab) return false;
          if (tab.id === "events" && !showEventsTab) return false;
          return true;
        })
        .map((tab: { id: TabType; label: string; accelerator: string }) => [
          tab.accelerator,
          tab.id,
        ]),
    );
    if (tabAccelerators[input.toLowerCase()]) {
      const nextTab = tabAccelerators[input.toLowerCase()]!;
      const authStepUpAccelerator =
        input.toLowerCase() === "a" &&
        nextTab === "auth" &&
        activeTab === "auth" &&
        pendingStepUp?.serverName === selectedServer;
      // AuthTab binds `s` to "clear OAuth state" while its pane is focused, so
      // the Tasks accelerator must not also fire there (#2432).
      const authClearKey =
        nextTab === "tasks" &&
        activeTab === "auth" &&
        (focus === "tabContentList" || focus === "tabContentDetails");
      // InfoTab binds `e` to "edit roots" while its pane is focused, so the
      // Events accelerator must not also fire there (#3032).
      const infoEditRootsKey =
        nextTab === "events" &&
        activeTab === "info" &&
        (focus === "tabContentList" || focus === "tabContentDetails");
      if (!authStepUpAccelerator && !authClearKey && !infoEditRootsKey) {
        setActiveTab(nextTab);
        setFocus(nextTab === "auth" ? "tabContentList" : "tabs");
      }
    } else if (key.tab && !key.shift) {
      // Flat focus order: servers -> tabs -> list -> details -> wrap to servers
      const focusOrder: FocusArea[] =
        activeTab === "messages"
          ? ["serverList", "tabs", "messagesList", "messagesDetail"]
          : activeTab === "requests"
            ? ["serverList", "tabs", "requestsList", "requestsDetail"]
            : ["serverList", "tabs", "tabContentList", "tabContentDetails"];
      const currentIndex = focusOrder.indexOf(focus);
      const nextIndex = (currentIndex + 1) % focusOrder.length;
      setFocus(focusOrder[nextIndex]);
    } else if (key.tab && key.shift) {
      // Reverse order: servers <- tabs <- list <- details <- wrap to servers
      const focusOrder: FocusArea[] =
        activeTab === "messages"
          ? ["serverList", "tabs", "messagesList", "messagesDetail"]
          : activeTab === "requests"
            ? ["serverList", "tabs", "requestsList", "requestsDetail"]
            : ["serverList", "tabs", "tabContentList", "tabContentDetails"];
      const currentIndex = focusOrder.indexOf(focus);
      const prevIndex =
        currentIndex > 0 ? currentIndex - 1 : focusOrder.length - 1;
      setFocus(focusOrder[prevIndex]);
    } else if (key.upArrow || key.downArrow) {
      // Arrow keys only work in the focused pane
      if (focus === "serverList") {
        // Arrow key navigation for server list
        if (key.upArrow) {
          if (selectedServer === null) {
            setSelectedServer(serverNames[serverNames.length - 1] || null);
          } else {
            const currentIndex = serverNames.indexOf(selectedServer);
            const newIndex =
              currentIndex > 0 ? currentIndex - 1 : serverNames.length - 1;
            setSelectedServer(serverNames[newIndex] || null);
          }
        } else if (key.downArrow) {
          if (selectedServer === null) {
            setSelectedServer(serverNames[0] || null);
          } else {
            const currentIndex = serverNames.indexOf(selectedServer);
            const newIndex =
              currentIndex < serverNames.length - 1 ? currentIndex + 1 : 0;
            setSelectedServer(serverNames[newIndex] || null);
          }
        }
        return; // Handled, don't let other handlers process
      }
      // If focus is on tabs, tabContentList, tabContentDetails, messagesList, or messagesDetail,
      // arrow keys will be handled by those components - don't do anything here
    } else if (focus === "tabs" && (key.leftArrow || key.rightArrow)) {
      // Left/Right arrows switch tabs when tabs are focused
      const showAuthTab =
        !!selectedServer &&
        !!selectedServerConfig &&
        isOAuthCapableServerConfig(selectedServerConfig);
      const showLoggingTab =
        !!selectedServer &&
        inspectorClients[selectedServer]?.getServerType() === "stdio";
      const showRequestsTab =
        !!selectedServer &&
        (inspectorClients[selectedServer]?.getServerType() === "sse" ||
          inspectorClients[selectedServer]?.getServerType() ===
            "streamable-http");
      const allTabs: TabType[] = [
        "info",
        "auth",
        "resources",
        "subscriptions",
        "prompts",
        "skills",
        "tools",
        "tasks",
        "events",
        "messages",
        "requests",
        "logging",
      ];
      const tabs = allTabs.filter((t) => {
        if (t === "auth" && !showAuthTab) return false;
        if (t === "logging" && !showLoggingTab) return false;
        if (t === "requests" && !showRequestsTab) return false;
        if (t === "skills" && !showSkillsTab) return false;
        if (t === "subscriptions" && !showSubscriptionsTab) return false;
        if (t === "tasks" && !showTasksTab) return false;
        if (t === "events" && !showEventsTab) return false;
        return true;
      });
      const currentIndex = tabs.indexOf(activeTab);
      if (key.leftArrow) {
        const newIndex = currentIndex > 0 ? currentIndex - 1 : tabs.length - 1;
        setActiveTab(tabs[newIndex]);
      } else if (key.rightArrow) {
        const newIndex = currentIndex < tabs.length - 1 ? currentIndex + 1 : 0;
        setActiveTab(tabs[newIndex]);
      }
    }

    // Accelerator keys for connect/disconnect (work from anywhere)
    if (selectedServer) {
      if (
        input.toLowerCase() === "c" &&
        (inspectorStatus === "disconnected" || inspectorStatus === "error")
      ) {
        // Both handlers own their failures internally (each ends in a catch
        // that surfaces the message), so there is nothing left for a key
        // handler — which cannot await — to do with the promise.
        void handleConnect();
      } else if (
        input.toLowerCase() === "d" &&
        (inspectorStatus === "connected" || inspectorStatus === "connecting")
      ) {
        // void: an Ink key handler cannot await; handleDisconnect owns its failures.
        void handleDisconnect();
      }
    }
  });

  // Calculate layout dimensions
  // Two rows: the title line plus the header's bottom border, which Ink sizes
  // inside the box. At 1 the border took the only row, leaving the title zero
  // height, so Ink clipped the version off the right edge (#2656).
  const headerHeight = 2;
  const serverListWidth = Math.floor(dimensions.width * 0.3);
  const contentWidth = dimensions.width - serverListWidth;
  // Derived, not assumed. The bar wraps once the visible tabs exceed the
  // terminal width — which a stdio server with Skills does at any ordinary
  // width — and a hard-coded 1 sized every pane below it one row too tall,
  // clipping the bottom of the TUI (Copilot).
  // Also what the help overlay lists accelerators for: a hidden tab's letter
  // does nothing, so advertising it would be wrong (Copilot).
  const shownTabs = visibleTabs({
    showAuth: !!(
      selectedServer &&
      selectedServerConfig &&
      isOAuthCapableServerConfig(selectedServerConfig)
    ),
    showLogging:
      !!selectedServer &&
      inspectorClients[selectedServer]?.getServerType() === "stdio",
    showRequests:
      !!selectedServer &&
      (inspectorClients[selectedServer]?.getServerType() === "sse" ||
        inspectorClients[selectedServer]?.getServerType() ===
          "streamable-http"),
    showSkills: showSkillsTab,
    showSubscriptions: showSubscriptionsTab,
    showTasks: showTasksTab,
    showEvents: showEventsTab,
  });
  const tabsHeight = tabBarRows(shownTabs, tabCounts, contentWidth);
  // Server details will be flexible - calculate remaining space for content
  const availableHeight = dimensions.height - headerHeight - tabsHeight;
  // Reserve space for server details (will grow as needed, but we'll use flexGrow)
  const serverDetailsMinHeight = 3;
  const contentHeight = availableHeight - serverDetailsMinHeight;

  // Which pane of the active tab holds focus, as each tab's `focusedPane` prop
  // names it. Computed once per render rather than restated at every tab.
  const tabContentPane = focusedPaneFor(
    focus,
    "tabContentList",
    "tabContentDetails",
    "list",
  );
  const messagesPane = focusedPaneFor(
    focus,
    "messagesList",
    "messagesDetail",
    "messages",
  );
  const requestsPane = focusedPaneFor(
    focus,
    "requestsList",
    "requestsDetail",
    "requests",
  );

  // A tab's `onCountChange`: records its item count for the tab bar.
  const tabCountSetter = (tab: keyof typeof tabCounts) => (count: number) =>
    setTabCounts((prev) => ({ ...prev, [tab]: count }));

  // A test modal's `onAuthRecoveryRequired`: hand the error to the shared
  // recovery flow, then close the modal that raised it.
  const recoverAuthAndClose =
    (closeModal: (none: null) => void) =>
    (error: AuthRecoveryRequiredError) => {
      onAuthRecoveryRequired(error);
      closeModal(null);
    };

  // AuthTab's `onAuthorizeStepUp`: run the pending step-up challenge —
  // through EMA when the server is enterprise-managed, otherwise the
  // interactive OAuth flow — and report the outcome on the Auth tab.
  const handleAuthorizeStepUp = () => {
    if (!pendingStepUp || !selectedInspectorClient) return;
    const { challenge, authorizationUrl, enterpriseManaged } = pendingStepUp;
    setPendingStepUp(null);
    setOauthStatus("authenticating");
    // void: a key handler cannot await; this IIFE owns its failures.
    void (async () => {
      try {
        if (enterpriseManaged) {
          const outcome = await selectedInspectorClient.handleAuthChallenge(
            challenge,
            { confirmedStepUp: true },
          );
          if (outcome.kind === "satisfied") {
            await disconnectInspector().catch(() => {});
            await connectInspector();
            setOauthStatus("idle");
            setOauthMessage(
              "Step-up authorization succeeded. Retry your action.",
            );
            setOauthRevision((n) => n + 1);
            return;
          }
          if (outcome.kind === "interactive") {
            const oauthResult = await runOAuthAuthentication({
              challenge: outcome.challenge,
              authorizationUrl: outcome.authorizationUrl,
            });
            if (
              oauthResult === "success" ||
              oauthResult === "already_authorized"
            ) {
              setOauthStatus("idle");
              setOauthMessage(
                "Step-up authorization succeeded. Retry your action.",
              );
            } else if (oauthResult === "skipped") {
              setOauthStatus("idle");
              setOauthMessage("OAuth already in progress.");
            }
            return;
          }
          if (outcome.kind === "failed") {
            setOauthStatus("error");
            setOauthMessage(
              emaStepUpFailureMessage(errorMessage(outcome.error)),
            );
            return;
          }
          setOauthStatus("idle");
          setOauthMessage(
            "Step-up authorization succeeded. Retry your action.",
          );
          return;
        }
        const oauthResult = await runOAuthAuthentication({
          challenge,
          authorizationUrl,
        });
        if (oauthResult === "success" || oauthResult === "already_authorized") {
          setOauthStatus("idle");
          setOauthMessage(
            "Step-up authorization succeeded. Retry your action.",
          );
        } else if (oauthResult === "skipped") {
          setOauthStatus("idle");
          setOauthMessage("OAuth already in progress.");
        }
      } catch (authErr) {
        const authMsg = errorMessage(authErr);
        setOauthStatus("error");
        setOauthMessage(authMsg);
      }
    })();
  };

  // AuthTab's `onCancelStepUp`: drop the pending challenge and say so.
  const handleCancelStepUp = () => {
    setPendingStepUp(null);
    setOauthMessage("Authorization cancelled.");
  };

  const viewResourceDetails = (
    resource: Parameters<typeof renderResourceDetails>[0],
  ) =>
    setDetailsModal({
      title: `Resource: ${"uri" in resource ? resource.name || resource.uri || "Unknown" : "Resource content"}`,
      content: renderResourceDetails(resource),
      copyText: toCopyText(resource),
    });

  const viewTaskDetails = (task: Task, result: CallToolResult | null) =>
    setDetailsModal({
      title: `Task: ${task.taskId}`,
      content: renderTaskDetails(task, result),
      copyText: toCopyText(result === null ? task : { task, result }),
    });

  const viewMessageDetails = (message: MessageEntry) =>
    setDetailsModal({
      title: `Message: ${messageDetailsLabel(message)}`,
      content: renderMessageDetails(message),
      copyText: toCopyText(message),
    });

  const getStatusColor = (status: string) => {
    switch (status) {
      case "connected":
        return "green";
      case "connecting":
      case "authorization pending":
        return "yellow";
      case "error":
        return "red";
      default:
        return "gray";
    }
  };

  const getStatusSymbol = (status: string) => {
    switch (status) {
      case "connected":
        return "●";
      case "connecting":
      case "authorization pending":
        return "◐";
      case "error":
        return "✗";
      default:
        return "○";
    }
  };

  return (
    <Box
      flexDirection="column"
      width={dimensions.width}
      height={dimensions.height}
    >
      {/* Header row across the top */}
      <Box
        width={dimensions.width}
        height={headerHeight}
        borderStyle="single"
        borderTop={false}
        borderLeft={false}
        borderRight={false}
        paddingX={1}
        justifyContent="space-between"
        alignItems="center"
      >
        {/* On a narrow terminal only the description gives way: wrapped, it
            spilled into the border row and squeezed the version out. */}
        <Box flexShrink={1} overflow="hidden">
          <Box flexShrink={0}>
            <Text bold color="cyan">
              {APP_NAME}
            </Text>
          </Box>
          <Text dimColor wrap="truncate-end">
            {" "}
            - {APP_DESCRIPTION}
          </Text>
        </Box>
        <Box flexShrink={0} marginLeft={1}>
          <Text dimColor>v{APP_VERSION}</Text>
        </Box>
      </Box>

      {/* Main content area */}
      <Box
        flexDirection="row"
        height={availableHeight + tabsHeight}
        width={dimensions.width}
      >
        {/* Left column - Server list */}
        <Box
          width={serverListWidth}
          height={availableHeight + tabsHeight}
          borderStyle="single"
          borderTop={false}
          borderBottom={false}
          borderLeft={false}
          borderRight={true}
          flexDirection="column"
          paddingX={1}
        >
          <Box marginTop={1} marginBottom={1}>
            <Text
              bold
              backgroundColor={focus === "serverList" ? "yellow" : undefined}
            >
              MCP Servers
            </Text>
          </Box>
          <Box flexDirection="column" flexGrow={1}>
            {serverNames.map((serverName) => {
              const isSelected = selectedServer === serverName;
              return (
                <Box key={serverName} paddingY={0}>
                  <Text>
                    {isSelected ? "▶ " : "  "}
                    {serverName}
                  </Text>
                </Box>
              );
            })}
          </Box>

          {/* Fixed footer */}
          <Box
            flexShrink={0}
            height={1}
            justifyContent="center"
            backgroundColor="gray"
          >
            <Text bold color="white">
              ? help · ESC exit
            </Text>
          </Box>
        </Box>

        {/* Right column - Server details, Tabs and content */}
        <Box
          flexGrow={1}
          height={availableHeight + tabsHeight}
          flexDirection="column"
        >
          {/* Server Details - Flexible height */}
          <Box
            width={contentWidth}
            borderStyle="single"
            borderTop={false}
            borderLeft={false}
            borderRight={false}
            borderBottom={true}
            paddingX={1}
            paddingY={1}
            flexDirection="column"
            flexShrink={0}
          >
            <Box flexDirection="column">
              <Box
                flexDirection="row"
                justifyContent="space-between"
                alignItems="center"
              >
                <Text bold color="cyan">
                  {selectedServer}
                </Text>
                <Box flexDirection="row" alignItems="center" gap={1}>
                  {currentServerState && (
                    <>
                      <Text color={getStatusColor(headerStatus)}>
                        {getStatusSymbol(headerStatus)} {headerStatus}
                      </Text>
                      <Text> </Text>
                      {(currentServerState?.status === "disconnected" ||
                        currentServerState?.status === "error") && (
                        <Text color="cyan" bold>
                          [<Text underline>C</Text>onnect]
                        </Text>
                      )}
                      {(currentServerState?.status === "connected" ||
                        currentServerState?.status === "connecting") && (
                        <Text color="red" bold>
                          [<Text underline>D</Text>isconnect]
                        </Text>
                      )}
                    </>
                  )}
                </Box>
              </Box>
              {oauthStatus === "authenticating" && (
                <Box marginTop={1}>
                  <Text dimColor>OAuth: authenticating…</Text>
                </Box>
              )}
              {oauthStatus === "error" && oauthMessage && (
                <Box marginTop={1}>
                  <Text color="red">OAuth: {oauthMessage}</Text>
                </Box>
              )}
              {disconnectError && (
                <Box marginTop={1}>
                  <Text color="red">Disconnect failed: {disconnectError}</Text>
                </Box>
              )}
            </Box>
          </Box>

          {/* Tabs */}
          <Tabs
            activeTab={activeTab}
            onTabChange={setActiveTab}
            width={contentWidth}
            counts={tabCounts}
            focused={focus === "tabs"}
            showAuth={
              !!(
                selectedServer &&
                selectedServerConfig &&
                isOAuthCapableServerConfig(selectedServerConfig)
              )
            }
            showLogging={
              selectedServer && inspectorClients[selectedServer]
                ? inspectorClients[selectedServer].getServerType() === "stdio"
                : false
            }
            showSkills={showSkillsTab}
            showSubscriptions={showSubscriptionsTab}
            showTasks={showTasksTab}
            showEvents={showEventsTab}
            showRequests={
              selectedServer && inspectorClients[selectedServer]
                ? (() => {
                    const serverType =
                      inspectorClients[selectedServer].getServerType();
                    return (
                      serverType === "sse" || serverType === "streamable-http"
                    );
                  })()
                : false
            }
          />

          {/* Tab Content */}
          <Box
            flexGrow={1}
            minHeight={6}
            width={contentWidth}
            borderTop={false}
            borderLeft={false}
            borderRight={false}
            borderBottom={false}
          >
            {activeTab === "info" && (
              <InfoTab
                serverName={selectedServer}
                serverConfig={selectedServerConfig}
                serverSettings={selectedServerEntry?.settings ?? null}
                serverState={currentServerState}
                width={contentWidth}
                height={contentHeight}
                focused={
                  (focus === "tabContentList" ||
                    focus === "tabContentDetails") &&
                  !rootsModalOpen
                }
                roots={advertisedRoots}
                serverCard={showServerCard ? serverCardState : undefined}
                onRefreshServerCard={
                  showServerCard ? refreshServerCard : undefined
                }
                onEditRoots={
                  selectedInspectorClient
                    ? () => setRootsModalOpen(true)
                    : undefined
                }
              />
            )}
            {activeTab === "auth" &&
            selectedServer &&
            selectedServerConfig &&
            isOAuthCapableServerConfig(selectedServerConfig) ? (
              <AuthTab
                serverName={selectedServer}
                serverConfig={selectedServerConfig}
                inspectorClient={selectedInspectorClient}
                oauthStatus={oauthStatus}
                oauthMessage={oauthMessage}
                oauthMessageTone={oauthMessageTone}
                oauthRevision={oauthRevision}
                pendingStepUp={
                  pendingStepUp?.serverName === selectedServer
                    ? {
                        challenge: pendingStepUp.challenge,
                        authorizationScopes:
                          pendingStepUp.challenge.authorizationScopes,
                        enterpriseManaged: pendingStepUp.enterpriseManaged,
                      }
                    : null
                }
                onAuthorizeStepUp={handleAuthorizeStepUp}
                onCancelStepUp={handleCancelStepUp}
                width={contentWidth}
                height={contentHeight}
                focused={
                  focus === "tabContentList" || focus === "tabContentDetails"
                }
                // Passed directly, NOT wrapped in a `void`-ing arrow: AuthTab
                // awaits this to hold its pending state, keep its repeat lock,
                // and route a rejection to the failure line. Dropping the
                // promise here would resolve it instantly and make all three
                // inert while revocation was still running (#2144).
                onClearOAuth={handleClearOAuth}
                connectionStatus={inspectorStatus}
                dpop={selectedDpop}
                onToggleDpop={handleToggleDpop}
              />
            ) : null}
            {activeTab === "resources" &&
            currentServerState?.status === "connected" &&
            selectedInspectorClient ? (
              <ResourcesTab
                key={`resources-${selectedServer}`}
                onFilterEditingChange={setListFilterEditing}
                onFilterEscapeClaimChange={setListFilterClaimsEscape}
                resources={currentServerState.resources}
                resourceTemplates={currentServerState.resourceTemplates}
                inspectorClient={selectedInspectorClient}
                width={contentWidth}
                height={contentHeight}
                onCountChange={tabCountSetter("resources")}
                focusedPane={tabContentPane}
                onViewDetails={viewResourceDetails}
                onFetchResource={() => {
                  // Resource fetching is handled internally by ResourcesTab
                  // This callback is just for triggering the fetch
                }}
                onFetchTemplate={(template) => {
                  setResourceTestModal({
                    template,
                    inspectorClient: selectedInspectorClient,
                  });
                }}
                onAuthRecoveryRequired={onAuthRecoveryRequired}
                modalOpen={
                  !!(
                    toolTestModal ||
                    resourceTestModal ||
                    promptTestModal ||
                    detailsModal
                  )
                }
              />
            ) : activeTab === "subscriptions" &&
              showSubscriptionsTab &&
              selectedInspectorClient ? (
              <SubscriptionsTab
                key={`subscriptions-${selectedServer}`}
                resources={managedResources}
                subscriptions={resourceSubscriptions}
                streamState={subscriptionStreamState}
                messages={inspectorMessages}
                inspectorClient={selectedInspectorClient}
                width={contentWidth}
                height={contentHeight}
                focusedPane={tabContentPane}
                modalOpen={!!detailsModal}
                onAuthRecoveryRequired={onAuthRecoveryRequired}
              />
            ) : activeTab === "tasks" &&
              showTasksTab &&
              selectedInspectorClient ? (
              <TasksTab
                key={`tasks-${selectedServer}`}
                tasks={requestorTasks}
                inspectorClient={selectedInspectorClient}
                width={contentWidth}
                height={contentHeight}
                focusedPane={tabContentPane}
                modalOpen={!!detailsModal}
                onRefresh={refreshRequestorTasks}
                onClearCompleted={clearCompletedRequestorTasks}
                onViewDetails={viewTaskDetails}
                onAuthRecoveryRequired={onAuthRecoveryRequired}
              />
            ) : activeTab === "events" &&
              showEventsTab &&
              selectedEventSubscriptionsState ? (
              <EventsTab
                key={`events-${selectedServer}`}
                eventTypes={eventTypes}
                subscriptions={eventSubscriptions}
                log={eventLog}
                loadError={eventTypesError}
                width={contentWidth}
                height={contentHeight}
                focusedPane={tabContentPane}
                modalOpen={!!(eventSubscribeModal || detailsModal)}
                onSubscribe={setEventSubscribeModal}
                onStop={(ids) =>
                  stopSubscriptions(selectedEventSubscriptionsState, ids)
                }
                onClearLog={() => selectedEventSubscriptionsState.clearLog()}
              />
            ) : activeTab === "skills" &&
              currentServerState?.status === "connected" &&
              selectedInspectorClient ? (
              <SkillsTab
                key={`skills-${selectedServer}`}
                onFilterEditingChange={setListFilterEditing}
                onFilterEscapeClaimChange={setListFilterClaimsEscape}
                skills={managedSkills}
                pageCount={managedSkillsPageCount}
                loadError={managedSkillsError}
                inspectorClient={selectedInspectorClient}
                width={contentWidth}
                height={contentHeight}
                focusedPane={tabContentPane}
                onAuthRecoveryRequired={onAuthRecoveryRequired}
                modalOpen={
                  !!(
                    toolTestModal ||
                    resourceTestModal ||
                    promptTestModal ||
                    detailsModal
                  )
                }
              />
            ) : activeTab === "prompts" &&
              currentServerState?.status === "connected" &&
              selectedInspectorClient ? (
              <PromptsTab
                key={`prompts-${selectedServer}`}
                onFilterEditingChange={setListFilterEditing}
                onFilterEscapeClaimChange={setListFilterClaimsEscape}
                prompts={currentServerState.prompts}
                inspectorClient={selectedInspectorClient}
                width={contentWidth}
                height={contentHeight}
                onCountChange={tabCountSetter("prompts")}
                focusedPane={tabContentPane}
                onViewDetails={(prompt) =>
                  setDetailsModal({
                    title: `Prompt: ${prompt.name || "Unknown"}`,
                    content: renderPromptDetails(prompt),
                    copyText: toCopyText(prompt),
                  })
                }
                onFetchPrompt={(prompt) => {
                  setPromptTestModal({
                    prompt,
                    inspectorClient: selectedInspectorClient,
                  });
                }}
                onAuthRecoveryRequired={onAuthRecoveryRequired}
                modalOpen={
                  !!(
                    toolTestModal ||
                    resourceTestModal ||
                    promptTestModal ||
                    detailsModal
                  )
                }
              />
            ) : activeTab === "tools" &&
              currentServerState?.status === "connected" &&
              selectedInspectorClient ? (
              <ToolsTab
                key={`tools-${selectedServer}`}
                onFilterEditingChange={setListFilterEditing}
                onFilterEscapeClaimChange={setListFilterClaimsEscape}
                tools={currentServerState.tools}
                isConnected={inspectorStatus === "connected"}
                width={contentWidth}
                height={contentHeight}
                onCountChange={tabCountSetter("tools")}
                focusedPane={tabContentPane}
                onTestTool={(tool) =>
                  setToolTestModal({
                    tool,
                    inspectorClient: selectedInspectorClient,
                  })
                }
                onViewDetails={(tool) =>
                  setDetailsModal({
                    title: `Tool: ${tool.name || "Unknown"}`,
                    content: renderToolDetails(tool),
                    copyText: toCopyText(tool),
                  })
                }
                modalOpen={!!(toolTestModal || detailsModal)}
              />
            ) : activeTab === "messages" && selectedInspectorClient ? (
              <HistoryTab
                serverName={selectedServer}
                messages={inspectorMessages}
                width={contentWidth}
                height={contentHeight}
                onCountChange={tabCountSetter("messages")}
                focusedPane={messagesPane}
                modalOpen={!!(toolTestModal || detailsModal)}
                onViewDetails={viewMessageDetails}
              />
            ) : activeTab === "requests" &&
              selectedInspectorClient &&
              (inspectorStatus === "connected" ||
                inspectorFetchRequests.length > 0) ? (
              <RequestsTab
                serverName={selectedServer}
                requests={inspectorFetchRequests}
                width={contentWidth}
                height={contentHeight}
                onCountChange={tabCountSetter("requests")}
                focusedPane={requestsPane}
                modalOpen={!!(toolTestModal || detailsModal)}
                onViewDetails={(request) => {
                  setDetailsModal({
                    title: `Request: ${request.method} ${request.url}`,
                    content: renderRequestDetails(request),
                    copyText: toCopyText(request),
                  });
                }}
              />
            ) : activeTab === "logging" && selectedInspectorClient ? (
              <NotificationsTab
                stderrLogs={inspectorStderrLogs}
                width={contentWidth}
                height={contentHeight}
                onCountChange={tabCountSetter("logging")}
                focused={
                  focus === "tabContentList" || focus === "tabContentDetails"
                }
              />
            ) : null}
          </Box>
        </Box>
      </Box>

      {/* Tool Test Modal - rendered at App level for full screen overlay */}
      {toolTestModal && (
        <ToolTestModal
          tool={toolTestModal.tool}
          inspectorClient={toolTestModal.inspectorClient}
          width={dimensions.width}
          height={dimensions.height}
          onClose={() => setToolTestModal(null)}
          inputActive={!pendingRequestOpen}
          onAuthRecoveryRequired={recoverAuthAndClose(setToolTestModal)}
        />
      )}

      {/* Resource Test Modal - rendered at App level for full screen overlay */}
      {resourceTestModal && (
        <ResourceTestModal
          template={resourceTestModal.template}
          inspectorClient={resourceTestModal.inspectorClient}
          width={dimensions.width}
          height={dimensions.height}
          onClose={() => setResourceTestModal(null)}
          inputActive={!pendingRequestOpen}
          onAuthRecoveryRequired={recoverAuthAndClose(setResourceTestModal)}
        />
      )}

      {promptTestModal && (
        <PromptTestModal
          prompt={promptTestModal.prompt}
          inspectorClient={promptTestModal.inspectorClient}
          width={dimensions.width}
          height={dimensions.height}
          onClose={() => setPromptTestModal(null)}
          inputActive={!pendingRequestOpen}
          onAuthRecoveryRequired={recoverAuthAndClose(setPromptTestModal)}
        />
      )}

      {/* Keybinding help (#2436) - rendered at App level for full screen overlay */}
      {helpOpen && (
        <HelpOverlay
          sections={keybindingSections(activeTab, shownTabs)}
          width={dimensions.width}
          height={dimensions.height}
          onClose={() => setHelpOpen(false)}
          inputActive={!pendingRequestOpen}
        />
      )}

      {/* Events subscribe dialog (#3032) - full screen overlay */}
      {eventSubscribeModal && selectedEventSubscriptionsState && (
        <EventSubscribeModal
          eventType={eventSubscribeModal}
          width={dimensions.width}
          height={dimensions.height}
          onSubscribe={(eventType, mode, args) => {
            selectedEventSubscriptionsState.subscribe(eventType, {
              mode,
              arguments: args,
            });
          }}
          onClose={() => setEventSubscribeModal(null)}
          inputActive={!pendingRequestOpen}
        />
      )}

      {/* Roots editor (#2432) - rendered at App level for full screen overlay */}
      {rootsModalOpen && (
        <RootsModal
          roots={advertisedRoots}
          inspectorClient={selectedInspectorClient}
          connected={inspectorStatus === "connected"}
          width={dimensions.width}
          height={dimensions.height}
          onClose={() => setRootsModalOpen(false)}
          inputActive={!pendingRequestOpen}
        />
      )}

      {/* Details Modal - rendered at App level for full screen overlay. Held
          back while the help is open: one can arrive asynchronously (a
          no-argument prompt fetch completing), and both overlays would then
          take the same Esc. It appears once the help closes (Copilot). */}
      {detailsModal && !helpOpen && (
        <DetailsModal
          title={detailsModal.title}
          content={detailsModal.content}
          width={dimensions.width}
          height={dimensions.height}
          onClose={() => setDetailsModal(null)}
          copyText={detailsModal.copyText}
          inputActive={!pendingRequestOpen}
        />
      )}

      {/* Pending sampling / elicitation request (#2829) - rendered last so it
          draws above every other overlay; App holds their keys off while it
          is open. */}
      <PendingRequestModal
        pendingSamples={pendingSamples}
        pendingElicitations={pendingElicitations}
        inspectorClient={selectedInspectorClient}
        width={dimensions.width}
        height={dimensions.height}
      />
    </Box>
  );
}

export default App;
