/**
 * App-level modal for server-initiated sampling and elicitation requests. See
 * the comment on `PendingClientRequestModal` below.
 */

import { useRef, useState } from "react";
import { Group, Modal, Text } from "@mantine/core";
import type {
  CreateMessageRequestParams,
  CreateMessageResult,
  ElicitRequestFormParams,
  ElicitResult,
} from "@modelcontextprotocol/client";
import type { PendingRequestOrigin } from "@inspector/core/mcp/types.js";
import { SamplingRequestPanel } from "../SamplingRequestPanel/SamplingRequestPanel";
import { ElicitationFormPanel } from "../ElicitationFormPanel/ElicitationFormPanel";
import { ElicitationUrlPanel } from "../ElicitationUrlPanel/ElicitationUrlPanel";
import { isHttpUrl } from "../../../lib/downloadFile";
import {
  collectSchemaDefaults,
  type InspectorFormSchema,
} from "../../../utils/jsonUtils";

/**
 * The server-initiated request currently shown in the modal. `id` is the
 * client-side request id; it keys the modal body so per-request draft state
 * resets when the active request changes. `origin` distinguishes a legacy
 * server→client request from a modern MRTR `input_required` round so the panels
 * can show era-accurate semantics (#1704).
 */
export type PendingClientRequestContent =
  | {
      kind: "sampling";
      id: string;
      request: CreateMessageRequestParams;
      origin: PendingRequestOrigin;
    }
  | {
      kind: "elicitation-form";
      id: string;
      request: ElicitRequestFormParams;
      origin: PendingRequestOrigin;
    }
  | {
      kind: "elicitation-url";
      id: string;
      message: string;
      url: string;
      origin: PendingRequestOrigin;
    };

export interface PendingClientRequestModalProps {
  /** The active request to display, or null when nothing is pending. */
  request: PendingClientRequestContent | null;
  /** Display name of the connected server (shown in elicitation warnings). */
  serverName: string;
  /**
   * Count label for the still-pending requests, e.g. "3 pending". The modal
   * always shows the head of the queue, so this is a remaining-count hint, not
   * a navigable position. Empty string hides the label (nothing else queued).
   */
  queuePosition: string;
  /** Resolve a sampling request with the given (drafted or auto) result. */
  onSamplingRespond: (result: CreateMessageResult) => void;
  /** Reject the active sampling request. */
  onSamplingReject: () => void;
  /** Resolve an elicitation request (accept/decline/cancel). */
  onElicitationRespond: (result: ElicitResult) => void;
}

const TitleRow = Group.withProps({
  justify: "space-between",
  gap: "md",
  w: "100%",
  wrap: "nowrap",
});

const TitleText = Text.withProps({ fw: 600 });

const QueueLabel = Text.withProps({ size: "xs", c: "dimmed" });

const PendingRequestModal = Modal.withProps({
  withCloseButton: false,
  closeOnClickOutside: false,
  closeOnEscape: false,
  size: "lg",
});

/**
 * The stub result pre-filled into a sampling draft. "Send Response" sends this
 * as-is when untouched, or whatever the user edited it into.
 */
function createDefaultSamplingResult(): CreateMessageResult {
  return {
    model: "stub-model",
    stopReason: "endTurn",
    role: "assistant",
    content: { type: "text", text: "" },
  };
}

function titleFor(content: PendingClientRequestContent): string {
  return content.kind === "sampling"
    ? "Sampling Request"
    : "Elicitation Request";
}

// Empty handler — the modal is intentionally non-dismissable; the request is
// only resolved via an explicit action button so the blocked call never hangs
// on an accidental dismissal.
function ignoreClose(): void {}

/**
 * Returns a `responded` flag and a `once()` wrapper. The first invocation of
 * any wrapped callback flips `responded` (to lock the panel's actions) and
 * runs it; later invocations no-op. The ref makes the guard synchronous so a
 * fast double-click can't resolve the request twice before the modal unmounts
 * — respond()/reject() throw if called again. Reset per request via the body's
 * `key`.
 */
function useRespondOnce(): {
  responded: boolean;
  once: (fn: () => void) => () => void;
} {
  const [responded, setResponded] = useState(false);
  const respondedRef = useRef(false);
  const once = (fn: () => void) => () => {
    if (respondedRef.current) return;
    respondedRef.current = true;
    setResponded(true);
    fn();
  };
  return { responded, once };
}

function SamplingModalBody({
  request,
  origin,
  onRespond,
  onReject,
}: {
  request: CreateMessageRequestParams;
  origin: PendingRequestOrigin;
  onRespond: (result: CreateMessageResult) => void;
  onReject: () => void;
}) {
  const [draftResult, setDraftResult] = useState<CreateMessageResult>(
    createDefaultSamplingResult,
  );
  const { responded, once } = useRespondOnce();
  return (
    <SamplingRequestPanel
      request={request}
      origin={origin}
      draftResult={draftResult}
      onResultChange={setDraftResult}
      onSend={once(() => onRespond(draftResult))}
      onReject={once(onReject)}
      busy={responded}
    />
  );
}

