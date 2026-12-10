/**
 * One captured HTTP request on the Network screen: a header line with method,
 * category, status and URL, expanding to request and response headers and
 * bodies. Credentials stay masked behind a Reveal toggle, modern MCP-mirrored
 * headers are cross-checked against the body, and a compact two-line layout
 * serves the narrow monitoring sidebar.
 */

import { useEffect, useMemo, useRef, useState } from "react";
import {
  Alert,
  Badge,
  Button,
  Card,
  Collapse,
  Divider,
  Group,
  Stack,
  Table,
  Text,
  Tooltip,
} from "@mantine/core";
import { RiErrorWarningLine } from "react-icons/ri";
import type { FetchRequestEntry } from "@inspector/core/mcp/types.js";
import {
  isLongLivedStreamEntry,
  longLivedStreamLabel,
  uncapturedBodyNote,
} from "../../../utils/uncapturedBodyNote";
import { ContentViewer } from "../../elements/ContentViewer/ContentViewer";
import { getMimeKind } from "../../elements/ContentViewer/contentViewerUtils";
import { CopyButton } from "../../elements/CopyButton/CopyButton";
import { ExpandToggle } from "../../elements/ExpandToggle/ExpandToggle";
import { MethodBadge } from "../../elements/MethodBadge/MethodBadge";
import { CategoryBadge } from "../../elements/CategoryBadge/CategoryBadge";
import {
  maskSecretsInBody,
  maskSecretsInHeaders,
} from "../../../utils/maskSecrets";
import { useValueChange } from "../../../hooks/useValueChange";
import { useOpenedOnce } from "../../../hooks/useOpenedOnce";
import { useKeepRowMounted } from "../../../hooks/useKeepRowMounted";
import {
  oauthNetworkPhase,
  oauthNetworkPhaseLabel,
} from "../../../utils/oauthNetworkPhase";
import {
  checkHeaderConsistency,
  decodeMcpParamValue,
  isCancellationAbort,
  isMcpHeader,
  type HeaderConsistency,
} from "../../../utils/mcpNetworkHeaders";

export interface NetworkEntryProps {
  entry: FetchRequestEntry;
  isListExpanded: boolean;
  /**
   * Compact two-line header for the narrow monitoring sidebar (#1616): line 1 is
   * time + method + category + duration + status; line 2 is the URL in a
   * horizontal scroll area with the expand toggle on the right.
   */
  embedded?: boolean;
  /**
   * When true, this entry was targeted by a "reveal in Network" jump (from a
   * correlated Protocol error): it scrolls itself into view and force-expands
   * once, then calls {@link onRevealComplete} so the one-shot signal clears.
   */
  revealed?: boolean;
  onRevealComplete?: () => void;
}

const EntryContainer = Card.withProps({
  withBorder: true,
  padding: "md",
  variant: "inset",
});

const HeaderRow = Group.withProps({
  justify: "space-between",
  wrap: "nowrap",
});

const TimestampText = Text.withProps({
  size: "sm",
  c: "dimmed",
  ff: "monospace",
});

const UrlText = Text.withProps({
  size: "sm",
  fw: 500,
  truncate: "end",
});

// Compact-header URL: never wraps, so a long URL scrolls horizontally in place
// instead of wrapping to many lines. It has no focusable child, so the scroller
// itself is focusable to keep it keyboard-scrollable (WCAG SC 2.1.1).
const UrlScroll = Text.withProps({
  size: "sm",
  fw: 500,
  variant: "hscroll",
  flex: 1,
  miw: 0,
  tabIndex: 0,
});

// The wide header's right-hand cluster.
const ControlsCluster = Group.withProps({
  gap: "sm",
  wrap: "nowrap",
});

// The compact header's first line. It wraps, so at the narrowest sidebar
// (320px), where the badges and the duration/status cannot share one line, the
// status drops onto a line of its own instead of squeezing every badge until
// its label clips (#2675).
const CompactHeaderLine = Group.withProps({
  justify: "space-between",
  wrap: "wrap",
  gap: "xs",
});

