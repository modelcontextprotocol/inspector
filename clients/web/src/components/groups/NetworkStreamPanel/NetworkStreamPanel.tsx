/**
 * The Network screen's main panel: the captured HTTP request log, filtered,
 * sorted and exportable. Rows are memoized and mounted lazily near the viewport
 * so a busy log does not re-render or lay out every entry; see the comment on
 * `NetworkEntryRow` below.
 */

import { memo, useMemo } from "react";
import { Button, Group, Paper, Stack, Text, Title } from "@mantine/core";
import type {
  FetchRequestCategory,
  FetchRequestEntry,
} from "@inspector/core/mcp/types.js";
import {
  NetworkEntry,
  type NetworkEntryProps,
} from "../NetworkEntry/NetworkEntry";
import { ListToggle } from "../../elements/ListToggle/ListToggle";
import {
  SortToggle,
  type SortDirection,
} from "../../elements/SortToggle/SortToggle";
import { EmbeddableScrollArea } from "../../elements/EmbeddableScrollArea/EmbeddableScrollArea";
import { LazyRow } from "../../elements/LazyRow/LazyRow";
import { useScrollMemory } from "../../../hooks/useScrollMemory";
import { useLazyMountRegistry } from "../../../hooks/useLazyMountRegistry";
import { useLatestCallback } from "../../../hooks/useLatestCallback";
import { EmbeddedPanelHeader } from "../EmbeddedPanelHeader/EmbeddedPanelHeader";
import type { CompactFilterGroup } from "../../elements/CompactFilter/CompactFilter";
import { CATEGORY_COLORS, NETWORK_CATEGORIES } from "../monitorFilterOptions";

/**
 * Memoized so a new request re-renders only its own row, not every row the
 * list already shows (#2928). The log replaces an entry when it changes, so
 * entry identity is a sound comparison.
 *
 * The row mounts only near the viewport (#2932); a reveal target mounts at
 * once so it can be scrolled to. The `LazyRow` is inside the memo, not around
 * it: its `children` are a new element on every render, so outside it would
 * re-render every row's stand-in each time a request lands.
 */
const NetworkEntryRow = memo(function NetworkEntryRow({
  estimatedHeight,
  ...entryProps
}: NetworkEntryProps & { estimatedHeight: number }) {
  return (
    <LazyRow estimatedHeight={estimatedHeight} forceMount={entryProps.revealed}>
      <NetworkEntry {...entryProps} />
    </LazyRow>
  );
});

// h2 under the page's visually hidden h1 (#2827), sized as the h4 it was so
// the look is unchanged; sections below it are h3 (axe `heading-order`).
const PanelHeading = Title.withProps({ order: 2, size: "h4" });

export interface NetworkStreamPanelProps {
  entries: FetchRequestEntry[];
  filterText: string;
  visibleCategories: Record<FetchRequestCategory, boolean>;
  onClear: () => void;
  onExport: () => void;
  sortDirection: SortDirection;
  onSortChange: (next: SortDirection) => void;
  compact: boolean;
  onToggleCompact: () => void;
  /** See LogStreamPanel: fills the flex parent instead of the viewport calc. */
  embedded?: boolean;
  /** Fetch-entry id targeted by a "reveal in Network" jump — that entry scrolls
   * into view and force-expands, then clears the signal via onRevealComplete. */
  revealId?: string;
  onRevealComplete?: () => void;
  /** Toggle one category's visibility — the sidebar's compact filter (#3167). */
  onToggleCategory?: (category: FetchRequestCategory, visible: boolean) => void;
  /** Select or deselect every category — the sidebar's compact filter. */
  onToggleAllCategories?: () => void;
}

const CATEGORY_FILTER_OPTIONS = NETWORK_CATEGORIES.map((category) => ({
  value: category,
  label: category,
  color: CATEGORY_COLORS[category],
}));

function isCategory(value: string): value is FetchRequestCategory {
  return (NETWORK_CATEGORIES as string[]).includes(value);
}

const PanelContainer = Paper.withProps({
  withBorder: true,
  p: "lg",
  flex: 1,
  variant: "panel",
});

// Centered in the full-height panel so the empty message sits mid-panel rather
// than clinging to the top of an otherwise-empty box (matches LogStreamPanel).
const EmptyCenter = Stack.withProps({
  flex: 1,
  align: "center",
  justify: "center",
});

const EmptyState = Text.withProps({
  c: "dimmed",
  ta: "center",
});

// Panel header: title on the left, action controls on the right.
const HeaderRow = Group.withProps({
  justify: "space-between",
  mb: "sm",
});

function formatTitle(count: number): string {
  return `Requests (${count})`;
}

// Stand-in height (px) for a row that has never rendered (#2932). The compact
// sidebar row is measured (123px); the others are approximate. Close is
// enough: a row that has rendered holds its own measured height, and the
// estimate only keeps the scrollbar from jumping before that.
function estimateRowHeight(embedded: boolean, compact: boolean): number {
  if (!compact) return 360;
  return embedded ? 123 : 64;
}

