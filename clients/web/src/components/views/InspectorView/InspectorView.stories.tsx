import type {
  InitializeResult,
  Prompt,
  Resource,
  ResourceTemplateType as ResourceTemplate,
  Task,
  Tool,
} from "@modelcontextprotocol/client";
import type { AppBridge } from "@modelcontextprotocol/ext-apps/app-bridge";
import type {
  FetchRequestEntry,
  InspectorResourceSubscription,
  MessageEntry,
  ServerEntry,
  StderrLogEntry,
} from "@inspector/core/mcp/types.js";
import type { Meta, StoryObj } from "@storybook/react-vite";
import { useState } from "react";
import { expect, fn } from "storybook/test";
import { InspectorView } from "./InspectorView";
import type {
  AppsPanelProps,
  ConnectionProps,
  ConsolePanelProps,
  LogsPanelProps,
  NetworkPanelProps,
  PromptsPanelProps,
  ProtocolPanelProps,
  ResourcesPanelProps,
  ServerListProps,
  ShellProps,
  SkillsPanelProps,
  TasksPanelProps,
  ToolsPanelProps,
} from "./types";
import { noopPagination } from "../../../test/fixtures/pagination";
import {
  EMPTY_TOOLS_UI,
  EMPTY_APPS_UI,
  EMPTY_PROMPTS_UI,
  EMPTY_RESOURCES_UI,
  EMPTY_SKILLS_UI,
  EMPTY_TASKS_UI,
  EMPTY_LOGS_UI,
  EMPTY_PROTOCOL_UI,
  EMPTY_NETWORK_UI,
  EMPTY_CONSOLE_UI,
} from "../../screens/screenUiState";
import { mixedEntries as demoLogs } from "../../screens/LoggingScreen/LoggingScreen.fixtures";
import { longToolList as demoRegularTools } from "../../screens/ToolsScreen/ToolsScreen.fixtures";
import { SUN_ICON_SVG } from "../../../test/fixtures/storyIcons";
import type { TaskProgress } from "../../groups/TaskCard/TaskCard";
import type { BridgeFactory } from "../../elements/AppRenderer/AppRenderer";
import { partialMock } from "@inspector/core/__tests__/partialMock.js";

// Stories never drive a real MCP App bridge — render the iframe stage with
// a no-op factory so the AppsScreen mounts without trying to postMessage to
// a real sandbox.
const noopBridgeFactory: BridgeFactory = () =>
  partialMock<AppBridge>({
    sendToolInput: async () => {},
    sendToolResult: async () => {},
    sendToolCancelled: async () => {},
    teardownResource: async () => ({}),
    close: async () => {},
    // Partial mock: implements only the `AppBridge` members the view exercises;
    // the double cast bridges the deliberately-incomplete shape.
  });

// MCP App tools — `isAppTool` detects these via `_meta.ui.resourceUri`,
// so they get filtered into the Apps tab while still appearing on Tools.
const demoApps: Tool[] = [
  {
    name: "get-cohort-data",
    title: "Cohort Data",
    description: "Cohort retention heatmap with adjustable period and metric.",
    inputSchema: {
      type: "object",
      properties: {
        metric: { type: "string", description: "retention | engagement" },
        periodType: { type: "string", description: "daily | weekly | monthly" },
        cohortCount: { type: "number", description: "Cohorts to render" },
        maxPeriods: { type: "number", description: "Periods per cohort" },
      },
      required: ["metric", "periodType"],
    },
    _meta: { ui: { resourceUri: "ui://apps/cohort-heatmap" } },
  },
  {
    name: "weather-widget",
    title: "Weather Widget",
    description: "Live weather and a five-day forecast for any city.",
    icons: [{ src: SUN_ICON_SVG, mimeType: "image/svg+xml" }],
    inputSchema: {
      type: "object",
      properties: {
        city: { type: "string", description: "City name" },
      },
      required: ["city"],
    },
    _meta: { ui: { resourceUri: "ui://apps/weather" } },
  },
  {
    name: "ops-dashboard",
    title: "Ops Dashboard",
    description: "Current operational status across services.",
    inputSchema: { type: "object" },
    _meta: { ui: { resourceUri: "ui://apps/ops" } },
  },
];

