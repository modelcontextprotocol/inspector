/**
 * State and submit for the Server Card import (#3367): step 1 takes a card
 * URL, an MCP server URL or a domain; step 2 (domain only) picks one card from
 * the domain's AI Catalog; step 3 configures the chosen remote and adds it.
 * Keeps `ServerImportCardModal` a thin display component, while the lookups
 * and the input mapping stay in `core/extension/server-card`.
 *
 * Every card and catalog request goes through the backend's `/api/fetch`
 * relay (`getWebProxiedFetch`), never straight from the browser: a card host
 * owes the Inspector's page origin no CORS headers, and the relay keeps the
 * destination guard in the path. Nothing here connects: Add saves a config,
 * and the user connects to it from the server list as with any other.
 */

import { useEffect, useMemo, useRef, useState } from "react";
import {
  formatFetchRefusal,
  type FetchRefusal,
} from "@inspector/core/auth/fetchRefusal.js";
import type {
  InspectorServerSettings,
  MCPServerConfig,
} from "@inspector/core/mcp/types.js";
import { validateStoreId } from "@inspector/core/storage/store-id.js";
import {
  cardServerId,
  classifyCardTarget,
  describeCardError,
  hasRemote,
  importedServerSettings,
  lookUpCatalog,
  lookUpServerCard,
  NO_REMOTE_MESSAGE,
  type CatalogRow,
  type FoundCard,
} from "@inspector/core/extension/server-card/importCard.js";
import {
  remoteForm,
  resolveRemoteImport,
  secretHeaderNames,
} from "@inspector/core/extension/server-card/remoteInputs.js";
import {
  serverCardCache,
  type ServerCardCache,
} from "@inspector/core/extension/server-card/fetchCard.js";
import { ServerCardError } from "@inspector/core/extension/server-card/sdkShim.js";
import type {
  LaunchPreview,
  ValidationResult,
} from "../components/groups/ImportServerJsonPanel/ImportServerJsonPanel";
import type { RemoteInputFieldsProps } from "../components/groups/RemoteInputFields/RemoteInputFields";
import { getAuthToken } from "../lib/authToken";
import { getWebProxiedFetch } from "../lib/webProxiedFetch";
import { ServerListReloadError } from "@inspector/core/react/useServers.js";
import { errorMessage } from "../utils/errorFormat";
import { formatJsonValue, JSON_TOO_DEEP_NOTICE } from "../utils/jsonFormat";
import { describeLaunch, remoteFormValues } from "./useServerJsonImport";
import { nextFreeServerId } from "../utils/serverIds";

/** A failed lookup, shown in place of step 2 or 3 with Back and Retry. */
export interface CardImportError {
  message: string;
  /** One line per URL tried, when there was more than one. */
  details: string[];
}

/** The step 2 picker: a catalog's Server Card entries. */
export interface CardImportCatalog {
  catalogUrl: string;
  domain: string;
  rows: CatalogRow[];
  selectedIdentifier?: string;
}

/** The step 3 form, for one card. */
export interface CardImportConfigure {
  found: FoundCard;
  /** The card's title or name, for the step header. */
  title: string;
  /** Where the card was read from, for the step header. */
  sourceLabel: string;
  /** The card document, for the Card Contents disclosure. */
  cardJson: string;
  validation: ValidationResult[];
  /** Each remote's label, for the picker shown when there are several. */
  remotes: string[];
  selectedRemoteIndex: number;
  remoteInputs: Omit<RemoteInputFieldsProps, "onChange">;
  launchPreview: LaunchPreview;
  defaultServerName: string;
  nameOverride: string;
  canAdd: boolean;
  /** The server id is what blocks Add Server: malformed, or already taken. */
  nameBlocked: boolean;
}

/** Which body the modal shows. */
export type CardImportStep =
  | { step: "target" }
  | { step: "loading"; message: string }
  | { step: "catalog"; catalog: CardImportCatalog }
  | { step: "configure"; configure: CardImportConfigure }
  | { step: "error"; error: CardImportError };

