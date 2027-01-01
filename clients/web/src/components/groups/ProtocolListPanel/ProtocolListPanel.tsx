/**
 * The Protocol screen's main panel: the JSON-RPC message log split into pinned
 * and history sections, each filterable, clearable and exportable, with MRTR
 * rounds grouped into one conversation row. Rows are memoized and mounted
 * lazily so a busy log stays cheap to render; see the comment on
 * `ProtocolEntryRow` below.
 */

import { memo, useMemo, useState, type ReactNode } from "react";
import type { Tool } from "@modelcontextprotocol/client";
import {
  Button,
  Collapse,
  Group,
  Paper,
  Stack,
  Text,
  Title,
  UnstyledButton,
} from "@mantine/core";
import type { ReplayParamsOverride } from "../../../lib/protocolReplay";
import type { ProtocolEra } from "@modelcontextprotocol/client";
import type {
  MessageEntry,
  MessageMethod,
  MessageOrigin,
} from "@inspector/core/mcp/types.js";
import { ProtocolEntry } from "../ProtocolEntry/ProtocolEntry";
import { MrtrConversation } from "../MrtrConversation/MrtrConversation";
import { ListToggle } from "../../elements/ListToggle/ListToggle";
import { EraBadge } from "../../elements/EraBadge/EraBadge";
import {
  SortToggle,
  type SortDirection,
} from "../../elements/SortToggle/SortToggle";
import { EmbeddableScrollArea } from "../../elements/EmbeddableScrollArea/EmbeddableScrollArea";
import { LazyRow } from "../../elements/LazyRow/LazyRow";
import { extractMethod, groupProtocolEntries } from "../protocolUtils.js";
import { compactJsonValue } from "../../../utils/jsonFormat";
import { useScrollMemory } from "../../../hooks/useScrollMemory";
import { useLazyMountRegistry } from "../../../hooks/useLazyMountRegistry";
import { useLatestCallback } from "../../../hooks/useLatestCallback";
import { EmbeddedPanelHeader } from "../EmbeddedPanelHeader/EmbeddedPanelHeader";
import type { CompactFilterGroup } from "../../elements/CompactFilter/CompactFilter";
import { MESSAGE_DIRECTIONS } from "../monitorFilterOptions";

// h2 under the page's visually hidden h1 (#2827), sized as the h4 it was so
// the look is unchanged; sections below it are h3 (axe `heading-order`).
const PanelHeading = Title.withProps({ order: 2, size: "h4" });

// h3: a section under this screen's h2 panel heading (#2827), sized as the h5
// it was so the look is unchanged.
const SubHeading = Title.withProps({ order: 3, size: "h5" });

export interface ProtocolListPanelProps {
  entries: MessageEntry[];
  pinnedIds: Set<string>;
  searchText: string;
  methodFilter?: MessageMethod;
  /** Which message directions to show, keyed by entry origin. */
  visibleDirections: Record<MessageOrigin, boolean>;
  /**
   * The connection's negotiated protocol era (SEP §7.8), shown as a badge so
   * captured traffic is labeled by era. Must come from connection state — never
   * inferred from the frames (the modern probe carries a `_meta` envelope before
   * the era is known; spec §8.3). Undefined hides the badge.
   */
  protocolEra?: ProtocolEra;
  onClearAll: () => void;
  onExport: () => void;
  /** Clear just one section's entries (pinned vs unpinned history). */
  onClearSection: (section: ProtocolSectionName) => void;
  /** Export just one section's entries. */
  onExportSection: (section: ProtocolSectionName) => void;
  onReplay: (id: string, overrideParams?: ReplayParamsOverride) => void;
  /**
   * The connected server's tools. Forwarded to each entry only so an edited
   * `tools/call` replay can tell whether an argument would be coerced by the
   * schema on the way out (#2151).
   */
  tools?: Tool[];
  onTogglePin: (id: string) => void;
  sortDirection: SortDirection;
  onSortChange: (next: SortDirection) => void;
  compact: boolean;
  onToggleCompact: () => void;
  /** See LogStreamPanel: fills the flex parent instead of the viewport calc. */
  embedded?: boolean;
  /** Jump from a spec-error entry to its correlated Network HTTP entry. */
  onRevealInNetwork?: (id: string) => void;
  /** Message-entry ids that have a correlated Network entry (link is shown). */
  revealableIds?: Set<string>;
  /**
   * Message-entry id → correlated Network fetch HTTP status. Gates the generic
   * `-32601` to a genuine modern 404 (see {@link ProtocolEntry}).
   */
  correlatedStatusById?: Map<string, number>;
  /** Toggle one direction's visibility — the sidebar's compact filter (#3167). */
  onToggleDirection?: (direction: MessageOrigin, visible: boolean) => void;
  /** Select or deselect both directions — the sidebar's compact filter. */
  onToggleAllDirections?: () => void;
  /** Choose the method to show, or undefined for all — the sidebar's compact
   *  filter (#3167). */
  onMethodFilterChange?: (method: MessageMethod | undefined) => void;
}

