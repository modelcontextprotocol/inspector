/**
 * Modal for importing servers from another client's config file. See the
 * comment on `ServerImportConfigModal` below.
 */

import {
  Alert,
  Badge,
  Button,
  FileButton,
  Group,
  Loader,
  Modal,
  NativeSelect,
  SegmentedControl,
  Stack,
  Text,
  TextInput,
} from "@mantine/core";
import {
  IMPORT_STRATEGY_LIST,
  type ConflictResolution,
  type ImportSourceResult,
} from "@inspector/core/mcp/import/index.js";
import type { MCPServerConfig } from "@inspector/core/mcp/types.js";
import {
  useImportClientConfig,
  type AdditionAction,
  type ImportOutcome,
} from "../../../hooks/useImportClientConfig";

export interface ServerImportConfigModalProps {
  opened: boolean;
  /** Ids already in the catalog — drives conflict detection + rename defaults. */
  existingIds: string[];
  onClose: () => void;
  /** Read a client's well-known config on the backend (authed GET). */
  onFetchSource: (type: string) => Promise<ImportSourceResult>;
  onAddServer: (id: string, config: MCPServerConfig) => Promise<void>;
  onUpdateServer: (
    originalId: string,
    newId: string,
    config: MCPServerConfig,
  ) => Promise<void>;
}

const SectionStack = Stack.withProps({ gap: "md" });
const SourceRow = Group.withProps({
  gap: "sm",
  align: "flex-end",
  wrap: "nowrap",
});
const Actions = Group.withProps({ justify: "flex-end", gap: "sm", mt: "md" });
const RowGroup = Group.withProps({
  justify: "space-between",
  wrap: "nowrap",
  gap: "sm",
});
const DimText = Text.withProps({ size: "sm", c: "dimmed" });
const ModalTitle = Text.withProps({ fw: 700, span: true });
// Heading above a review/summary group (New servers / Already exists / Import
// complete).
const GroupHeading = Text.withProps({ fw: 600, size: "sm" });
const AppModalLg = Modal.withProps({ size: "lg", centered: true });
const DetailError = Text.withProps({
  size: "xs",
  c: "var(--inspector-status-error)",
});
const ImportErrorAlert = Alert.withProps({
  color: "red",
  title: "Import error",
});
const ClientSelect = NativeSelect.withProps({ label: "Client", flex: 1 });

/**
 * Source-picker dropdown options, derived from the strategy registry. A leading
 * empty option acts as the "nothing selected yet" placeholder (Import stays
 * disabled until a real client is chosen).
 */
const SOURCE_OPTIONS = [
  { value: "", label: "Select a client…" },
  ...IMPORT_STRATEGY_LIST.map((s) => ({ value: s.id, label: s.label })),
];

const RESOLUTION_DATA = [
  { value: "overwrite", label: "Overwrite" },
  { value: "skip", label: "Skip" },
  { value: "rename", label: "Rename" },
];

const ADDITION_DATA = [
  { value: "import", label: "Import" },
  { value: "skip", label: "Skip" },
];

/** Display label + badge color for each per-server import outcome. */
const OUTCOME_META: Record<
  ImportOutcome["status"],
  { label: string; color: string }
> = {
  added: { label: "Imported", color: "green" },
  overwritten: { label: "Overwritten", color: "blue" },
  renamed: { label: "Renamed", color: "blue" },
  skipped: { label: "Skipped", color: "gray" },
  failed: { label: "Failed", color: "red" },
};

/**
 * Display shell for the "Import from client config" flow (#1348): a source picker /
 * file upload, a per-server review with conflict resolution, and an outcome
 * summary. All orchestration lives in `useImportClientConfig`.
 */
