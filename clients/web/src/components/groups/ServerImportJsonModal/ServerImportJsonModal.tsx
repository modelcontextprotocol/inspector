/**
 * Modal for importing a registry `server.json`. See the comment on
 * `ServerImportJsonModal` below.
 */

import { Modal, Text } from "@mantine/core";
import type {
  InspectorServerSettings,
  MCPServerConfig,
} from "@inspector/core/mcp/types.js";
import { useServerJsonImport } from "../../../hooks/useServerJsonImport";
import { ImportServerJsonPanel } from "../ImportServerJsonPanel/ImportServerJsonPanel";

const ModalTitle = Text.withProps({ fw: 700, span: true });
const AppModalLg = Modal.withProps({ size: "lg", centered: true });

export interface ServerImportJsonModalProps {
  opened: boolean;
  /** Ids already in use — drives the duplicate-id warning. */
  existingIds: string[];
  onClose: () => void;
  /**
   * Persist the chosen server. Resolves once the catalog has been updated.
   * `settings` carries a remote's resolved headers, when it sends any.
   */
  onAddServer: (
    id: string,
    config: MCPServerConfig,
    settings?: InspectorServerSettings,
  ) => Promise<void> | void;
}

/**
 * Display shell for the registry `server.json` import (#1348). All orchestration
 * (parsing, debounced validation, selection, auto-collapse, submit) lives in
 * `useServerJsonImport`; this component only renders the modal + dumb panel.
 */
export function ServerImportJsonModal({
  opened,
  existingIds,
  onClose,
  onAddServer,
}: ServerImportJsonModalProps) {
  const vm = useServerJsonImport({ opened, existingIds, onAddServer });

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
      title={<ModalTitle>Import from registry config</ModalTitle>}
    >
      <ImportServerJsonPanel
        draft={vm.draft}
        validation={vm.validation}
        packages={vm.packages}
        envVars={vm.envVars}
        remoteInputs={vm.remoteInputs}
        onRemoteInputChange={vm.setRemoteInput}
        argumentInputs={vm.argumentInputs}
        onArgumentChange={vm.setArgument}
        launchPreview={vm.launchPreview}
        runtimeControlAcknowledged={vm.runtimeControlAcknowledged}
        onRuntimeControlAcknowledgedChange={vm.setRuntimeControlAcknowledged}
        addDisabled={!vm.canAdd}
        fileContentsOpen={vm.fileContentsOpen}
        nameBlocked={vm.nameBlocked}
        onFileContentsChange={vm.setFileContentsOpen}
        fileContentsHighlight={vm.fileContentsHighlight}
        onJsonChange={vm.setRawText}
        onSelectPackage={vm.selectPackage}
        onEnvVarChange={vm.setEnvVar}
        onServerNameChange={vm.setServerName}
        defaultServerName={vm.defaultServerName}
        onAddServer={addAndClose}
        // void: pickFile shows its own failure.
        onPickFile={(file) => void vm.pickFile(file)}
      />
    </AppModalLg>
  );
}