const demoTools: Tool[] = [...demoApps, ...demoRegularTools];

const demoServers: ServerEntry[] = [
  {
    id: "5e8c3d1f-2a4b-4c6d-8e7f-1a2b3c4d5e6f",
    name: "Local Dev Server",
    config: {
      command:
        "npx -y @modelcontextprotocol/server-filesystem /home/user/projects",
    },
    info: { name: "Local Dev Server", version: "1.2.0" },
    connection: { status: "disconnected" },
  },
  {
    id: "b3a7c1d2-9f8e-4a5b-bc6d-7e8f9a0b1c2d",
    name: "Legacy Events Server",
    config: { type: "sse", url: "https://legacy-events.example.com/mcp" },
    info: { name: "Legacy Events Server", version: "0.9.1" },
    connection: { status: "disconnected" },
  },
  {
    id: "c4d5e6f7-8a9b-4c0d-9e1f-2a3b4c5d6e7f",
    name: "Remote API Server",
    config: { type: "streamable-http", url: "https://api.example.com/mcp" },
    info: { name: "Remote API Server", version: "2.0.0" },
    connection: { status: "disconnected" },
  },
];

const demoPrompts: Prompt[] = [
  {
    name: "summarize",
    description: "Summarize the given text into key points",
  },
  {
    name: "translate",
    description: "Translate text from one language to another",
    arguments: [
      { name: "text", required: true, description: "The text to translate" },
      {
        name: "targetLanguage",
        required: true,
        description: "Target language code",
      },
    ],
  },
  { name: "code-review", description: "Review code for issues" },
  { name: "refactor" },
];

const demoResources: Resource[] = [
  {
    name: "config.json",
    uri: "file:///config.json",
    annotations: { audience: ["user"], priority: 0.8 },
  },
  { name: "README.md", uri: "file:///README.md" },
  {
    name: "schema.sql",
    uri: "file:///schema.sql",
    annotations: { priority: 0.5 },
  },
  { name: "package.json", uri: "file:///package.json" },
];

const demoResourceTemplates: ResourceTemplate[] = [
  { name: "User Profile", uriTemplate: "file:///users/{userId}/profile" },
  {
    name: "Table Row",
    title: "Database Table Row",
    uriTemplate: "db://tables/{tableName}/rows/{rowId}",
  },
];

const demoSubscriptions: InspectorResourceSubscription[] = [
  {
    resource: { name: "config.json", uri: "file:///config.json" },
    lastUpdated: new Date("2026-03-17T10:30:00Z"),
  },
];

const demoTasks: Task[] = [
  {
    taskId: "d0b22eba71fa36229ce5c4dfadeaa7de",
    status: "working",
    ttl: 300000,
    createdAt: "2026-03-29T20:18:20Z",
    lastUpdatedAt: "2026-03-29T20:18:22Z",
    statusMessage: "Processing records 650 of 1000...",
  },
  {
    taskId: "d487b49aa39023d907b5a2a5b506cb3",
    status: "completed",
    ttl: 300000,
    createdAt: "2026-03-29T20:16:47Z",
    lastUpdatedAt: "2026-03-29T20:16:49Z",
  },
  {
    taskId: "e6ebffd9cca84ddd1646d3c579a4d453",
    status: "failed",
    ttl: 300000,
    createdAt: "2026-03-29T20:17:27Z",
    lastUpdatedAt: "2026-03-29T20:17:57Z",
    statusMessage: "Timeout waiting for tool response after 30s",
  },
];

const demoProgressByTaskId: Record<string, TaskProgress> = {
  d0b22eba71fa36229ce5c4dfadeaa7de: {
    progress: 650,
    total: 1000,
    message: "Processing records 650 of 1000...",
  },
};

