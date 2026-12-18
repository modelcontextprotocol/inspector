/**
 * Suspends the keyboard ownership of every modal and drawer beneath it while a
 * host dialog is open above them. See the comment on `HostDialogCover` below.
 */

import {
  Drawer,
  MantineThemeProvider,
  Modal,
  createTheme,
} from "@mantine/core";
import type { ReactNode } from "react";
import { HostDialogCoveredContext } from "./useHostDialogCovered";

/**
 * What a covered modal or drawer gives up: the focus trap, closing on Escape,
 * and its place in the accessibility tree. `inert` lands on the dialog's root,
 * which wraps its overlay and content; it blocks interaction only, so an MCP
 * App frame inside keeps running and keeps its bridge.
 */
const COVERED_DEFAULTS = {
  trapFocus: false,
  closeOnEscape: false,
  inert: true,
} as const;

/**
 * The theme override applied while covered. Explicit props still win, so a
 * modal that sets `trapFocus` / `closeOnEscape` itself reads
 * `useHostDialogCovered()` instead (the app-rendered elicitation host does).
 */
const COVERED_THEME = createTheme({
  components: {
    Modal: Modal.extend({ defaultProps: COVERED_DEFAULTS }),
    ModalRoot: Modal.Root.extend({ defaultProps: COVERED_DEFAULTS }),
    Drawer: Drawer.extend({ defaultProps: COVERED_DEFAULTS }),
    DrawerRoot: Drawer.Root.extend({ defaultProps: COVERED_DEFAULTS }),
  },
});

/** No override: the inherited theme, unchanged. */
const UNCOVERED_THEME = createTheme({});

export interface HostDialogCoverProps {
  /** A host dialog is open above everything this wraps. */
  covered: boolean;
  children: ReactNode;
}

/**
 * Wraps the whole UI except the host dialog that may open on top of it — an
 * MCP App's download confirmation, which can appear at any moment, over
 * whatever modal the user has open.
 *
 * Mantine closes a modal on Escape from a window-level listener, not from the
 * focused dialog, so without this one keypress would both answer the dialog
 * on top and close the modal under it (applying, or losing, whatever the user
 * was doing there). While `covered`, every Mantine modal and drawer below
 * stops trapping focus, ignores Escape and is inert; it stays mounted, so its
 * state is kept, and it takes the keyboard back once `covered` clears.
 *
 * One signal for every dialog, applied through the theme's default props, so
 * a modal added later is covered without opting in. A modal that sets those
 * props explicitly must read {@link HostDialogCoveredContext} itself.
 *
 * The wrapper is always rendered, whether covered or not: toggling it in and
 * out would remount the whole tree.
 */
export function HostDialogCover({ covered, children }: HostDialogCoverProps) {
  return (
    <HostDialogCoveredContext.Provider value={covered}>
      <MantineThemeProvider theme={covered ? COVERED_THEME : UNCOVERED_THEME}>
        {children}
      </MantineThemeProvider>
    </HostDialogCoveredContext.Provider>
  );
}
