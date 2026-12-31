/**
 * Line diff between two runs of one tool. See the comment on `ToolRunDiff`
 * below.
 */

import { useMemo } from "react";
import { Alert, Group, ScrollArea, Stack, Text } from "@mantine/core";
import type { ToolRun } from "../../../utils/toolRunHistory";
import { formatDuration, toolRunEnvelope } from "../../../utils/toolRunHistory";
import {
  canonicalJson,
  countLabel,
  diffLines,
  foldDiff,
} from "../../../utils/lineDiff";
import type { DiffLine } from "../../../utils/lineDiff";

export interface ToolRunDiffProps {
  /** The earlier run — the diff's left-hand side. */
  before: ToolRun;
  /** The later run — the diff's right-hand side. */
  after: ToolRun;
}

const DiffStack = Stack.withProps({
  gap: "xs",
});

const DiffHeaderRow = Group.withProps({
  justify: "space-between",
  gap: "xs",
});

const DiffTitle = Text.withProps({
  size: "sm",
  fw: 600,
});

const DiffDurations = Text.withProps({
  size: "xs",
  c: "dimmed",
});

// Caps the diff so a large envelope scrolls within the compare modal rather
// than growing it past the viewport.
const DiffScroll = ScrollArea.Autosize.withProps({
  mah: "60vh",
  type: "auto",
  scrollbars: "y",
  offsetScrollbars: true,
});

// The lines are a flat run of `Text` rows; a gap would break the tinted
// background into stripes, so there is none.
const DiffLines = Stack.withProps({
  gap: 0,
});

// A folded run of unchanged lines, or the count of rows cut off at the end.
const FoldedText = Text.withProps({
  size: "xs",
  c: "dimmed",
  py: 2,
});

const NoDifferenceAlert = Alert.withProps({
  color: "gray",
  variant: "light",
  title: "No differences",
});

const TooLargeAlert = Alert.withProps({
  color: "yellow",
  variant: "light",
  title: "Too large to compare",
});

const TooDeepAlert = Alert.withProps({
  color: "yellow",
  variant: "light",
  title: "Nested too deeply to compare",
});

const DIFF_VARIANT: Record<DiffLine["kind"], string> = {
  added: "diffAdded",
  removed: "diffRemoved",
  same: "diffSame",
};

const DIFF_PREFIX: Record<DiffLine["kind"], string> = {
  added: "+ ",
  removed: "- ",
  same: "  ",
};

/**
 * Line diff of two runs of one tool (#2830): the arguments sent and the full
 * result envelope (or the rejection), rendered as key-sorted JSON so a
 * reordered key never reads as a change. Duration is shown in the header
 * rather than diffed, since it differs on every run.
 */
export function ToolRunDiff({ before, after }: ToolRunDiffProps) {
  const { lines, tooDeep } = useMemo(() => {
    const beforeText = canonicalJson(toolRunEnvelope(before));
    const afterText = canonicalJson(toolRunEnvelope(after));
    if (beforeText === null || afterText === null) {
      return { lines: null, tooDeep: true };
    }
    return { lines: diffLines(beforeText, afterText), tooDeep: false };
  }, [before, after]);
  const changed = lines?.some((line) => line.kind !== "same") ?? false;
  const folded = useMemo(() => foldDiff(lines ?? []), [lines]);

  return (
    <DiffStack data-testid="tool-run-diff">
      <DiffHeaderRow>
        <DiffTitle>
          Run #{before.sequence} → Run #{after.sequence}
        </DiffTitle>
        <DiffDurations>
          {formatDuration(before.durationMs)} →{" "}
          {formatDuration(after.durationMs)}
        </DiffDurations>
      </DiffHeaderRow>
      {tooDeep ? (
        <TooDeepAlert>
          At least one of these runs is nested too deeply to compare here.
        </TooDeepAlert>
      ) : lines === null ? (
        <TooLargeAlert>
          These two runs differ over too many lines to compare here.
        </TooLargeAlert>
      ) : !changed ? (
        <NoDifferenceAlert>
          Both runs sent the same arguments and received the same result.
        </NoDifferenceAlert>
      ) : (
        <DiffScroll>
          <DiffLines>
            {folded.rows.map((row, index) =>
              row.kind === "folded" ? (
                // Diff rows have no identity beyond their position.
                <FoldedText key={index} data-diff="folded">
                  ⋯ {countLabel(row.count, "unchanged line")}
                </FoldedText>
              ) : (
                <Text
                  key={index}
                  variant={DIFF_VARIANT[row.kind]}
                  data-diff={row.kind}
                >
                  {DIFF_PREFIX[row.kind]}
                  {row.text}
                </Text>
              ),
            )}
            {folded.omitted > 0 && (
              <FoldedText data-diff="omitted">
                ⋯ {countLabel(folded.omitted, "more line")} not shown
              </FoldedText>
            )}
          </DiffLines>
        </DiffScroll>
      )}
    </DiffStack>
  );
}