const demoHistory: MessageEntry[] = [
  {
    id: "req-1",
    timestamp: new Date("2026-03-17T10:00:00Z"),
    direction: "request",
    message: {
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: {
        name: "send_message",
        arguments: { message: "Hello, world!" },
      },
    },
    response: {
      jsonrpc: "2.0",
      id: 1,
      result: {
        content: [{ type: "text", text: "Message sent successfully" }],
      },
    },
    duration: 120,
  },
  {
    id: "req-2",
    timestamp: new Date("2026-03-17T10:01:00Z"),
    direction: "request",
    message: {
      jsonrpc: "2.0",
      id: 2,
      method: "resources/read",
      params: { uri: "file:///config.json" },
    },
    response: {
      jsonrpc: "2.0",
      id: 2,
      result: { contents: [{ uri: "file:///config.json", text: "{}" }] },
    },
    duration: 45,
  },
  {
    id: "req-3",
    timestamp: new Date("2026-03-17T10:02:00Z"),
    direction: "request",
    message: {
      jsonrpc: "2.0",
      id: 3,
      method: "tools/call",
      params: { name: "delete_records", arguments: { ids: [1, 2, 3] } },
    },
    response: {
      jsonrpc: "2.0",
      id: 3,
      error: { code: -32000, message: "Permission denied" },
    },
    duration: 350,
  },
];

const demoNetwork: FetchRequestEntry[] = [
  {
    id: "fetch-1",
    timestamp: new Date("2026-03-17T10:00:00Z"),
    method: "POST",
    url: "https://example.com/mcp",
    requestHeaders: {
      "content-type": "application/json",
      "x-test": "hello",
    },
    requestBody: '{"jsonrpc":"2.0","method":"initialize","id":1}',
    responseStatus: 200,
    responseStatusText: "OK",
    responseHeaders: { "content-type": "application/json" },
    responseBody: '{"jsonrpc":"2.0","id":1,"result":{}}',
    duration: 45,
    category: "transport",
  },
  {
    id: "fetch-2",
    timestamp: new Date("2026-03-17T10:00:05Z"),
    method: "POST",
    url: "https://example.com/oauth/token",
    requestHeaders: { "content-type": "application/x-www-form-urlencoded" },
    requestBody: "grant_type=authorization_code&code=abc",
    responseStatus: 200,
    responseStatusText: "OK",
    responseHeaders: { "content-type": "application/json" },
    responseBody: '{"access_token":"x","token_type":"bearer"}',
    duration: 120,
    category: "auth",
  },
];

// Captured stdio stderr (the Console screen). Mirrors a failed `python -m
// mcp_server_time` launch so the Connection Error story shows a real diagnostic.
const demoStderr: StderrLogEntry[] = [
  {
    timestamp: new Date("2026-03-17T10:00:00Z"),
    message:
      "/opt/homebrew/opt/python@3.13/bin/python3.13: No module named mcp_server_time",
  },
];

// Advertise every primitive capability so the Connected story shows the full
// tab list — each header tab is gated on the matching capability field (#1516).
const demoInitializeResult: InitializeResult = {
  protocolVersion: "2025-06-18",
  capabilities: {
    tools: {},
    prompts: {},
    resources: {},
    logging: {},
    tasks: {},
  },
  serverInfo: { name: "Local Dev Server", version: "1.2.0" },
};

// One constant per domain bundle, so a story can override a single field
// without replacing its whole bundle — Storybook merges args only at the top
// level, and each of these IS one top-level arg now (#2130).
const shellArgs: ShellProps = {
  activeTab: "Servers",
  onActiveTabChange: fn(),
  onToggleTheme: fn(),
  onOpenClientSettings: fn(),
  onOpenActiveSessions: fn(),
};

// Stories default to "disconnected"; per-story overrides drive the connected /
// error narratives.
const connectionArgs: ConnectionProps = {
  activeServer: undefined,
  connectionStatus: "disconnected",
  initializeResult: undefined,
  latencyMs: undefined,
  onToggleConnection: fn(),
  onDisconnect: fn(),
};

// Callbacks are wired to storybook spies so play functions can assert on
// dispatch. Real wiring routes these to InspectorClient methods (the app shell
// at clients/web/src/App.tsx).
const serversArgs: ServerListProps = {
  servers: demoServers,
  onServerAdd: fn(),
  onServerImportConfig: fn(),
  onServerImportJson: fn(),
  onServerImportCard: fn(),
  onServerExport: fn(),
  onConnectionInfo: fn(),
  onServerSettings: fn(),
  onServerEdit: fn(),
  onServerClone: fn(),
  onServerRemove: fn(),
  onServerReorder: fn(),
};

