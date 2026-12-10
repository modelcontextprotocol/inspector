import { useState } from "react";
import { Card, Flex, Stack, Text } from "@mantine/core";
import type { MalformedListItem } from "@inspector/core/mcp";
import type {
  CallToolResult,
  ReadResourceResult,
  Tool,
} from "@modelcontextprotocol/client";
import type { ExcludedTool } from "@inspector/core/mcp/types.js";
import { ToolControls } from "../../groups/ToolControls/ToolControls";
import type { ListPaginationControlsProps } from "../../elements/ListPaginationControls/ListPaginationControls";
import {
  ToolDetailPanel,
  type ToolProgress,
} from "../../groups/ToolDetailPanel/ToolDetailPanel";
import { ToolResultPanel } from "../../groups/ToolResultPanel/ToolResultPanel";
import { ToolCallErrorPanel } from "../../groups/ToolResultPanel/ToolCallErrorPanel";
import { resultHasResourceLinks } from "../../groups/ToolResultPanel/toolResultUtils";
import { ToolRunHistoryPanel } from "../../groups/ToolRunHistoryPanel/ToolRunHistoryPanel";
import { LoadTestModal } from "../../groups/LoadTestModal/LoadTestModal";
import type { RunLoadTest } from "../../../lib/loadTest";
import { useStackedLayout } from "../../../hooks/useStackedLayout";
import { collectSchemaDefaults, toFormSchema } from "../../../utils/jsonUtils";
import { effectiveRunAsTask, findToolByRowKey } from "../../../utils/toolUtils";
import {
  EMPTY_TOOL_RUN_HISTORY,
  runsForTool,
  type ToolRun,
  type ToolRunHistory,
} from "../../../utils/toolRunHistory";

export interface ToolCallState {
  status: "idle" | "pending" | "ok" | "error";
  result?: CallToolResult;
  error?: string;
  /**
   * JSON-RPC error code when the call REJECTED (a thrown `ProtocolError`) rather
   * than resolving a result. SDK v2 rejects an unknown-tool call with `-32602`
   * instead of returning an `isError` result, so this drives the distinct
   * "Unknown Tool" rendering in the error panel (#1632).
   */
  errorCode?: number;
  progress?: ToolProgress;
  /** How long the settled call took, milliseconds (#2830). */
  durationMs?: number;
  /** The arguments the settled call was sent with (#2830). */
  args?: Record<string, unknown>;
}

// Selection, form values, and sidebar search — controlled by the parent (App)
// as one object so they persist across tab navigation within a live session;
// the screen unmounts on tab switch, so local state would be lost (#1414/#1417).
export interface ToolsUiState {
  /**
   * The selected row's `toolRowKey` — its position in the list plus its name,
   * not the name alone. A `tools/list` may repeat a name, and identifying the
   * selection by name highlighted every copy while the detail panel always
   * resolved the first, so the later copies could not be inspected (#2001).
   * The protocol name a `tools/call` sends still comes from the resolved tool.
   */
  selectedToolKey?: string;
  formValues: Record<string, unknown>;
  search: string;
  // Screen-level "Run as task" toggle, shared across tools (not per-tool):
  // selecting a different tool keeps the current value. Persists across tab
  // navigation like the rest of the UI state, and is only honored for the
  // selected tool when its `execution.taskSupport` is "optional" (a "required"
  // tool is always run as a task, "forbidden" never) — see ToolDetailPanel.
  runAsTask: boolean;
}

export interface ToolsScreenProps {
  tools: Tool[];
  /** Tools the SDK excluded from `tools/list` for invalid `x-mcp-header`
   * annotations (SEP-2243), shown in the sidebar with the reason (#1632). */
  excludedTools?: ExcludedTool[];
  /**
   * Entries dropped from a list result as malformed, across every list method.
   * Each list panel filters for its own and warns about them (#1909).
   */
  malformedListItems?: MalformedListItem[];
  callState?: ToolCallState;
  /**
   * Every completed call this session, per tool name (#2830). The selected
   * tool's runs are listed beside the form with Re-run and compare.
   */
  runHistory?: ToolRunHistory;
  ui: ToolsUiState;
  listChanged: boolean;
  /**
   * Whether to offer the per-call "Run as task" choice: a legacy server that
   * advertises `tasks.requests.tools.call`. Always false on a modern
   * connection, where task creation is server-directed (#2674).
   */
  serverSupportsTaskToolCalls: boolean;
  onUiChange: (next: ToolsUiState) => void;
  onRefreshList: () => void;
  /** A failed list load, rendered above the sidebar list (#1953). */
  loadError?: Error | null;
  /** Pagination controls rendered in the sidebar (#1721). */
  pagination: ListPaginationControlsProps;
  onCallTool: (
    name: string,
    args: Record<string, unknown>,
    runAsTask?: boolean,
  ) => void;
  onCancelCall?: () => void;
  onClearResult?: () => void;
  /**
   * Read-on-demand handler for `resource_link` blocks in a tool result.
   * Passed through to the result panel so links can inline their contents.
   */
  onReadResource?: (uri: string) => Promise<ReadResourceResult>;
  /**
   * Run a load test over the current connection (#2911). When set, the
   * selected tool's panel offers "Load test", which opens the load panel on
   * that tool and the form's arguments.
   */
  onRunLoadTest?: RunLoadTest;
}

