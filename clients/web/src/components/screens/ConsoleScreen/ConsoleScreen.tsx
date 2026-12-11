/**
 * The Console tab: a stdio server's stderr output with a text filter, also
 * embedded in the monitoring sidebar. Search text is its only lifted UI state,
 * held by App so it survives tab changes (#1417).
 */

import { useMemo } from "react";
import {
  Button,
  Card,
  Group,
  Paper,
  Stack,
  Text,
  TextInput,
  Title,
} from "@mantine/core";
import type { StderrLogEntry } from "@inspector/core/mcp/types.js";
import { ClearButton } from "../../elements/ClearButton/ClearButton";
import {
  SortToggle,
  type SortDirection,
} from "../../elements/SortToggle/SortToggle";
import { EmbeddedPanelHeader } from "../../groups/EmbeddedPanelHeader/EmbeddedPanelHeader";
import { EmbeddableScrollArea } from "../../elements/EmbeddableScrollArea/EmbeddableScrollArea";
import { useScrollMemory } from "../../../hooks/useScrollMemory";
import { ScreenLayout } from "../screenLayout";

// h2 under the page's visually hidden h1 (#2827), sized as the h4 it was so
// the look is unchanged; sections below it are h3 (axe `heading-order`).
const PanelHeading = Title.withProps({ order: 2, size: "h4" });

export interface ConsoleScreenProps {
  entries: StderrLogEntry[];
  ui: ConsoleUiState;
  onUiChange: (next: ConsoleUiState) => void;
  onClear: () => void;
  onExport: () => void;
  sortDirection: SortDirection;
  onSortChange: (next: SortDirection) => void;
  /** See LoggingScreen: fills the parent height and drops the filter sidebar. */
  embedded?: boolean;
}

// Just the search text — stderr has no levels/categories to filter, so this is
// the whole of the Console screen's lifted UI state. Controlled by the parent
// (App) so it survives tab navigation within a live session (#1417).
export interface ConsoleUiState {
  filterText: string;
}

const Sidebar = Stack.withProps({
  w: 340,
  flex: "0 0 auto",
});

const SidebarCard = Card.withProps({
  withBorder: true,
  padding: "lg",
});

const PanelContainer = Paper.withProps({
  withBorder: true,
  p: "lg",
  flex: 1,
  variant: "panel",
});

// Header row inside the panel: "Server Console" title beside the sort/clear/
// export controls.
const PanelHeaderRow = Group.withProps({
  justify: "space-between",
  mb: "sm",
});

// Sidebar filter field; `rightSectionPointerEvents="auto"` lets the clear button
// in the right section stay clickable.
const SearchInput = TextInput.withProps({
  placeholder: "Search...",
  rightSectionPointerEvents: "auto",
});

const EmptyCenter = Stack.withProps({
  flex: 1,
  align: "center",
  justify: "center",
});

// A single stderr line: a dimmed monospace timestamp beside the process's raw
// output. `align: flex-start` keeps the timestamp on the first wrapped row.
const EntryRow = Group.withProps({
  gap: "sm",
  wrap: "nowrap",
  align: "flex-start",
});

const TimestampText = Text.withProps({
  size: "sm",
  ff: "monospace",
  c: "dimmed",
  flex: "0 0 auto",
});

// `consoleLine` (theme variant) preserves the process's own newlines/whitespace
// while wrapping over-long lines inside the narrow column.
const MessageText = Text.withProps({
  size: "sm",
  ff: "monospace",
  variant: "consoleLine",
  flex: 1,
});

function formatTimestamp(date: Date): string {
  return date.toLocaleTimeString();
}

function matchesFilter(entry: StderrLogEntry, filterText: string): boolean {
  if (!filterText) return true;
  return entry.message.toLowerCase().includes(filterText.toLowerCase());
}

export function ConsoleScreen({
  entries,
  ui,
  onUiChange,
  onClear,
  onExport,
  sortDirection,
  onSortChange,
  embedded = false,
}: ConsoleScreenProps) {
  const { filterText } = ui;
  const viewportRef = useScrollMemory("console-stream");

  const hasEntries = entries.length > 0;
  const heading = <PanelHeading>Server Console</PanelHeading>;

  const filteredEntries = useMemo(() => {
    // `.filter()` returns a fresh array, so sorting in-place is safe.
    const sorted = entries
      .filter((e) => matchesFilter(e, filterText))
      .sort((a, b) => a.timestamp.getTime() - b.timestamp.getTime());
    if (sortDirection === "newest-first") sorted.reverse();
    return sorted;
  }, [entries, filterText, sortDirection]);

  return (
    // See LoggingScreen: only override `h` when embedded, so the standalone
    // screen keeps ScreenLayout's default full-screen height (a `h={undefined}`
    // would clobber it and collapse an empty screen to its controls' height).
    <ScreenLayout {...(embedded ? { h: "100%", pt: "md" } : {})}>
      {embedded ? null : (
        <Sidebar>
          <SidebarCard>
            <Stack gap="md">
              <PanelHeading>Console</PanelHeading>
              <SearchInput
                value={filterText}
                onChange={(e) =>
                  onUiChange({ filterText: e.currentTarget.value })
                }
                rightSection={
                  filterText ? (
                    <ClearButton
                      onClick={() => onUiChange({ filterText: "" })}
                    />
                  ) : null
                }
              />
            </Stack>
          </SidebarCard>
        </Sidebar>
      )}
      <PanelContainer>
        {embedded ? (
          // The sidebar column is too narrow for the three header controls, so
          // they move to the overflow menu, as on Logs/Protocol/Network
          // (#3237). Console filters only through the shared sidebar search, so
          // the header has no compact filter row.
          <EmbeddedPanelHeader
            heading={heading}
            hasItems={hasEntries}
            menu={{
              sortDirection,
              onSortChange,
              onClear,
              onExport,
              canClear: hasEntries,
              canExport: hasEntries,
            }}
          />
        ) : (
          <PanelHeaderRow>
            {heading}
            <Group>
              <SortToggle
                value={sortDirection}
                onChange={onSortChange}
                aria-label="Console sort direction"
              />
              <Button
                variant="default"
                onClick={onClear}
                disabled={!hasEntries}
              >
                Clear
              </Button>
              <Button
                variant="default"
                onClick={onExport}
                disabled={!hasEntries}
              >
                Export
              </Button>
            </Group>
          </PanelHeaderRow>
        )}
        {filteredEntries.length > 0 ? (
          <EmbeddableScrollArea embedded={embedded} viewportRef={viewportRef}>
            <Stack gap="xs">
              {filteredEntries.map((entry, index) => (
                <EntryRow key={`${entry.timestamp.getTime()}-${index}`}>
                  <TimestampText>
                    {formatTimestamp(entry.timestamp)}
                  </TimestampText>
                  <MessageText>{entry.message}</MessageText>
                </EntryRow>
              ))}
            </Stack>
          </EmbeddableScrollArea>
        ) : (
          <EmptyCenter>
            <Text c="dimmed">No console output</Text>
          </EmptyCenter>
        )}
      </PanelContainer>
    </ScreenLayout>
  );
}
