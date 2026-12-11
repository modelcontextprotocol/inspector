/**
 * Width bounds for the Monitor sidebar (#1616, #3172, #3233), as pure
 * functions of the split row it sits in, so the sidebar can never be dragged
 * wide enough to crush the primary screen beside it.
 */

// MIN keeps the stream legible: at 480 a Protocol or Network entry's header
// (time, direction or method, badges, duration, status) still fits on one
// line, where the old 320 wrapped request headers a few characters per line
// (#3172). The default is the minimum, so a fresh install gets the most
// content room that still reads; a width stored under an older, lower minimum
// clamps up to it on read.
export const MONITOR_WIDTH_MIN = 480;
// The absolute upper bound, reached only on a window wide enough to leave the
// primary area its minimum beside it (see `monitorWidthMax`).
export const MONITOR_WIDTH_MAX = 720;
// Stated as a literal rather than aliasing MIN, which the unused-code guard
// reads as a duplicate export; the test pins the two together.
export const MONITOR_WIDTH_DEFAULT = 480;
export const MONITOR_WIDTH_STEP = 16;

// The narrowest the split row's primary side (the screen plus the resize
// handle) may get (#3233). Sized for the widest stacked screen, Tools: its
// fixed 360px list, the 16px gap beside it, the screen's 2 × 32px `xl`
// padding and a 320px stacked form column, plus the 6px handle = 766, rounded
// up to 768. A narrower column clips the forms' controls (the Events
// subscribe form, the Tools inputs) rather than wrapping them. At the app's
// 1280px floor this caps the sidebar at 512; it reaches 720 from a 1488px row.
export const MIN_PRIMARY_WIDTH = 768;

/**
 * The widest the sidebar may be inside a split row `rowWidth` px wide: what
 * the row has left after `MIN_PRIMARY_WIDTH`, held within
 * [`MONITOR_WIDTH_MIN`, `MONITOR_WIDTH_MAX`]. The minimum wins over the
 * primary area's floor, so a row too narrow for both keeps the legible
 * sidebar. A width of 0 means "not measured yet" (the first render, or an
 * environment with no layout) and keeps the static maximum rather than
 * snapping a stored width down to the minimum for one frame.
 */
export function monitorWidthMax(rowWidth: number): number {
  if (rowWidth <= 0) return MONITOR_WIDTH_MAX;
  return Math.min(
    MONITOR_WIDTH_MAX,
    Math.max(MONITOR_WIDTH_MIN, rowWidth - MIN_PRIMARY_WIDTH),
  );
}

/** Clamp `value` into [`MONITOR_WIDTH_MIN`, `max`]. */
export function clampMonitorWidth(
  value: number,
  max: number = MONITOR_WIDTH_MAX,
): number {
  return Math.min(max, Math.max(MONITOR_WIDTH_MIN, value));
}
