/**
 * App-wide Mantine theme for `Code`: an overridable code surface plus the
 * `wrapping`, `wrapping-plain` and `nowrap` variants.
 */

import { Code } from "@mantine/core";

export const ThemeCode = Code.extend({
  styles: (_theme, props) => {
    const root: Record<string, string> = {
      // Reads an overridable cascade variable so a host context can raise the
      // surface (e.g. the Protocol/Network `inset` message cards set
      // `--inspector-code-surface` to white in light mode); falls back to the
      // standard grey inset everywhere else.
      backgroundColor:
        "var(--inspector-code-surface, var(--inspector-surface-code))",
    };
    if (props.variant === "wrapping" || props.variant === "wrapping-plain") {
      // Wrap at word boundaries, and break inside a word only when it cannot fit
      // on a line by itself (a long URL, a base64 blob). `word-break: break-all`
      // split short words mid-way at every line end (#3261). `anywhere` rather
      // than `break-word`, because it also counts toward the min-content width,
      // so a long token cannot force a flex or table parent wider.
      root.overflowWrap = "anywhere";
      root.whiteSpace = "pre-wrap";
    }
    if (props.variant === "wrapping-plain") {
      // Wraps like `wrapping`, but with no inset surface behind it. Used for
      // label/value rows that read as *values* rather than as quoted blobs —
      // Connection Info's Client ID and Auth URL. A separate variant rather
      // than a tweak to `wrapping`, because that one is shared with panels
      // (elicitation URLs, load errors, CSV fallback) where the grey inset is
      // doing real work separating a raw value from the prose around it.
      root.backgroundColor = "transparent";
      root.padding = "0";
    }
    if (props.block) {
      root.margin = "0";
    }
    if (props.variant === "nowrap") {
      // Single line, fixed height: clip overflow with an ellipsis rather than
      // wrapping onto new lines (which would grow the container's height). The
      // full value stays available via the adjacent copy button.
      root.whiteSpace = "nowrap";
      root.overflow = "hidden";
      root.textOverflow = "ellipsis";
    }
    return { root };
  },
});
