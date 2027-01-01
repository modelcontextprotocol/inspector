/**
 * Renders a tool call's response: the arguments it was sent with, the result's
 * content blocks in order (in a "Result" box, with runs of `resource_link`
 * blocks grouped into one box inside it), and the structured output. A dismissable panel that sits beside the input
 * form; the scroll arrangement below avoids nested scrollbars on long results.
 */

import { useState, type ReactNode } from "react";
import {
  Alert,
  CloseButton,
  Collapse,
  Group,
  Paper,
  ScrollArea,
  Stack,
  Text,
  Title,
} from "@mantine/core";
import type {
  CallToolResult,
  ReadResourceResult,
} from "@modelcontextprotocol/client";
import { ContentViewer } from "../../elements/ContentViewer/ContentViewer";
import { JsonValueViewer } from "../../elements/JsonValueViewer/JsonValueViewer";
import { ExpandToggle } from "../../elements/ExpandToggle/ExpandToggle";
import { formatDuration } from "../../../utils/toolRunHistory";
import { ResourceLink } from "../ResourceLink/ResourceLink";
import { StructuredOutputPanel } from "../StructuredOutputPanel/StructuredOutputPanel";
import { resultHasResourceLinks } from "./toolResultUtils";

export interface ToolResultPanelProps {
  result: CallToolResult;
  /**
   * Dismiss the result (#1661). The input form stays beside it (#2830), so
   * this only clears the result panel; the run stays in the tool's history.
   */
  onClear: () => void;
  /**
   * Read-on-demand handler so `resource_link` blocks in the result can fetch
   * and inline their contents.
   */
  onReadResource?: (uri: string) => Promise<ReadResourceResult>;
  /** How long the call took, shown beside the title when known (#2830). */
  durationMs?: number;
  /**
   * The arguments the call was sent with, shown in a collapsed section when
   * known (#2830) — the form beside the result may since have been edited.
   */
  args?: Record<string, unknown>;
}

type ContentBlock = CallToolResult["content"][number];
type ResourceLinkBlock = Extract<ContentBlock, { type: "resource_link" }>;

// A result's content is rendered as a run of segments in original order: each
// non-link block on its own, and every maximal run of consecutive
// `resource_link` blocks collapsed into one grouped "Resource Links" box.
type ResultSegment =
  | { kind: "links"; links: { block: ResourceLinkBlock; index: number }[] }
  | { kind: "block"; block: ContentBlock; index: number };

// Walk the content array once, coalescing adjacent `resource_link` blocks into a
// single `links` segment so a run of links renders inside one scrollable box
// while preserving the overall block order.
function segmentContent(content: ContentBlock[]): ResultSegment[] {
  const segments: ResultSegment[] = [];
  content.forEach((block, index) => {
    if (block.type === "resource_link") {
      const last = segments[segments.length - 1];
      if (last && last.kind === "links") {
        last.links.push({ block, index });
      } else {
        segments.push({ kind: "links", links: [{ block, index }] });
      }
    } else {
      segments.push({ kind: "block", block, index });
    }
  });
  return segments;
}

// Outer column fills the (full-height) result card: the header pins
// (`flex: 0 0 auto`) and the body below fills the rest. `mih: 0` lets the flex
// children shrink below their content's intrinsic height.
const PanelStack = Stack.withProps({
  gap: "md",
  miw: 0,
  mih: 0,
  flex: 1,
});

const HeaderRow = Group.withProps({
  justify: "space-between",
  flex: "0 0 auto",
});

// Close button + title, mirroring PromptMessagesDisplay so the two result
// panels dismiss the same way.
const HeaderLeft = Group.withProps({
  gap: "xs",
  wrap: "nowrap",
});

// Body scroll region for non-resource-link results: fills the card and scrolls
// within it when the content is taller than the available space. No
// `offsetScrollbars`: the gutter it reserves made the "Result" and "Structured
// Output" boxes inside narrower than the "Arguments" box above, which sits
// outside this region (#3362). The scrollbar overlays the boxes' right padding
// instead.
const ResultScroll = ScrollArea.withProps({
  flex: 1,
  miw: 0,
  mih: 0,
  type: "auto",
  scrollbars: "y",
});