// The compact first line's timestamp + badges. Every item is short, so the
// cluster wraps them rather than truncating the badges when they outgrow the
// line (#2675).
const CompactHeaderCluster = Group.withProps({
  gap: "sm",
  wrap: "wrap",
  miw: 0,
});

// Right-aligned even when the line wraps it below the badges.
const CompactControlsCluster = Group.withProps({
  gap: "sm",
  wrap: "nowrap",
  ml: "auto",
});

const DurationText = Text.withProps({
  size: "sm",
  c: "dimmed",
});

// Muted note for empty/placeholder states (no headers, empty body, uncaptured
// stream) and the secrets-hidden status line.
const DimmedNote = Text.withProps({
  size: "xs",
  c: "dimmed",
});

// Heading above each expanded-detail section (Request/Response Headers/Body).
const SectionLabel = Text.withProps({
  size: "sm",
  fw: 500,
});

// Cap is in JS string `.length` units (UTF-16 code units), not bytes — for
// multi-byte content the wire size is larger, but the limit's purpose is
// to keep the DOM from drowning in a single Code block so character count
// is the right unit.
const MAX_INLINE_BODY_CHARS = 100_000;

function formatDuration(ms: number): string {
  return `${ms}ms`;
}

function formatTimestamp(date: Date): string {
  return date.toISOString();
}

// Time-only (HH:MM:SS, UTC) for the compact column header, where the full ISO
// string would eat most of the narrow line-1 width (#1616).
function formatTimestampCompact(date: Date): string {
  return date.toISOString().slice(11, 19);
}

function statusColor(entry: FetchRequestEntry): string {
  // A cancelled request surfaces as a connection abort under the modern
  // transport; render it neutrally rather than as a hard error (SEP-2575).
  if (isCancellationAbort(entry)) return "gray";
  if (entry.error) return "red";
  const status = entry.responseStatus;
  if (status === undefined) return "gray";
  if (status >= 500) return "red";
  if (status >= 400) return "orange";
  if (status >= 300) return "yellow";
  if (status >= 200) return "green";
  return "gray";
}

function statusLabel(entry: FetchRequestEntry): string {
  if (isCancellationAbort(entry)) return "Cancelled";
  if (entry.error) return "Error";
  if (entry.responseStatus === undefined) return "Pending";
  return entry.responseStatusText
    ? `${entry.responseStatus} ${entry.responseStatusText}`
    : `${entry.responseStatus}`;
}

// Header-table cell text. A modern MCP-mirrored header name gets a violet accent
// so the spec headers (Mcp-Method / Mcp-Name / Mcp-Param-* / MCP-Protocol-Version)
// stand out from ordinary ones; a value that disagrees with the request body is
// shown in the danger colour.
const HeaderNameText = Text.withProps({
  size: "xs",
  ff: "monospace",
  fw: 500,
});

const McpHeaderNameText = Text.withProps({
  size: "xs",
  ff: "monospace",
  fw: 600,
  c: "var(--inspector-mcp-header-accent)",
});

const HeaderValueText = Text.withProps({
  size: "xs",
  ff: "monospace",
  variant: "monoBreak",
});

const MismatchValueText = Text.withProps({
  size: "xs",
  ff: "monospace",
  variant: "monoBreak",
  c: "var(--inspector-danger-text)",
});

const MismatchMarker = Text.withProps({
  component: "span",
  // role="img" makes the aria-label permitted on the span (it wraps a decorative
  // icon) and announces the mismatch to assistive tech.
  role: "img",
  c: "var(--inspector-danger-text)",
});

// The decoded value plus its optional base64 / mismatch markers, on one line.
const ValueCellRow = Group.withProps({
  gap: "xs",
  wrap: "nowrap",
  align: "center",
});

// Tooltip for a base64 sentinel value or a header/body mismatch.
const SentinelTooltip = Tooltip.withProps({
  withArrow: true,
  multiline: true,
  w: 280,
});

// The long-lived-stream marker on a GET entry, on the `status` variant like
// the status chip beside it. Amber cannot clear WCAG AA as either a filled
// (white on orange, 3.04:1) or a light (orange on tint, 3.03:1) badge at this
// size; `ThemeBadge` pins `status` + orange to a mid amber fill with black
// text for exactly that reason, which is what the a11y gate needs the moment a
// story renders one (#2318 added the first).
const StreamBadge = Badge.withProps({
  color: "orange",
  variant: "status",
});

