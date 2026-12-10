/**
 * App-wide Mantine theme for `Paper`: the `code`, `contained`, `panel` and
 * `reauth` surface variants, with the `code` App.css class auto-assigned, plus
 * `pulse`, which only assigns the keyframe-driven `inspector-pulse` class.
 */

import { Paper } from "@mantine/core";

export const ThemePaper = Paper.extend({
  classNames: (_theme, props) => {
    if (props.variant === "code") return { root: "paper-code" };
    // A keyframe animation lives in App.css, so the variant's only job is to
    // put its class on the root (a connecting server's status dot).
    if (props.variant === "pulse") return { root: "inspector-pulse" };
    return {};
  },
  styles: (_theme, props) => {
    if (props.variant === "code") {
      return {
        root: {
          padding: "var(--mantine-spacing-md)",
          backgroundColor: "var(--inspector-surface-code)",
          fontFamily: "var(--mantine-font-family-monospace)",
          fontSize: "var(--mantine-font-size-sm)",
          overflow: "auto",
        },
      };
    }
    if (props.variant === "contained") {
      return {
        root: {
          overflow: "hidden",
          minWidth: 0,
        },
      };
    }
    if (props.variant === "reauth") {
      return {
        root: {
          // Centers the fixed-position re-auth banner against the viewport.
          // Neither property is available as a Mantine style prop, so the
          // theme layer is where they belong (#2218).
          transform: "translate(-50%, -50%)",
          zIndex: 200,
        },
      };
    }
    if (props.variant === "panel") {
      return {
        root: {
          display: "flex",
          flexDirection: "column" as const,
          overflow: "hidden",
          minHeight: 0,
        },
      };
    }
    return { root: {} };
  },
});
