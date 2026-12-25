/**
 * The server list's Add Server dropdown: add a server manually, import from a
 * client config, import a registry `server.json`, or import from a Server
 * Card (#3367). Each item opens a dialog, so each ends in an ellipsis
 * (#3398). Presentational; each
 * choice is a callback the parent wires to its modal.
 */

import { Button, Menu } from "@mantine/core";
import { RiArrowDownSLine } from "react-icons/ri";

export interface AddServerMenuProps {
  onAddManually: () => void;
  onImportConfig: () => void;
  onImportServerJson: () => void;
  /** Opens the Server Card import (#3367). */
  onImportServerCard: () => void;
}

export function ServerAddMenu({
  onAddManually,
  onImportConfig,
  onImportServerJson,
  onImportServerCard,
}: AddServerMenuProps) {
  const Icon = RiArrowDownSLine;
  return (
    <Menu>
      <Menu.Target>
        <Button rightSection={<Icon size={20} />}>Add Servers</Button>
      </Menu.Target>
      <Menu.Dropdown>
        <Menu.Item onClick={onAddManually}>Add manually…</Menu.Item>
        <Menu.Item onClick={onImportConfig}>
          Import from client config…
        </Menu.Item>
        <Menu.Item onClick={onImportServerJson}>
          Import from registry config…
        </Menu.Item>
        <Menu.Item onClick={onImportServerCard}>
          Import from Server Card…
        </Menu.Item>
      </Menu.Dropdown>
    </Menu>
  );
}