const DIRECTION_FILTER_OPTIONS = MESSAGE_DIRECTIONS.map(
  ({ origin, label, color }) => ({ value: origin, label, color }),
);

function isMessageOrigin(value: string): value is MessageOrigin {
  return MESSAGE_DIRECTIONS.some((d) => d.origin === value);
}

const PanelContainer = Paper.withProps({
  withBorder: true,
  p: "lg",
  flex: 1,
  variant: "panel",
});

// Centered in the full-height panel so the empty message sits mid-panel rather
// than clinging to the top of an otherwise-empty box (matches LogStreamPanel).
const EmptyCenter = Stack.withProps({
  flex: 1,
  align: "center",
  justify: "center",
});

const EmptyState = Text.withProps({
  c: "dimmed",
  ta: "center",
});

// Panel header: title (+ era badge) on the left, action controls on the right.
const HeaderRow = Group.withProps({
  justify: "space-between",
  mb: "sm",
});

// The section header is a single "pleat" bar (rounded, with the filter-button
// outline-on-hover treatment and the active background passed per instance via
// `bg`). Inside it sit the
// clickable toggle area (the title, filling the left) and the optional
// Clear/Export actions on the right — so the actions live on the pleat itself,
// not beside it. The toggle is its own button (the actions can't nest inside a
// button), `flex: 1` so it spans the bar up to the actions.
const SectionHeaderBar = Group.withProps({
  variant: "sectionHeader",
  gap: "sm",
  wrap: "nowrap",
  p: "sm",
});

const SectionToggleArea = UnstyledButton.withProps({
  flex: 1,
});

const SectionTitle = Text.withProps({
  fw: 600,
});

const SectionActionGroup = Group.withProps({
  gap: "sm",
  wrap: "nowrap",
});

// Subtle link-style button, matching the Select/Deselect All control in
// ProtocolControls.
const SectionLinkButton = Button.withProps({
  variant: "subtle",
  size: "xs",
});

// The two in-panel sub-section labels. The un-pinned section deliberately keeps
// the "History" wording (and the `"history"` discriminator below) even though
// the tab/feature was renamed to "Protocol" — this is the settled boundary from
// #1623: only the tab/feature renames; the section discriminator and its
// Pinned / History labels stay.
function formatPinnedTitle(count: number): string {
  return `Pinned Messages (${count})`;
}

function formatHistoryTitle(count: number): string {
  return `History (${count})`;
}

type ProtocolSectionName = "pinned" | "history";

// Per-section Clear / Export links, shown to the right of a section header when
// both sections are present (so each can be cleared/exported on its own).
function SectionActions({
  onClear,
  onExport,
}: {
  onClear: () => void;
  onExport: () => void;
}) {
  return (
    <SectionActionGroup>
      <SectionLinkButton onClick={onClear}>Clear</SectionLinkButton>
      <SectionLinkButton onClick={onExport}>Export</SectionLinkButton>
    </SectionActionGroup>
  );
}