// Every scroll region in this panel (`ResultScroll`, `NonLinkCap`) already
// scrolls a JSON block whole, so the block's Ace editor must grow to its full
// height rather than stop at `ContentViewer`'s default row cap and scroll
// inside — which is what put two vertical scrollbars side by side on a long
// result (#2525). Lifting the cap is affordable here because the panel shows
// one result at a time; the cap exists for the Protocol and Network lists,
// which keep every payload mounted.
const UNCAPPED_JSON_LINES = Infinity;

const ResultStack = Stack.withProps({
  gap: "md",
});

// The "Result" box's column: heading above the content blocks. `mih: 0` lets
// it shrink inside a filling box so the Resource Links box scrolls instead.
const ResultInner = Stack.withProps({
  gap: "sm",
  mih: 0,
});

// A non-link block that shares the card with a "Resource Links" box: capped at
// half the available height and scrollable within, so a long text block can't
// crowd the links box out of view (it keeps the remaining space). `Autosize`
// sizes to content up to the cap, so a short block still takes only what it
// needs. Without links, non-link blocks flow in the main scroll body instead.
const NonLinkCap = ScrollArea.Autosize.withProps({
  mah: "50%",
  flex: "0 1 auto",
  mih: 0,
  type: "auto",
  scrollbars: "y",
  offsetScrollbars: true,
});

// Body column for results that contain a "Resource Links" box: it fills the
// card so the box (which is `flex: 1` within it) can grow to the available
// height and scroll internally, rather than capping at its content height.
const FillStack = Stack.withProps({
  gap: "md",
  flex: 1,
  mih: 0,
});

// Grouped container for a run of `resource_link` blocks — a bordered box with a
// pinned "Resource Links" heading and its own scroll region, mirroring the
// "Messages" box in the Protocol monitoring sidebar (ProtocolListPanel). The
// `panel` variant makes it a flex column (overflow hidden, min-height 0) and
// `flex: 1` lets it grow to fill the result card's available height.
const ResourceLinksBox = Paper.withProps({
  withBorder: true,
  radius: "md",
  p: "md",
  variant: "panel",
  flex: 1,
  mih: 0,
});

const ResourceLinksInner = Stack.withProps({
  gap: "sm",
  flex: 1,
  mih: 0,
});

const ResourceLinksHeader = Title.withProps({
  // The box sits inside the "Result" box, whose heading is h3 under the panel's
  // h2 "Tool Response" title, so this one is h4 and the heading order never
  // skips a level (axe `heading-order`). `size` keeps it the same visual size
  // as its sibling section headings.
  order: 4,
  size: "h5",
});

// Fills the box below the pinned heading and scrolls the link list within it.
const ResourceLinksScroll = ScrollArea.withProps({
  flex: 1,
  mih: 0,
  type: "auto",
  scrollbars: "y",
  offsetScrollbars: true,
});

const ResourceLinksStack = Stack.withProps({
  gap: "sm",
});

// h2, size h4: a panel heading under the page's visually hidden h1 (#2827),
// which also keeps request modals' `h2` `Modal.Title` from being skipped to
// (axe `heading-order`); `size="h4"` preserves the visual size.
const ToolResponseTitle = Title.withProps({
  order: 2,
  size: "h4",
});

const DurationText = Text.withProps({
  size: "sm",
  c: "dimmed",
});

// The "Arguments" box pins above the result body (`flex: 0 0 auto`) and caps
// its own height, so expanding a long argument object can't push the result
// out of the card. `p: "md"` matches the "Result" and "Structured Output"
// boxes below, so the three headings, toggles and inner margins line up
// (#3362).
const ArgumentsBox = Paper.withProps({
  withBorder: true,
  radius: "md",
  p: "md",
  variant: "panel",
  flex: "0 0 auto",
});

const ArgumentsHeaderRow = Group.withProps({
  justify: "space-between",
  wrap: "nowrap",
});

const ArgumentsHeader = Title.withProps({
  order: 3,
  size: "h5",
});

