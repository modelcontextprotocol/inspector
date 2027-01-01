/**
 * The selected tool's run history with re-run and compare. See the comment on
 * `ToolRunHistoryPanel` below.
 */

import { useMemo, useState } from "react";
import {
  ActionIcon,
  Badge,
  Card,
  Checkbox,
  Collapse,
  Group,
  Modal,
  ScrollArea,
  Stack,
  Text,
  Title,
  Tooltip,
} from "@mantine/core";
import { LuDiff } from "react-icons/lu";
import { ContentViewer } from "../../elements/ContentViewer/ContentViewer";
import { ExpandToggle } from "../../elements/ExpandToggle/ExpandToggle";
import { ReplayButton } from "../../elements/ReplayButton/ReplayButton";
import type { ToolRun } from "../../../utils/toolRunHistory";
import {
  formatDuration,
  toggleCompare,
  toolRunEnvelope,
} from "../../../utils/toolRunHistory";
import { JSON_TOO_DEEP_NOTICE } from "../../../utils/jsonFormat";
import { canonicalJson } from "../../../utils/lineDiff";
import { useValueChange } from "../../../hooks/useValueChange";
import { ToolRunDiff } from "./ToolRunDiff";

export interface ToolRunHistoryPanelProps {
  /** The selected tool's runs this session, newest first. */
  runs: readonly ToolRun[];
  /** A call is in flight, so Re-run is disabled until it settles. */
  isExecuting: boolean;
  /** Re-send a run's arguments (and load them into the form). */
  onRerun: (run: ToolRun) => void;
}

// `mih: 0` lets the panel shrink inside its card, so the run list below can
// scroll when the side-by-side layout gives the card less than its height.
const PanelStack = Stack.withProps({
  gap: "sm",
  miw: 0,
  mih: 0,
});

// Title over hint rather than side by side: the history shares the screen
// with the tool list, the form and the Monitor sidebar, so it is often narrow.
const HeaderStack = Stack.withProps({
  gap: 2,
});

// h2, size h4 — a panel heading level with the "Tool Response" panel beside it.
const CallHistoryTitle = Title.withProps({
  order: 2,
  size: "h4",
});

const HintText = Text.withProps({
  size: "xs",
  c: "dimmed",
});

// The card grows with its runs rather than capping them at a fixed height
// (#3362): `0 1 auto` sizes the list to its content, and `mih: 0` lets it
// shrink and scroll only when the side-by-side layout gives the card less
// room than that (the form above shares the column) — the same arrangement
// as the tool form's body. In the stacked layout the column scrolls as a
// whole, so the list is always at full height. No `offsetScrollbars`: its
// reserved gutter stopped the entries short of the panel's right edge; the
// bar overlays them instead.
const RunListScroll = ScrollArea.withProps({
  flex: "0 1 auto",
  miw: 0,
  mih: 0,
  type: "auto",
  scrollbars: "y",
});

// `md`, the spacing between the Monitor sidebar's Protocol entries (#3362).
const RunList = Stack.withProps({
  gap: "md",
});

// Each run is styled like a Monitor sidebar Protocol entry (`ProtocolEntry`'s
// `EntryContainer`): the same `inset` card, padding and two-line header, so
// the two history lists on one screen read as one design (#3362).
const RunCard = Card.withProps({
  withBorder: true,
  padding: "md",
  variant: "inset",
});

// Two lines per run, as in the monitor: identity on the left and outcome on
// the right, then the time on the left and the actions on the right. Each
// line wraps, so a narrow column drops its right cluster below the left one
// instead of clipping either.
const RunHeader = Stack.withProps({
  gap: "xs",
});

const RunHeaderLine = Group.withProps({
  justify: "space-between",
  wrap: "wrap",
  gap: "xs",
});

const RunLeftCluster = Group.withProps({
  gap: "sm",
  wrap: "nowrap",
  miw: 0,
});

// `ml: auto` keeps the cluster right-aligned when its line wraps it.
const RunRightCluster = Group.withProps({
  gap: "xs",
  wrap: "nowrap",
  ml: "auto",
});

const RunLabel = Text.withProps({
  size: "sm",
  fw: 600,
  variant: "nowrap",
});

// The monitor entries' timestamp and duration text.
const RunTime = Text.withProps({
  size: "sm",
  c: "dimmed",
  ff: "monospace",
});

const RunDuration = Text.withProps({
  size: "sm",
  c: "dimmed",
});

// No `offsetScrollbars`, for the same reason as the run list's scroll. The
// `sm` gap above the expanded detail is its own `mt`, not a gap in a stack
// shared with the collapsed `Collapse`: a zero-height collapsed wrapper would
// otherwise still take a gap slot and leave extra space under every run
// (#3362).
const DetailScroll = ScrollArea.Autosize.withProps({
  mt: "sm",
  mah: 300,
  type: "auto",
  scrollbars: "y",
});

const HeaderRow = Group.withProps({
  justify: "space-between",
  align: "flex-start",
  gap: "xs",
  flex: "0 0 auto",
});

// An icon button styled like the run entries' replay icon (`ReplayButton`),
// in place of a text "Compare" button (#3362), shown only once two runs are
// ticked. The accessible name stays "Compare".
const CompareActionIcon = ActionIcon.withProps({
  variant: "subtle",
  color: "gray",
  size: "md",
  "aria-label": "Compare",
});

// The diff opens in a wide modal rather than inline: the history shares a
// narrow column with the form, and a JSON diff needs the width to be legible.
const CompareModal = Modal.withProps({
  size: "xl",
  centered: true,
  title: "Compare runs",
});