// A History section. When `collapsible` (both sections are on screen) the header
// is a `listItem` toggle — with an optional actions slot on the right — over a
// `Collapse` of the entries. When it's the only section, the accordion makes no
// sense: the header is a plain title and the entries always show (so a stale
// collapsed state from when both sections were present can't hide them) —
// unless `hideHeaderWhenAlone`, in which case the lone section drops its title
// entirely (the "Protocol" label is redundant when there's nothing to
// distinguish it from).
function CollapsibleSection({
  title,
  collapsible,
  hideHeaderWhenAlone = false,
  open,
  onToggle,
  actions,
  children,
}: {
  title: string;
  collapsible: boolean;
  hideHeaderWhenAlone?: boolean;
  open: boolean;
  onToggle: () => void;
  actions?: ReactNode;
  children: ReactNode;
}) {
  if (!collapsible) {
    return (
      <Stack gap="md">
        {hideHeaderWhenAlone ? null : <SubHeading>{title}</SubHeading>}
        <Stack gap="md">{children}</Stack>
      </Stack>
    );
  }
  return (
    <Stack gap="md">
      <SectionHeaderBar
        bg={open ? "var(--mantine-primary-color-light)" : undefined}
      >
        <SectionToggleArea aria-expanded={open} onClick={onToggle}>
          <SectionTitle>{title}</SectionTitle>
        </SectionToggleArea>
        {actions}
      </SectionHeaderBar>
      <Collapse in={open}>
        <Stack gap="md">{children}</Stack>
      </Collapse>
    </Stack>
  );
}

interface ProtocolEntryRowProps {
  entry: MessageEntry;
  /** Stand-in height while the row is away from the viewport (`LazyRow`). */
  estimatedHeight: number;
  isPinned: boolean;
  isListExpanded: boolean;
  embedded: boolean;
  /** Whether this entry has a correlated Network entry to reveal. */
  revealable: boolean;
  correlatedHttpStatus?: number;
  tools?: Tool[];
  /** Stable (see `useLatestCallback`), keyed by entry id. */
  onReplay: (id: string, overrideParams?: ReplayParamsOverride) => void;
  onTogglePin: (id: string) => void;
  onRevealInNetwork: (id: string) => void;
}

/**
 * One Protocol row, memoized (#2928). Without it every message re-rendered
 * every row the list already showed, so the cost of a message grew with the
 * length of the log. Every prop is a primitive, a stable callback, or a value
 * whose identity changes only when its content does — the log replaces an
 * entry rather than mutating it — so an unchanged row is skipped outright.
 *
 * The `LazyRow` is inside the memo, not around it (#2932): its `children` are a
 * new element on every render, so outside it would re-render every row's
 * stand-in each time a message lands.
 */
const ProtocolEntryRow = memo(function ProtocolEntryRow({
  entry,
  estimatedHeight,
  isPinned,
  isListExpanded,
  embedded,
  revealable,
  correlatedHttpStatus,
  tools,
  onReplay,
  onTogglePin,
  onRevealInNetwork,
}: ProtocolEntryRowProps) {
  return (
    <LazyRow estimatedHeight={estimatedHeight}>
      <ProtocolEntry
        entry={entry}
        isPinned={isPinned}
        isListExpanded={isListExpanded}
        embedded={embedded}
        onReplay={(overrideParams) => onReplay(entry.id, overrideParams)}
        onTogglePin={() => onTogglePin(entry.id)}
        onRevealInNetwork={
          revealable ? () => onRevealInNetwork(entry.id) : undefined
        }
        correlatedHttpStatus={correlatedHttpStatus}
        tools={tools}
      />
    </LazyRow>
  );
});

// Stand-in height (px) for a row that has never rendered (#2932). The compact
// sidebar row — the one a load test fills the list with — is measured (123px
// at any sidebar width, its two header lines not wrapping); the others are
// approximate. Close is enough: a row that has rendered holds its own measured
// height, and the estimate only keeps the scrollbar from jumping before that.
function estimateRowHeight(embedded: boolean, compact: boolean): number {
  if (!compact) return 320;
  return embedded ? 123 : 110;
}

function matchesFilters(
  entry: MessageEntry,
  searchText: string,
  visibleDirections: Record<MessageOrigin, boolean>,
  methodFilter: MessageMethod | undefined,
): boolean {
  const method = extractMethod(entry);
  // Hide a direction when its toggle is off. Entries with no recorded origin
  // (legacy / pre-origin logs) are never filtered out by direction.
  if (entry.origin && !visibleDirections[entry.origin]) return false;
  if (methodFilter && method !== methodFilter) return false;
  if (searchText) {
    const term = searchText.toLowerCase();
    // A part nested too deeply to serialize is left out of the search.
    const messageText = compactJsonValue(entry.message) ?? "";
    const responseText = compactJsonValue(entry.response) ?? "";
    const searchable =
      `${method} ${entry.id} ${messageText} ${responseText}`.toLowerCase();
    if (!searchable.includes(term)) return false;
  }
  return true;
}

