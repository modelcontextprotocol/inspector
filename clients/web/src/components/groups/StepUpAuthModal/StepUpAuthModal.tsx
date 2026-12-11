/**
 * Modal shown when an operation fails with an insufficient-scope challenge,
 * asking the user to re-authorize. It splits the scopes into those carried over
 * and those the failing operation newly requires, and uses organization / IdP
 * wording for enterprise-managed servers.
 */

import { Badge, Button, Group, List, Modal, Stack, Text } from "@mantine/core";
import type { AuthChallenge } from "@inspector/core/auth/challenge.js";
import {
  stepUpAdditionalScopes,
  stepUpConfirmMessage,
  stepUpFollowUpMessage,
  stepUpModalTitle,
} from "@inspector/core/auth/oauthUx.js";

export interface StepUpAuthModalProps {
  opened: boolean;
  challenge: AuthChallenge | null;
  /** Effective consent scope set (SEP-2350 union). */
  authorizationScopes?: string[];
  /** Enterprise-managed (EMA) server — organization/IdP copy instead of resource AS. */
  enterpriseManaged?: boolean;
  onAuthorize: () => void | Promise<void>;
  onCancel: () => void;
}

const Actions = Group.withProps({ justify: "flex-end", gap: "sm", mt: "md" });

const ScopeToken = Text.withProps({
  component: "span",
  ff: "monospace",
  size: "sm",
});

const AppModalMd = Modal.withProps({ size: "md", centered: true });
const SectionLabel = Text.withProps({ size: "sm", fw: 600 });
const DimText = Text.withProps({ size: "xs", c: "dimmed" });
const ScopeList = List.withProps({
  size: "sm",
  spacing: "xs",
  listStyleType: "none",
});
const ScopeListPlain = List.withProps({ size: "sm", spacing: "xs" });
const ScopeRow = Group.withProps({ gap: "xs", wrap: "nowrap" });
const ScopeBadge = Badge.withProps({ size: "xs", variant: "light" });

export function StepUpAuthModal({
  opened,
  challenge,
  authorizationScopes,
  enterpriseManaged,
  onAuthorize,
  onCancel,
}: StepUpAuthModalProps) {
  const additionalScopes = challenge ? stepUpAdditionalScopes(challenge) : [];
  const ema = enterpriseManaged === true;
  // void: a click handler cannot await; the authorize handler reports its own failures.
  const handleAuthorize = () => void onAuthorize();

  // SEP-2350: `authorizationScopes` is the union the client will re-authorize
  // with (previously requested ∪ challenged). Split it so the user sees exactly
  // what carries over versus what the failing operation newly requires.
  const additionalSet = new Set(additionalScopes);
  const unionScopes = authorizationScopes ?? additionalScopes;
  const carriedOverScopes = unionScopes.filter(
    (scope) => !additionalSet.has(scope),
  );
  const showUnion = !ema && carriedOverScopes.length > 0;

  return (
    <AppModalMd
      opened={opened}
      onClose={onCancel}
      title={stepUpModalTitle({ enterpriseManaged: ema })}
    >
      <Stack gap="md">
        <Text size="sm">
          {challenge
            ? stepUpConfirmMessage(challenge, { enterpriseManaged: ema })
            : stepUpConfirmMessage(
                { reason: "insufficient_scope" },
                { enterpriseManaged: ema },
              )}{" "}
          {stepUpFollowUpMessage({ enterpriseManaged: ema })}
        </Text>
        {showUnion ? (
          <Stack gap="xs">
            <SectionLabel>Scopes to authorize</SectionLabel>
            <DimText>
              Re-authorizing with the union of your previously granted scopes
              and the ones this operation requires, so the new token keeps every
              grant (SEP-2350).
            </DimText>
            <ScopeList>
              {unionScopes.map((scope) => (
                <List.Item key={scope}>
                  <ScopeRow>
                    <ScopeToken>{scope}</ScopeToken>
                    <ScopeBadge
                      color={additionalSet.has(scope) ? "blue" : "gray"}
                    >
                      {additionalSet.has(scope) ? "new" : "already granted"}
                    </ScopeBadge>
                  </ScopeRow>
                </List.Item>
              ))}
            </ScopeList>
          </Stack>
        ) : additionalScopes.length > 0 ? (
          <Stack gap="xs">
            <SectionLabel>
              {ema
                ? "Additional permissions needed"
                : "Additional scopes needed"}
            </SectionLabel>
            <ScopeListPlain>
              {additionalScopes.map((scope) => (
                <List.Item key={scope}>
                  <ScopeToken>{scope}</ScopeToken>
                </List.Item>
              ))}
            </ScopeListPlain>
          </Stack>
        ) : null}
        <Actions>
          <Button variant="default" onClick={onCancel}>
            Cancel
          </Button>
          <Button onClick={handleAuthorize}>Authorize</Button>
        </Actions>
      </Stack>
    </AppModalMd>
  );
}
