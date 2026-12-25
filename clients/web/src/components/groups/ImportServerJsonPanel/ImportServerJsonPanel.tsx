/**
 * Body of the server.json import dialog: paste or load a server.json, see its
 * validation results, pick a package or remote, fill its env vars, and review
 * exactly what will be saved and run. The launch preview and the
 * runtime-control env-var confirmation exist because a package label alone does
 * not describe the spawned process. See the comment on `LaunchPreview` below.
 */

import {
  Accordion,
  Alert,
  Badge,
  Button,
  Checkbox,
  Code,
  Divider,
  FileButton,
  Group,
  PasswordInput,
  Radio,
  Stack,
  Text,
  TextInput,
  Title,
} from "@mantine/core";
import { ClearButton } from "../../elements/ClearButton/ClearButton";
import { JsonEditor } from "../../elements/JsonEditor/JsonEditor";
import type { InspectorServerJsonDraft } from "@inspector/core/mcp/types.js";
import {
  RemoteInputFields,
  type RemoteInputFieldsProps,
} from "../RemoteInputFields/RemoteInputFields";

export interface ValidationResult {
  type: "success" | "warning" | "info" | "error";
  message: string;
}

export interface PackageInfo {
  registryType: string;
  identifier: string;
  runtimeHint: string;
}

/**
 * Exactly what importing the selected option will save and run, shown before
 * the user commits. A server.json's `runtimeArguments` are spliced in ahead of
 * the package reference, so the package label alone does not describe the
 * spawned process — this does.
 */
export interface LaunchPreview {
  /** `command` for a stdio package, `url` for a remote. */
  kind: "command" | "url";
  /** The full, shell-quoted command line (stdio) or the remote URL. */
  value: string;
  /** Every env var the saved config sets, in the order it sets them. */
  env: LaunchEnvEntry[];
  /**
   * For a remote: every header the saved server sends, secrets masked
   * (#3367). Absent or empty when it sends none.
   */
  headers?: LaunchHeaderEntry[];
}

/** One header a remote sends, as the preview shows it. */
export interface LaunchHeaderEntry {
  name: string;
  /** `Name: value`, or `Name: ********` when `masked`. */
  display: string;
  /** The value carries a declared secret and is hidden in `display`. */
  masked: boolean;
}

/** One environment variable the launch sets, as the preview shows it. */
export interface LaunchEnvEntry {
  name: string;
  /** `NAME=value` with the value shell-quoted, or masked when `masked`. */
  display: string;
  /** The value is a declared secret and is hidden in `display`. */
  masked: boolean;
  /**
   * The variable changes which code the command loads or where it fetches
   * packages from, so the command line alone does not say what will run.
   */
  runtimeControl: boolean;
}

export interface EnvVarInfo {
  name: string;
  description?: string;
  required: boolean;
  value: string;
  /** Declared secret: the field hides its value. */
  isSecret?: boolean;
}

