/**
 * Modal for importing a server from a Server Card (SEP-2127, #3367). See the
 * comment on `ServerImportCardModal` below.
 */

import { Modal, Text } from "@mantine/core";
import type {
  InspectorServerSettings,
  MCPServerConfig,
} from "@inspector/core/mcp/types.js";
import { useServerCardImport } from "../../../hooks/useServerCardImport";
import { ImportServerCardPanel } from "../ImportServerCardPanel/ImportServerCardPanel";

const ModalTitle = Text.withProps({ fw: 700, span: true });
const AppModalLg = Modal.withProps({ size: "lg", centered: true });

export interface ServerImportCardModalProps {
  opened: boolean;
  /** Ids already in use — drives the duplicate-id warning. */
  existingIds: string[];
  onClose: () => void;
  /**
   * Persist the chosen server. Resolves once the catalog has been updated.
   * `settings` carries the resolved headers and the card source.
   */
  onAddServer: (
    id: string,
    config: MCPServerConfig,
    settings?: InspectorServerSettings,
  ) => Promise<void> | void;
  /**
   * Opens the hosting checks for what step 1 holds; the link renders only
   * when this is provided (#3369).
   */
  onCheckCard?: (target: string) => void;
  /** Switches to the registry `server.json` import (#3398). */
  onOpenRegistryImport?: () => void;
}

/**
 * Display shell for the Server Card import. All orchestration (the lookups,
 * the steps, the input mapping, submit) lives in `useServerCardImport`; this
 * component only renders the modal and the dumb panel.
 */
export function ServerImportCardModal({
  opened,
  existingIds,
  onClose,
  onAddServer,
  onCheckCard,
  onOpenRegistryImport,
}: ServerImportCardModalProps) {
  const vm = useServerCardImport({ opened, existingIds, onAddServer });

  const addAndClose = () => {
    // void: a click handler cannot await; submit() shows its own failure
    // and resolves false, so the chain only closes on success.
    void vm.submit().then((added) => {
      if (added) onClose();
    });
  };

  return (
    <AppModalLg
      opened={opened}
      onClose={onClose}
      title={<ModalTitle>Import from Server Card</ModalTitle>}
    >
      <ImportServerCardPanel
        input={vm.input}
        view={vm.view}
        canRetry={vm.canRetry}
        submitError={vm.submitError}
        onInputChange={vm.setInput}
        // void: each lookup reports its own failure as the error step.
        onFetch={() => void vm.fetchTarget()}
        // void: as above.
        onRetry={() => void vm.retry()}
        onBack={vm.back}
        onSelectRow={vm.selectRow}
        onContinue={vm.continueWithRow}
        onSelectRemote={vm.selectRemote}
        onRemoteInputChange={vm.setRemoteInput}
        onServerNameChange={vm.setServerName}
        onAddServer={addAndClose}
        onCheckCard={onCheckCard}
        onOpenRegistryImport={onOpenRegistryImport}
      />
    </AppModalLg>
  );
}
