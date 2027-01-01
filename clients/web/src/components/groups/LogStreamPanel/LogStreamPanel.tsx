/**
 * The Logs screen's main panel: the server's log notifications, filtered by
 * level and search, with sort, clear and export. Renders full-size on the Logs
 * screen and compact inside the monitoring sidebar, where it fills its flex
 * parent instead of sizing from the viewport.
 */

import { useMemo } from "react";
import { Button, Group, Paper, Stack, Text, Title } from "@mantine/core";
import type { LoggingLevel } from "@modelcontextprotocol/client";
import { LogEntry } from "../../elements/LogEntry/LogEntry";
import type { LogEntryData } from "../../elements/LogEntry/LogEntry";
import {
  SortToggle,
  type SortDirection,
} from "../../elements/SortToggle/SortToggle";
import { EmbeddableScrollArea } from "../../elements/EmbeddableScrollArea/EmbeddableScrollArea";
import { compactJsonValue } from "../../../utils/jsonFormat";
import { useScrollMemory } from "../../../hooks/useScrollMemory";
import { EmbeddedPanelHeader } from "../EmbeddedPanelHeader/EmbeddedPanelHeader";
import type { CompactFilterGroup } from "../../elements/CompactFilter/CompactFilter";
import {
  isLoggingLevel,
  LEVEL_COLORS,
  LOG_LEVELS,
} from "../monitorFilterOptions";

// h2 under the page's visually hidden h1 (#2827), sized as the h4 it was so
// the look is unchanged; sections below it are h3 (axe `heading-order`).
const PanelHeading = Title.withProps({ order: 2, size: "h4" });

export interface LogStreamPanelProps {
  entries: LogEntryData[];
  filterText: string;
  visibleLevels: Record<LoggingLevel, boolean>;
  onClear: () => void;
  onExport: () => void;
  sortDirection: SortDirection;
  onSortChange: (next: SortDirection) => void;
  /**
   * True when this panel is rendered inside the monitoring sidebar. Switches the
   * scroll region from the viewport-height calc to filling its flex parent, so
   * it fits below the column's controls row without viewport math.
   */
  embedded?: boolean;
  /** Toggle one level's visibility — the sidebar's compact filter (#3167). */
  onToggleLevel?: (level: LoggingLevel, visible: boolean) => void;
  /** Select or deselect every level — the sidebar's compact filter. */
  onToggleAllLevels?: () => void;
}

const PanelContainer = Paper.withProps({
  withBorder: true,
  p: "lg",
  flex: 1,
  variant: "panel",
});

const EmptyCenter = Stack.withProps({
  flex: 1,
  align: "center",
  justify: "center",
});

const HeaderRow = Group.withProps({
  justify: "space-between",
  mb: "sm",
});

function formatData(data: unknown): string {
  if (data === undefined || data === null) return "";
  if (typeof data === "string") return data;
  // Unserializable data has no text to search; its other fields still match.
  return compactJsonValue(data) ?? "";
}

const LEVEL_FILTER_OPTIONS = LOG_LEVELS.map((level) => ({
  value: level,
  label: level,
  color: LEVEL_COLORS[level].c,
}));

function matchesFilters(
  entry: LogEntryData,
  filterText: string,
  visibleLevels: Record<LoggingLevel, boolean>,
): boolean {
  if (!visibleLevels[entry.params.level]) return false;
  if (filterText) {
    const term = filterText.toLowerCase();
    const searchable =
      `${formatData(entry.params.data)} ${entry.params.logger ?? ""} ${entry.params.level}`.toLowerCase();
    if (!searchable.includes(term)) return false;
  }
  return true;
}

export function LogStreamPanel({
  entries,
  filterText,
  visibleLevels,
  onClear,
  onExport,
  sortDirection,
  onSortChange,
  embedded = false,
  onToggleLevel,
  onToggleAllLevels,
}: LogStreamPanelProps) {
  const viewportRef = useScrollMemory("logs-stream");
  const filteredEntries = useMemo(() => {
    // `.filter()` returns a fresh array, so sorting in-place is safe.
    const sorted = entries
      .filter((e) => matchesFilters(e, filterText, visibleLevels))
      .sort((a, b) => a.receivedAt.getTime() - b.receivedAt.getTime());
    if (sortDirection === "newest-first") sorted.reverse();
    return sorted;
  }, [entries, filterText, visibleLevels, sortDirection]);

  const levelFilter: CompactFilterGroup = {
    kind: "multi",
    label: "Level",
    options: LEVEL_FILTER_OPTIONS,
    selected: visibleLevels,
    onToggle: (value, visible) => {
      // The guard narrows the string back to its type; its false arm is
      // unreachable, since every option was built from that same list.
      /* v8 ignore next -- unreachable false arm, see above */
      if (isLoggingLevel(value)) onToggleLevel?.(value, visible);
    },
    onToggleAll: () => onToggleAllLevels?.(),
  };

  return (
    <PanelContainer>
      {embedded ? (
        <EmbeddedPanelHeader
          heading={<PanelHeading>Log Stream</PanelHeading>}
          hasItems={entries.length > 0}
          filterLabel="Filter log levels"
          filterGroups={[levelFilter]}
          menu={{
            sortDirection,
            onSortChange,
            onClear,
            onExport,
            canClear: entries.length > 0,
            canExport: entries.length > 0,
          }}
        />
      ) : (
        <HeaderRow>
          <PanelHeading>Log Stream</PanelHeading>
          <Group>
            <SortToggle
              value={sortDirection}
              onChange={onSortChange}
              aria-label="Logs sort direction"
            />
            <Button
              variant="default"
              onClick={onClear}
              disabled={entries.length === 0}
            >
              Clear
            </Button>
            <Button
              variant="default"
              onClick={onExport}
              disabled={entries.length === 0}
            >
              Export
            </Button>
          </Group>
        </HeaderRow>
      )}
      {filteredEntries.length > 0 ? (
        <EmbeddableScrollArea embedded={embedded} viewportRef={viewportRef}>
          <Stack gap="xs">
            {filteredEntries.map((entry, index) => (
              // Compact (two-line) layout inside the narrow monitoring sidebar;
              // the full single-line row on the standalone Logs screen. (#1661)
              <LogEntry key={index} entry={entry} compact={embedded} />
            ))}
          </Stack>
        </EmbeddableScrollArea>
      ) : (
        <EmptyCenter>
          <Text c="dimmed">No log entries</Text>
        </EmptyCenter>
      )}
    </PanelContainer>
  );
}
