/**
 * Toolbar above the server list: expand/collapse all, export the list as
 * `mcp.json`, and the Add Server menu, which is hidden in a read-only session.
 */

import { Button, Group } from "@mantine/core";
import { ListToggle } from "../../elements/ListToggle/ListToggle";
import {
  ServerAddMenu,
  type AddServerMenuProps,
} from "../ServerAddMenu/ServerAddMenu.js";

export interface ServerListControlsProps extends AddServerMenuProps {
  compact: boolean;
  serverCount: number;
  onToggleList: () => void;
  /** Download the current server list as a canonical `mcp.json` file. */
  onExport: () => void;
  /** When false (read-only session), the Add menu is hidden. Defaults to true. */
  writable?: boolean;
}

// `gap="sm"` matches the header's control spacing (its RightSection group), so
// these buttons sit the same distance apart as the header icons.
const ControlsRow = Group.withProps({
  justify: "flex-end",
  gap: "sm",
});

export function ServerListControls({
  compact,
  serverCount,
  onToggleList,
  onAddManually,
  onImportConfig,
  onImportServerJson,
  onImportServerCard,
  onExport,
  writable = true,
}: ServerListControlsProps) {
  return (
    <ControlsRow>
      <Button variant="default" onClick={onExport} disabled={serverCount === 0}>
        Export
      </Button>
      {writable && (
        <ServerAddMenu
          onAddManually={onAddManually}
          onImportConfig={onImportConfig}
          onImportServerJson={onImportServerJson}
          onImportServerCard={onImportServerCard}
        />
      )}
      {serverCount > 0 && (
        <ListToggle compact={compact} onToggle={onToggleList} />
      )}
    </ControlsRow>
  );
}
