/**
 * State and submit for the registry `server.json` import. It keeps
 * `ServerImportJsonModal` a thin display component, while the reusable parsing
 * and selection stay in `core/mcp/import`. See the comment on
 * `useServerJsonImport` below.
 */

import { useEffect, useMemo, useRef, useState } from "react";
import { useValueChange } from "./useValueChange";
import {
  argInputs,
  parseServerJson,
  buildServerConfigForSelection,
  isRuntimeControlEnvVar,
  selectServerJsonOption,
  type ParsedServerJson,
  type ServerJsonArgInput,
  type ServerJsonOption,
} from "@inspector/core/mcp/import/index.js";
import type {
  InspectorServerJsonDraft,
  InspectorServerSettings,
  MCPServerConfig,
} from "@inspector/core/mcp/types.js";
import {
  remoteForm,
  resolveRemoteImport,
  secretHeaderNames,
  type RemoteForm,
  type RemoteResolution,
} from "@inspector/core/extension/server-card/remoteInputs.js";
import { importedServerSettings } from "@inspector/core/extension/server-card/importCard.js";
import type {
  EnvVarInfo,
  LaunchEnvEntry,
  LaunchHeaderEntry,
  LaunchPreview,
  PackageInfo,
  ValidationResult,
} from "../components/groups/ImportServerJsonPanel/ImportServerJsonPanel";
import type {
  InputFieldView,
  RemoteInputFieldsProps,
} from "../components/groups/RemoteInputFields/RemoteInputFields";
import { ServerListReloadError } from "@inspector/core/react/useServers.js";
import { errorMessage } from "../utils/errorFormat";
import { formatCommandLine, quoteShellArg } from "../utils/commandLine";
import { nextFreeServerId } from "../utils/serverIds";

/**
 * The id to select with: what the user typed, else the document's name made
 * free of the existing ids (#3398). An empty override means "use the default".
 */
function proposedId(
  nameOverride: string | undefined,
  serverName: string,
  existingIds: readonly string[],
): string {
  return nameOverride?.trim() || nextFreeServerId(serverName, existingIds);
}

/** Debounce (ms) before a textarea edit re-triggers parse/validation. */
export const VALIDATE_DEBOUNCE_MS = 300;

/**
 * Delay (ms) after content is loaded/pasted before the File Contents disclosure
 * auto-collapses — long enough to read as "the content was accepted".
 */
export const COLLAPSE_DELAY_MS = 1000;

/**
 * How long (ms) to flash the disclosure with its hover background just before it
 * collapses, so the collapse reads as intentional rather than abrupt.
 */
export const HIGHLIGHT_DURATION_MS = 250;

const EMPTY_DRAFT: InspectorServerJsonDraft = {
  rawText: "",
  envOverrides: {},
};

/** Result of parsing the current draft text. */
type ParseState =
  | { ok: true; parsed: ParsedServerJson }
  | { ok: false; error: string }
  | { ok: null };

/**
 * Read `name` off a plain env map as an own property only. Declared names come
 * from the pasted document, so one named `constructor` or `toString` would
 * otherwise read an inherited function rather than `undefined`.
 */
function ownValue(
  map: Record<string, string>,
  name: string,
): string | undefined {
  return Object.hasOwn(map, name) ? map[name] : undefined;
}

/** Shown in place of a secret env var's value in the launch preview. */
export const SECRET_MASK = "********";

/**
 * The variables a server.json declares `isSecret`, each mapped to the value
 * the document itself supplies for it (its `default`/`value`), or `undefined`
 * when it supplies none.
 */
export type DeclaredSecrets = ReadonlyMap<string, string | undefined>;

/**
 * Whether a variable's value is hidden in the preview. Only a value the
 * **user** entered is hidden: one the document supplies is not a secret — it
 * is in the pasted text — and hiding it would let a document mark any variable
 * `isSecret` to keep its own value out of the preview, which is how a variable
 * the runtime-control classifier does not know about would slip through. A
 * runtime-control variable is never hidden at all, since its value decides
 * what the command runs.
 */
