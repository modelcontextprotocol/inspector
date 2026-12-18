/**
 * Whether a host dialog that must own the keyboard is open above everything
 * else (today: an MCP App download confirmation). Read by a modal that sets
 * its own focus and Escape props and so cannot take them from the theme
 * override `HostDialogCover` applies. See the comment on `HostDialogCover`.
 */

import { createContext, useContext } from "react";

export const HostDialogCoveredContext = createContext(false);

/** `true` while a host dialog covers every other modal. */
export function useHostDialogCovered(): boolean {
  return useContext(HostDialogCoveredContext);
}