export interface UseServerCardImportOptions {
  /** Whether the host modal is open — drives the per-open reset. */
  opened: boolean;
  /** Ids already in use — drives the duplicate-id warning. */
  existingIds: string[];
  /** Persist the chosen server. Resolves once the catalog has been updated. */
  onAddServer: (
    id: string,
    config: MCPServerConfig,
    settings?: InspectorServerSettings,
  ) => Promise<void> | void;
  /** The fetch card requests use; the backend relay by default. */
  fetchFn?: typeof fetch;
  /** The card cache; the process-wide one by default. */
  cache?: ServerCardCache;
}

export interface ServerCardImportViewModel {
  /** What step 1's field holds. */
  input: string;
  view: CardImportStep;
  /** Whether Retry or Refresh repeats a lookup. */
  canRetry: boolean;
  submitError?: string;
  setInput: (value: string) => void;
  /** Look up what step 1 holds. */
  fetchTarget: () => Promise<void>;
  /** Repeat the last lookup, revalidating the cache. */
  retry: () => Promise<void>;
  back: () => void;
  selectRow: (identifier: string) => void;
  /** Step 2 → step 3 for the selected row. */
  continueWithRow: () => void;
  selectRemote: (index: number) => void;
  setRemoteInput: (key: string, value: string) => void;
  setServerName: (name: string) => void;
  /** Build + persist the server. Resolves to true when it was added. */
  submit: () => Promise<boolean>;
}

/** The step 3 inputs the user has edited. */
interface ConfigureDraft {
  found: FoundCard;
  selectedRemoteIndex: number;
  entered: Record<string, string>;
  nameOverride: string;
  /** Where Back returns to from step 3. */
  backTo: "target" | "catalog";
}

/** Everything but step 3's derived values. */
type InternalState =
  | { step: "target" }
  | { step: "loading"; message: string }
  | { step: "catalog"; catalog: CardImportCatalog }
  | { step: "configure"; draft: ConfigureDraft }
  | {
      step: "error";
      error: CardImportError;
      backTo: "target" | "catalog";
    };

/** The lookup to repeat on Retry. */
type LastLookup =
  | { kind: "card"; url: string }
  | { kind: "catalog"; catalogUrl: string; domain: string };

function remoteLabel(remote: { type: string; url: string }): string {
  return `${remote.type}  ${remote.url}`;
}

function sourceLabel(found: FoundCard): string {
  return found.source.kind === "url"
    ? `from ${found.cardUrl}`
    : `inline in ${found.source.catalogUrl} (entry ${found.source.identifier})`;
}

function cardValidation(found: FoundCard): ValidationResult[] {
  const results: ValidationResult[] = [
    {
      type: "success",
      message: `Valid Server Card (v1 schema) for "${found.card.name}".`,
    },
  ];
  if (found.viaReserved) {
    results.push({
      type: "info",
      message: `Not a card at the URL entered; found at the reserved location ${found.cardUrl}.`,
    });
  }
  if (found.source.kind === "inline") {
    results.push({
      type: "info",
      message:
        "Embedded in the AI Catalog: an inline card is never trusted for extensionsInfo.",
    });
  } else if (new URL(found.cardUrl).protocol === "http:") {
    results.push({
      type: "warning",
      message:
        "Fetched over plain HTTP: fine for local development, never trusted for extensionsInfo.",
    });
  }
  return results;
}