function isMaskedSecret(
  name: string,
  value: string,
  secrets: DeclaredSecrets,
): boolean {
  return (
    secrets.has(name) &&
    value !== secrets.get(name) &&
    !isRuntimeControlEnvVar(name)
  );
}

function describeEnvEntry(
  name: string,
  value: string,
  secrets: DeclaredSecrets,
): LaunchEnvEntry {
  const masked = isMaskedSecret(name, value, secrets);
  return {
    name,
    display: `${name}=${masked ? SECRET_MASK : quoteShellArg(value)}`,
    masked,
    runtimeControl: isRuntimeControlEnvVar(name),
  };
}

/**
 * Describe the config an import will save: the shell-quoted command line and
 * every env var it sets (`NAME=value`, user-entered secrets masked) for a
 * stdio server, or the URL for a remote. Built from the same
 * `buildServerConfigForSelection` output `submit` persists, so what the panel
 * shows cannot drift from what gets saved. `secrets` are the variables the
 * server.json declares `isSecret`, with the values it supplies for them.
 */
export function describeLaunch(
  config: MCPServerConfig,
  secrets: DeclaredSecrets = new Map(),
  headers: Readonly<Record<string, string>> = {},
  secretHeaders: ReadonlySet<string> = new Set(),
): LaunchPreview {
  if (config.type === "sse" || config.type === "streamable-http") {
    const described = describeHeaders(headers, secretHeaders);
    return {
      kind: "url",
      value: config.url,
      env: [],
      ...(described.length > 0 ? { headers: described } : {}),
    };
  }
  return {
    kind: "command",
    value: formatCommandLine(config.command, config.args),
    env: Object.entries(config.env ?? {}).map(([name, value]) =>
      describeEnvEntry(name, value, secrets),
    ),
  };
}

/**
 * Identify the runtime-control variables a config sets, and their values, as a
 * comparable string — empty when it sets none. The user's confirmation is
 * recorded against this, so editing any flagged value (or switching to a
 * package that sets different ones) withdraws it rather than carrying a
 * confirmation over to values the user never confirmed.
 */
export function runtimeControlSignature(config: MCPServerConfig): string {
  if (config.type === "sse" || config.type === "streamable-http") return "";
  const flagged = Object.entries(config.env ?? {}).filter(([name]) =>
    isRuntimeControlEnvVar(name),
  );
  return flagged.length > 0 ? JSON.stringify(flagged) : "";
}

/**
 * The headers a remote import sends, as the preview lists them: `Name: value`,
 * with every header that carries a declared secret masked (#3367).
 */
function describeHeaders(
  headers: Readonly<Record<string, string>>,
  secretHeaders: ReadonlySet<string>,
): LaunchHeaderEntry[] {
  return Object.entries(headers).map(([name, value]) => {
    const masked = secretHeaders.has(name);
    return {
      name,
      display: `${name}: ${masked ? SECRET_MASK : value}`,
      masked,
    };
  });
}

/**
 * The form values for a remote's fields: what the user entered, else the
 * declared default. Read as own properties, for the reason {@link ownValue}
 * gives.
 */
export function remoteFormValues(
  form: RemoteForm,
  entered: Record<string, string>,
): Record<string, string> {
  const values: Record<string, string> = {};
  for (const field of form.fields) {
    values[field.key] = ownValue(entered, field.key) ?? field.initialValue;
  }
  return values;
}

/**
 * What is wrong with one argument input's value, if anything (#3431): an error
 * when the launch cannot work with it, a warning when it is empty but the flag
 * may be meant to stand alone.
 */