export function ServerImportConfigModal({
  opened,
  existingIds,
  onClose,
  onFetchSource,
  onAddServer,
  onUpdateServer,
}: ServerImportConfigModalProps) {
  const vm = useImportClientConfig({
    opened,
    existingIds,
    onFetchSource,
    onAddServer,
    onUpdateServer,
  });
  const { plan } = vm;

  const importSelectedSource = () => {
    // void: a click handler cannot await; pickSource shows its own failure.
    if (vm.selectedType) void vm.pickSource(vm.selectedType);
  };

  return (
    <AppModalLg
      opened={opened}
      onClose={onClose}
      title={<ModalTitle>Import from client config</ModalTitle>}
    >
      <SectionStack>
        {vm.error ? <ImportErrorAlert>{vm.error}</ImportErrorAlert> : null}
        {vm.notice ? <Alert variant="warning">{vm.notice}</Alert> : null}

        {vm.phase === "select" ? (
          <SectionStack>
            <DimText>
              Import MCP servers from another client. Choose a known client
              (read on this machine) or upload its config file.
            </DimText>
            <SourceRow>
              <ClientSelect
                data={SOURCE_OPTIONS}
                value={vm.selectedType ?? ""}
                onChange={(e) =>
                  vm.setSelectedType(e.currentTarget.value || null)
                }
              />
              <Button
                disabled={!vm.selectedType}
                onClick={importSelectedSource}
              >
                Import
              </Button>
              <FileButton
                accept="application/json,.json"
                // void: pickFile shows its own failure.
                onChange={(file) => void vm.pickFile(file)}
              >
                {(props) => (
                  <Button {...props} variant="default">
                    From file…
                  </Button>
                )}
              </FileButton>
            </SourceRow>
          </SectionStack>
        ) : null}

        {vm.phase === "loading" ? (
          <Group gap="sm">
            <Loader size="sm" />
            <Text size="sm">Working…</Text>
          </Group>
        ) : null}

        {vm.phase === "review" && plan ? (
          <SectionStack>
            {plan.additions.length > 0 ? (
              <Stack gap="xs">
                <GroupHeading>
                  New servers ({plan.additions.length})
                </GroupHeading>
                {plan.additions.map((a) => (
                  <RowGroup key={a.id}>
                    <Text size="sm">{a.id}</Text>
                    <SegmentedControl
                      size="xs"
                      data={ADDITION_DATA}
                      /* v8 ignore next -- the `?? "import"` fallback is dead:
                         the hook seeds additionActions[id] = "import" for every
                         addition before review renders, so the value is always
                         present. */
                      value={vm.additionActions[a.id] ?? "import"}
                      onChange={(value) =>
                        vm.setAdditionAction(a.id, value as AdditionAction)
                      }
                    />
                  </RowGroup>
                ))}
              </Stack>
            ) : null}

            {plan.conflicts.length > 0 ? (
              <Stack gap="xs">
                <GroupHeading>
                  Already exists ({plan.conflicts.length})
                </GroupHeading>
                {plan.conflicts.map((conflict) => {
                  const res = vm.resolutions[conflict.id];
                  return (
                    <Stack key={conflict.id} gap="xs">
                      <RowGroup>
                        <Text size="sm">{conflict.id}</Text>
                        <SegmentedControl
                          size="xs"
                          data={RESOLUTION_DATA}
                          /* v8 ignore next -- the `res?.` / `?? "skip"`
                             fallback is dead: the hook seeds resolutions[id]
                             with action "skip" for every conflict before review
                             renders, so `res` and `res.action` are always
                             present. */
                          value={res?.action ?? "skip"}
                          onChange={(value) =>
                            vm.setResolution(
                              conflict.id,
                              value as ConflictResolution,
                            )
                          }
                        />
                      </RowGroup>
                      {res?.action === "rename" ? (
                        <TextInput
                          size="xs"
                          aria-label={`New id for ${conflict.id}`}
                          value={res.renameTo}
                          error={vm.renameErrors[conflict.id]}
                          onChange={(e) =>
                            vm.setRenameTo(conflict.id, e.currentTarget.value)
                          }
                        />
                      ) : null}
                    </Stack>
                  );
                })}
              </Stack>
            ) : null}

            <Actions>
              <Button variant="default" onClick={vm.back}>
                Back
              </Button>
              <Button
                // void: runImport records each entry's failure in the summary.
                onClick={() => void vm.runImport()}
                disabled={!vm.canImport}
              >
                Import {vm.importCount} server{vm.importCount === 1 ? "" : "s"}
              </Button>
            </Actions>
          </SectionStack>
        ) : null}

        {vm.phase === "summary" ? (
          <SectionStack>
            <GroupHeading>Import complete</GroupHeading>
            {vm.outcomes.map((o) => {
              const meta = OUTCOME_META[o.status];
              return (
                <Stack key={`${o.id}-${o.status}`} gap={2}>
                  <RowGroup>
                    <Text size="sm">{o.id}</Text>
                    <Badge color={meta.color} variant="light">
                      {meta.label}
                    </Badge>
                  </RowGroup>
                  {o.detail ? <DetailError>{o.detail}</DetailError> : null}
                </Stack>
              );
            })}
            <Actions>
              <Button onClick={onClose}>Done</Button>
            </Actions>
          </SectionStack>
        ) : null}
      </SectionStack>
    </AppModalLg>
  );
}