const toolsArgs: ToolsPanelProps = {
  tools: demoTools,
  toolsListChanged: false,
  toolsUi: EMPTY_TOOLS_UI,
  toolsPagination: noopPagination,
  serverSupportsTaskToolCalls: false,
  onToolsUiChange: fn(),
  onCallTool: fn(),
  onRefreshTools: fn(),
};

const promptsArgs: PromptsPanelProps = {
  prompts: demoPrompts,
  promptsListChanged: false,
  promptsUi: EMPTY_PROMPTS_UI,
  promptsPagination: noopPagination,
  onPromptsUiChange: fn(),
  onGetPrompt: fn(),
  onRefreshPrompts: fn(),
};

const resourcesArgs: ResourcesPanelProps = {
  resources: demoResources,
  resourceTemplates: demoResourceTemplates,
  subscriptions: demoSubscriptions,
  resourcesListChanged: false,
  resourcesUi: EMPTY_RESOURCES_UI,
  resourcesPagination: noopPagination,
  onResourcesUiChange: fn(),
  onReadResource: fn(),
  onSubscribeResource: fn(),
  onUnsubscribeResource: fn(),
  onRefreshResources: fn(),
};

const appsArgs: AppsPanelProps = {
  appsUi: EMPTY_APPS_UI,
  sandboxPath: "about:blank",
  bridgeFactory: noopBridgeFactory,
  appRendererRef: { current: null },
  onAppsUiChange: fn(),
  onSelectApp: fn(),
  onOpenApp: fn(),
  onCloseApp: fn(),
  onAppError: fn(),
  onRefreshApps: fn(),
};

const skillsArgs: SkillsPanelProps = {
  skillsSessionKey: "story-session",
  skills: [],
  skillsPageCount: 0,
  skillsUi: EMPTY_SKILLS_UI,
  onSkillsUiChange: fn(),
  onRefreshSkills: fn(),
  onReadSkillFile: fn(async () => ({ text: "" })),
  onGetSkill: fn(async (uri: string) => ({
    uri,
    frontmatter: {},
    resources: [],
  })),
};

const tasksArgs: TasksPanelProps = {
  tasks: demoTasks,
  progressByTaskId: demoProgressByTaskId,
  tasksUi: EMPTY_TASKS_UI,
  onTasksUiChange: fn(),
  onCancelTask: fn(),
  onClearCompletedTasks: fn(),
  onRefreshTasks: fn(),
};

const logsArgs: LogsPanelProps = {
  logs: demoLogs,
  logsUi: EMPTY_LOGS_UI,
  currentLogLevel: "info",
  onSetLogLevel: fn(),
  onLogsUiChange: fn(),
  onClearLogs: fn(),
  onExportLogs: fn(),
};

const protocolArgs: ProtocolPanelProps = {
  protocol: demoHistory,
  protocolUi: EMPTY_PROTOCOL_UI,
  onProtocolUiChange: fn(),
  onClearProtocol: fn(),
  onExportProtocol: fn(),
  onClearProtocolSection: fn(),
  onExportProtocolSection: fn(),
  onReplayProtocol: fn(),
  onTogglePinProtocol: fn(),
};

const networkArgs: NetworkPanelProps = {
  network: demoNetwork,
  networkUi: EMPTY_NETWORK_UI,
  onNetworkUiChange: fn(),
  onClearNetwork: fn(),
  onExportNetwork: fn(),
};

const consoleArgs: ConsolePanelProps = {
  stderrLogs: demoStderr,
  consoleUi: EMPTY_CONSOLE_UI,
  onConsoleUiChange: fn(),
  onClearConsole: fn(),
  onExportConsole: fn(),
};

const meta: Meta<typeof InspectorView> = {
  title: "Views/InspectorView",
  component: InspectorView,
  parameters: { layout: "fullscreen" },
  args: {
    shell: shellArgs,
    connection: connectionArgs,
    servers: serversArgs,
    tools: toolsArgs,
    prompts: promptsArgs,
    resources: resourcesArgs,
    apps: appsArgs,
    skills: skillsArgs,
    tasks: tasksArgs,
    logs: logsArgs,
    protocol: protocolArgs,
    network: networkArgs,
    console: consoleArgs,
  },
  render: (args) => {
    const [activeTab, setActiveTab] = useState(args.shell.activeTab);
    return (
      <InspectorView
        {...args}
        shell={{ ...args.shell, activeTab, onActiveTabChange: setActiveTab }}
      />
    );
  },
};