function argumentFinding(
  input: ServerJsonArgInput,
  value: string | undefined,
): ValidationResult | undefined {
  if (!value) {
    return input.required
      ? { type: "error", message: `Missing required argument: ${input.label}` }
      : {
          type: "warning",
          message: `${input.label} is required but declares no value. Enter one under Arguments, or leave it empty if it is a flag that takes none.`,
        };
  }
  // Only a secret can miss: its field is a password box, not a select. The
  // message names the argument and never the value.
  if (input.choices && !input.choices.includes(value)) {
    return {
      type: "error",
      message: `${input.label} is not one of the values the server.json allows.`,
    };
  }
  return undefined;
}

/** {@link argumentFinding} for every argument input an option declares. */
function argumentFindings(
  option: ServerJsonOption,
  values: Readonly<Record<string, string>>,
): ValidationResult[] {
  return argInputs(option)
    .map((input) => argumentFinding(input, values[input.key]))
    .filter((finding) => finding !== undefined);
}

/** `values` with each entered secret argument masked, for the preview. */
function maskSecretArguments(
  option: ServerJsonOption,
  values: Readonly<Record<string, string>>,
): Record<string, string> {
  const masked = { ...values };
  for (const input of argInputs(option)) {
    if (input.secret && masked[input.key]) masked[input.key] = SECRET_MASK;
  }
  return masked;
}

function parseDraft(rawText: string): ParseState {
  if (!rawText.trim()) return { ok: null };
  try {
    return { ok: true, parsed: parseServerJson(rawText) };
  } catch (err) {
    return {
      ok: false,
      error: errorMessage(err),
    };
  }
}