const TooDeepText = Text.withProps({ size: "sm", c: "dimmed" });

function runTime(run: ToolRun): string {
  return new Date(run.startedAt).toLocaleTimeString();
}

// A run's arguments + envelope as key-sorted JSON, memoized per run.
function RunEnvelope({ run }: { run: ToolRun }) {
  const text = useMemo(() => canonicalJson(toolRunEnvelope(run)), [run]);
  if (text === null) return <TooDeepText>{JSON_TOO_DEEP_NOTICE}</TooDeepText>;
  return (
    <ContentViewer
      block={{ type: "text", text }}
      mimeType="application/json"
      copyable
    />
  );
}

function RunEntry({
  run,
  compared,
  isExecuting,
  onToggleCompare,
  onRerun,
}: {
  run: ToolRun;
  compared: boolean;
  isExecuting: boolean;
  onToggleCompare: () => void;
  onRerun: () => void;
}) {
  const [expanded, setExpanded] = useState(false);
  const label = `Run #${run.sequence}`;
  const ok = run.status === "ok";
  const statusColor = ok ? "green" : "red";
  const statusLabel = ok ? "OK" : "Error";
  const toggleExpanded = () => setExpanded((value) => !value);
  return (
    <RunCard data-testid="tool-run">
      <RunHeader>
        <RunHeaderLine>
          <RunLeftCluster>
            <Checkbox
              aria-label={`Compare ${label}`}
              checked={compared}
              onChange={onToggleCompare}
            />
            <RunLabel>{label}</RunLabel>
          </RunLeftCluster>
          <RunRightCluster>
            <RunDuration>{formatDuration(run.durationMs)}</RunDuration>
            {/* The monitor's status chip, so OK / Error read the same in
                  both lists. */}
            <Badge color={statusColor} variant="status">
              {statusLabel}
            </Badge>
          </RunRightCluster>
        </RunHeaderLine>
        <RunHeaderLine>
          <RunTime>{runTime(run)}</RunTime>
          <RunRightCluster>
            {/* The monitor entries' replay icon, in place of a text button. */}
            <ReplayButton
              ariaLabel={`Re-run ${label}`}
              disabled={isExecuting}
              onReplay={onRerun}
            />
            <ExpandToggle
              expanded={expanded}
              onToggle={toggleExpanded}
              ariaLabel={`${expanded ? "Collapse" : "Expand"} ${label}`}
            />
          </RunRightCluster>
        </RunHeaderLine>
      </RunHeader>
      <Collapse in={expanded}>
        <DetailScroll>
          {/* Built only once expanded: serializing every retained envelope
              on each render of a collapsed list would be wasted work. */}
          {expanded && <RunEnvelope run={run} />}
        </DetailScroll>
      </Collapse>
    </RunCard>
  );
}

/**
 * The selected tool's run history (#2830): one row per completed call with its
 * outcome, time and duration; Re-run to send the same arguments again; an
 * expandable view of the arguments and full result envelope; and a diff
 * between any two runs ticked for comparison.
 */
export function ToolRunHistoryPanel({
  runs,
  isExecuting,
  onRerun,
}: ToolRunHistoryPanelProps) {
  const [selectedIds, setSelectedIds] = useState<string[]>([]);
  const [compareOpen, setCompareOpen] = useState(false);
  // A run pruned from the history (past the per-tool cap) drops out of the
  // comparison on its own, with no effect needed to tidy the selection.
  const compared = runs.filter((run) => selectedIds.includes(run.id));
  // `runs` is newest first, so the later run of the pair is the first match.
  const [after, before] = compared;
  const comparable = !!(before && after);
  // Pruning a compared run closes the comparison for good, rather than leaving
  // it armed to reopen when a replacement is ticked.
  useValueChange(comparable, (next) => {
    if (!next) setCompareOpen(false);
  });

  const toggleCompareRun = (runId: string) =>
    // Drop pruned ids first, so a run no longer listed can't hold
    // one of the two comparison slots.
    setSelectedIds((prev) =>
      toggleCompare(
        prev.filter((id) => runs.some((r) => r.id === id)),
        runId,
      ),
    );

  return (
    <PanelStack>
      <HeaderRow>
        <HeaderStack>
          <CallHistoryTitle>Call History</CallHistoryTitle>
          <HintText>
            {before && after
              ? `Run #${before.sequence} and Run #${after.sequence} selected`
              : "Tick two runs to compare them"}
          </HintText>
        </HeaderStack>
        {comparable && (
          <Tooltip label="Compare runs">
            <CompareActionIcon onClick={() => setCompareOpen(true)}>
              <LuDiff size={18} />
            </CompareActionIcon>
          </Tooltip>
        )}
      </HeaderRow>
      <RunListScroll>
        <RunList>
          {runs.map((run) => (
            <RunEntry
              key={run.id}
              run={run}
              compared={selectedIds.includes(run.id)}
              isExecuting={isExecuting}
              onToggleCompare={() => toggleCompareRun(run.id)}
              onRerun={() => onRerun(run)}
            />
          ))}
        </RunList>
      </RunListScroll>
      {/* Closes on its own if a ticked run is pruned while it is open. */}
      <CompareModal
        opened={compareOpen && comparable}
        onClose={() => setCompareOpen(false)}
      >
        {before && after && <ToolRunDiff before={before} after={after} />}
      </CompareModal>
    </PanelStack>
  );
}