export interface ImportServerJsonPanelProps {
  draft: InspectorServerJsonDraft;
  validation: ValidationResult[];
  packages?: PackageInfo[];
  envVars: EnvVarInfo[];
  /** The resolved launch of the selected option; shown whenever present. */
  launchPreview?: LaunchPreview;
  /**
   * Whether the user has confirmed the launch's runtime-control env vars.
   * Only read when the preview flags at least one.
   */
  runtimeControlAcknowledged?: boolean;
  onRuntimeControlAcknowledgedChange?: (acknowledged: boolean) => void;
  onJsonChange: (content: string) => void;
  onSelectPackage: (index: number) => void;
  onEnvVarChange: (name: string, value: string) => void;
  onServerNameChange: (name: string) => void;
  /** The id derived from the server.json `name`, shown read-only in the
   *  Server Name disclosure (the override field replaces it when set). */
  defaultServerName?: string;
  onAddServer: () => void;
  /** Disables the Add Server button while the pasted content isn't valid. */
  addDisabled?: boolean;
  /**
   * Controls the "File Contents" disclosure. When `onFileContentsChange` is
   * provided the disclosure is controlled (the wiring layer can auto-collapse
   * it after content loads); otherwise it's uncontrolled and defaults to open.
   */
  fileContentsOpen?: boolean;
  onFileContentsChange?: (open: boolean) => void;
  /**
   * When true, the "File Contents" control is painted with its hover
   * background — used as a brief pre-collapse flash so the auto-collapse reads
   * intentionally.
   */
  fileContentsHighlight?: boolean;
  /**
   * Load server.json content from a file. When provided, a "Choose file…"
   * button is rendered next to the paste hint; the handler reads the file and
   * feeds its text back through `onJsonChange`.
   */
  onPickFile?: (file: File | null) => void;
  /**
   * The selected remote's URL variables and headers as form fields (#3367).
   * Rendered in place of Environment Variables when present.
   */
  remoteInputs?: Omit<RemoteInputFieldsProps, "onChange">;
  onRemoteInputChange?: (key: string, value: string) => void;
}

const validationIcons: Record<
  ValidationResult["type"],
  { icon: string; color: string }
> = {
  success: { icon: "\u2713", color: "green" },
  warning: { icon: "\u26A0", color: "yellow" },
  info: { icon: "\u2139", color: "blue" },
  error: { icon: "\u2717", color: "red" },
};

const HintText = Text.withProps({
  size: "sm",
  c: "dimmed",
});

const HeaderRow = Group.withProps({
  justify: "space-between",
  align: "center",
  wrap: "nowrap",
});

// The header's trailing controls. `nowrap` keeps Clear beside Choose file…
// rather than wrapping one under the other in a narrow modal.
const HeaderActions = Group.withProps({ gap: "xs", wrap: "nowrap" });

const ChooseFileButton = Button.withProps({
  variant: "default",
  size: "xs",
});

// Clears the pasted document. It sits in the header row rather than inside the
// editor: Ace renders its own DOM and has no `rightSection` to hang a control
// in, and an absolutely-positioned button over a scrolling editor would sit on
// top of the text it is meant to help with.
const ClearContentsButton = Button.withProps({
  variant: "subtle",
  size: "xs",
  color: "gray",
});

const DefaultNameInput = TextInput.withProps({
  label: "From configuration",
  description: "The id derived from the server.json name.",
  readOnly: true,
});

const OverrideNameInput = TextInput.withProps({
  label: "Override",
  description: "Optional. Used instead of the name above.",
  rightSectionPointerEvents: "auto",
});

// `nowrap` keeps the icon beside a message long enough to wrap, instead of
// leaving the icon alone on a line above it.
const ValidationRow = Group.withProps({
  gap: "xs",
  wrap: "nowrap",
  align: "flex-start",
});

const LaunchCode = Code.withProps({
  block: true,
  variant: "wrapping",
});

const LaunchEnvList = Stack.withProps({ gap: "xs" });

const LaunchEnvRow = Group.withProps({
  gap: "xs",
  align: "center",
  wrap: "nowrap",
});

const LaunchEnvCode = Code.withProps({
  block: true,
  variant: "wrapping",
  flex: 1,
  miw: 0,
});

// The `status` variant pins amber hues to an AA-contrast fill in both schemes;
// a plain `light` orange chip does not clear 4.5:1.
const RuntimeControlBadge = Badge.withProps({
  color: "orange",
  variant: "status",
});

const SecretBadge = Badge.withProps({
  color: "gray",
  variant: "light",
});

const RuntimeControlAlert = Alert.withProps({
  variant: "warning",
  title: "These variables change what runs",
});

const AlertBody = Stack.withProps({ gap: "sm" });

const AlertText = Text.withProps({ size: "sm" });

function formatLaunchTitle(preview: LaunchPreview): string {
  return preview.kind === "command" ? "Command to Run:" : "Remote URL:";
}