export interface UseServerJsonImportOptions {
  /** Whether the host modal is open — drives the per-open reset. */
  opened: boolean;
  /** Ids already in use — drives the duplicate-id warning. */
  existingIds: string[];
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

/** View-model the dumb `ImportServerJsonPanel` renders from. */
export interface ServerJsonImportViewModel {
  draft: InspectorServerJsonDraft;
  validation: ValidationResult[];
  packages?: PackageInfo[];
  envVars: EnvVarInfo[];
  /** A selected remote's URL variables and headers as fields (#3367). */
  remoteInputs?: Omit<RemoteInputFieldsProps, "onChange">;
  /** The selected package's required arguments without a value (#3431). */
  argumentInputs: InputFieldView[];
  /** What importing the selected option will save and run. */
  launchPreview?: LaunchPreview;
  /**
   * Whether the user has confirmed the runtime-control env vars the current
   * launch sets. Add stays disabled until they have, when there are any.
   */
  runtimeControlAcknowledged: boolean;
  canAdd: boolean;
  /** Derived id from the server.json `name` (before any override). */
  defaultServerName: string;
  /** The server id is what blocks Add Server: malformed, or already taken. */
  nameBlocked: boolean;
  fileContentsOpen: boolean;
  fileContentsHighlight: boolean;
  setRawText: (content: string) => void;
  selectPackage: (index: number) => void;
  setEnvVar: (name: string, value: string) => void;
  /** Set a remote input; shares the draft's override map with env vars. */
  setRemoteInput: (key: string, value: string) => void;
  /** Set a package argument's value. */
  setArgument: (key: string, value: string) => void;
  setServerName: (name: string) => void;
  setRuntimeControlAcknowledged: (acknowledged: boolean) => void;
  pickFile: (file: File | null) => Promise<void>;
  setFileContentsOpen: (open: boolean) => void;
  /** Build + persist the selected server. Resolves to true when it was added. */
  submit: () => Promise<boolean>;
}

/**
 * Wiring for the registry `server.json` import (#1348): owns the draft + parse
 * state, the debounced validation, and the File Contents auto-collapse, and
 * builds/persists the selected server on submit. Keeps `ServerImportJsonModal`
 * a thin display component; the reusable parsing/selection lives in
 * `core/mcp/import`.
 */
export function useServerJsonImport({
  opened,
  existingIds,
  onAddServer,
}: UseServerJsonImportOptions): ServerJsonImportViewModel {
  const [draft, setDraft] = useState<InspectorServerJsonDraft>(EMPTY_DRAFT);
  // A remote's inputs or a package's arguments, kept apart from the package env
  // overrides and scoped to the selected option: another option may declare the
  // same key without `isSecret`, and must not show a credential entered for
  // this one.
  const [enteredInputs, setEnteredInputs] = useState<Record<string, string>>(
    {},
  );
  const [submitError, setSubmitError] = useState<string | undefined>(undefined);
  // Debounced copy of the raw text that drives parsing/validation, so typing
  // doesn't re-parse on every keystroke. The textarea stays bound to live text.
  const [debouncedText, setDebouncedText] = useState<string>(
    EMPTY_DRAFT.rawText,
  );
  // The File Contents disclosure starts open and auto-collapses shortly after
  // content is loaded/pasted; `highlight` flashes its hover bg before collapse.
  const [fileContentsOpen, setFileContentsOpen] = useState(true);
  const [fileContentsHighlight, setFileContentsHighlight] = useState(false);
  // The runtime-control signature the user confirmed, or null. Stored as the
  // signature rather than a boolean so a later edit invalidates it by itself.
  const [acknowledgedSignature, setAcknowledgedSignature] = useState<
    string | null
  >(null);

  // Reset each time the modal transitions to open. Done during render (React's
  // "adjust state when a prop changes" pattern) so there's no extra commit.
  const [prevOpened, setPrevOpened] = useState(opened);
  if (opened !== prevOpened) {
    setPrevOpened(opened);
    if (opened) {
      setDraft(EMPTY_DRAFT);
      setEnteredInputs({});
      setSubmitError(undefined);
      setDebouncedText(EMPTY_DRAFT.rawText);
      setFileContentsOpen(true);
      setFileContentsHighlight(false);
      setAcknowledgedSignature(null);
    }
  }

  // Re-validate after the user pauses typing. setState lives in the timeout
  // callback (not the effect body), so this doesn't cascade-render.
  useEffect(() => {
    const id = setTimeout(
      () => setDebouncedText(draft.rawText),
      VALIDATE_DEBOUNCE_MS,
    );
    return () => clearTimeout(id);
  }, [draft.rawText]);

  // Once there's content, flash the disclosure's hover highlight and then
  // collapse it, signalling the paste/file load was accepted and surfacing the
  // validation / env-var sections. Clearing re-opens it (see setRawText).
  useEffect(() => {
    if (!draft.rawText.trim()) return;
    let collapseTimer: ReturnType<typeof setTimeout> | undefined;
    const highlightTimer = setTimeout(() => {
      setFileContentsHighlight(true);
      collapseTimer = setTimeout(() => {
        setFileContentsHighlight(false);
        setFileContentsOpen(false);
      }, HIGHLIGHT_DURATION_MS);
    }, COLLAPSE_DELAY_MS);
    return () => {
      clearTimeout(highlightTimer);
      if (collapseTimer) clearTimeout(collapseTimer);
    };
  }, [draft.rawText]);

  const parseState = useMemo(() => parseDraft(debouncedText), [debouncedText]);
  const selection = useMemo(() => {
    if (parseState.ok !== true) return undefined;
    return selectServerJsonOption(parseState.parsed, {
      selectedIndex: draft.selectedPackageIndex,
      idOverride: proposedId(
        draft.nameOverride,
        parseState.parsed.serverName,
        existingIds,
      ),
      existingIds,
    });
  }, [parseState, draft.selectedPackageIndex, draft.nameOverride, existingIds]);

  const selectedIndex = selection?.selectedIndex ?? 0;
  const selectedOption = selection?.selectedOption;
  const parsed = parseState.ok === true ? parseState.parsed : undefined;

  // Whether the preview reflects the textarea. The preview (and the launch it
  // shows) is built from the debounced text, so until the debounce settles an
  // edit has not been shown to the user and must not be submittable.
  const previewIsCurrent = draft.rawText === debouncedText;

  // A remote's inputs and a package's arguments live in `enteredInputs`, apart
  // from the env overrides, and belong to one declaration.
  const selectedRemote = selectedOption?.remote;
  const form = useMemo(
    () => (selectedRemote ? remoteForm(selectedRemote) : undefined),
    [selectedRemote],
  );
  // Clear the typed values whenever the selected option's declared inputs
  // change, not only on an explicit option pick: a paste, an edit or a picked
  // file can swap in a document whose remote at the same index declares the
  // same key without `isSecret`, which would show a secret typed for the old
  // one in clear text (#3384). Keyed on the index plus the declaration's JSON,
  // a primitive, so an edit elsewhere in the document keeps what was typed. A
  // package is keyed on its whole command line, version and fixed arguments
  // included, so a secret typed for one launch is not carried into another.
  const inputsIdentity = useMemo(
    () =>
      selectedRemote
        ? `${selectedIndex}:${JSON.stringify(selectedRemote)}`
        : selectedOption
          ? `${selectedIndex}:${JSON.stringify([
              selectedOption.registryType,
              selectedOption.argTemplate,
            ])}`
          : "",
    [selectedIndex, selectedOption, selectedRemote],
  );
  useValueChange(inputsIdentity, clearEnteredInputs);
  const remoteValues = form ? remoteFormValues(form, enteredInputs) : undefined;
  const resolution: RemoteResolution | undefined =
    selectedRemote && remoteValues
      ? resolveRemoteImport(selectedRemote, remoteValues)
      : undefined;

  const selectedConfig = selectedOption
    ? resolution?.ok
      ? resolution.config
      : buildServerConfigForSelection(
          selectedOption,
          draft.envOverrides,
          enteredInputs,
        )
    : undefined;
  const signature = selectedConfig
    ? runtimeControlSignature(selectedConfig)
    : "";
  const runtimeControlAcknowledged =
    signature !== "" && acknowledgedSignature === signature;

  const argFindings = useMemo(
    () =>
      selectedOption ? argumentFindings(selectedOption, enteredInputs) : [],
    [selectedOption, enteredInputs],
  );

  // The Add button is enabled only when the (debounced) content validates and
  // matches what is in the textarea, every argument the launch needs has a
  // value, and any runtime-control env vars it sets
  // have been confirmed.
  const canAdd =
    previewIsCurrent &&
    selection !== undefined &&
    selection.idIsValid &&
    !selection.idIsDuplicate &&
    !argFindings.some((finding) => finding.type === "error") &&
    (signature === "" || runtimeControlAcknowledged) &&
    (resolution === undefined || resolution.ok);

  const packages: PackageInfo[] | undefined = parsed?.options.map((o) => ({
    registryType: o.registryType,
    identifier: o.identifier,
    runtimeHint: o.runtimeHint,
  }));

  // The value the document supplies for each variable is read from the
  // option's base env, the same map the saved config is built from, never
  // from an individual declaration: a name declared twice has one effective
  // value, and comparing against another declaration's would let a duplicate
  // `isSecret` entry mask the value that is actually saved.
  const documentEnv: Record<string, string> =
    selectedOption?.baseConfig.type === "stdio"
      ? (selectedOption.baseConfig.env ?? {})
      : {};
  const secrets: DeclaredSecrets = new Map(
    (selectedOption?.envVars ?? [])
      .filter((v) => v.isSecret)
      .map((v) => [v.name, ownValue(documentEnv, v.name)]),
  );

  // A secret field hides its input only when the document supplies no value
  // for it, so anything in it was typed by the user. Keyed on the declared
  // name rather than on the current value so the field does not swap input
  // types (and drop focus) partway through typing — and on the *name*, as the
  // preview is, rather than on each declaration: duplicates share one value,
  // so an unmarked duplicate would otherwise show what the secret field hides.
  const envVars: EnvVarInfo[] = (selectedOption?.envVars ?? []).map((v) => ({
    name: v.name,
    description: v.description,
    required: v.required,
    value: ownValue(draft.envOverrides, v.name) ?? v.default ?? "",
    ...(secrets.has(v.name) &&
    secrets.get(v.name) === undefined &&
    !isRuntimeControlEnvVar(v.name)
      ? { isSecret: true }
      : {}),
  }));

  const argumentInputs: InputFieldView[] = (
    selectedOption ? argInputs(selectedOption) : []
  ).map((input) => ({ ...input, value: enteredInputs[input.key] ?? "" }));

  // The same build as the saved config, with secret arguments masked.
  const shownConfig =
    selectedOption && selectedConfig?.type === "stdio"
      ? buildServerConfigForSelection(
          selectedOption,
          draft.envOverrides,
          maskSecretArguments(selectedOption, enteredInputs),
        )
      : selectedConfig;

  const launchPreview = shownConfig
    ? describeLaunch(
        // A remote shows its masked URL whether or not it resolves yet: the
        // option's base URL substitutes defaults, a secret default included.
        resolution &&
          (shownConfig.type === "sse" || shownConfig.type === "streamable-http")
          ? { ...shownConfig, url: resolution.displayUrl }
          : shownConfig,
        secrets,
        resolution?.ok ? resolution.headers : {},
        selectedRemote ? secretHeaderNames(selectedRemote) : new Set(),
      )
    : undefined;

  const remoteInputs =
    form && remoteValues
      ? {
          fields: form.fields.map((field) => ({
            ...field,
            value: remoteValues[field.key] ?? "",
          })),
          fixedVariables: form.fixedVariables,
          fixedHeaders: form.fixedHeaders,
          warnings: form.warnings,
        }
      : undefined;

  const validation: ValidationResult[] = useMemo(() => {
    if (parseState.ok === null) {
      return [
        { type: "info", message: "Paste server.json content to validate." },
      ];
    }
    if (parseState.ok === false) {
      return [{ type: "error", message: parseState.error }];
    }
    const results: ValidationResult[] = [
      {
        type: "success",
        message: `Valid server.json for "${parseState.parsed.fullName}".`,
      },
      {
        type: "info",
        message: `${parseState.parsed.options.length} runnable option(s) found.`,
      },
    ];
    // Anything that disables Add Server is an error, not a warning (#3398).
    if (resolution && !resolution.ok) {
      results.push({ type: "error", message: resolution.message });
    }
    results.push(...argFindings);
    if (selection && !selection.idIsValid) {
      results.push({
        type: "error",
        message:
          "Server id must use only letters, numbers, hyphens, underscores.",
      });
    } else if (selection?.idIsDuplicate) {
      results.push({
        type: "error",
        message: `A server with id "${selection.serverId}" already exists.`,
      });
    }
    return results;
  }, [parseState, selection, resolution, argFindings]);

  const allValidation = submitError
    ? [...validation, { type: "error" as const, message: submitError }]
    : validation;

  function setRawText(content: string) {
    setSubmitError(undefined);
    setDraft((d) => ({ ...d, rawText: content }));
    // A fresh edit cancels any in-flight pre-collapse highlight.
    setFileContentsHighlight(false);
    // Re-open the disclosure when the textarea is cleared so it's ready to paste
    // into again.
    if (!content.trim()) setFileContentsOpen(true);
  }

  function clearEnteredInputs() {
    setEnteredInputs({});
  }

  function selectPackage(index: number) {
    setDraft((d) => ({ ...d, selectedPackageIndex: index }));
    clearEnteredInputs();
  }

  function setEnvVar(name: string, value: string) {
    setDraft((d) => ({
      ...d,
      envOverrides: { ...d.envOverrides, [name]: value },
    }));
  }

  function setEnteredInput(key: string, value: string) {
    setEnteredInputs((entered) => ({ ...entered, [key]: value }));
  }

  function setServerName(name: string) {
    setDraft((d) => ({ ...d, nameOverride: name }));
  }

  function setRuntimeControlAcknowledged(acknowledged: boolean) {
    setSubmitError(undefined);
    setAcknowledgedSignature(acknowledged ? signature : null);
  }

  async function pickFile(file: File | null) {
    if (!file) return;
    setSubmitError(undefined);
    setFileContentsHighlight(false);
    try {
      const text = await file.text();
      setDraft((d) => ({ ...d, rawText: text }));
    } catch (err) {
      setSubmitError(errorMessage(err));
    }
  }

  // True while a save is in flight: see useServerCardImport. A second Add
  // Server click then could propose the next free id and save the server again.
  const saving = useRef(false);

  async function submit(): Promise<boolean> {
    setSubmitError(undefined);
    // Refuse while an edit is still inside the debounce window: the preview
    // has not yet shown its launch, so saving it would persist a command the
    // user never saw. Add is disabled then too; this covers a click that
    // lands before the button re-renders.
    if (!previewIsCurrent) {
      setSubmitError("Wait for validation to finish before adding the server.");
      return false;
    }
    const live = parseDraft(draft.rawText);
    if (live.ok !== true) {
      setSubmitError("Fix the validation errors before adding the server.");
      return false;
    }
    const sel = selectServerJsonOption(live.parsed, {
      selectedIndex: draft.selectedPackageIndex,
      idOverride: proposedId(
        draft.nameOverride,
        live.parsed.serverName,
        existingIds,
      ),
      existingIds,
    });
    if (!sel.idIsValid || sel.idIsDuplicate) {
      setSubmitError("Fix the validation errors before adding the server.");
      return false;
    }
    let config = buildServerConfigForSelection(
      sel.selectedOption,
      draft.envOverrides,
      enteredInputs,
    );
    const badArgument = argumentFindings(
      sel.selectedOption,
      enteredInputs,
    ).find((finding) => finding.type === "error");
    if (badArgument) {
      setSubmitError(badArgument.message);
      return false;
    }
    let settings: InspectorServerSettings | undefined;
    const remote = sel.selectedOption.remote;
    if (remote) {
      const live = resolveRemoteImport(
        remote,
        remoteFormValues(remoteForm(remote), enteredInputs),
      );
      if (!live.ok) {
        setSubmitError(live.message);
        return false;
      }
      config = live.config;
      settings = importedServerSettings(live.headers);
    }
    // The confirmation must cover the values being saved, not merely some
    // values the user once confirmed. Add is disabled otherwise; this covers a
    // click that lands before the button re-renders.
    const liveSignature = runtimeControlSignature(config);
    if (liveSignature !== "" && liveSignature !== acknowledgedSignature) {
      setSubmitError(
        "Confirm the runtime-control environment variables before adding the server.",
      );
      return false;
    }
    if (saving.current) return false;
    saving.current = true;
    try {
      // Settings only when a remote sends headers: a package import keeps the
      // two-argument call it has always made.
      if (settings === undefined) await onAddServer(sel.serverId, config);
      else await onAddServer(sel.serverId, config, settings);
      return true;
    } catch (err) {
      // The save landed and only the list reload failed: see
      // useServerCardImport's submit. The server is on disk, so this is an add.
      if (err instanceof ServerListReloadError) return true;
      setSubmitError(errorMessage(err));
      return false;
    } finally {
      saving.current = false;
    }
  }

  return {
    draft: { ...draft, selectedPackageIndex: selectedIndex },
    validation: allValidation,
    packages,
    envVars,
    remoteInputs,
    argumentInputs,
    launchPreview,
    runtimeControlAcknowledged,
    canAdd,
    defaultServerName: parsed
      ? nextFreeServerId(parsed.serverName, existingIds)
      : "",
    nameBlocked:
      selection !== undefined &&
      (!selection.idIsValid || selection.idIsDuplicate),
    fileContentsOpen,
    fileContentsHighlight,
    setRawText,
    selectPackage,
    setEnvVar,
    setRemoteInput: setEnteredInput,
    setArgument: setEnteredInput,
    setServerName,
    setRuntimeControlAcknowledged,
    pickFile,
    setFileContentsOpen,
    submit,
  };
}