// `mt` is the same `sm` gap the Resource Links box keeps under its heading.
// It sits on the expanded content rather than under the header row, so the
// collapsed box stays as compact as before (#3238). No `offsetScrollbars`,
// like the "Structured Output" scroll: the JSON reaches the box's right edge
// as the content of the boxes below does (#3362), and the bar overlays it.
const ArgumentsScroll = ScrollArea.Autosize.withProps({
  mt: "sm",
  mah: 200,
  type: "auto",
  scrollbars: "y",
});

// The "Result" box holds the result's `content[]` blocks (or the error / empty
// alert that stands in for them), styled like the "Arguments" and "Structured
// Output" boxes so the three parts of a tool response read as siblings (#3362).
// Its `flex` is set at the call site: beside a Resource Links box it fills the
// card while expanded, and otherwise takes its content height.
const ResultBox = Paper.withProps({
  withBorder: true,
  radius: "md",
  p: "md",
  variant: "panel",
  mih: 0,
});

const ResultHeaderRow = Group.withProps({
  justify: "space-between",
  wrap: "nowrap",
});

// h3 (size h5), the same level as the "Arguments" and "Structured Output"
// headings under the panel's h2 title.
const ResultHeader = Title.withProps({
  order: 3,
  size: "h5",
});

const ErrorAlert = Alert.withProps({
  color: "red",
  variant: "light",
  title: "Tool Error",
});

// A completed call whose result renders nothing. `content: []` with no
// `structuredContent` is a legal CallToolResult, and this panel is only mounted
// once a result exists — so saying "no results yet" here would deny a call the
// user just watched succeed (#1860). Name the outcome instead.
const EmptyResultAlert = Alert.withProps({
  color: "gray",
  variant: "light",
  title: "Empty result",
});

function ResourceLinksGroup({
  links,
  onReadResource,
}: {
  links: { block: ResourceLinkBlock; index: number }[];
  onReadResource?: (uri: string) => Promise<ReadResourceResult>;
}) {
  return (
    <ResourceLinksBox>
      <ResourceLinksInner>
        <ResourceLinksHeader>Resource Links</ResourceLinksHeader>
        <ResourceLinksScroll>
          <ResourceLinksStack>
            {links.map(({ block, index }) => (
              <ResourceLink
                key={index}
                uri={block.uri}
                name={block.name}
                mimeType={block.mimeType}
                onReadResource={onReadResource}
              />
            ))}
          </ResourceLinksStack>
        </ResourceLinksScroll>
      </ResourceLinksInner>
    </ResourceLinksBox>
  );
}

// Expanded by default: the result is what the user ran the tool to see.
//
// With `fill` (the result holds a Resource Links box) the expanded body must
// fill the card so the links box can grow and scroll inside it, which a
// `Collapse` cannot pass through — its animated wrapper has no flex height. So
// that case hides the body with `display` instead, which also keeps it mounted
// (and any resource link the user expanded stays expanded) across a toggle.
function ResultSection({
  fill,
  children,
}: {
  fill: boolean;
  children: ReactNode;
}) {
  const [expanded, setExpanded] = useState(true);
  // Beside a Resource Links box the expanded box fills the card; collapsed (or
  // without links) it takes its content height.
  const fillCard = fill && expanded;
  const boxFlex = fillCard ? 1 : "0 0 auto";
  const innerFlex = fillCard ? 1 : undefined;
  const fillDisplay = expanded ? "flex" : "none";
  const toggleLabel = `${expanded ? "Collapse" : "Expand"} result`;
  const toggleExpanded = () => setExpanded((value) => !value);
  return (
    // `data-testid` so tests can scope to this box without matching its
    // heading copy; a `data-*` attribute is passed at the call site.
    <ResultBox data-testid="tool-result" flex={boxFlex}>
      <ResultInner flex={innerFlex}>
        <ResultHeaderRow>
          <ResultHeader>Result</ResultHeader>
          <ExpandToggle
            expanded={expanded}
            onToggle={toggleExpanded}
            ariaLabel={toggleLabel}
          />
        </ResultHeaderRow>
        {fill ? (
          <FillStack display={fillDisplay}>{children}</FillStack>
        ) : (
          <Collapse in={expanded}>
            <ResultStack>{children}</ResultStack>
          </Collapse>
        )}
      </ResultInner>
    </ResultBox>
  );
}

