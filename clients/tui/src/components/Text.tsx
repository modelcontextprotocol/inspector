/**
 * The TUI's `<Text>`: Ink's, with every string child escaped by
 * `escapeTerminalText` first (security).
 *
 * Nearly everything the TUI draws is text a server sent — tool names and
 * descriptions, results, resource contents, prompt messages, elicitation
 * requests — and Ink passes OSC 8 hyperlinks through verbatim, which is enough
 * to smuggle a clipboard write or a title change out to the terminal (see
 * `utils/terminalText.ts`). Escaping at the one component every string goes
 * through covers each of those sites, and the ones added later, without each
 * having to remember. ESLint forbids importing `Text` from `ink` anywhere else
 * in `src/`, so a new component cannot bypass it by accident.
 *
 * Only string children are escaped. An element child is left as is: a nested
 * `<Text>` is this component too, and escapes its own strings. A fragment is
 * descended into, since its strings are rendered by this `<Text>`.
 */
import React from "react";
// eslint-disable-next-line no-restricted-imports -- this is the wrapper the rule points everyone else at
import { Text as InkText, type TextProps } from "ink";
import { escapeTerminalText } from "../utils/terminalText.js";

function escapeChildren(children: React.ReactNode): React.ReactNode {
  return React.Children.map(children, (child) => {
    if (typeof child === "string") return escapeTerminalText(child);
    if (React.isValidElement<{ children?: React.ReactNode }>(child)) {
      if (child.type === React.Fragment) {
        return React.cloneElement(
          child,
          undefined,
          escapeChildren(child.props.children),
        );
      }
    }
    return child;
  });
}

export function Text({ children, ...props }: TextProps) {
  return <InkText {...props}>{escapeChildren(children)}</InkText>;
}

export type { TextProps };
