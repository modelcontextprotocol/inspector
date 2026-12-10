/**
 * Overflow menu holding sort, Clear and Export for a monitoring panel shown in
 * the sidebar (#3167). See the comment on `MonitoringOverflowMenu` below.
 */

import { ActionIcon, CheckIcon, Menu } from "@mantine/core";
import {
  TbDotsVertical,
  TbDownload,
  TbSortAscending2,
  TbSortDescending2,
  TbTrash,
} from "react-icons/tb";
import type { SortDirection } from "../SortToggle/SortToggle";

export interface MonitoringOverflowMenuProps {
  sortDirection: SortDirection;
  onSortChange: (next: SortDirection) => void;
  onClear: () => void;
  onExport: () => void;
  /** Whether there is anything to clear. */
  canClear: boolean;
  /** Whether there is anything to export. */
  canExport: boolean;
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

/**
 * The three-dot overflow menu at the top right of a monitoring panel when it is
 * shown in the sidebar (#3167). It holds the panel's sort order, Clear and
 * Export, which the full-size screens show as header buttons; moving them here
 * frees the header row below the title for the compact filter. Expand/collapse
 * stays on that row because it is used too often to bury in a menu.
 */
export function MonitoringOverflowMenu({
  sortDirection,
  onSortChange,
  onClear,
  onExport,
  canClear,
  canExport,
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
        <Menu.Label>Sort</Menu.Label>
        {SORT_ITEMS.map(({ value, label, Icon }) => (
          <Menu.Item
            key={value}
            leftSection={<Icon size={16} />}
            rightSection={
              value === sortDirection ? (
                <CheckIcon size={12} aria-hidden />
              ) : null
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
        <Menu.Item
          leftSection={<TbTrash size={16} />}
          disabled={!canClear}
          onClick={onClear}
        >
          Clear
        </Menu.Item>
        <Menu.Item
          leftSection={<TbDownload size={16} />}
          disabled={!canExport}
          onClick={onExport}
        >
          Export
        </Menu.Item>
      </Menu.Dropdown>
    </Menu>
  );
}