function headersToString(headers: Record<string, string> | undefined): string {
  if (!headers) return "";
  return Object.entries(headers)
    .map(([k, v]) => `${k}: ${v}`)
    .join("\n");
}

function matchesFilters(
  entry: FetchRequestEntry,
  filterText: string,
  visibleCategories: Record<FetchRequestCategory, boolean>,
): boolean {
  if (!visibleCategories[entry.category]) return false;
  if (filterText) {
    const term = filterText.toLowerCase();
    const status =
      entry.responseStatus !== undefined ? String(entry.responseStatus) : "";
    // Per-field match (rather than join + includes) so the search term
    // can't span field boundaries — a search for "foo bar" where one
    // field ends "foo" and the next begins "bar" should not match.
    const fields: string[] = [
      entry.method,
      entry.url,
      status,
      entry.responseStatusText ?? "",
      headersToString(entry.requestHeaders),
      headersToString(entry.responseHeaders),
      entry.requestBody ?? "",
      entry.responseBody ?? "",
      entry.error ?? "",
    ];
    if (!fields.some((f) => f.toLowerCase().includes(term))) return false;
  }
  return true;
}

export function NetworkStreamPanel({
  entries,
  filterText,
  visibleCategories,
  onClear,
  onExport,
  sortDirection,
  onSortChange,
  compact,
  onToggleCompact,
  embedded = false,
  revealId,
  onRevealComplete,
  onToggleCategory,
  onToggleAllCategories,
}: NetworkStreamPanelProps) {
  const viewportRef = useScrollMemory("network-stream");
  // Declared after the scroll memory, so the rows' first-paint checks run
  // against the restored scroll offset (#2932).
  const lazyMount = useLazyMountRegistry(viewportRef);
  // The parent's callback is a new function each render; a stable stand-in
  // keeps it from defeating the row memo (#2928).
  const revealComplete = useLatestCallback(() => {
    onRevealComplete?.();
  });
  const filteredEntries = useMemo(() => {
    // `.filter()` returns a fresh array, so sorting in-place is safe.
    const sorted = entries
      .filter((e) => matchesFilters(e, filterText, visibleCategories))
      .sort((a, b) => a.timestamp.getTime() - b.timestamp.getTime());
    if (sortDirection === "newest-first") sorted.reverse();
    return sorted;
  }, [entries, filterText, visibleCategories, sortDirection]);

  const rowHeight = estimateRowHeight(embedded, compact);
  const hasEntries = entries.length > 0;
  const hasResults = filteredEntries.length > 0;

  const categoryFilter: CompactFilterGroup = {
    kind: "multi",
    label: "Category",
    options: CATEGORY_FILTER_OPTIONS,
    selected: visibleCategories,
    onToggle: (value, visible) => {
      // The guard narrows the string back to its type; its false arm is
      // unreachable, since every option was built from that same list.
      /* v8 ignore next -- unreachable false arm, see above */
      if (isCategory(value)) onToggleCategory?.(value, visible);
    },
    onToggleAll: () => onToggleAllCategories?.(),
  };

  return (
    <PanelContainer>
      {embedded ? (
        <EmbeddedPanelHeader
          heading={
            <PanelHeading>{formatTitle(filteredEntries.length)}</PanelHeading>
          }
          hasItems={hasEntries}
          filterLabel="Filter request categories"
          filterGroups={[categoryFilter]}
          menu={{
            sortDirection,
            onSortChange,
            onClear,
            onExport,
            canClear: hasEntries,
            canExport: hasEntries,
          }}
          listToggle={
            hasResults ? (
              <ListToggle compact={compact} onToggle={onToggleCompact} />
            ) : undefined
          }
        />
      ) : (
        <HeaderRow>
          <PanelHeading>{formatTitle(filteredEntries.length)}</PanelHeading>
          <Group gap="xs">
            <SortToggle
              value={sortDirection}
              onChange={onSortChange}
              aria-label="Network sort direction"
            />
            <Button variant="default" onClick={onClear} disabled={!hasEntries}>
              Clear
            </Button>
            <Button variant="default" onClick={onExport} disabled={!hasEntries}>
              Export
            </Button>
            {hasResults && (
              <ListToggle compact={compact} onToggle={onToggleCompact} />
            )}
          </Group>
        </HeaderRow>
      )}

      {!hasResults ? (
        <EmptyCenter>
          <EmptyState>No network requests</EmptyState>
        </EmptyCenter>
      ) : (
        <EmbeddableScrollArea
          embedded={embedded}
          viewportRef={viewportRef}
          lazyMount={lazyMount}
          constrainContentWidth
        >
          <Stack gap="md">
            {filteredEntries.map((entry) => (
              <NetworkEntryRow
                key={entry.id}
                estimatedHeight={rowHeight}
                entry={entry}
                isListExpanded={!compact}
                embedded={embedded}
                revealed={entry.id === revealId}
                onRevealComplete={revealComplete}
              />
            ))}
          </Stack>
        </EmbeddableScrollArea>
      )}
    </PanelContainer>
  );
}
