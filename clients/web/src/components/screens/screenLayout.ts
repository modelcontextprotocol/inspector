// The full-height, padded flex row every side-by-side screen is laid out in.
// Eleven screens declared the same `Flex.withProps` constant (#3203); they now
// import it from here. A non-component module, like screenUiState.ts, so the
// screen files keep a single component export under the react-refresh rule.
// The Servers screen keeps its own: it is a column, not a row.
import { Flex } from "@mantine/core";

const SCREEN_LAYOUT_PROPS = {
  variant: "screen",
  h: "calc(100dvh - var(--app-shell-header-height, 0px) - var(--app-shell-footer-height, 0px))",
  gap: "md",
  p: "xl",
} as const;

/**
 * The screen row, its panels stretched to its full height. No `align`
 * override: children stretch to the row's full height, giving each column pane
 * a definite height. That definite height is what lets a column's inner
 * ScrollArea know how much it can shrink into (a bare `mah` doesn't — see the
 * Prompts/Resources preview panes).
 */
export const ScreenLayout = Flex.withProps(SCREEN_LAYOUT_PROPS);

/**
 * The screen row with its panels top-aligned rather than stretched, for the
 * screens whose sidebar sizes to its own content (Apps, Skills).
 */
export const TopAlignedScreenLayout = Flex.withProps({
  ...SCREEN_LAYOUT_PROPS,
  align: "flex-start",
});
