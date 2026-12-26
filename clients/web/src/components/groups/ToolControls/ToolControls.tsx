/**
 * Sidebar for the Tools screen: the server's tools with search, the
 * list-changed indicator, the hint-count matrix and its filter (#3333),
 * load-error and malformed-entry warnings, the tools excluded for invalid
 * `x-mcp-header` annotations, and pagination at the foot of the card.
 * Selection is by row key rather than tool name, since a `tools/list` may
 * repeat a name.
 */

import {
  Button,
  Divider,
  Group,
  ScrollArea,
  Stack,
  Text,
  TextInput,
  ThemeIcon,
  Title,
  Tooltip,
} from "@mantine/core";
import { RiErrorWarningLine } from "react-icons/ri";
import { ClearButton } from "../../elements/ClearButton/ClearButton";
import type { Tool } from "@modelcontextprotocol/client";
import type { ExcludedTool } from "@inspector/core/mcp/types.js";
import { ListChangedIndicator } from "../../elements/ListChangedIndicator/ListChangedIndicator";
import { ListLoadError } from "../../elements/ListLoadError/ListLoadError";
import { MalformedItemsWarning } from "../../elements/MalformedItemsWarning/MalformedItemsWarning";
import type { MalformedListItem } from "@inspector/core/mcp";
import {
  ListPaginationControls,
  type ListPaginationControlsProps,
} from "../../elements/ListPaginationControls/ListPaginationControls";
import { ToolHintMatrix } from "../ToolHintMatrix/ToolHintMatrix";
import { ToolListItem } from "../ToolListItem/ToolListItem";
import { useScrollMemory } from "../../../hooks/useScrollMemory";
import {
  compareToolLabels,
  compareToolsByLabel,
  toolRowKey,
} from "../../../utils/toolUtils";
import { formatCountedLabel, listCountOf } from "../../../utils/listCount";
import {
  formatToolHintFilter,
  matchesToolHint,
  type ToolHintFilter,
} from "../../../utils/toolHints";
import { selectIfChanged } from "../../../utils/listSelection";

export interface ToolControlsProps {
  tools: Tool[];
  /** Tools the SDK excluded from `tools/list` for invalid `x-mcp-header`
   * annotations (SEP-2243), shown below the list with the reason (#1632). */
  excludedTools?: ExcludedTool[];
  /**
   * The selected row's {@link toolRowKey}, not its name — a `tools/list` may
   * repeat a name, and a name-keyed selection would highlight every copy at
   * once and make the others unclickable (#2001).
   */
  selectedKey?: string;
  // Search text is controlled by the parent (App, via ToolsScreen) so it
  // persists across tab navigation within a live session — see #1417.
  searchText?: string;
  // The hint matrix's open state and filter are lifted for the same reason.
  hintCountsOpen?: boolean;
  /** The matrix cell the list is narrowed to, on top of the search (#3333). */
  hintFilter?: ToolHintFilter;
  listChanged: boolean;
  onRefreshList: () => void;
  /**
   * A failed list load, surfaced above the list instead of leaving the panel
   * empty (which reads as "this server has none") (#1953).
   */
  /**
   * Entries the client dropped from this list because they failed the MCP
   * schema. Rendered as a warning above the list, which still shows the rest
   * (#1909).
   */
  malformedListItems?: MalformedListItem[];
  loadError?: Error | null;
  /** Pagination controls (#1721). */
  pagination: ListPaginationControlsProps;
  onSearchChange: (value: string) => void;
  onHintCountsOpenChange: (open: boolean) => void;
  onHintFilterChange: (filter: ToolHintFilter | undefined) => void;
  /** Emits the clicked row's {@link toolRowKey} (see `selectedKey`). */
  onSelectTool: (key: string) => void;
}

// One excluded tool: a warning icon, the tool name (struck through, since it is
// not callable), and its reason on hover. `wrap: nowrap` keeps the icon pinned.
const ExcludedRow = Group.withProps({
  gap: "xs",
  wrap: "nowrap",
  align: "center",
});

const ExcludedWarningIcon = ThemeIcon.withProps({
  size: "sm",
  variant: "transparent",
  c: "var(--inspector-log-warning)",
  "aria-hidden": true,
});

const ExcludedName = Text.withProps({
  size: "sm",
  td: "line-through",
  c: "var(--inspector-text-secondary)",
  truncate: "end",
});

// Fill the full-height `sidebar` Card (a flex column) so the scroll region
// below claims all the remaining space under the fixed title/search — the
// list runs to the bottom of the card before it scrolls, instead of being
// capped short by a fixed max-height. `mih: 0` lets the scroll child shrink
// and scroll rather than overflow the card.
const SidebarStack = Stack.withProps({
  gap: "sm",
  flex: 1,
  mih: 0,
});

// h2, size h4: a panel heading under the page's visually hidden h1 (#2827),
// so neither it nor the `h2` `Modal.Title` of a sampling/elicitation request
// opened over this screen skips a level (axe `heading-order`); `size="h4"`
// keeps the look.
const ToolsTitle = Title.withProps({
  order: 2,
  size: "h4",
});

const SearchInput = TextInput.withProps({
  placeholder: "Search tools...",
  rightSectionPointerEvents: "auto",
});

// On its own line: the pagination controls sit at the foot of the sidebar,
// below the list, and are hidden entirely for a single-page list (#3364).
const HintCountsButton = Button.withProps({
  size: "compact-sm",
  variant: "light",
  flex: "0 0 auto",
});

const HintFilterRow = Group.withProps({
  justify: "space-between",
  wrap: "nowrap",
  gap: "xs",
});

const HintFilterText = Text.withProps({
  size: "xs",
  c: "var(--inspector-text-secondary)",
});

