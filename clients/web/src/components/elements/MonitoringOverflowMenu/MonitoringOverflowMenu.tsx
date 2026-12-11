/**
 * Overflow menu holding sort, Refresh, Clear and Export for a monitoring panel
 * shown in the sidebar (#3167). See the comment on `MonitoringOverflowMenu`
 * below.
 */

import { ActionIcon, CheckIcon, Menu } from "@mantine/core";
import {
  TbDotsVertical,
  TbDownload,
  TbRefresh,
  TbSortAscending2,
  TbSortDescending2,
  TbTrash,
} from "react-icons/tb";
import type { SortDirection } from "../SortToggle/SortToggle";

export interface MonitoringOverflowMenuProps {
  /** The current sort order. The Sort section shows only when this and
   *  `onSortChange` are both given; a panel with no order (Tasks) omits them. */
  sortDirection?: SortDirection;
  onSortChange?: (next: SortDirection) => void;
  /** Reloads the panel's list; omitted, the menu has no Refresh (#3236). */
  onRefresh?: () => void;
  onClear: () => void;
  /** The Clear item's label, for a panel whose Clear removes only some of its
   *  entries ("Clear Completed"). Defaults to "Clear". */
  clearLabel?: string;
  /** Omitted, the menu has no Export (#3236). */
  onExport?: () => void;
  /** Whether there is anything to clear. */
  canClear: boolean;
  /** Whether there is anything to export. */
  canExport?: boolean;
}

const MenuTrigger = ActionIcon.withProps({
  variant: "default",
  size: 36,
  "aria-label": "More actions",
});

const SORT_ITEMS: {
  value: SortDirection;
  label: string;
  Icon: typeof TbSortDescending2;
}[] = [
  { value: "newest-first", label: "Newest First", Icon: TbSortDescending2 },
  { value: "oldest-first", label: "Oldest First", Icon: TbSortAscending2 },
];

// The Sort label, one item per order with a check on the active one, and the
// divider that separates them from the actions below.
function SortSection({
  sortDirection,
  onSortChange,
}: {
  sortDirection: SortDirection;
  onSortChange: (next: SortDirection) => void;
}) {
  return (
    <>
      <Menu.Label>Sort</Menu.Label>
      {SORT_ITEMS.map(({ value, label, Icon }) => (
        <Menu.Item
          key={value}
          leftSection={<Icon size={16} />}
          rightSection={
            value === sortDirection ? <CheckIcon size={12} aria-hidden /> : null
          }
          // The check is decorative; `aria-current` is what tells a screen
          // reader which order is active. Mantine fixes the item's role at
          // `menuitem`, so `menuitemradio` + `aria-checked` isn't available.
          aria-current={value === sortDirection ? "true" : undefined}
          onClick={() => onSortChange(value)}
        >
          {label}
        </Menu.Item>
      ))}
      <Menu.Divider />
    </>
  );
}

/**
 * The three-dot overflow menu of a monitoring panel when it is shown in the
 * sidebar (#3167). It holds the panel's sort order, Clear and Export, which the
 * full-size screens show as header buttons, and sits at the right of the row
 * below the title, opposite the compact filter (the title row's right for a
 * panel with no filter). Expand/collapse is used too often to bury in a menu,
 * so it takes the title row's right instead (#3238). Sort and Export are
 * optional and Refresh is opt-in, so a panel with a different set of actions
 * (Tasks: Refresh and Clear Completed, #3236) shows only its own.
 */
export function MonitoringOverflowMenu({
  sortDirection,
  onSortChange,
  onRefresh,
  onClear,
  clearLabel = "Clear",
  onExport,
  canClear,
  canExport = false,
}: MonitoringOverflowMenuProps) {
  return (
    // No initial-focus placeholder: Mantine otherwise renders a focusable
    // `div` inside the `role="menu"` dropdown, which axe rejects
    // (aria-required-children — a menu may contain only menu items). Without it
    // focus lands on the dropdown itself, and the arrow keys still reach the
    // items. Stays inline: `Menu` is a compound, non-`factory()` component whose
    // `.withProps` returns props rather than a component.
    <Menu position="bottom-end" width={180} withInitialFocusPlaceholder={false}>
      <Menu.Target>
        <MenuTrigger>
          <TbDotsVertical size={18} />
        </MenuTrigger>
      </Menu.Target>
      <Menu.Dropdown>
        {sortDirection && onSortChange ? (
          <SortSection
            sortDirection={sortDirection}
            onSortChange={onSortChange}
          />
        ) : null}
        {onRefresh ? (
          <Menu.Item leftSection={<TbRefresh size={16} />} onClick={onRefresh}>
            Refresh
          </Menu.Item>
        ) : null}
        <Menu.Item
          leftSection={<TbTrash size={16} />}
          disabled={!canClear}
          onClick={onClear}
        >
          {clearLabel}
        </Menu.Item>
        {onExport ? (
          <Menu.Item
            leftSection={<TbDownload size={16} />}
            disabled={!canExport}
            onClick={onExport}
          >
            Export
          </Menu.Item>
        ) : null}
      </Menu.Dropdown>
    </Menu>
  );
}
