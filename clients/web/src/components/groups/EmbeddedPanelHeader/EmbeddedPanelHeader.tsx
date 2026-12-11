/**
 * Compact header for a monitoring panel (Tasks, Logs, Protocol, Network,
 * Console) embedded in the sidebar. See the comment on `EmbeddedPanelHeader`
 * below.
 */

import type { ReactNode } from "react";
import { Group, Stack } from "@mantine/core";
import {
  CompactFilter,
  type CompactFilterGroup,
} from "../../elements/CompactFilter/CompactFilter";
import {
  MonitoringOverflowMenu,
  type MonitoringOverflowMenuProps,
} from "../../elements/MonitoringOverflowMenu/MonitoringOverflowMenu";
import { STREAM_SCROLLBAR_SIZE_PX } from "../../elements/EmbeddableScrollArea/EmbeddableScrollArea";

interface EmbeddedPanelHeaderBaseProps {
  /** The panel's heading (and any badge beside it). */
  heading: ReactNode;
  /** Sort, Clear and Export for the overflow menu. */
  menu: MonitoringOverflowMenuProps;
  /** The panel's expand/collapse toggle, when it has one to show. */
  listToggle?: ReactNode;
  /**
   * Whether the panel's underlying list holds anything: the TOTAL count, not
   * what the filter or search leaves visible (#3238). With nothing to filter,
   * sort, clear, export or expand, the header shows the title alone. A filter
   * that hides every row keeps its controls, or the user could not undo it,
   * which is why this is not derived from the visible rows. Defaults to `true`.
   */
  hasItems?: boolean;
}

// The compact filter is optional as a pair: a panel with nothing to filter
// beyond the sidebar's shared search (Console, #3237) passes neither, and the
// row below the title is then left out.
type EmbeddedPanelHeaderFilterProps =
  | {
      /** Accessible name for the compact filter's trigger. */
      filterLabel: string;
      filterGroups: CompactFilterGroup[];
    }
  | { filterLabel?: undefined; filterGroups?: undefined };

type EmbeddedPanelHeaderProps = EmbeddedPanelHeaderBaseProps &
  EmbeddedPanelHeaderFilterProps;

// Inset by the list's scrollbar gutter, so the right-hand controls end where
// the cards below do rather than overshooting them into the gutter.
const HeaderStack = Stack.withProps({
  gap: "xs",
  mb: "sm",
  pr: STREAM_SCROLLBAR_SIZE_PX,
});

// Both rows put their left content at the left edge and their last control at
// the right edge, so the toggle and the overflow menu line up in one column.
const HeaderRow = Group.withProps({
  justify: "space-between",
  wrap: "nowrap",
});

// Keeps the title row's right-hand controls together, so its `space-between`
// spreads only heading vs. controls.
const TitleControls = Group.withProps({
  gap: "xs",
  wrap: "nowrap",
});

/**
 * The header of a monitoring panel shown in the sidebar (#3167). The full-size
 * header's Sort, Clear and Export buttons don't fit the narrow column alongside
 * a filter, so they move to an overflow menu. The expand/collapse toggle, the
 * control used most, takes the title row's right; the menu, used least, takes
 * the right of the row below, opposite the compact filter (#3238). A panel with
 * no filter (Console) has no row below, so its menu stays at the title row's
 * right, after the toggle. An empty panel (`hasItems={false}`) shows the title
 * alone.
 */
export function EmbeddedPanelHeader({
  heading,
  filterLabel,
  filterGroups,
  menu,
  listToggle,
  hasItems = true,
}: EmbeddedPanelHeaderProps) {
  if (!hasItems) {
    return (
      <HeaderStack>
        <HeaderRow>{heading}</HeaderRow>
      </HeaderStack>
    );
  }

  const overflowMenu = <MonitoringOverflowMenu {...menu} />;
  return (
    <HeaderStack>
      <HeaderRow>
        {heading}
        <TitleControls>
          {listToggle}
          {filterGroups ? null : overflowMenu}
        </TitleControls>
      </HeaderRow>
      {filterGroups ? (
        <HeaderRow>
          <CompactFilter aria-label={filterLabel} groups={filterGroups} />
          {overflowMenu}
        </HeaderRow>
      ) : null}
    </HeaderStack>
  );
}