const SidebarScroll = ScrollArea.withProps({
  flex: 1,
  mih: 0,
});

const ExcludedDivider = Divider.withProps({
  label: "Excluded (SEP-2243)",
  labelPosition: "left",
  mt: "sm",
});

const ExcludedTooltip = Tooltip.withProps({
  multiline: true,
  w: 280,
  withArrow: true,
  position: "right",
});

// Excluded rows render into the same `Stack` as the list rows above them, so
// their keys share one namespace — and an excluded tool's index is counted
// within its own list, which would collide with a listed tool of the same name
// at the same index. The prefix keeps the two spaces apart.
const excludedRowKey = (name: string, sourceIndex: number) =>
  `excluded:${toolRowKey(name, sourceIndex)}`;

/** Matches a tool against the (already lower-cased) search query by name or title. */
const matchesQuery = (tool: Tool, query: string) =>
  tool.name.toLowerCase().includes(query) ||
  (tool.title?.toLowerCase().includes(query) ?? false);

export function ToolControls({
  tools,
  excludedTools = [],
  selectedKey,
  searchText = "",
  hintCountsOpen = false,
  hintFilter,
  listChanged,
  onRefreshList,
  malformedListItems = [],
  loadError,
  pagination,
  onSearchChange,
  onHintCountsOpenChange,
  onHintFilterChange,
  onSelectTool,
}: ToolControlsProps) {
  const viewportRef = useScrollMemory("tools-sidebar");
  const query = searchText.toLowerCase();
  // Stamp each row's source position before filtering and sorting, so the key
  // survives the list narrowing (#1957) and the reordering (#2782).
  const filteredTools = tools
    .map((tool, sourceIndex) => ({
      tool,
      key: toolRowKey(tool.name, sourceIndex),
    }))
    .filter(({ tool }) => !searchText || matchesQuery(tool, query))
    .filter(({ tool }) => !hintFilter || matchesToolHint(tool, hintFilter))
    .sort((a, b) => compareToolsByLabel(a.tool, b.tool));
  // Excluded tools are searchable too, matching name AND title like the main
  // list above, so a filtered view stays consistent. They sort by `name`, not
  // the resolved label, because `name` is all an excluded row shows. The hint
  // matrix does not count them, so a hint filter hides them.
  const filteredExcluded = excludedTools
    .map((excluded, sourceIndex) => ({
      ...excluded,
      key: excludedRowKey(excluded.tool.name, sourceIndex),
    }))
    .filter(
      ({ tool }) => !hintFilter && (!searchText || matchesQuery(tool, query)),
    )
    .sort((a, b) => compareToolLabels(a.tool.name, b.tool.name));

  // The server's total, not the search-filtered view: the header answers "how
  // many tools does this server expose" (#2607). Omitted until the first load
  // completes and after a failed one, where "(0)" would read as an empty server.
  const title = formatCountedLabel(
    "Tools",
    listCountOf({
      items: tools,
      canLoadMore: pagination.canLoadMore,
      error: loadError ?? null,
      loaded: pagination.loaded ?? true,
    }),
  );

  return (
    <SidebarStack>
      <Group justify="space-between">
        <ToolsTitle>{title}</ToolsTitle>
        <ListChangedIndicator visible={listChanged} onRefresh={onRefreshList} />
      </Group>
      <SearchInput
        value={searchText}
        onChange={(e) => onSearchChange(e.currentTarget.value)}
        rightSection={
          searchText ? <ClearButton onClick={() => onSearchChange("")} /> : null
        }
      />
      {tools.length > 0 && (
        <Group>
          <HintCountsButton
            aria-expanded={hintCountsOpen}
            onClick={() => onHintCountsOpenChange(!hintCountsOpen)}
          >
            Hint Counts
          </HintCountsButton>
        </Group>
      )}
      {tools.length > 0 && hintCountsOpen && (
        <ToolHintMatrix
          tools={tools}
          partial={pagination.canLoadMore}
          filter={hintFilter}
          onFilterChange={onHintFilterChange}
        />
      )}
      {hintFilter && (
        <HintFilterRow>
          <HintFilterText>
            Showing {filteredTools.length} of {tools.length} ·{" "}
            {formatToolHintFilter(hintFilter)}
          </HintFilterText>
          {/* Not a text input's clear button, so it keeps its tab stop. */}
          <ClearButton
            aria-label="Clear hint filter"
            size="sm"
            tabIndex={0}
            onClick={() => onHintFilterChange(undefined)}
          />
        </HintFilterRow>
      )}
      <ListLoadError error={loadError} what="tools" onRetry={onRefreshList} />
      <MalformedItemsWarning
        items={malformedListItems}
        method="tools/list"
        what="tools"
      />
      <SidebarScroll viewportRef={viewportRef}>
        <Stack gap="xs">
          {filteredTools.map(({ tool, key }) => (
            <ToolListItem
              key={key}
              tool={tool}
              selected={key === selectedKey}
              onClick={() => selectIfChanged(key, selectedKey, onSelectTool)}
            />
          ))}
          {filteredExcluded.length > 0 && (
            <>
              <ExcludedDivider />
              {filteredExcluded.map(({ tool, reason, key }) => (
                <ExcludedTooltip key={key} label={reason}>
                  <ExcludedRow>
                    <ExcludedWarningIcon>
                      <RiErrorWarningLine />
                    </ExcludedWarningIcon>
                    <ExcludedName>{tool.name}</ExcludedName>
                  </ExcludedRow>
                </ExcludedTooltip>
              ))}
            </>
          )}
        </Stack>
      </SidebarScroll>
      {/* Last, below the scroll region, so it sits at the foot of the card. */}
      <ListPaginationControls {...pagination} />
    </SidebarStack>
  );
}
