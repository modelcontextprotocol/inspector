/**
 * The host's confirmation for an MCP App's `ui/download-file` request. See the
 * comment on the component below for why it replaced the native prompt.
 */

import { Button, Group, List, Modal, Stack, Text } from "@mantine/core";
import type { AppDownloadConfirmEntry } from "../../../lib/appDownloadConfirmController";

export interface AppDownloadConfirmModalProps {
  /**
   * The confirmation to ask about, or `undefined` when none is pending. The
   * oldest pending one is passed; the next is shown once it is answered.
   */
  entry: AppDownloadConfirmEntry | undefined;
  /** The user answered: `true` approves the request, `false` declines it. */
  onSettle: (id: string, approved: boolean) => void;
}

/**
 * Above the app-rendered elicitation modal (Mantine's default modal layer,
 * 200), since an app shown in one may be the app asking to download.
 */
const CONFIRM_Z_INDEX = 300;

const ConfirmModal = Modal.withProps({
  size: "md",
  centered: true,
  title: "Download from MCP App",
  zIndex: CONFIRM_Z_INDEX,
});
const Actions = Group.withProps({ justify: "flex-end", gap: "sm", mt: "md" });
const BoldInline = Text.withProps({ component: "span", fw: 600 });
const ItemList = List.withProps({ size: "sm", spacing: 4 });
const ItemLabel = Text.withProps({ component: "span", ff: "monospace" });
const HintText = Text.withProps({ size: "xs", c: "dimmed" });
const CancelButton = Button.withProps({ variant: "default" });

/**
 * Asks the user to approve an MCP App's download request.
 *
 * A Mantine modal rather than the browser's `window.confirm`, which blocks the
 * host's event loop for as long as it is open — and with it the sandbox
 * proxy's report that the requesting view has left. Being asynchronous is what
 * lets a pending confirmation be dismissed (and declined) the moment its view
 * is gone, which the controller does by dropping the entry.
 *
 * Download starts disabled when the controller holds the prompt, because it
 * replaced one that was withdrawn; Cancel never is.
 *
 * Closing the dialog any other way — Escape, the close button, a click outside
 * — declines.
 */
export function AppDownloadConfirmModal({
  entry,
  onSettle,
}: AppDownloadConfirmModalProps) {
  // Mounted only while a confirmation is pending: a withdrawn entry (its view
  // left) unmounts the dialog outright rather than animating out of it.
  if (!entry) return null;
  const decline = () => onSettle(entry.id, false);
  const approve = () => onSettle(entry.id, true);
  return (
    // Keyed per entry so a queued confirmation replacing the answered one
    // mounts fresh, and the focus trap lands on Cancel again rather than
    // leaving focus on whatever the previous prompt had focused.
    <ConfirmModal key={entry.id} opened onClose={decline}>
      <Stack gap="sm">
        <Text size="sm">
          <BoldInline>{entry.appTitle}</BoldInline> wants to download or open{" "}
          {entry.count} item(s):
        </Text>
        <ItemList>
          {entry.items.map((label, index) => (
            <List.Item key={index}>
              <ItemLabel>{label}</ItemLabel>
            </List.Item>
          ))}
        </ItemList>
        <HintText>
          Items marked ↗ open in a new tab; the rest are saved as files.
        </HintText>
        <Actions>
          <CancelButton onClick={decline} data-autofocus>
            Cancel
          </CancelButton>
          <Button onClick={approve} disabled={entry.approvalHeld}>
            Download
          </Button>
        </Actions>
      </Stack>
    </ConfirmModal>
  );
}
