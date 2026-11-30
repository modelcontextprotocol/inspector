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

/** The rest of the prompt's sentence, which depends on whether a session ends. */
function disconnectsCopy(disconnects: boolean): string {
  return disconnects
    ? " and the session will disconnect. Reconnect to run a fresh authorization flow."
    : ". Connect to run a fresh authorization flow.";
}

export function ClearOAuthConfirmModal({
  opened,
  serverName,
  disconnects = true,
  onConfirm,
  onCancel,
}: ClearOAuthConfirmModalProps) {
  return (
    <ConfirmModal opened={opened} onClose={onCancel}>
      <Stack gap="md">
        <Text size="sm">
          Are you sure? The stored OAuth tokens and client registration for{" "}
          <BoldInline>{serverName}</BoldInline> will be removed
          {disconnectsCopy(disconnects)}
        </Text>
        <Actions>
          <CancelButton onClick={onCancel}>Cancel</CancelButton>
          <ConfirmButton onClick={onConfirm}>Clear OAuth</ConfirmButton>
        </Actions>
      </Stack>
    </ConfirmModal>
  );
}
