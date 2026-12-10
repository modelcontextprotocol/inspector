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

export interface EmbeddedPanelHeaderProps {
  /** The panel's heading (and any badge beside it). */
  heading: ReactNode;
  /** Accessible name for the compact filter's trigger. */
  filterLabel: string;
  filterGroups: CompactFilterGroup[];
  /** Sort, Clear and Export for the overflow menu. */
  menu: MonitoringOverflowMenuProps;
  /** The panel's expand/collapse toggle, when it has one to show. */
  listToggle?: ReactNode;
}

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
 * expand/collapse toggle kept beside it.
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
      <ControlsRow>
        <CompactFilter aria-label={filterLabel} groups={filterGroups} />
        {listToggle}
      </ControlsRow>
    </HeaderStack>
  );
}