// Collapsed by default: the form beside the result usually still shows the
// same values, so this is for the case where it no longer does.
function CallArguments({ args }: { args: Record<string, unknown> }) {
  const [expanded, setExpanded] = useState(false);
  return (
    <ArgumentsBox>
      <ArgumentsHeaderRow>
        <ArgumentsHeader>Arguments</ArgumentsHeader>
        <ExpandToggle
          expanded={expanded}
          onToggle={() => setExpanded((value) => !value)}
          ariaLabel={`${expanded ? "Collapse" : "Expand"} arguments`}
        />
      </ArgumentsHeaderRow>
      <Collapse in={expanded}>
        {/* Serialized only once expanded: the form beside the result keeps
            re-rendering this panel, and the arguments may be large. */}
        {expanded && (
          <ArgumentsScroll>
            <JsonValueViewer
              value={args}
              mimeType="application/json"
              copyable
            />
          </ArgumentsScroll>
        )}
      </Collapse>
    </ArgumentsBox>
  );
}

export function ToolResultPanel({
  result,
  onClear,
  onReadResource,
  durationMs,
  args,
}: ToolResultPanelProps) {
  const segments =
    result.isError || result.content.length === 0
      ? []
      : segmentContent(result.content);
  // Results with a Resource Links box fill the card so the box grows to the
  // available height (and scrolls inside). Plain text/image results keep the
  // scroll-within-card body so a short result doesn't reserve empty height.
  const hasLinks = resultHasResourceLinks(result);
  // A tool with an `outputSchema` returns its real payload in
  // `structuredContent`, which the `content[]` blocks typically only summarize
  // (#1908). Render it as its own section — including alongside an error or an
  // empty `content` array, so it is never silently dropped.
  const structuredNode = result.structuredContent ? (
    <StructuredOutputPanel
      key="structured-output"
      structuredContent={result.structuredContent}
    />
  ) : null;

  const segmentNodes = segments.map((segment) => {
    if (segment.kind === "links") {
      return (
        <ResourceLinksGroup
          key={`links-${segment.links[0].index}`}
          links={segment.links}
          onReadResource={onReadResource}
        />
      );
    }
    const viewer = (
      <ContentViewer
        key={segment.index}
        block={segment.block}
        copyable={segment.block.type === "text"}
        jsonMaxLines={UNCAPPED_JSON_LINES}
      />
    );
    // Alongside a Resource Links box, cap the block at half the height (and let
    // it scroll); on its own it flows in the outer scroll body uncapped.
    return hasLinks ? (
      <NonLinkCap key={segment.index}>{viewer}</NonLinkCap>
    ) : (
      viewer
    );
  });

  return (
    <PanelStack>
      <HeaderRow>
        <HeaderLeft>
          <CloseButton aria-label="Close tool response" onClick={onClear} />
          <ToolResponseTitle>Tool Response</ToolResponseTitle>
        </HeaderLeft>
        {durationMs !== undefined && (
          <DurationText>{formatDuration(durationMs)}</DurationText>
        )}
      </HeaderRow>
      {args && <CallArguments args={args} />}
      {result.isError ? (
        <ResultScroll>
          <ResultStack>
            <ResultSection fill={false}>
              <ErrorAlert>
                {result.content
                  .filter((b) => b.type === "text")
                  .map((b) => b.text)
                  .join("\n")}
              </ErrorAlert>
            </ResultSection>
            {structuredNode}
          </ResultStack>
        </ResultScroll>
      ) : result.content.length === 0 ? (
        // An empty `content` array beside a structured payload shows only the
        // Structured Output box: there is no result content to box (#1908).
        <ResultScroll>
          {structuredNode ?? (
            <ResultSection fill={false}>
              <EmptyResultAlert>
                The tool call completed successfully and returned no content.
              </EmptyResultAlert>
            </ResultSection>
          )}
        </ResultScroll>
      ) : hasLinks ? (
        <FillStack>
          <ResultSection fill>{segmentNodes}</ResultSection>
          {structuredNode}
        </FillStack>
      ) : (
        <ResultScroll>
          <ResultStack>
            <ResultSection fill={false}>{segmentNodes}</ResultSection>
            {structuredNode}
          </ResultStack>
        </ResultScroll>
      )}
    </PanelStack>
  );
}
