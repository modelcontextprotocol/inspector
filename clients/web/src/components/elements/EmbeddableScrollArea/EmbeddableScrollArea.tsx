/**
 * The scroll region shared by the Logs, Protocol and Network stream panels in
 * both their full-size and monitoring-sidebar hosts. See the comment on
 * `EmbeddableScrollArea` below.
 */

import type { ReactNode, RefObject } from "react";
import { ScrollArea, Stack } from "@mantine/core";
import { LazyMountContext } from "../../../hooks/useLazyMountRegistry";
import type { LazyMountRegistry } from "../../../lib/lazyMountRegistry";

// Full-size, the monitor stream panels bound their scroll to the viewport
// minus the header and the panel's own chrome.
const FULLSIZE_MAH =
  "calc(100vh - var(--app-shell-header-height, 0px) - var(--app-shell-footer-height, 0px) - 150px)";

export interface EmbeddableScrollAreaProps {
  /**
   * True when rendered inside the pinned monitoring sidebar (#1616): the scroll
   * region fills its flex parent instead of using the viewport calc. A
   * `flex:1 / mih:0` wrapper caps the inner `ScrollArea` at the space remaining
   * below the column's controls (via `mah:100%`), so no viewport math is needed
   * and the final rows never clip.
   */
  embedded: boolean;
  viewportRef: RefObject<HTMLDivElement | null>;
  /**
   * The lazy-mount registry for any `LazyRow` among the children (#2932), from
   * `useLazyMountRegistry(viewportRef)` in the panel. The panel owns it, not
   * this component, so its first checks run after the panel's
   * `useScrollMemory` has restored the scroll offset: React runs a
   * component's layout effects in order, and a parent's after its children's.
   */
  lazyMount?: LazyMountRegistry | null;
  children: ReactNode;
  /**
   * Constrain the scrolled content to the viewport width instead of letting it
   * grow to its own intrinsic width. Mantine's autosize ScrollArea gives its
   * `content` slot `min-width: min-content`, so a row with non-wrapping content
   * (a long network URL, a long resource URI in a Protocol target) stretches
   * every card past the column and it bleeds out (#1623, #2675). When
   * constrained, the content can shrink to the viewport and each row must
   * manage its own overflow (the Network URL and the Protocol target each
   * scroll inside their own inner ScrollArea).
   *
   * Always on when `embedded`: nothing in a monitoring-sidebar entry may clip,
   * whatever the tab, so the sidebar does not leave it to each panel to opt in
   * (#2675 — Protocol never had, and clipped). This prop only matters
   * full-size, where leaving it off lets a long line scroll the whole list
   * horizontally instead.
   */
  constrainContentWidth?: boolean;
}

// Relax the `content` slot's default intrinsic `min-width` so the list can't
// grow wider than its viewport; see `constrainContentWidth`.
const CONSTRAIN_CONTENT_STYLES = { content: { minWidth: 0 } } as const;

/**
 * The scrollbar's width, which `offsetScrollbars` also reserves as a gutter at
 * the list's right, so the cards end this far short of the panel's edge.
 * Mantine's default, stated so the embedded header (#3238) can inset its
 * controls by the same amount and line them up with the cards.
 */
export const STREAM_SCROLLBAR_SIZE_PX = 12;

// Shared scroll region for both hosts; the differing props (viewportRef, mah,
// styles) are passed at each call site.
const StreamScrollArea = ScrollArea.Autosize.withProps({
  type: "scroll",
  offsetScrollbars: true,
  scrollbarSize: STREAM_SCROLLBAR_SIZE_PX,
  viewportProps: { tabIndex: 0 },
});

// Fill-height wrapper for the embedded host, so the inner scroll region can claim
// the remaining space and scroll instead of overflowing.
const EmbeddedColumn = Stack.withProps({ flex: 1, mih: 0, gap: 0 });

/**
 * The scroll region shared by the Logs / Protocol / Network stream panels, which
 * render both full-size (their own tab) and embedded (the monitoring sidebar).
 * Centralizes the one layout difference between those two hosts, and provides
 * the lazy-mount registry, when given one, to any `LazyRow` among its children
 * (#2932).
 */
export function EmbeddableScrollArea({
  embedded,
  viewportRef,
  children,
  constrainContentWidth = false,
  lazyMount = null,
}: EmbeddableScrollAreaProps) {
  const styles =
    embedded || constrainContentWidth ? CONSTRAIN_CONTENT_STYLES : undefined;
  const content = (
    <LazyMountContext.Provider value={lazyMount}>
      {children}
    </LazyMountContext.Provider>
  );
  if (embedded) {
    return (
      <EmbeddedColumn>
        <StreamScrollArea viewportRef={viewportRef} mah="100%" styles={styles}>
          {content}
        </StreamScrollArea>
      </EmbeddedColumn>
    );
  }
  return (
    <StreamScrollArea
      viewportRef={viewportRef}
      mah={FULLSIZE_MAH}
      styles={styles}
    >
      {content}
    </StreamScrollArea>
  );
}
