/**
 * The TUI's scroll keys for an `ink-scroll-view` pane: ↑/↓ move one line,
 * PgUp/PgDn one viewport. Every tab's details pane and every full-screen modal
 * carried its own copy of this chain (#3145); they now forward the key here.
 */

import type { Key } from "ink";
import type { ScrollViewRef } from "ink-scroll-view";

/**
 * Scroll `view` for a scroll key and report whether `key` was one. A page is
 * the viewport's height, or one line before the view has measured itself.
 * A missing view (not yet mounted) still consumes the key, as the inline
 * chains did.
 */
export function scrollByKey(
  view: ScrollViewRef | null | undefined,
  key: Pick<Key, "upArrow" | "downArrow" | "pageUp" | "pageDown">,
): boolean {
  if (key.upArrow) {
    view?.scrollBy(-1);
  } else if (key.downArrow) {
    view?.scrollBy(1);
  } else if (key.pageUp) {
    view?.scrollBy(-(view.getViewportHeight() || 1));
  } else if (key.pageDown) {
    view?.scrollBy(view.getViewportHeight() || 1);
  } else {
    return false;
  }
  return true;
}
