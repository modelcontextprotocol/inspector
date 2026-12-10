/**
 * The Network tab: category filter beside the HTTP request stream, also
 * embedded in the monitoring sidebar. Filter state is lifted to App so it
 * survives tab changes (#1417); see LoggingScreen for the shared embedding
 * conventions.
 */

import { Card, Flex, Stack } from "@mantine/core";
import type {
  FetchRequestCategory,
  FetchRequestEntry,
} from "@inspector/core/mcp/types.js";
import { NetworkControls } from "../../groups/NetworkControls/NetworkControls";
import { NetworkStreamPanel } from "../../groups/NetworkStreamPanel/NetworkStreamPanel";
import type { SortDirection } from "../../elements/SortToggle/SortToggle";
import {
  ALL_CATEGORIES_VISIBLE,
  NO_CATEGORIES_VISIBLE,
} from "./fetchCategories";

export interface NetworkScreenProps {
  entries: FetchRequestEntry[];
  ui: NetworkUiState;
  onUiChange: (next: NetworkUiState) => void;
  onClear: () => void;
  onExport: () => void;
  sortDirection: SortDirection;
  onSortChange: (next: SortDirection) => void;
  compact: boolean;
  onToggleCompact: () => void;
  /** See LoggingScreen: fills the parent height and drops the filter sidebar. */
  embedded?: boolean;
  /** "Reveal in Network" target (a fetch-entry id) + its one-shot clear. */
  revealId?: string;
  onRevealComplete?: () => void;
}

// Filter text + visible-category set — controlled by the parent (App) as one
// object so they persist across tab navigation within a live session (#1417).
export interface NetworkUiState {
  filterText: string;
  visibleCategories: Record<FetchRequestCategory, boolean>;
}

const ScreenLayout = Flex.withProps({
  variant: "screen",
  h: "calc(100dvh - var(--app-shell-header-height, 0px) - var(--app-shell-footer-height, 0px))",
  gap: "md",
  p: "xl",
});

const Sidebar = Stack.withProps({
  w: 340,
  flex: "0 0 auto",
});

const SidebarCard = Card.withProps({
  withBorder: true,
  padding: "lg",
});

export function NetworkScreen({
  entries,
  ui,
  onUiChange,
  onClear,
  onExport,
  sortDirection,
  onSortChange,
  compact,
  onToggleCompact,
  embedded = false,
  revealId,
  onRevealComplete,
}: NetworkScreenProps) {
  const { filterText, visibleCategories } = ui;

  function handleToggleCategory(
    category: FetchRequestCategory,
    visible: boolean,
  ) {
    onUiChange({
      ...ui,
      visibleCategories: { ...visibleCategories, [category]: visible },
    });
  }

  function handleToggleAllCategories() {
    const allSelected = Object.values(visibleCategories).every(Boolean);
    onUiChange({
      ...ui,
      visibleCategories: allSelected
        ? NO_CATEGORIES_VISIBLE
        : ALL_CATEGORIES_VISIBLE,
    });
  }

  return (
    // See LoggingScreen: only override `h` when embedded, so the standalone
    // screen keeps ScreenLayout's default full-screen height (a `h={undefined}`
    // would clobber it and collapse an empty screen to its controls' height).
    <ScreenLayout {...(embedded ? { h: "100%", pt: "md" } : {})}>
      {embedded ? null : (
        <Sidebar>
          <SidebarCard>
            <NetworkControls
              filterText={filterText}
              visibleCategories={visibleCategories}
              onFilterChange={(value) =>
                onUiChange({ ...ui, filterText: value })
              }
              onToggleCategory={handleToggleCategory}
              onToggleAllCategories={handleToggleAllCategories}
            />
          </SidebarCard>
        </Sidebar>
      )}
      <NetworkStreamPanel
        entries={entries}
        filterText={filterText}
        visibleCategories={visibleCategories}
        onClear={onClear}
        onExport={onExport}
        sortDirection={sortDirection}
        onSortChange={onSortChange}
        compact={compact}
        onToggleCompact={onToggleCompact}
        embedded={embedded}
        onToggleCategory={handleToggleCategory}
        onToggleAllCategories={handleToggleAllCategories}
        revealId={revealId}
        onRevealComplete={onRevealComplete}
      />
    </ScreenLayout>
  );
}