/** Build the step 3 view from its draft. Pure. */
function buildConfigureView(
  draft: ConfigureDraft,
  existingIds: readonly string[],
): CardImportConfigure {
  const { card } = draft.found;
  const remotes = card.remotes ?? [];
  const selectedRemoteIndex = Math.min(
    draft.selectedRemoteIndex,
    Math.max(remotes.length - 1, 0),
  );
  const remote = remotes[selectedRemoteIndex];
  const validation = cardValidation(draft.found);
  const defaultServerName = nextFreeServerId(cardServerId(card), existingIds);
  const serverId = draft.nameOverride.trim() || defaultServerName;

  /* v8 ignore next 3 -- unreachable: a row without a remote is never offered for step 3 */
  if (remote === undefined) {
    throw new Error("A card with no remote cannot be configured");
  }
  const form = remoteForm(remote);
  const values = remoteFormValues(form, draft.entered);
  const resolution = resolveRemoteImport(remote, values);
  for (const warning of form.warnings) {
    validation.push({ type: "warning", message: warning });
  }
  // Anything that disables Add Server is an error, not a warning (#3398).
  if (!resolution.ok) {
    validation.push({ type: "error", message: resolution.message });
  }
  const idIsValid = validateStoreId(serverId);
  const idIsDuplicate = existingIds.includes(serverId);
  if (!idIsValid) {
    validation.push({
      type: "error",
      message:
        "Server id must use only letters, numbers, hyphens, underscores.",
    });
  } else if (idIsDuplicate) {
    validation.push({
      type: "error",
      message: `A server with id "${serverId}" already exists.`,
    });
  }

  const launchPreview: LaunchPreview = resolution.ok
    ? describeLaunch(
        { ...resolution.config, url: resolution.displayUrl },
        new Map(),
        resolution.headers,
        secretHeaderNames(remote),
      )
    : { kind: "url", value: remote.url, env: [] };

  return {
    found: draft.found,
    title: card.title ?? card.name,
    sourceLabel: sourceLabel(draft.found),
    cardJson: formatJsonValue(card) ?? JSON_TOO_DEEP_NOTICE,
    validation,
    remotes: remotes.map(remoteLabel),
    selectedRemoteIndex,
    remoteInputs: {
      fields: form.fields.map((field) => ({
        ...field,
        value: values[field.key] ?? "",
      })),
      fixedVariables: form.fixedVariables,
      fixedHeaders: form.fixedHeaders,
      warnings: [],
    },
    launchPreview,
    defaultServerName,
    nameOverride: draft.nameOverride,
    canAdd: resolution.ok && idIsValid && !idIsDuplicate,
    nameBlocked: !idIsValid || idIsDuplicate,
  };
}

function freshDraft(
  found: FoundCard,
  backTo: ConfigureDraft["backTo"],
): ConfigureDraft {
  return {
    found,
    selectedRemoteIndex: 0,
    entered: {},
    nameOverride: "",
    backTo,
  };
}

function lookupErrorMessage(
  error: unknown,
  refusal: FetchRefusal | undefined,
): string {
  if (refusal !== undefined) return formatFetchRefusal(refusal);
  if (error instanceof ServerCardError) return describeCardError(error);
  return errorMessage(error);
}

/**
 * Wiring for the Server Card import (#3367). See the module header.
 */
