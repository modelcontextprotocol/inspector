/**
 * Confirmation dialog for the one-click "Clear OAuth" actions. See the comment
 * on the component below for why only these entry points confirm.
 */

import { Button, Group, Modal, Stack, Text } from "@mantine/core";

/**
 * Confirmation for the one-click "Clear OAuth" — the header icon (#3065) and
 * the server card's button (#3099).
 *
 * The header icon puts a destructive action — it deletes the stored tokens and
 * client registration, may revoke the grant at the authorization server, and
 * ends the session — one click from anywhere in a session, beside Disconnect.
 * That proximity is the reason to confirm here when the Settings and Connection
 * Info controls do not: those are reached deliberately, this one can be hit by
 * a slip of the pointer. The card's button sits in the same row as Remove, so
 * it confirms for the same reason.
 */
export interface ClearOAuthConfirmModalProps {
  opened: boolean;
  /** The server's name, so the prompt says what it will clear. */
  serverName: string;
  /**
   * Whether confirming also ends a live session — the server is connected, or
   * shares its OAuth URL with the one that is (#2217). Off, the prompt says
   * only that the stored state goes (#3099). Defaults to on, the header's case.
   */
  disconnects?: boolean;
  /**
   * Whether the clear also revokes the grant at the authorization server — the
   * server's `oauth.revokeOnClear`, on unless turned off (#2144). The prompt
   * says which, because "removed" alone reads as a local delete that leaves
   * the grant live (#3099). Defaults to on.
   */
  revokes?: boolean;
  onConfirm: () => void;
  onCancel: () => void;
}

const ConfirmModal = Modal.withProps({
  size: "md",
  centered: true,
  title: "Clear OAuth",
});
const Actions = Group.withProps({ justify: "flex-end", gap: "sm", mt: "md" });
const BoldInline = Text.withProps({ component: "span", fw: 600 });
const CancelButton = Button.withProps({ variant: "default" });
const ConfirmButton = Button.withProps({ color: "red" });

/**
 * The rest of the prompt after the server's name: what happens to the grant,
 * whether a session ends, and how to authorize again.
 */
function promptCopy(disconnects: boolean, revokes: boolean): string {
  const grant = revokes
    ? ", and the grant revoked at the authorization server if it supports revocation"
    : "";
  const session = disconnects ? ". The session will disconnect" : "";
  const unrevoked = revokes
    ? ""
    : ". Revoke on clear is off for this server, so tokens already issued stay valid until they expire";
  const next = disconnects
    ? "Reconnect to run a fresh authorization flow."
    : "Connect to run a fresh authorization flow.";
  return `${grant}${session}${unrevoked}. ${next}`;
}

export function ClearOAuthConfirmModal({
  opened,
  serverName,
  disconnects = true,
  revokes = true,
  onConfirm,
  onCancel,
}: ClearOAuthConfirmModalProps) {
  return (
    <ConfirmModal opened={opened} onClose={onCancel}>
      <Stack gap="md">
        <Text size="sm">
          Are you sure? The stored OAuth tokens and client registration for{" "}
          <BoldInline>{serverName}</BoldInline> will be removed
          {promptCopy(disconnects, revokes)}
        </Text>
        <Actions>
          <CancelButton onClick={onCancel}>Cancel</CancelButton>
          <ConfirmButton onClick={onConfirm}>Clear OAuth</ConfirmButton>
        </Actions>
      </Stack>
    </ConfirmModal>
  );
}
