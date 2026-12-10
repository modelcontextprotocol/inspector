/**
 * App-wide Mantine theme for `Flex`: the screen-level layout variants (`screen`,
 * `scrollColumn` and the lead/side/follow grid variants) that the screens'
 * side-by-side and stacked layouts are built from — plus `markdown` and
 * `resizeHandle`, whose flat properties live here while App.css keeps the rules
 * a theme cannot express (nested child selectors, `:hover`), reached through an
 * auto-assigned class.
 */

import { Flex } from "@mantine/core";

export const ThemeFlex = Flex.extend({
  classNames: (_theme, props) => {
    // `.markdown-content` styles react-markdown's own output (third-party
    // HTML) through nested child selectors in App.css.
    if (props.variant === "markdown") return { root: "markdown-content" };
    // `.resize-handle` keeps the divider's background in App.css, because its
    // `:hover` / `:focus-visible` rule changes that same property and an
    // inline (theme) value would outrank the pseudo-selector.
    if (props.variant === "resizeHandle") return { root: "resize-handle" };
    return {};
  },
  styles: (_theme, props) => {
    // Rendered markdown never widens its container, and an unbroken token (a
    // long URL, a digest) wraps instead of overflowing it.
    if (props.variant === "markdown") {
      return { root: { maxWidth: "100%", overflowWrap: "anywhere" } };
    }
    // The draggable panel divider (`ResizeHandle`): a fixed 6px column that
    // never stretches or shrinks, owns its pointer gestures (`touch-action`),
    // and eases the hover color the App.css rule applies.
    if (props.variant === "resizeHandle") {
      return {
        root: {
          flex: "0 0 auto",
          width: 6,
          cursor: "col-resize",
          touchAction: "none",
          transition: "background-color 120ms ease",
        },
      };
    }
    if (props.variant === "screen") {
      return {
        root: {
          overflow: "hidden",
        },
      };
    }
    // A column that scrolls as a whole: the Tools and Events screens' stacked
    // layout on a narrow screen (#3172). A Mantine ScrollArea cannot be used
    // there, because the cards must keep the same ancestors in both layouts so
    // they are not remounted, and a ScrollArea's table-display content box
    // breaks the side-by-side layout's height sharing.
    if (props.variant === "scrollColumn") {
      return {
        root: {
          overflowY: "auto",
          minHeight: 0,
        },
      };
    }
    // A two-column grid whose left column holds a lead item with a follow
    // item under it, and whose right column holds a side item spanning the
    // full height: the Tools screen's side-by-side layout (#3172), where the
    // DOM order (form, result, history) has to match the stacked layout's
    // visual order for keyboard and screen-reader users, so the history cannot
    // simply be nested under the form. The lead and follow rows size to their
    // content, sharing the height when both overflow; the spanning side item's
    // height goes to the last, flexible row rather than inflating them.
    if (props.variant === "leadSideGrid") {
      return {
        root: {
          display: "grid",
          gridTemplateColumns: "minmax(0, 1fr) minmax(0, 1fr)",
          gridTemplateRows:
            "minmax(0, max-content) minmax(0, max-content) minmax(0, 1fr)",
          gridTemplateAreas: '"lead side" "follow side" ". side"',
          minHeight: 0,
        },
      };
    }
    // The items of a `leadSideGrid`. Outside one (the stacked layout's flex
    // column) the area is ignored, so an item keeps its variant in both
    // layouts and is never remounted.
    if (props.variant === "gridLead") return { root: { gridArea: "lead" } };
    if (props.variant === "gridSide") return { root: { gridArea: "side" } };
    if (props.variant === "gridFollow") return { root: { gridArea: "follow" } };
    return { root: {} };
  },
});