export default meta;
type Story = StoryObj<typeof InspectorView>;

export const Default: Story = {
  // The InspectorView shell must never scroll as a whole — only the inner
  // ScrollArea regions within each screen do. Guard the structural invariant:
  // AppShell.Main is clamped to the viewport height and clips its overflow, so
  // no amount of screen content can surface a page-level scrollbar.
  play: async ({ canvasElement }) => {
    const main = canvasElement.querySelector(".mantine-AppShell-main");
    if (!(main instanceof HTMLElement)) {
      throw new Error("AppShell main not found");
    }
    await expect(getComputedStyle(main).overflowY).toBe("hidden");
    // Clamped to the viewport (within a pixel of rounding), so the shell can't
    // grow past it and push the page into scrolling.
    await expect(main.getBoundingClientRect().height).toBeLessThanOrEqual(
      window.innerHeight + 1,
    );
  },
};

export const NoServers: Story = {
  args: {
    servers: { ...serversArgs, servers: [] },
  },
};

// A server list long enough to overflow the viewport (as in the reported
// screenshot). The shell stays clamped to the viewport and the overflow is
// confined to the inner server-grid ScrollArea — the page never scrolls.
const manyServers: ServerEntry[] = Array.from({ length: 24 }, (_, i) => ({
  id: `00000000-0000-4000-8000-${String(i).padStart(12, "0")}`,
  name: `Server ${i + 1}`,
  config: { command: `npx -y @modelcontextprotocol/server-${i + 1}` },
  info: { name: `Server ${i + 1}`, version: "1.0.0" },
  connection: { status: "disconnected" },
}));

export const ManyServers: Story = {
  args: {
    servers: { ...serversArgs, servers: manyServers },
  },
  play: async ({ canvasElement }) => {
    // Even under enough content to overflow, the shell stays viewport-clamped
    // and clips — so the page can't scroll.
    const main = canvasElement.querySelector(".mantine-AppShell-main");
    if (!(main instanceof HTMLElement)) {
      throw new Error("AppShell main not found");
    }
    await expect(getComputedStyle(main).overflowY).toBe("hidden");
    await expect(main.getBoundingClientRect().bottom).toBeLessThanOrEqual(
      window.innerHeight + 1,
    );
    // The overflow lives in the inner server-grid ScrollArea, which is actually
    // scrollable here — confirming the grid (not the page) absorbs it.
    const viewport = main.querySelector(".mantine-ScrollArea-viewport");
    if (!(viewport instanceof HTMLElement)) {
      throw new Error("server-grid scroll viewport not found");
    }
    await expect(viewport.scrollHeight).toBeGreaterThan(viewport.clientHeight);
  },
};

// Renders the connected-state shell (full tab list, ViewHeader in connected
// mode). The other tabs still render their disconnected fixtures because
// the lists are passed through as static data — that's fine for visual
// regression / storybook play function coverage.
export const Connected: Story = {
  args: {
    connection: {
      ...connectionArgs,
      activeServer: demoServers[0]!.id,
      connectionStatus: "connected",
      initializeResult: demoInitializeResult,
      latencyMs: 142,
    },
  },
};

export const ConnectionError: Story = {
  // demoServers[0] is a stdio server; a failed launch has an empty Protocol (the
  // message log clears on the error transition) and no HTTP traffic, so the
  // auto-opened column keys off the captured stderr and leads with Console —
  // the process's startup error (#1621). `erroredServerId` is the parent's
  // connect-attempt-failure signal that gates the failure column; `network: []`
  // (and empty Protocol) keep it a pure stdio failure so only Console is offered.
  args: {
    connection: {
      ...connectionArgs,
      activeServer: demoServers[0]!.id,
      erroredServerId: demoServers[0]!.id,
      connectionStatus: "error",
    },
    network: { ...networkArgs, network: [] },
    console: { ...consoleArgs, stderrLogs: demoStderr },
  },
};
