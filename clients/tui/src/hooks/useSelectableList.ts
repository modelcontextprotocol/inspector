/**
 * Selection and scroll-window state for the TUI's virtualized lists, used by
 * the list tabs and modals. See `useSelectableList` below; the window is
 * re-clamped on each render so a terminal resize cannot hide the selection.
 */

import { useState, useCallback } from "react";
import { useValueChange } from "@inspector/core/react/useValueChange.js";

function clampFirstVisible(
  first: number,
  selected: number,
  visibleCount: number,
): number {
  if (selected < first) return selected;
  if (selected >= first + visibleCount) return selected - visibleCount + 1;
  return first;
}

export interface UseSelectableListOptions {
  /** When this reference changes, reset selection to 0 (e.g. tools list when switching servers) */
  resetWhen?: unknown;
}

/**
 * Manages selection and scroll position for a virtualized list.
 * Returns selection state and a setSelection that updates both
 * selectedIndex and firstVisible so the selected item stays in view.
 */
export function useSelectableList(
  itemCount: number,
  visibleCount: number,
  options?: UseSelectableListOptions,
) {
  const [selectedIndex, setSelectedIndex] = useState(0);
  const [firstVisible, setFirstVisible] = useState(0);

  const setSelection = useCallback(
    (newIndex: number) => {
      setSelectedIndex(newIndex);
      setFirstVisible((prev) =>
        clampFirstVisible(prev, newIndex, visibleCount),
      );
    },
    [visibleCount],
  );

  // Reset when the list reference changes (e.g. different server). Adjusted
  // during render rather than in an effect, so the frame that shows the new
  // list never paints the previous list's selection first (#3148). Callers
  // pass a memoized list, which the `Object.is` comparison relies on.
  let reset = false;
  useValueChange(options?.resetWhen, (next) => {
    if (next !== undefined) {
      reset = true;
      setSelectedIndex(0);
      setFirstVisible(0);
    }
  });

  // Clamp when the list shrinks — during render, for the same reason: the
  // guard makes it converge in one extra pass, before anything is painted.
  // Skipped on a reset pass, whose `selectedIndex` is the one being replaced.
  if (!reset && itemCount > 0 && selectedIndex >= itemCount) {
    const newIndex = itemCount - 1;
    setSelectedIndex(newIndex);
    setFirstVisible((prev) => clampFirstVisible(prev, newIndex, visibleCount));
  }

  // The stored window is re-clamped on every render, not only on a selection
  // move: a terminal resize shrinks `visibleCount` without moving the
  // selection, and the stale window would then slice the selected row off the
  // bottom of the list (#2826). Pure, so it is safe to compute during render.
  return {
    selectedIndex,
    firstVisible: clampFirstVisible(firstVisible, selectedIndex, visibleCount),
    setSelection,
  };
}
