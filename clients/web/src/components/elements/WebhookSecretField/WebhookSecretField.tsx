/**
 * Masked, copy-only display of an Events webhook signing secret (SEP-3415,
 * #3031). See the comment on `WebhookSecretField` below for why the value is
 * never rendered or typed.
 */

import { Button, Code, Group } from "@mantine/core";
import { MASKED_WEBHOOK_SECRET } from "@inspector/core/extension/events/webhookSecret.js";
import { CopyButton } from "../CopyButton/CopyButton";

export interface WebhookSecretFieldProps {
  /** The real secret: copied to the clipboard, never rendered. */
  secret: string;
  /** Offer a fresh secret in place of this one (the subscribe form only). */
  onRegenerate?: () => void;
}

// `miw: 0` on the row and the masked value lets the field shrink inside a
// narrow parent row (a subscription card's Secret row, #3136): the masked
// value truncates with an ellipsis instead, so the copy control stays inside
// the card rather than past its edge, where focusing it scrolled the panel.
const SecretRow = Group.withProps({
  gap: 4,
  wrap: "nowrap",
  align: "center",
  miw: 0,
});

const MaskedSecret = Code.withProps({
  variant: "nowrap",
  miw: 0,
});

const RegenerateButton = Button.withProps({
  size: "compact-xs",
  variant: "default",
});

/**
 * A webhook signing secret (SEP-3415, #3031), shown masked with a copy
 * control. The value is never put in the DOM — only the clipboard receives it
 * — because the receiver needs it and nobody needs to read it, and a screen
 * share or a screenshot should not leak the credential that verifies
 * deliveries. There is no field to type one: the spec asks clients not to
 * encourage hand-picked secrets, so the only alternative offered is a freshly
 * generated one.
 */
export function WebhookSecretField({
  secret,
  onRegenerate,
}: WebhookSecretFieldProps) {
  return (
    <SecretRow>
      <MaskedSecret>{MASKED_WEBHOOK_SECRET}</MaskedSecret>
      <CopyButton value={secret} label="webhook secret" />
      {onRegenerate && (
        <RegenerateButton onClick={onRegenerate}>Regenerate</RegenerateButton>
      )}
    </SecretRow>
  );
}