const Base64Badge = Badge.withProps({
  size: "xs",
  color: "gray",
  variant: "light",
});

const HeadersGrid = Table.withProps({
  striped: true,
  withColumnBorders: true,
  fz: "xs",
});

// OAuth flow-phase chip for an `auth`-category request.
const PhaseBadge = Badge.withProps({
  color: "violet",
  variant: "light",
});

// Compact-header URL row: copy button, horizontal URL scroll, expand toggle.
const CompactUrlRow = Group.withProps({
  gap: "xs",
  wrap: "nowrap",
  justify: "space-between",
});

// Wide-header left cluster: timestamp + badges + URL, shrinking to truncate.
const WideHeaderCluster = Group.withProps({
  gap: "sm",
  wrap: "nowrap",
  miw: 0,
  flex: 1,
});

// Trailing expand-toggle row in the wide layout.
const ToggleRow = Group.withProps({
  gap: "xs",
  justify: "flex-end",
});

const MonoSpan = Text.withProps({
  span: true,
  ff: "monospace",
});

const ErrorText = Text.withProps({
  size: "xs",
  ff: "monospace",
  c: "red",
});

function HeaderValueCell({
  name,
  value,
  consistency,
  masked = false,
}: {
  name: string;
  value: string;
  consistency?: HeaderConsistency;
  /**
   * The value is a credential shown masked (#3023): rendered as given, never
   * decoded, and with no mismatch tooltip — that tooltip quotes the value the
   * body expected, which is the secret itself.
   */
  masked?: boolean;
}) {
  // Only modern MCP headers carry sentinel-encoded values; a plain header is
  // shown verbatim (never re-interpreted as base64).
  const decoded =
    isMcpHeader(name) && !masked
      ? decodeMcpParamValue(value)
      : { value, encoded: false, raw: value };
  const mismatch = consistency !== undefined && !consistency.ok && !masked;

  return (
    <ValueCellRow>
      {mismatch ? (
        <MismatchValueText>{decoded.value}</MismatchValueText>
      ) : (
        <HeaderValueText>{decoded.value}</HeaderValueText>
      )}
      {decoded.encoded && (
        <SentinelTooltip label={`base64 sentinel — raw: ${decoded.raw}`}>
          <Base64Badge>base64</Base64Badge>
        </SentinelTooltip>
      )}
      {mismatch && (
        <SentinelTooltip label={`Expected: ${consistency.expected}`}>
          <MismatchMarker
            aria-label={`Header does not match body; expected ${consistency.expected}`}
          >
            <RiErrorWarningLine />
          </MismatchMarker>
        </SentinelTooltip>
      )}
    </ValueCellRow>
  );
}

const RevealButton = Button.withProps({
  variant: "subtle",
  size: "compact-xs",
});

function HeadersTable({
  headers,
  consistency,
}: {
  headers: Record<string, string>;
  /** Header/body cross-checks (request side only) to flag mismatches. */
  consistency?: HeaderConsistency[];
}) {
  // Credential headers are masked behind the same Reveal toggle as bodies
  // (#3023). The entry keeps the real values; only this view masks them.
  const [revealed, setRevealed] = useState(false);
  // A revealed table would be masked again if its lazy row unmounted on a
  // scroll away (#2932), so the reveal keeps the row mounted.
  useKeepRowMounted(revealed);
  const { masked, hasSecrets } = useMemo(
    () => maskSecretsInHeaders(headers),
    [headers],
  );
  const rows = Object.entries(headers);
  if (rows.length === 0) {
    return <DimmedNote>(none)</DimmedNote>;
  }
  const byHeader = new Map((consistency ?? []).map((row) => [row.header, row]));
  const table = (
    <HeadersGrid>
      <Table.Tbody>
        {rows.map(([name, value]) => (
          <Table.Tr key={name}>
            <Table.Td>
              {isMcpHeader(name) ? (
                <McpHeaderNameText>{name}</McpHeaderNameText>
              ) : (
                <HeaderNameText>{name}</HeaderNameText>
              )}
            </Table.Td>
            <Table.Td>
              <HeaderValueCell
                name={name}
                value={revealed ? value : masked[name]!}
                masked={!revealed && masked[name] !== value}
                consistency={byHeader.get(name.toLowerCase())}
              />
            </Table.Td>
          </Table.Tr>
        ))}
      </Table.Tbody>
    </HeadersGrid>
  );
  if (!hasSecrets) return table;
  return (
    <Stack gap="xs">
      <SecretsToggle
        revealed={revealed}
        onToggle={() => setRevealed((v) => !v)}
        what="headers"
      />
      {table}
    </Stack>
  );
}

