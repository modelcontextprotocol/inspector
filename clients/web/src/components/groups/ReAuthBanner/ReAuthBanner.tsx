/**
 * The dismissible banner that asks the user to re-authenticate a server whose
 * authorization was lost, with a single action button. Copy comes from the
 * caller; the title and action label have defaults here.
 */

import { Alert, Button, Group, Stack, Text } from "@mantine/core";

const DEFAULT_REAUTH_BANNER_TITLE = "Re-authentication required";
const DEFAULT_REAUTH_BANNER_ACTION_LABEL = "Re-authenticate";

export interface ReAuthBannerProps {
  message: string;
  /** Heading; defaults to {@link DEFAULT_REAUTH_BANNER_TITLE}. */
  title?: string;
  /** Action button label; defaults to {@link DEFAULT_REAUTH_BANNER_ACTION_LABEL}. */
  actionLabel?: string;
  onReauthenticate: () => void;
  onDismiss: () => void;
}

// `title` is intentionally not baked in here: the component always passes a
// resolved `title`, whose parameter default is the single source of truth.
const ReAuthAlert = Alert.withProps({
  color: "red",
  variant: "reauth",
  withCloseButton: true,
  // Mantine's close button renders icon-only; without a label it has no
  // accessible name (axe `button-name`).
  closeButtonLabel: "Dismiss",
});

// Message above the action rather than beside it: this renders in the floating
// `ReAuthBannerBar`, at most 420px wide and narrower on a small viewport, where
// a side-by-side row squeezes the message into a few words per line while the
// button keeps its full width.
const BannerBody = Stack.withProps({
  gap: "xs",
});

const BannerActions = Group.withProps({
  justify: "flex-end",
  gap: "xs",
});

const MessageText = Text.withProps({
  component: "span",
  size: "sm",
});

const ReAuthButton = Button.withProps({
  size: "xs",
  variant: "filled",
});

export function ReAuthBanner({
  message,
  title = DEFAULT_REAUTH_BANNER_TITLE,
  actionLabel = DEFAULT_REAUTH_BANNER_ACTION_LABEL,
  onReauthenticate,
  onDismiss,
}: ReAuthBannerProps) {
  return (
    <ReAuthAlert title={title} onClose={onDismiss}>
      <BannerBody>
        <MessageText>{message}</MessageText>
        <BannerActions>
          <ReAuthButton onClick={onReauthenticate}>{actionLabel}</ReAuthButton>
        </BannerActions>
      </BannerBody>
    </ReAuthAlert>
  );
}