// Caps the detail/result columns at the screen's available height: full
// viewport minus the app-shell header and the screen's top+bottom xl padding,
// leaving the bottom margin the overflow used to eat.
const SCROLL_MAX_HEIGHT =
  "calc(100dvh - var(--app-shell-header-height, 0px) - var(--app-shell-footer-height, 0px) - var(--mantine-spacing-xl) * 2)";

// No `align` override: children stretch to the row's full height, giving each
// column pane a definite height. That definite height is what lets a column's
// inner ScrollArea know how much it can shrink into (a bare `mah` doesn't —
// see the Prompts/Resources preview panes this mirrors).
const ScreenLayout = Flex.withProps({
  variant: "screen",
  h: "calc(100dvh - var(--app-shell-header-height, 0px) - var(--app-shell-footer-height, 0px))",
  gap: "md",
  p: "xl",
});

// Widened from 340 to comfortably fit the pagination controls
// (Load-next-page button + status) without cramping list entries (#1721).
const SIDEBAR_WIDTH = 360;

// The narrowest the form and result columns may each be before the screen
// stacks them (#3172). Side by side, both share what the sidebar leaves; below
// this a result's code blocks and resource links wrap a few characters per
// line, so the result moves under the form instead and gets the full width.
const MIN_SIDE_BY_SIDE_PANE_WIDTH = 480;

// The screen width that fits the sidebar plus two panes at that minimum: the
// layout's `xl` padding on both sides (2 × 32px) and the `md` gap between its
// three columns (2 × 16px) — the values `ScreenLayout` sets below.
export const TOOLS_STACKED_LAYOUT_BELOW =
  SIDEBAR_WIDTH + 2 * 32 + 2 * 16 + 2 * MIN_SIDE_BY_SIDE_PANE_WIDTH;

const Sidebar = Stack.withProps({
  w: SIDEBAR_WIDTH,
  flex: "0 0 auto",
});

// `sidebar` variant makes the card a full-height flex column capped at the
// screen height, so ToolControls' list fills the card and scrolls internally
// once it overflows (matching the Resources sidebar). (#1417)
const SidebarCard = Card.withProps({
  withBorder: true,
  padding: "lg",
  variant: "sidebar",
});

// Column wrapper: stretches to the screen's available height (capped by the
// consumer-set `mah`) so the card inside has a definite height to shrink into.
const ContentPane = Flex.withProps({
  flex: 1,
  miw: 0,
  direction: "column",
  align: "stretch",
});

// Detail/result column card: `variant="preview"` (overflow: hidden) lets the
// panel's inner ScrollArea take over scrolling instead of the card bleeding
// past the viewport. Sizes to content when short, caps at the pane when tall.
const ContentCard = Card.withProps({
  withBorder: true,
  padding: "lg",
  variant: "preview",
});

// Full-height card for the empty placeholder (used with `flex={1}`) so it fills
// the screen height like the Prompts/Resources placeholders, rather than
// shrinking to its text. The result/detail states keep the content-sized
// `ContentCard` (their inner ScrollArea handles overflow).
const DetailCard = Card.withProps({
  withBorder: true,
  padding: "lg",
});

// Everything right of the sidebar (#3172). Side by side it is a row: the form
// pane, then the result pane. Stacked it is one column that scrolls as a whole
// (the Flex `scrollColumn` variant): the form pane dissolves into it
// (`display: contents`) and the history pane sorts after the result (the Flex
// `stackedLast` variant), so the column reads form, result, history. Every card
// keeps the same ancestors in both layouts, so crossing the breakpoint
// re-renders the form, result and history rather than remounting them and
// losing their local state (an unfinished draft, an expanded resource link, a
// compare selection).
const ContentArea = Flex.withProps({
  flex: 1,
  miw: 0,
  mih: 0,
  gap: "md",
});
const STACKED_AREA_VARIANT = "scrollColumn";
const STACKED_LAST_VARIANT = "stackedLast";