/** The "Secrets hidden · Reveal" line above a masked body or headers table. */
function SecretsToggle({
  revealed,
  onToggle,
  what,
}: {
  revealed: boolean;
  onToggle: () => void;
  /** What holds the secrets, for the button's accessible name. */
  what: "body" | "headers";
}) {
  return (
    <Group gap="xs">
      <DimmedNote aria-live="polite">
        {revealed ? "Secrets revealed" : "Secrets hidden"}
      </DimmedNote>
      <RevealButton
        onClick={onToggle}
        aria-label={
          revealed ? `Hide secrets in ${what}` : `Reveal secrets in ${what}`
        }
      >
        {revealed ? "Hide" : "Reveal"}
      </RevealButton>
    </Group>
  );
}

const CancellationAlert = Alert.withProps({
  variant: "light",
  color: "gray",
  title: "Request cancelled",
  icon: <RiErrorWarningLine />,
});

function BodyPreview({
  body,
  contentType,
  label,
}: {
  body: string;
  contentType?: string;
  /**
   * What this body *is* ("Request body", "Response body"), so a JSON payload's
   * editor is named. An expanded entry holds both, and the list holds many
   * pairs, so unnamed they all announce identically to a screen reader.
   */
  label: string;
}) {
  // Reveal state for masked secrets. Hooks run before any early return so the
  // order stays stable across the too-large / has-secrets branches. The reveal
  // state resets when the body or its content-type changes because callers key
  // `<BodyPreview>` by both (remounting on swap), so a previously-revealed view
  // never persists across a content (or masking) change.
  const [revealed, setRevealed] = useState(false);
  // A revealed body would be masked again if its lazy row unmounted on a
  // scroll away (#2932), so the reveal keeps the row mounted.
  useKeepRowMounted(revealed);

  const tooLarge = body.length > MAX_INLINE_BODY_CHARS;

  // Forward the declared MIME, but only when it is JSON.
  //
  // `ContentViewer` renders a *declared* `application/json` as JSON even when
  // it does not parse — the server said what it sent — while an undeclared
  // body only gets that treatment if it parses. Without this the Network tab
  // could never reach the declared branch, so a malformed JSON response read
  // as plain text with no indication that it was meant to be JSON.
  //
  // Narrowed to JSON on purpose: forwarding the content type wholesale would
  // also route a `text/html` body into the sandboxed HTML frame and a
  // `text/csv` one into a table. Turning wire bodies into rendered documents
  // is a real change to what the Network tab is, and not one this makes.
  const jsonMimeType =
    contentType && getMimeKind(contentType) === "json"
      ? contentType
      : undefined;

  // OAuth responses (token exchange, DCR) and the token request carry
  // bearer-grade secrets. Mask them by default and gate the raw values behind
  // an explicit reveal so they aren't exposed at a glance during a
  // screen-share. The entry's content-type scopes which parser runs (so a
  // plaintext/HTML error body is never guessed at). Bodies without secrets
  // render as-is with no toggle.
  //
  // Memoized so a Reveal/Hide click (a re-render) doesn't re-parse and re-walk
  // the body; the cost is paid once per mount, and the `key={…}` remount on
  // body/content-type change re-runs it. Skipped for too-large bodies so we
  // never parse something we won't display (the hook must run unconditionally,
  // hence the in-memo guard rather than an early return above it).
  const { masked, hasSecrets } = useMemo(
    () =>
      tooLarge
        ? { masked: body, hasSecrets: false }
        : maskSecretsInBody(body, contentType),
    [tooLarge, body, contentType],
  );

  if (tooLarge) {
    return (
      <DimmedNote>
        Body too large to preview ({body.length} characters)
      </DimmedNote>
    );
  }

  if (!hasSecrets) {
    // `masked` is the body itself unless it had to be normalized (a JSON body
    // naming a sensitive key with nothing left to mask; see `maskSecrets`).
    return (
      <ContentViewer
        block={{ type: "text", text: masked }}
        copyable
        mimeType={jsonMimeType}
        jsonLabel={`${label} JSON`}
      />
    );
  }

  const shown = revealed ? body : masked;
  return (
    <Stack gap="xs">
      <SecretsToggle
        revealed={revealed}
        onToggle={() => setRevealed((v) => !v)}
        what="body"
      />
      <ContentViewer
        block={{ type: "text", text: shown }}
        copyable
        // The masked form is what is rendered, and masking can leave a
        // still-valid JSON document — so the declared type still applies.
        mimeType={jsonMimeType}
        jsonLabel={`${label} JSON`}
      />
    </Stack>
  );
}