function ElicitationFormModalBody({
  request,
  serverName,
  origin,
  onRespond,
}: {
  request: ElicitRequestFormParams;
  serverName: string;
  origin: PendingRequestOrigin;
  onRespond: (result: ElicitResult) => void;
}) {
  // Seed with the schema's defaults so default-only fields the user never
  // touches are still included on submit (the form shows them via
  // resolveValue, but onChange only writes edited fields). The modal body is
  // keyed by request id, so this lazy initializer re-runs per request.
  const [values, setValues] = useState<Record<string, unknown>>(() =>
    collectSchemaDefaults(request.requestedSchema as InspectorFormSchema),
  );
  const { responded, once } = useRespondOnce();
  return (
    <ElicitationFormPanel
      request={request}
      serverName={serverName}
      origin={origin}
      values={values}
      onChange={setValues}
      onSubmit={once(() =>
        onRespond({
          action: "accept",
          content: values as ElicitResult["content"],
        }),
      )}
      onDecline={once(() => onRespond({ action: "decline" }))}
      onCancel={once(() => onRespond({ action: "cancel" }))}
      busy={responded}
    />
  );
}

/**
 * Why a server-supplied elicitation URL may not be opened, or undefined when it
 * may. Only http(s) is handed to `window.open` — the same allowlist the MCP
 * Apps bridge applies to `openLink`, since a `javascript:`/`data:`/`file:` URL
 * here is server-controlled input.
 */
function elicitationUrlRefusal(safeUrl: URL | null): string | undefined {
  if (safeUrl) return undefined;
  return "Refusing to open this URL: only http: and https: URLs can be opened from an elicitation request.";
}

function ElicitationUrlModalBody({
  id,
  message,
  url,
  origin,
  onRespond,
}: {
  id: string;
  message: string;
  url: string;
  origin: PendingRequestOrigin;
  onRespond: (result: ElicitResult) => void;
}) {
  const [isWaiting, setIsWaiting] = useState(false);
  const { responded, once } = useRespondOnce();
  const safeUrl = isHttpUrl(url);
  const handleCopyUrl = () => {
    // A refused copy (no clipboard permission) is dropped deliberately:
    // the URL is on screen, so it can still be copied by hand (#3190).
    navigator.clipboard?.writeText(url).catch(() => {});
    // Copying the URL is the other way to start the external flow (paste
    // into a browser). Reveal the completion step too, otherwise a user who
    // copies rather than clicking "Open in Browser" could only Cancel.
    setIsWaiting(true);
  };
  const handleOpenInBrowser = () => {
    // The panel disables the button for a refused URL; this guard keeps the
    // allowlist at the one place a URL is actually opened as well.
    /* v8 ignore next -- unreachable from the UI: Open in Browser is disabled whenever safeUrl is null */
    if (!safeUrl) return;
    window.open(safeUrl.href, "_blank", "noopener,noreferrer");
    // Opening the URL only moves the panel into its waiting state — the
    // inspector can't observe completion of an external flow, so the
    // elicitation resolves only when the user explicitly confirms
    // completion (accept) or cancels.
    setIsWaiting(true);
  };
  return (
    <ElicitationUrlPanel
      message={message}
      url={url}
      origin={origin}
      requestId={id}
      isWaiting={isWaiting}
      openRefusal={elicitationUrlRefusal(safeUrl)}
      onCopyUrl={handleCopyUrl}
      onOpenInBrowser={handleOpenInBrowser}
      onComplete={once(() => onRespond({ action: "accept" }))}
      onCancel={once(() => onRespond({ action: "cancel" }))}
      busy={responded}
    />
  );
}

/**
 * App-level modal that surfaces a server-initiated sampling/elicitation request
 * while a call (e.g. a tool execution) is in flight. Responding resolves the
 * client's handler Promise, which unblocks the originating call.
 */
export function PendingClientRequestModal({
  request,
  serverName,
  queuePosition,
  onSamplingRespond,
  onSamplingReject,
  onElicitationRespond,
}: PendingClientRequestModalProps) {
  return (
    <PendingRequestModal
      opened={request !== null}
      onClose={ignoreClose}
      title={
        request && (
          <TitleRow>
            <TitleText>{titleFor(request)}</TitleText>
            {queuePosition && <QueueLabel>{queuePosition}</QueueLabel>}
          </TitleRow>
        )
      }
    >
      {request?.kind === "sampling" && (
        <SamplingModalBody
          key={request.id}
          request={request.request}
          origin={request.origin}
          onRespond={onSamplingRespond}
          onReject={onSamplingReject}
        />
      )}
      {request?.kind === "elicitation-form" && (
        <ElicitationFormModalBody
          key={request.id}
          request={request.request}
          serverName={serverName}
          origin={request.origin}
          onRespond={onElicitationRespond}
        />
      )}
      {request?.kind === "elicitation-url" && (
        <ElicitationUrlModalBody
          key={request.id}
          id={request.id}
          message={request.message}
          url={request.url}
          origin={request.origin}
          onRespond={onElicitationRespond}
        />
      )}
    </PendingRequestModal>
  );
}
