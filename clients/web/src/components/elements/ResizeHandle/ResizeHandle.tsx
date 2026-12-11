/**
 * Draggable, keyboard-operable divider that resizes the panel to its right. See
 * the comment on `ResizeHandle` below for why it uses pointer capture.
 */

import {
  useEffect,
  useRef,
  type KeyboardEvent,
  type PointerEvent,
} from "react";
import { Flex } from "@mantine/core";

// Childless interactive separator: a single positioned layer, so a Flex
// primitive (Box can't use `.withProps()`). The dynamic aria-value*/aria-label
// and pointer/key handlers are passed at the call site. Its look is the
// `resizeHandle` Flex theme variant.
const ResizeSeparator = Flex.withProps({
  role: "separator",
  "aria-orientation": "vertical",
  tabIndex: 0,
  variant: "resizeHandle",
});

export interface ResizeHandleProps {
  /** Current width (px) of the panel this handle resizes. */
  value: number;
  /** Lower / upper clamp bounds (px). */
  min: number;
  max: number;
  /** Keyboard arrow step in px (default 16). */
  step?: number;
  /**
   * Fired continuously while dragging and on each keyboard step, with the
   * clamped next width. The parent renders from this for live feedback.
   */
  onChange: (next: number) => void;
  /**
   * Fired once when the gesture ends (pointer up / key up) with the final
   * clamped width, so the parent can persist it in a single write.
   */
  onCommit: (next: number) => void;
  "aria-label"?: string;
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

/**
 * A thin draggable vertical divider that resizes a panel sitting to its RIGHT
 * (so dragging left widens the panel). Pointer-capture keeps the gesture alive
 * even when the pointer crosses an iframe (the Apps screen renders one), which
 * would otherwise swallow the move stream and make the drag stick. Exposes the
 * ARIA `separator` role with live value so it's operable by keyboard too.
 */
export function ResizeHandle({
  value,
  min,
  max,
  step = 16,
  onChange,
  onCommit,
  "aria-label": ariaLabel = "Resize panel",
}: ResizeHandleProps) {
  // Gesture origin, captured on pointer down. `null` while idle.
  const drag = useRef<{ startX: number; startWidth: number } | null>(null);

  // If the handle unmounts mid-drag — the window narrows past the split
  // breakpoint or the server disconnects, either of which removes the handle
  // from the tree before a pointerup/cancel fires — the drag body class would
  // otherwise linger and leave `user-select: none` + `col-resize` applied
  // page-wide. Clear it on unmount so the class is self-healing.
  useEffect(() => () => document.body.classList.remove("resizing-col"), []);

  function handlePointerDown(e: PointerEvent<HTMLDivElement>) {
    drag.current = { startX: e.clientX, startWidth: value };
    // Optional chaining: happy-dom (unit tests) doesn't implement pointer
    // capture, and it's a progressive enhancement, not required for correctness.
    e.currentTarget.setPointerCapture?.(e.pointerId);
    document.body.classList.add("resizing-col");
  }

  function handlePointerMove(e: PointerEvent<HTMLDivElement>) {
    if (!drag.current) return;
    const next = clamp(
      drag.current.startWidth + (drag.current.startX - e.clientX),
      min,
      max,
    );
    onChange(next);
  }

  function endDrag(e: PointerEvent<HTMLDivElement>) {
    if (!drag.current) return;
    const next = clamp(
      drag.current.startWidth + (drag.current.startX - e.clientX),
      min,
      max,
    );
    drag.current = null;
    e.currentTarget.releasePointerCapture?.(e.pointerId);
    document.body.classList.remove("resizing-col");
    onCommit(next);
  }

  function handleKeyDown(e: KeyboardEvent<HTMLDivElement>) {
    // Left widens (panel is on the right), Right narrows — mirrors the drag.
    const delta =
      e.key === "ArrowLeft" ? step : e.key === "ArrowRight" ? -step : 0;
    if (delta === 0) return;
    e.preventDefault();
    const next = clamp(value + delta, min, max);
    onChange(next);
    onCommit(next);
  }

  return (
    <ResizeSeparator
      aria-valuenow={value}
      aria-valuemin={min}
      aria-valuemax={max}
      aria-label={ariaLabel}
      onPointerDown={handlePointerDown}
      onPointerMove={handlePointerMove}
      onPointerUp={endDrag}
      onPointerCancel={endDrag}
      onKeyDown={handleKeyDown}
    />
  );
}