function formatLaunchHint(preview: LaunchPreview): string {
  return preview.kind === "command"
    ? "Review this before adding: the command and environment below are exactly what will be saved and run."
    : "Review this before adding: the URL and headers below are exactly what will be saved and sent.";
}

function formatRuntimeControlWarning(entries: LaunchEnvEntry[]): string {
  const names = entries.map((entry) => entry.name).join(", ");
  return (
    `${names} ${entries.length === 1 ? "controls" : "control"} the runtime ` +
    "rather than the server: they can change which code the command loads, " +
    "or where it downloads the package from, so the command line above does " +
    "not by itself say what will run. Add this server only if you trust where " +
    "this server.json came from and expect these values."
  );
}

interface LaunchEnvProps {
  env: LaunchEnvEntry[];
}

/** The env vars the launch sets, one `NAME=value` row each, flags beside. */
function LaunchEnv({ env }: LaunchEnvProps) {
  return (
    <LaunchEnvList role="group" aria-label="Resolved environment">
      <HintText>Environment variables set:</HintText>
      {env.map((entry) => (
        <LaunchEnvRow key={entry.name}>
          <LaunchEnvCode>{entry.display}</LaunchEnvCode>
          {entry.runtimeControl && (
            <RuntimeControlBadge>Runtime control</RuntimeControlBadge>
          )}
          {entry.masked && <SecretBadge>Secret</SecretBadge>}
        </LaunchEnvRow>
      ))}
    </LaunchEnvList>
  );
}

interface LaunchHeadersProps {
  headers: LaunchHeaderEntry[];
}

/** The headers a remote sends, one `Name: value` row each. */
function LaunchHeaders({ headers }: LaunchHeadersProps) {
  return (
    <LaunchEnvList role="group" aria-label="Resolved headers">
      <HintText>Headers set:</HintText>
      {headers.map((entry) => (
        <LaunchEnvRow key={entry.name}>
          <LaunchEnvCode>{entry.display}</LaunchEnvCode>
          {entry.masked && <SecretBadge>Secret</SecretBadge>}
        </LaunchEnvRow>
      ))}
    </LaunchEnvList>
  );
}

export interface ValidationResultsProps {
  validation: ValidationResult[];
}

/**
 * The validation messages, one icon-led row each. The Server Card import
 * (#3367, #3398) renders it inside its own accordion pleat; this panel wraps
 * it in `ValidationResults`.
 */
export function ValidationList({ validation }: ValidationResultsProps) {
  return (
    <Stack gap="xs">
      {validation.map((result, index) => {
        const { icon, color } = validationIcons[result.type];
        return (
          <ValidationRow key={index}>
            <Text c={color}>{icon}</Text>
            <Text size="sm">{result.message}</Text>
          </ValidationRow>
        );
      })}
    </Stack>
  );
}

/** The Validation Results disclosure, open by default. */
function ValidationResults({ validation }: ValidationResultsProps) {
  // Accordion stays inline: a compound, `multiple`-discriminated generic, so
  // `.withProps()` loses its JSX call signature.
  return (
    <Accordion variant="separated" defaultValue="validation">
      <Accordion.Item value="validation">
        <Accordion.Control>Validation Results</Accordion.Control>
        <Accordion.Panel>
          <ValidationList validation={validation} />
        </Accordion.Panel>
      </Accordion.Item>
    </Accordion>
  );
}

export interface LaunchPreviewBlockProps {
  preview: LaunchPreview;
}

/**
 * What an import will save, without a heading: the review hint, the command
 * or URL, then the env vars or headers it sets. The Server Card import (#3367,
 * #3398) titles it with its accordion pleat; this panel uses
 * `LaunchPreviewBlock`.
 */
export function LaunchPreviewDetails({ preview }: LaunchPreviewBlockProps) {
  return (
    <>
      <HintText>{formatLaunchHint(preview)}</HintText>
      <LaunchCode aria-label="Resolved launch">{preview.value}</LaunchCode>
      {preview.env.length > 0 && <LaunchEnv env={preview.env} />}
      {preview.headers && preview.headers.length > 0 && (
        <LaunchHeaders headers={preview.headers} />
      )}
    </>
  );
}