export function ProtocolListPanel({
  tools,
  entries,
  pinnedIds,
  searchText,
  methodFilter,
  visibleDirections,
  protocolEra,
  onClearAll,
  onExport,
  onClearSection,
  onExportSection,
  onReplay,
  onTogglePin,
  sortDirection,
  onSortChange,
  compact,
  onToggleCompact,
  embedded = false,
  onRevealInNetwork,
  revealableIds,
  correlatedStatusById,
  onToggleDirection,
  onToggleAllDirections,
  onMethodFilterChange,
}: ProtocolListPanelProps) {
  const viewportRef = useScrollMemory("protocol-list");
  // Declared after the scroll memory, so the rows' first-paint checks run
  // against the restored scroll offset (#2932).
  const lazyMount = useLazyMountRegistry(viewportRef);
  // Stable stand-ins for the parent's handlers, which are new functions on
  // every render — passed raw they would defeat the row memo (#2928).
  const replayEntry = useLatestCallback(onReplay);
  const togglePinEntry = useLatestCallback(onTogglePin);
  const revealEntry = useLatestCallback((id: string) => {
    onRevealInNetwork?.(id);
  });
  // Per-section expand/collapse, like the LogControls level toggles. Both start
  // open; collapsing hides that section's entries without affecting the other.
  const [pinnedOpen, setPinnedOpen] = useState(true);
  const [historyOpen, setHistoryOpen] = useState(true);
  const filteredEntries = useMemo(() => {
    // `.filter()` returns a fresh array, so sorting in-place is safe.
    const sorted = entries
      .filter((e) =>
        matchesFilters(e, searchText, visibleDirections, methodFilter),
      )
      .sort((a, b) => a.timestamp.getTime() - b.timestamp.getTime());
    if (sortDirection === "newest-first") sorted.reverse();
    return sorted;
  }, [entries, searchText, visibleDirections, methodFilter, sortDirection]);

  // Same derivation as the full-size screen's method Select (ProtocolScreen):
  // every method seen in the unfiltered log, sorted.
  const availableMethods = useMemo(
    () => Array.from(new Set(entries.map(extractMethod))).sort(),
    [entries],
  );

  const pinnedEntries = useMemo(
    () => filteredEntries.filter((e) => pinnedIds.has(e.id)),
    [filteredEntries, pinnedIds],
  );

  const unpinnedEntries = useMemo(
    () => filteredEntries.filter((e) => !pinnedIds.has(e.id)),
    [filteredEntries, pinnedIds],
  );

  const hasResults = filteredEntries.length > 0;
  // Per-section Clear/Export only make sense when both sections are on screen;
  // with a single section the panel-level Clear/Export already covers it.
  const bothSections = pinnedEntries.length > 0 && unpinnedEntries.length > 0;

  // Render a section's entries, folding contiguous MRTR rounds (spec §7.3) into
  // one MrtrConversation so an operation spanning several JSON-RPC ids reads as
  // a single unit; everything else stays a plain ProtocolEntry. `sectionPinned`
  // is the section's pin state (used for a lone entry's pin label).
  //
  // Each row mounts on first approach to the viewport (#2932), so a burst of
  // messages mounts only the rows that can be seen.
  const rowHeight = estimateRowHeight(embedded, compact);
  const renderRows = (sectionEntries: MessageEntry[], sectionPinned: boolean) =>
    groupProtocolEntries(sectionEntries, sortDirection).map((row) =>
      row.kind === "mrtr" ? (
        <LazyRow
          key={`mrtr-${row.requestState}-${row.rounds[0].id}`}
          estimatedHeight={rowHeight}
        >
          <MrtrConversation
            requestState={row.requestState}
            rounds={row.rounds}
            pinnedIds={pinnedIds}
            isListExpanded={!compact}
            embedded={embedded}
            onReplay={onReplay}
            onTogglePin={onTogglePin}
            tools={tools}
          />
        </LazyRow>
      ) : (
        <ProtocolEntryRow
          key={row.entry.id}
          estimatedHeight={rowHeight}
          entry={row.entry}
          isPinned={sectionPinned}
          isListExpanded={!compact}
          embedded={embedded}
          revealable={!!onRevealInNetwork && !!revealableIds?.has(row.entry.id)}
          correlatedHttpStatus={correlatedStatusById?.get(row.entry.id)}
          tools={tools}
          onReplay={replayEntry}
          onTogglePin={togglePinEntry}
          onRevealInNetwork={revealEntry}
        />
      ),
    );

  const heading = (
    <Group gap="sm">
      <PanelHeading>Messages</PanelHeading>
      {protocolEra && <EraBadge era={protocolEra} />}
    </Group>
  );

  const methodFilterGroup: CompactFilterGroup = {
    kind: "single",
    label: "Method",
    options: availableMethods.map((method) => ({
      value: method,
      label: method,
    })),
    value: methodFilter,
    // Resolve the option's string back to the typed method it was built from;
    // undefined (Deselect, or the chosen method clicked again) clears it.
    onChange: (value) =>
      onMethodFilterChange?.(availableMethods.find((m) => m === value)),
  };

  const directionFilter: CompactFilterGroup = {
    kind: "multi",
    label: "Direction",
    options: DIRECTION_FILTER_OPTIONS,
    selected: visibleDirections,
    onToggle: (value, visible) => {
      // The guard narrows the string back to its type; its false arm is
      // unreachable, since every option was built from that same list.
      /* v8 ignore next -- unreachable false arm, see above */
      if (isMessageOrigin(value)) onToggleDirection?.(value, visible);
    },
    onToggleAll: () => onToggleAllDirections?.(),
  };

  return (
    <PanelContainer>
      {embedded ? (
        <EmbeddedPanelHeader
          heading={heading}
          // The total, pinned messages included: a filter that hides every
          // row keeps its controls so it can be undone (#3238).
          hasItems={entries.length > 0}
          filterLabel="Filter messages"
          filterGroups={[directionFilter, methodFilterGroup]}
          menu={{
            sortDirection,
            onSortChange,
            onClear: onClearAll,
            onExport,
            canClear: unpinnedEntries.length > 0,
            canExport: hasResults,
          }}
          listToggle={
            hasResults ? (
              <ListToggle compact={compact} onToggle={onToggleCompact} />
            ) : undefined
          }
        />
      ) : (
        <HeaderRow>
          {heading}
          <Group gap="xs">
            <SortToggle
              value={sortDirection}
              onChange={onSortChange}
              aria-label="History sort direction"
            />
            <Button
              variant="default"
              onClick={onClearAll}
              disabled={unpinnedEntries.length === 0}
            >
              Clear
            </Button>
            <Button variant="default" onClick={onExport} disabled={!hasResults}>
              Export
            </Button>
            {hasResults && (
              <ListToggle compact={compact} onToggle={onToggleCompact} />
            )}
          </Group>
        </HeaderRow>
      )}

      {!hasResults ? (
        <EmptyCenter>
          <EmptyState>No request history</EmptyState>
        </EmptyCenter>
      ) : (
        <EmbeddableScrollArea
          embedded={embedded}
          viewportRef={viewportRef}
          lazyMount={lazyMount}
        >
          <Stack gap="md">
            {pinnedEntries.length > 0 && (
              <CollapsibleSection
                title={formatPinnedTitle(pinnedEntries.length)}
                collapsible={bothSections}
                open={pinnedOpen}
                onToggle={() => setPinnedOpen((v) => !v)}
                actions={
                  bothSections ? (
                    <SectionActions
                      onClear={() => onClearSection("pinned")}
                      onExport={() => onExportSection("pinned")}
                    />
                  ) : undefined
                }
              >
                {renderRows(pinnedEntries, true)}
              </CollapsibleSection>
            )}

            {unpinnedEntries.length > 0 && (
              <CollapsibleSection
                title={formatHistoryTitle(unpinnedEntries.length)}
                collapsible={bothSections}
                // With no pinned section to distinguish it from, the lone
                // "History (N)" header is redundant — drop it.
                hideHeaderWhenAlone
                open={historyOpen}
                onToggle={() => setHistoryOpen((v) => !v)}
                actions={
                  bothSections ? (
                    <SectionActions
                      onClear={() => onClearSection("history")}
                      onExport={() => onExportSection("history")}
                    />
                  ) : undefined
                }
              >
                {renderRows(unpinnedEntries, false)}
              </CollapsibleSection>
            )}
          </Stack>
        </EmbeddableScrollArea>
      )}
    </PanelContainer>
  );
}
