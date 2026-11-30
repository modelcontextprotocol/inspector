import { Button, Group, Modal, Stack, Text } from "@mantine/core";

/**
 * Confirmation for the header's one-click "Clear OAuth" (#3065).
 *
 * The header icon puts a destructive action — it deletes the stored tokens and
 * client registration, may revoke the grant at the authorization server, and
 * ends the session — one click from anywhere in a session, beside Disconnect.
 * That proximity is the reason to confirm here when the Settings and Connection
 * Info controls do not: those are reached deliberately, this one can be hit by
 * a slip of the pointer.
 */
export interface ClearOAuthConfirmModalProps {
  opened: boolean;
  /** The connected server's name, so the prompt says what it will clear. */
  serverName: string;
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

export function ClearOAuthConfirmModal({
  opened,
  serverName,
  onConfirm,
  onCancel,
}: ClearOAuthConfirmModalProps) {
  return (
    <ConfirmModal opened={opened} onClose={onCancel}>
      <Stack gap="md">
        <Text size="sm">
          Are you sure? The stored OAuth tokens and client registration for{" "}
          <BoldInline>{serverName}</BoldInline> will be removed and the session
          will disconnect. Reconnect to run a fresh authorization flow.
        </Text>
        <Actions>
          <CancelButton onClick={onCancel}>Cancel</CancelButton>
          <ConfirmButton onClick={onConfirm}>Clear OAuth</ConfirmButton>
        </Actions>
      </Stack>
    </ConfirmModal>
  );
}
