/**
 * The server list's Add Server dropdown: add a server manually, import from a
 * client config, or import a registry `server.json`. Presentational; each
 * choice is a callback the parent wires to its modal.
 */

import { Button, Menu } from "@mantine/core";
import { RiArrowDownSLine } from "react-icons/ri";

export interface AddServerMenuProps {
  onAddManually: () => void;
  onImportConfig: () => void;
  onImportServerJson: () => void;
}

export function ServerAddMenu({
  onAddManually,
  onImportConfig,
  onImportServerJson,
}: AddServerMenuProps) {
  const Icon = RiArrowDownSLine;
  return (
    <Menu>
      <Menu.Target>
        <Button rightSection={<Icon size={20} />}>Add Servers</Button>
      </Menu.Target>
      <Menu.Dropdown>
        <Menu.Item onClick={onAddManually}>+ Add manually</Menu.Item>
        <Menu.Item onClick={onImportConfig}>
          Import from client config
        </Menu.Item>
        <Menu.Item onClick={onImportServerJson}>
          Import from registry config
        </Menu.Item>
      </Menu.Dropdown>
    </Menu>
  );
}
