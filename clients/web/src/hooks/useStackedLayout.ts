/**
 * Measures a screen's own width to decide whether its columns stack, rather
 * than using a viewport media query the resizable sidebar would skew.
 */

import { useElementSize } from "@mantine/hooks";

/**
 * Whether a screen measured at `width` CSS pixels is narrower than `below`,
 * the width its side-by-side columns need (#3172). A width of 0 means "not
 * measured yet" (the first render, or an environment with no layout) and keeps
 * the side-by-side default rather than flashing the stacked one.
 */
export function isStackedWidth(width: number, below: number): boolean {
  return width > 0 && width < below;
}

/**
 * Measure a screen's root and report whether its content columns should stack
 * into one (#3172). Keyed on the screen's own width rather than the viewport's
 * — the resizable Monitor sidebar takes its share of the window too, so a
 * viewport media query would stack at the wrong point whenever it is widened
 * or collapsed. Attach `ref` to the screen's root.
 */
export function useStackedLayout<T extends HTMLElement = HTMLDivElement>(
  below: number,
) {
  const { ref, width } = useElementSize<T>();
  return { ref, stacked: isStackedWidth(width, below) };
}