/** `LaunchPreviewDetails` under its "Command to Run:" / "Remote URL:" title. */
function LaunchPreviewBlock({ preview }: LaunchPreviewBlockProps) {
  return (
    <>
      <Title order={5}>{formatLaunchTitle(preview)}</Title>
      <LaunchPreviewDetails preview={preview} />
    </>
  );
}

interface RuntimeControlWarningProps {
  flagged: LaunchEnvEntry[];
  acknowledged: boolean;
  onAcknowledgedChange?: (acknowledged: boolean) => void;
}

/** Explains the flagged variables and takes the confirmation Add waits on. */
function RuntimeControlWarning({
  flagged,
  acknowledged,
  onAcknowledgedChange,
}: RuntimeControlWarningProps) {
  return (
    <RuntimeControlAlert>
      <AlertBody>
        <AlertText>{formatRuntimeControlWarning(flagged)}</AlertText>
        <Checkbox
          label="I have reviewed these values and want to run the command with them"
          checked={acknowledged}
          onChange={(e) => onAcknowledgedChange?.(e.currentTarget.checked)}
        />
      </AlertBody>
    </RuntimeControlAlert>
  );
}

interface EnvVarFieldProps {
  envVar: EnvVarInfo;
  onEnvVarChange: (name: string, value: string) => void;
}

/**
 * One editable env var. A declared secret gets a `PasswordInput`, whose
 * visibility toggle occupies the right section the clear button uses
 * elsewhere, so it has no clear button.
 */
function EnvVarField({ envVar, onEnvVarChange }: EnvVarFieldProps) {
  if (envVar.isSecret) {
    return (
      <PasswordInput
        label={envVar.name}
        description={envVar.description}
        withAsterisk={envVar.required}
        value={envVar.value}
        onChange={(e) => onEnvVarChange(envVar.name, e.currentTarget.value)}
      />
    );
  }
  return (
    <TextInput
      label={envVar.name}
      description={envVar.description}
      withAsterisk={envVar.required}
      value={envVar.value}
      onChange={(e) => onEnvVarChange(envVar.name, e.currentTarget.value)}
      rightSectionPointerEvents="auto"
      rightSection={
        envVar.value ? (
          <ClearButton onClick={() => onEnvVarChange(envVar.name, "")} />
        ) : null
      }
    />
  );
}

function noop(): void {}

function formatPackageLabel(pkg: PackageInfo): string {
  return `${pkg.registryType}: ${pkg.identifier} (${pkg.runtimeHint})`;
}

