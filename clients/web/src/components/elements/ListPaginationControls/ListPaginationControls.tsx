/**
 * Paginated-mode switch and "Load next page" control for the Tools, Resources
 * and Prompts lists. See the comment on `ListPaginationControls` below.
 */

import { Button, Group, Stack, Switch, Text } from "@mantine/core";

export interface ListPaginationControlsProps {
  /**
   * True when the list is fetched one page at a time (backed by the server's
   * `paginatedLists` setting). False = auto-aggregate every page on load.
   */
  paginated: boolean;
  /** Toggle paginated mode. Wired to write the `paginatedLists` setting. */
  onPaginatedChange: (paginated: boolean) => void;
  /** Paginated mode only: the server returned a `nextCursor` to load. */
  canLoadMore: boolean;
  /** Paginated mode only: number of pages loaded so far (status label). */
  loadedPages: number;
  /** Paginated mode only: fetch the next page. */
  onLoadMore: () => void;
  /**
   * Whether the list is known to span more than one page. Until it is, the
   * whole control is hidden: on a single-page list both modes make the same
   * request and show the same list, so the switch would change nothing
   * (#3364).
   */
  multiPage: boolean;
  /**
   * Whether the list has finished its first load this connection. Not read by
   * this control — it rides along so the list header beside it can withhold
   * its count until there is one to show (#2607). Absent means loaded.
   */
  loaded?: boolean;
}

// Switch fully left, "Load next page" fully right; the page-count sits on its
// own line under the row.
const ControlsRow = Group.withProps({
  gap: "sm",
  align: "center",
  justify: "space-between",
  wrap: "nowrap",
});

const ModeSwitch = Switch.withProps({
  size: "sm",
  "aria-label": "Fetch lists one page at a time",
});

const LoadMoreButton = Button.withProps({
  size: "compact-sm",
  variant: "light",
});

const StatusText = Text.withProps({
  size: "xs",
  ta: "center",
  c: "var(--inspector-text-secondary)",
});

/**
 * Sidebar control for a paginated list (Tools/Resources/Prompts). A "Paginated"
 * switch toggles between auto-aggregating every page and fetching one page at a
 * time; in paginated mode a "Load next page" button (to the right of the
 * switch) surfaces the server's `nextCursor` and a status shows how many pages
 * are loaded. The control shows only for a list known to span more than one
 * page (#3364): on a single page both modes look the same. That does not bring
 * back the trap #3358 fixed — a persisted "paginated" left on with no switch —
 * because on a single-page list the setting changes nothing, and the switch
 * returns as soon as the list grows a second page. Within a multi-page list the
 * button and status still drop away once every page is loaded in one go.
 */
export function ListPaginationControls({
  paginated,
  onPaginatedChange,
  canLoadMore,
  loadedPages,
  onLoadMore,
  multiPage,
}: ListPaginationControlsProps) {
  if (!multiPage) return null;
  // Every page is loaded (no `nextCursor` left) in a single page load: drop
  // the disabled button and the status, which would only say "1 page · end"
  // (#1721). Unreachable for a single-page list, which hides the control
  // outright above.
  const showPageControls = paginated && (canLoadMore || loadedPages !== 1);

  return (
    <Stack gap={4}>
      <ControlsRow>
        <ModeSwitch
          label="Paginated"
          checked={paginated}
          onChange={(e) => onPaginatedChange(e.currentTarget.checked)}
        />
        {showPageControls ? (
          <LoadMoreButton disabled={!canLoadMore} onClick={onLoadMore}>
            Load next page
          </LoadMoreButton>
        ) : null}
      </ControlsRow>
      {showPageControls ? (
        <StatusText>
          {loadedPages} {loadedPages === 1 ? "page" : "pages"} loaded
          {canLoadMore ? "" : " · end"}
        </StatusText>
      ) : null}
    </Stack>
  );
}
