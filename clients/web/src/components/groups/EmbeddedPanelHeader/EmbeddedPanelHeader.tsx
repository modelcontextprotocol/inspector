/**
 * Compact header for a Logs/Protocol/Network panel embedded in the monitoring
 * sidebar. See the comment on `EmbeddedPanelHeader` below.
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

interface EmbeddedPanelHeaderBaseProps {
  /** The panel's heading (and any badge beside it). */
  heading: ReactNode;
  /** Sort, Clear and Export for the overflow menu. */
  menu: MonitoringOverflowMenuProps;
  /** The panel's expand/collapse toggle, when it has one to show. */
  listToggle?: ReactNode;
}

// The compact filter is optional as a pair: a panel with nothing to filter
// beyond the sidebar's shared search (Console, #3237) passes neither, and the
// row below the title is then left out unless a list toggle needs it.
type EmbeddedPanelHeaderFilterProps =
  | {
      /** Accessible name for the compact filter's trigger. */
      filterLabel: string;
      filterGroups: CompactFilterGroup[];
    }
  | { filterLabel?: undefined; filterGroups?: undefined };

type EmbeddedPanelHeaderProps = EmbeddedPanelHeaderBaseProps &
  EmbeddedPanelHeaderFilterProps;

const HeaderStack = Stack.withProps({
  gap: "xs",
  mb: "sm",
});

const TitleRow = Group.withProps({
  justify: "space-between",
  wrap: "nowrap",
});

const ControlsRow = Group.withProps({
  gap: "xs",
  wrap: "nowrap",
});

/**
 * The header of a Logs/Protocol/Network panel shown in the monitoring sidebar
 * (#3167). The full-size header's Sort, Clear and Export buttons don't fit the
 * narrow column alongside a filter, so they move to an overflow menu at the
 * title row's right, and the row below holds the compact filter with the
 * expand/collapse toggle kept beside it. A panel with no filter and no toggle
 * gets the title row alone.
 */
export function EmbeddedPanelHeader({
  heading,
  filterLabel,
  filterGroups,
  menu,
  listToggle,
}: EmbeddedPanelHeaderProps) {
  return (
    <HeaderStack>
      <TitleRow>
        {heading}
        <MonitoringOverflowMenu {...menu} />
      </TitleRow>
      {filterGroups || listToggle ? (
        <ControlsRow>
          {filterGroups ? (
            <CompactFilter aria-label={filterLabel} groups={filterGroups} />
          ) : null}
          {listToggle}
        </ControlsRow>
      ) : null}
    </HeaderStack>
  );
}