// The form card with the tool's run history under it (#2830). The two share
// the pane's height; the form scrolls its own body and the history caps its
// run list, so neither pushes the other out of view.
const FormPane = Flex.withProps({
  flex: 1,
  miw: 0,
  mih: 0,
  direction: "column",
  align: "stretch",
  gap: "md",
});

// Wraps the history card so the stacked layout can sort it last. Shrinks with
// the card side by side (`mih: 0`), as the bare card did.
const HistoryPane = Flex.withProps({
  mih: 0,
  direction: "column",
  align: "stretch",
});

const EmptyState = Text.withProps({
  c: "dimmed",
  ta: "center",
  py: "xl",
});

export function ToolsScreen({
  tools,
  excludedTools,
  malformedListItems,
  callState,
  runHistory = EMPTY_TOOL_RUN_HISTORY,
  ui,
  listChanged,
  serverSupportsTaskToolCalls,
  onUiChange,
  onRefreshList,
  loadError,
  pagination,
  onCallTool,
  onCancelCall,
  onClearResult,
  onReadResource,
  onRunLoadTest,
}: ToolsScreenProps) {
  const { selectedToolKey, formValues, search } = ui;
  const selectedTool = findToolByRowKey(tools, selectedToolKey);
  const isExecuting = callState?.status === "pending";
  // Keyed by protocol name, which is what a call is sent with — so two list
  // rows repeating a name (#2001) share one history.
  const runs = runsForTool(runHistory, selectedTool?.name);
  // Bumped by Re-run so the schema form remounts from the run's arguments.
  // `formValues` alone cannot reset a field's local state — a chosen union
  // branch, a half-typed draft — so without it the form could show one shape
  // while the re-run sends another. Screen-local is enough: a remount after a
  // tab switch rebuilds the form from `formValues` anyway.
  const [rerunCount, setRerunCount] = useState(0);
  // Open, and whether the form's arguments were sendable when it opened.
  const [loadTest, setLoadTest] = useState<{ argsReady: boolean } | null>(null);
  const { ref: layoutRef, stacked } = useStackedLayout(
    TOOLS_STACKED_LAYOUT_BELOW,
  );

  const handleSelectTool = (key: string) => {
    // Seed the form with the tool's schema defaults so default-only fields the
    // user never edits are still sent on execute (the form shows defaults via
    // resolveValue, but onChange only writes edited fields).
    const tool = findToolByRowKey(tools, key);
    // `key` always comes from the rendered tools list (ToolControls only emits
    // keys it computed from the tools it was given), so the lookup never misses;
    // the empty-object fallback is an unreachable defensive default.
    let nextFormValues: Record<string, unknown> = {};
    /* v8 ignore next -- unreachable: onSelectTool always keys a tool in the list */
    if (tool)
      nextFormValues = collectSchemaDefaults(
        toFormSchema(tool.inputSchema) ?? {},
      );
    onUiChange({ ...ui, selectedToolKey: key, formValues: nextFormValues });
  };

  // Only reachable from the history, which renders only for a selected tool.
  const handleRerun = (tool: Tool, run: ToolRun) => {
    // Load the run's arguments into the form as well as sending them, so the
    // form beside the new result shows what was sent.
    onUiChange({ ...ui, formValues: run.args });
    setRerunCount((count) => count + 1);
    // The same task routing Execute applies, not the raw toggle: the toggle is
    // screen-wide, so it can be on while this tool forbids tasks.
    onCallTool(
      tool.name,
      run.args,
      effectiveRunAsTask(tool, serverSupportsTaskToolCalls, ui.runAsTask),
    );
  };

  // The result (or a thrown rejection) of the latest call, in its own column.
  // The form stays beside it rather than being replaced (#2830); the panel's X dismisses it
  // (#1661). A call in flight sets a `pending` state with no `result`
  // (App.tsx), so the form's progress + cancel show until the result lands.
  const resultNode = callState?.result ? (
    // Fill the pane's height only when the result renders a "Resource Links"
    // box, so that box can expand into the available space and scroll within.
    // Plain text/image/error results keep the content-sized card.
    <ContentCard
      flex={resultHasResourceLinks(callState.result) ? 1 : undefined}
    >
      <ToolResultPanel
        result={callState.result}
        durationMs={callState.durationMs}
        args={callState.args}
        onClear={() => onClearResult?.()}
        onReadResource={onReadResource}
      />
    </ContentCard>
  ) : callState?.status === "error" && callState.error ? (
    // A thrown rejection (no result) — e.g. SDK v2's `-32602` unknown-tool
    // reject, which no longer arrives as an `isError` CallToolResult (#1632).
    <ContentCard>
      <ToolCallErrorPanel
        error={callState.error}
        errorCode={callState.errorCode}
        onClear={() => onClearResult?.()}
      />
    </ContentCard>
  ) : null;

  const historyNode =
    selectedTool && runs.length > 0 ? (
      <ContentCard flex={stacked ? "0 0 auto" : undefined}>
        <ToolRunHistoryPanel
          runs={runs}
          isExecuting={isExecuting}
          onRerun={(run) => handleRerun(selectedTool, run)}
        />
      </ContentCard>
    ) : null;

  const formNode = selectedTool ? (
    <ContentCard flex={stacked ? "0 0 auto" : undefined}>
      <ToolDetailPanel
        tool={selectedTool}
        // The row key, not the name — a server may list the same
        // tool name twice (#1957), and the panel is reused across
        // selections — plus the re-run count (see above).
        resetKey={`${selectedToolKey}#${rerunCount}`}
        formValues={formValues}
        isExecuting={isExecuting}
        progress={callState?.progress}
        serverSupportsTaskToolCalls={serverSupportsTaskToolCalls}
        runAsTask={ui.runAsTask}
        onRunAsTaskChange={(value) => onUiChange({ ...ui, runAsTask: value })}
        onFormChange={(values) => onUiChange({ ...ui, formValues: values })}
        onExecute={(runAsTask) =>
          onCallTool(selectedTool.name, formValues, runAsTask)
        }
        onCancel={() => onCancelCall?.()}
        onLoadTest={
          onRunLoadTest ? (argsReady) => setLoadTest({ argsReady }) : undefined
        }
      />
    </ContentCard>
  ) : null;

  return (
    // `data-*` readiness contract for the headless tab smoke (#2148); see
    // clients/web/README.md#core-tab-automation-contract. Attributes are not
    // part of a component's typed props, so they are passed here rather than
    // baked into the `ScreenLayout` constant.
    <ScreenLayout
      ref={layoutRef}
      data-testid="tools-screen"
      data-layout={stacked ? "stacked" : "side-by-side"}
      data-tool-count={tools.length}
      data-call-status={callState?.status ?? "idle"}
    >
      <Sidebar>
        <SidebarCard>
          <ToolControls
            tools={tools}
            excludedTools={excludedTools}
            malformedListItems={malformedListItems}
            selectedKey={selectedToolKey}
            searchText={search}
            listChanged={listChanged}
            onRefreshList={onRefreshList}
            loadError={loadError}
            pagination={pagination}
            onSearchChange={(value) => onUiChange({ ...ui, search: value })}
            onSelectTool={handleSelectTool}
          />
        </SidebarCard>
      </Sidebar>

      {selectedTool || resultNode ? (
        <ContentArea
          direction={stacked ? "column" : "row"}
          variant={stacked ? STACKED_AREA_VARIANT : undefined}
          data-testid={stacked ? "tools-stacked-column" : undefined}
        >
          {selectedTool && (
            <FormPane
              mah={stacked ? undefined : SCROLL_MAX_HEIGHT}
              display={stacked ? "contents" : undefined}
            >
              {formNode}
              {historyNode && (
                <HistoryPane
                  flex={stacked ? "0 0 auto" : "0 1 auto"}
                  variant={stacked ? STACKED_LAST_VARIANT : undefined}
                >
                  {historyNode}
                </HistoryPane>
              )}
            </FormPane>
          )}
          {resultNode && (
            <ContentPane
              mah={stacked ? undefined : SCROLL_MAX_HEIGHT}
              flex={stacked ? "0 0 auto" : 1}
            >
              {resultNode}
            </ContentPane>
          )}
        </ContentArea>
      ) : (
        // Empty placeholder fills the full screen height (like Prompts/Resources)
        // rather than shrinking to its text.
        <DetailCard flex={1}>
          <EmptyState>Select a tool to view details</EmptyState>
        </DetailCard>
      )}
      {onRunLoadTest && (
        <LoadTestModal
          opened={loadTest !== null}
          tool={
            selectedTool
              ? {
                  name: selectedTool.name,
                  args: formValues,
                  argsReady: loadTest?.argsReady ?? false,
                }
              : undefined
          }
          onRun={onRunLoadTest}
          onClose={() => setLoadTest(null)}
        />
      )}
    </ScreenLayout>
  );
}