export function ImportServerJsonPanel({
  draft,
  validation,
  packages,
  envVars,
  launchPreview,
  runtimeControlAcknowledged,
  onRuntimeControlAcknowledgedChange,
  onJsonChange,
  onSelectPackage,
  onEnvVarChange,
  onServerNameChange,
  defaultServerName,
  onAddServer,
  addDisabled,
  fileContentsOpen,
  onFileContentsChange,
  fileContentsHighlight,
  onPickFile,
  remoteInputs,
  onRemoteInputChange,
}: ImportServerJsonPanelProps) {
  // Validation results + the name-override field only make sense once there's
  // something to validate, so they stay hidden until content is pasted/loaded.
  const hasContent = draft.rawText.trim().length > 0;
  const flaggedEnv =
    launchPreview?.env.filter((entry) => entry.runtimeControl) ?? [];
  return (
    <Stack gap="md">
      <HeaderRow>
        <HintText>Paste server.json content, or load it from a file:</HintText>
        <HeaderActions>
          {hasContent && (
            <ClearContentsButton onClick={() => onJsonChange("")}>
              Clear
            </ClearContentsButton>
          )}
          {onPickFile ? (
            <FileButton accept="application/json,.json" onChange={onPickFile}>
              {(props) => (
                <ChooseFileButton {...props}>Choose file…</ChooseFileButton>
              )}
            </FileButton>
          ) : null}
        </HeaderActions>
      </HeaderRow>

      {/* Accordions here stay inline: Accordion is a compound,
          `multiple`-discriminated generic, so `.withProps()` loses its JSX call
          signature (same tooling limit as Box). */}
      <Accordion
        variant="separated"
        transitionDuration={325}
        {...(onFileContentsChange
          ? {
              value: fileContentsOpen ? "file-contents" : null,
              onChange: (value: string | null) =>
                onFileContentsChange(value === "file-contents"),
            }
          : { defaultValue: "file-contents" })}
      >
        <Accordion.Item value="file-contents">
          <Accordion.Control
            bg={
              fileContentsHighlight
                ? "var(--inspector-surface-subtle)"
                : undefined
            }
          >
            File Contents
          </Accordion.Control>
          <Accordion.Panel>
            <JsonEditor
              ariaLabel="File Contents"
              value={draft.rawText}
              onChange={onJsonChange}
              minLines={8}
              maxLines={20}
            />
          </Accordion.Panel>
        </Accordion.Item>
      </Accordion>

      {hasContent && (
        <>
          <ValidationResults validation={validation} />

          {packages && packages.length > 1 && (
            <>
              <Divider />
              <Title order={5}>Package Selection:</Title>
              <Radio.Group
                value={String(draft.selectedPackageIndex ?? 0)}
                onChange={(value) => onSelectPackage(Number(value))}
              >
                <Stack gap="xs">
                  {packages.map((pkg, index) => (
                    <Radio
                      key={index}
                      value={String(index)}
                      label={formatPackageLabel(pkg)}
                    />
                  ))}
                </Stack>
              </Radio.Group>
            </>
          )}

          {launchPreview && (
            <>
              <Divider />
              <LaunchPreviewBlock preview={launchPreview} />
              {flaggedEnv.length > 0 && (
                <RuntimeControlWarning
                  flagged={flaggedEnv}
                  acknowledged={runtimeControlAcknowledged ?? false}
                  onAcknowledgedChange={onRuntimeControlAcknowledgedChange}
                />
              )}
            </>
          )}

          {remoteInputs &&
            (remoteInputs.fields.length > 0 ||
              remoteInputs.fixedHeaders.length > 0 ||
              remoteInputs.fixedVariables.length > 0 ||
              remoteInputs.warnings.length > 0) && (
              <>
                <Divider />
                <RemoteInputFields
                  {...remoteInputs}
                  onChange={onRemoteInputChange ?? noop}
                />
              </>
            )}

          {envVars.length > 0 && (
            <>
              <Divider />
              <Title order={5}>Environment Variables:</Title>
              {envVars.map((envVar) => (
                <EnvVarField
                  key={envVar.name}
                  envVar={envVar}
                  onEnvVarChange={onEnvVarChange}
                />
              ))}
            </>
          )}

          <Accordion variant="separated" defaultValue="server-name">
            <Accordion.Item value="server-name">
              <Accordion.Control>Server Name</Accordion.Control>
              <Accordion.Panel>
                <Stack gap="sm">
                  <DefaultNameInput value={defaultServerName ?? ""} />
                  <OverrideNameInput
                    value={draft.nameOverride ?? ""}
                    onChange={(e) => onServerNameChange(e.currentTarget.value)}
                    rightSection={
                      draft.nameOverride ? (
                        <ClearButton onClick={() => onServerNameChange("")} />
                      ) : null
                    }
                  />
                </Stack>
              </Accordion.Panel>
            </Accordion.Item>
          </Accordion>
        </>
      )}

      <Group justify="flex-end">
        <Button onClick={onAddServer} disabled={addDisabled}>
          Add Server
        </Button>
      </Group>
    </Stack>
  );
}