export function NetworkEntry({
  entry,
  isListExpanded,
  embedded = false,
  revealed = false,
  onRevealComplete,
}: NetworkEntryProps) {
  // Seeded from both sources so an entry that mounts already targeted by
  // "Reveal in Network" starts open — the render-time syncs below only fire on
  // a *change*, so neither of them covers the first render.
  const [isExpanded, setIsExpanded] = useState(isListExpanded || revealed);
  const rootRef = useRef<HTMLDivElement>(null);

  // The list-level Expand/Collapse toggle is authoritative: each time the
  // parent changes `isListExpanded`, every entry snaps to that state and
  // any per-entry override is intentionally discarded. Mirrors
  // ProtocolEntry; do not change without aligning both.
  useValueChange(isListExpanded, setIsExpanded);

  // "Reveal in Network" one-shot, part 1: force the targeted entry open. This
  // is deliberately ordered *after* the list sync above, so that if both change
  // in the same render the reveal wins.
  useValueChange(revealed, (nextRevealed) => {
    if (nextRevealed) setIsExpanded(true);
  });
  // The body (headers tables, body previews) mounts on first expand, not with
  // the row — see `useOpenedOnce` (#2928).
  const bodyMounted = useOpenedOnce(isExpanded);
  // In a lazy list a row unmounts when scrolled away and remounts from its
  // props (#2932); an expansion the props cannot restore keeps it mounted.
  useKeepRowMounted(isExpanded !== isListExpanded);

  // "Reveal in Network" one-shot, part 2: scroll the entry into view, then
  // clear the signal. The scroll runs in a rAF so it lands after
  // `useScrollMemory`'s layout-effect restore (which would otherwise fight it)
  // and after the force-expand above has grown the row. `onRevealComplete`
  // clears the parent's `revealId`, which flips `revealed` back to false and re-
  // runs this effect's cleanup — so it must fire *inside* the rAF, after the
  // scroll, otherwise the cleanup's `cancelAnimationFrame` would race and could
  // cancel the very frame doing the scroll.
  useEffect(() => {
    if (!revealed) return;
    const raf = requestAnimationFrame(() => {
      rootRef.current?.scrollIntoView({ behavior: "smooth", block: "center" });
      onRevealComplete?.();
    });
    return () => cancelAnimationFrame(raf);
  }, [revealed, onRevealComplete]);

  // OAuth flow phase for `auth`-category requests (discovery / registration /
  // authorize / token), so the Network tab labels the auth conversation.
  const oauthPhase =
    entry.category === "auth" ? oauthNetworkPhase(entry.url) : undefined;
  const phaseBadge = oauthPhase ? (
    <PhaseBadge>{oauthNetworkPhaseLabel(oauthPhase)}</PhaseBadge>
  ) : null;

  // Request header/body cross-checks so a mirrored-header mismatch is visible
  // before the server rejects it. (Protocol errors like -32020 are surfaced
  // distinctly in the Protocol tab, not here — the Network tab stays focused on
  // the HTTP transaction.)
  const headerConsistency = useMemo(
    () => checkHeaderConsistency(entry),
    [entry],
  );
  const aborted = isCancellationAbort(entry);

  const metaBadges = (
    <>
      {entry.duration != null && (
        <DurationText>{formatDuration(entry.duration)}</DurationText>
      )}
      {isLongLivedStreamEntry(entry) && (
        <StreamBadge>{longLivedStreamLabel(entry)}</StreamBadge>
      )}
      <Badge color={statusColor(entry)} variant="status">
        {statusLabel(entry)}
      </Badge>
    </>
  );
  const expandToggle = (
    <ExpandToggle
      expanded={isExpanded}
      onToggle={() => setIsExpanded((v) => !v)}
    />
  );

  return (
    <EntryContainer ref={rootRef}>
      <Stack gap="sm">
        {embedded ? (
          // Compact two-line header for the narrow column.
          <Stack gap="xs">
            <CompactHeaderLine>
              <CompactHeaderCluster>
                <TimestampText>
                  {formatTimestampCompact(entry.timestamp)}
                </TimestampText>
                <MethodBadge method={entry.method} />
                <CategoryBadge category={entry.category} />
                {phaseBadge}
              </CompactHeaderCluster>
              <CompactControlsCluster>{metaBadges}</CompactControlsCluster>
            </CompactHeaderLine>
            <CompactUrlRow>
              <CopyButton value={entry.url} />
              <UrlScroll>{entry.url}</UrlScroll>
              {expandToggle}
            </CompactUrlRow>
          </Stack>
        ) : (
          <>
            <HeaderRow>
              <WideHeaderCluster>
                <TimestampText>
                  {formatTimestamp(entry.timestamp)}
                </TimestampText>
                <MethodBadge method={entry.method} />
                <CategoryBadge category={entry.category} />
                {phaseBadge}
                <CopyButton value={entry.url} />
                <UrlText>{entry.url}</UrlText>
              </WideHeaderCluster>
              <ControlsCluster>{metaBadges}</ControlsCluster>
            </HeaderRow>

            <ToggleRow>{expandToggle}</ToggleRow>
          </>
        )}

        <Collapse in={isExpanded}>
          {bodyMounted && (
            <Stack gap="sm">
              <Divider />
              {aborted && (
                <CancellationAlert>
                  <Text size="xs">
                    Cancellation appears as a connection abort — the modern
                    transport aborts the request stream instead of sending a{" "}
                    <MonoSpan>notifications/cancelled</MonoSpan> frame
                    (SEP-2575).
                  </Text>
                </CancellationAlert>
              )}
              <Stack gap="xs">
                <SectionLabel>Request Headers</SectionLabel>
                <HeadersTable
                  headers={entry.requestHeaders}
                  consistency={headerConsistency}
                />
              </Stack>
              {entry.requestBody && (
                <Stack gap="xs">
                  <SectionLabel>Request Body</SectionLabel>
                  <BodyPreview
                    key={`${entry.requestHeaders["content-type"] ?? ""}|${entry.requestBody}`}
                    body={entry.requestBody}
                    contentType={entry.requestHeaders["content-type"]}
                    label="Request body"
                  />
                </Stack>
              )}
              {entry.responseHeaders && (
                <Stack gap="xs">
                  <SectionLabel>Response Headers</SectionLabel>
                  <HeadersTable headers={entry.responseHeaders} />
                </Stack>
              )}
              {entry.responseStatus !== undefined && (
                <Stack gap="xs">
                  <SectionLabel>Response Body</SectionLabel>
                  {entry.responseBody ? (
                    <BodyPreview
                      key={`${entry.responseHeaders?.["content-type"] ?? ""}|${entry.responseBody}`}
                      body={entry.responseBody}
                      contentType={entry.responseHeaders?.["content-type"]}
                      label="Response body"
                    />
                  ) : (
                    <DimmedNote>{uncapturedBodyNote(entry)}</DimmedNote>
                  )}
                </Stack>
              )}
              {entry.error && (
                <Stack gap="xs">
                  <SectionLabel c="red">Error</SectionLabel>
                  <ErrorText>{entry.error}</ErrorText>
                </Stack>
              )}
            </Stack>
          )}
        </Collapse>
      </Stack>
    </EntryContainer>
  );
}