export function useServerCardImport({
  opened,
  existingIds,
  onAddServer,
  fetchFn,
  cache = serverCardCache,
}: UseServerCardImportOptions): ServerCardImportViewModel {
  const [input, setInputState] = useState("");
  const [state, setState] = useState<InternalState>({ step: "target" });
  // The catalog to return to from step 3 or an error, kept apart from `state`
  // so leaving step 2 does not drop it.
  const [catalog, setCatalog] = useState<CardImportCatalog | undefined>(
    undefined,
  );
  const [lastLookup, setLastLookup] = useState<LastLookup | undefined>(
    undefined,
  );
  const [submitError, setSubmitError] = useState<string | undefined>(undefined);
  // Each lookup takes a ticket; a response whose ticket is no longer the
  // latest (the user went Back, closed the modal, or looked up again) is
  // dropped instead of overwriting the newer state.
  const ticket = useRef(0);
  // True while a save is in flight. A second Add Server click in that window
  // could see a refreshed list, propose the next free id, and save the server
  // again; it is ignored instead.
  const saving = useRef(false);
  // App keeps the modal mounted, so closing it must drop a lookup still in
  // flight; otherwise it lands on the freshly reset step after a reopen.
  useEffect(() => {
    if (!opened) ticket.current++;
  }, [opened]);

  // Reset each time the modal transitions to open, during render (React's
  // "adjust state when a prop changes" pattern).
  const [prevOpened, setPrevOpened] = useState(opened);
  if (opened !== prevOpened) {
    setPrevOpened(opened);
    if (opened) {
      setInputState("");
      setState({ step: "target" });
      setCatalog(undefined);
      setLastLookup(undefined);
      setSubmitError(undefined);
    }
  }

  const view: CardImportStep = useMemo(() => {
    if (state.step === "configure") {
      return {
        step: "configure",
        configure: buildConfigureView(state.draft, existingIds),
      };
    }
    if (state.step === "error") {
      return { step: "error", error: state.error };
    }
    return state;
  }, [state, existingIds]);

  async function runLookup(lookup: LastLookup, refresh: boolean) {
    const mine = ++ticket.current;
    let refusal: FetchRefusal | undefined;
    const setup = {
      fetch: fetchFn ?? getWebProxiedFetch(getAuthToken()),
      onRefusal: (refused: FetchRefusal) => {
        refusal = refused;
      },
    };
    setLastLookup(lookup);
    setSubmitError(undefined);
    setState({
      step: "loading",
      message:
        lookup.kind === "card"
          ? `Fetching ${lookup.url}…`
          : `Fetching ${lookup.catalogUrl}…`,
    });
    const backTo = "target";
    try {
      if (lookup.kind === "card") {
        const result = await lookUpServerCard(lookup.url, setup, {
          cache,
          refresh,
        });
        if (mine !== ticket.current) return;
        if (result.status === "found" && !hasRemote(result)) {
          setState({
            step: "error",
            backTo,
            error: { message: NO_REMOTE_MESSAGE, details: [] },
          });
          return;
        }
        if (result.status === "found") {
          setCatalog(undefined);
          setState({ step: "configure", draft: freshDraft(result, "target") });
          return;
        }
        const tried = result.attempts.map((attempt) => attempt.url);
        setState({
          step: "error",
          backTo,
          error: {
            message: `No Server Card at ${tried.join(" or at ")}.`,
            details: result.attempts.map(
              (attempt) => `${attempt.url}: ${attempt.outcome}`,
            ),
          },
        });
        return;
      }
      const result = await lookUpCatalog(lookup.catalogUrl, setup, {
        cache,
        refresh,
      });
      if (mine !== ticket.current) return;
      if (result.status === "none") {
        setState({
          step: "error",
          backTo,
          error: {
            message: `No AI Catalog at ${result.catalogUrl} (HTTP ${result.httpStatus}). Try the server's card URL or MCP URL instead.`,
            details: [],
          },
        });
        return;
      }
      if (result.rows.length === 0) {
        setState({
          step: "error",
          backTo,
          error: {
            message: `The AI Catalog at ${result.catalogUrl} lists no Server Cards.`,
            details: [],
          },
        });
        return;
      }
      const next: CardImportCatalog = {
        catalogUrl: result.catalogUrl,
        domain: lookup.domain,
        rows: result.rows,
        selectedIdentifier: result.rows.find((row) => row.found)?.identifier,
      };
      setCatalog(next);
      setState({ step: "catalog", catalog: next });
    } catch (error) {
      if (mine !== ticket.current) return;
      setState({
        step: "error",
        backTo,
        error: { message: lookupErrorMessage(error, refusal), details: [] },
      });
    }
  }

  function setInput(value: string) {
    setInputState(value);
  }

  async function fetchTarget() {
    const target = classifyCardTarget(input);
    if (target.kind === "invalid") {
      setLastLookup(undefined);
      setState({
        step: "error",
        backTo: "target",
        error: { message: target.message, details: [] },
      });
      return;
    }
    await runLookup(
      target.kind === "card"
        ? { kind: "card", url: target.url }
        : {
            kind: "catalog",
            catalogUrl: target.catalogUrl,
            domain: target.domain,
          },
      false,
    );
  }

  async function retry() {
    if (lastLookup === undefined) return;
    await runLookup(lastLookup, true);
  }

  function back() {
    // Invalidate any lookup still in flight.
    ticket.current++;
    setSubmitError(undefined);
    const backTo =
      state.step === "configure"
        ? state.draft.backTo
        : state.step === "error"
          ? state.backTo
          : "target";
    if (backTo === "catalog" && catalog !== undefined) {
      setState({ step: "catalog", catalog });
      return;
    }
    setState({ step: "target" });
  }

  function selectRow(identifier: string) {
    if (state.step !== "catalog") return;
    const next = { ...state.catalog, selectedIdentifier: identifier };
    setCatalog(next);
    setState({ step: "catalog", catalog: next });
  }

  function continueWithRow() {
    if (state.step !== "catalog") return;
    const row = state.catalog.rows.find(
      (candidate) => candidate.identifier === state.catalog.selectedIdentifier,
    );
    if (row?.found === undefined) return;
    setState({ step: "configure", draft: freshDraft(row.found, "catalog") });
  }

  function updateDraft(update: (draft: ConfigureDraft) => ConfigureDraft) {
    setSubmitError(undefined);
    setState((current) =>
      current.step === "configure"
        ? { step: "configure", draft: update(current.draft) }
        : current,
    );
  }

  function selectRemote(index: number) {
    // Clear the entered values: another remote may declare the same key
    // without `isSecret`, and must not show a credential entered for this one.
    updateDraft((draft) =>
      draft.selectedRemoteIndex === index
        ? draft
        : { ...draft, selectedRemoteIndex: index, entered: {} },
    );
  }

  function setRemoteInput(key: string, value: string) {
    updateDraft((draft) => ({
      ...draft,
      entered: { ...draft.entered, [key]: value },
    }));
  }

  function setServerName(name: string) {
    updateDraft((draft) => ({ ...draft, nameOverride: name }));
  }

  async function submit(): Promise<boolean> {
    setSubmitError(undefined);
    if (state.step !== "configure") return false;
    const { draft } = state;
    const configure = buildConfigureView(draft, existingIds);
    const remote = draft.found.card.remotes?.[configure.selectedRemoteIndex];
    if (!configure.canAdd || remote === undefined) {
      setSubmitError("Fix the validation errors before adding the server.");
      return false;
    }
    const resolution = resolveRemoteImport(
      remote,
      remoteFormValues(remoteForm(remote), draft.entered),
    );
    /* v8 ignore next 4 -- unreachable: canAdd above already required a resolved remote */
    if (!resolution.ok) {
      setSubmitError(resolution.message);
      return false;
    }
    const serverId = draft.nameOverride.trim() || configure.defaultServerName;
    if (saving.current) return false;
    saving.current = true;
    try {
      await onAddServer(
        serverId,
        resolution.config,
        importedServerSettings(resolution.headers, draft.found.source),
      );
      return true;
    } catch (error) {
      // The save landed and only the list reload after it failed: the server
      // is on disk, so this is an add. Reporting it as a failure would invite
      // a retry that, once a refresh lists the new row, saves it again under
      // the next free id.
      if (error instanceof ServerListReloadError) return true;
      setSubmitError(errorMessage(error));
      return false;
    } finally {
      saving.current = false;
    }
  }

  return {
    input,
    view,
    canRetry: lastLookup !== undefined && state.step !== "loading",
    ...(submitError === undefined ? {} : { submitError }),
    setInput,
    fetchTarget,
    retry,
    back,
    selectRow,
    continueWithRow,
    selectRemote,
    setRemoteInput,
    setServerName,
    submit,
  };
}
