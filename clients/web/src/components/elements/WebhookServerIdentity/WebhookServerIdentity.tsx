/**
 * What the connected server's Server Card says about Events webhook server
 * identity (SEP-3415 "Webhook security", #3370), shown in the webhook
 * subscribe form. See the comment on `WebhookServerIdentity` below.
 */

import { Alert, Code, Group, List, Stack, Text } from "@mantine/core";
import type { CardWebhookIdentity } from "@inspector/core/extension/events/serverIdentity.js";
import { UNTRUSTED_REASON_LABELS } from "@inspector/core/extension/server-card/extensionsInfo.js";

export interface WebhookServerIdentityProps {
  identity: CardWebhookIdentity;
}

const IdentityStack = Stack.withProps({
  gap: 4,
});

const IdentityLabel = Text.withProps({
  size: "sm",
  fw: 500,
});

const IdentityNote = Text.withProps({
  size: "xs",
  c: "var(--inspector-text-secondary)",
});

const KeyRow = Group.withProps({
  gap: 4,
  wrap: "wrap",
});

const ProblemList = List.withProps({
  size: "xs",
  c: "var(--inspector-text-secondary)",
});

const UntrustedNote = Alert.withProps({
  color: "yellow",
  variant: "light",
});

function plural(count: number, noun: string): string {
  return `${count} ${noun}${count === 1 ? "" : "s"}`;
}

/** The status line for a card whose keys are not used, or are absent. */
function statusText(identity: CardWebhookIdentity): string {
  switch (identity.kind) {
    case "pending":
      return "The Server Card is looked up when you subscribe; trusted signing keys found there are checked against v1a, signatures.";
    case "none":
      return "The Server Card publishes no webhook signing keys, so v1a, signatures are not checked. The v1, HMAC is always verified.";
    case "unmatched":
      return "The Server Card publishes webhook signing keys, but none of its remotes matches this connection, so they are not used.";
    case "untrusted":
      return `The Server Card publishes webhook signing keys, but they are not used: ${UNTRUSTED_REASON_LABELS[identity.reason]}. Keys are trusted only from an HTTPS card on the connection's own origin.`;
    case "trusted": {
      const count = identity.info.signingKeys.length;
      return count === 0
        ? "The trusted Server Card lists no usable signing keys, so v1a, signatures are not checked."
        : `${plural(count, "signing key")} from the trusted Server Card. Deliveries to the Inspector's receiver report whether a v1a, signature verified; the v1, HMAC stays the authority.`;
    }
  }
}

/**
 * The webhook server-identity material on the connected server's Server Card
 * (#3370): the trusted card's ed25519 signing keys (by `kid`) and egress IP
 * ranges, or why an entry the card carries is not used. Egress ranges are
 * shown, never enforced, and whether the entry exists says nothing about
 * Events support — the negotiated capability decides that.
 */
export function WebhookServerIdentity({
  identity,
}: WebhookServerIdentityProps) {
  const info =
    identity.kind === "pending" || identity.kind === "none"
      ? undefined
      : identity.info;
  const trusted = identity.kind === "trusted";
  return (
    <IdentityStack
      data-testid="webhook-server-identity"
      data-kind={identity.kind}
    >
      <IdentityLabel>Server identity (v1a,)</IdentityLabel>
      {identity.kind === "untrusted" || identity.kind === "unmatched" ? (
        <UntrustedNote>{statusText(identity)}</UntrustedNote>
      ) : (
        <IdentityNote>{statusText(identity)}</IdentityNote>
      )}
      {info && info.signingKeys.length > 0 && (
        <KeyRow>
          <IdentityNote>
            {trusted ? "Keys:" : "Published keys (not used):"}
          </IdentityNote>
          {info.signingKeys.map((key, index) => (
            <Code key={`${key.kid ?? ""}:${key.x}`}>
              {key.kid ?? `key ${index + 1} (no kid)`}
            </Code>
          ))}
        </KeyRow>
      )}
      {info && info.egressIpRanges.length > 0 && (
        <KeyRow>
          <IdentityNote>Egress IP ranges (shown, not enforced):</IdentityNote>
          {info.egressIpRanges.map((range) => (
            <Code key={range}>{range}</Code>
          ))}
        </KeyRow>
      )}
      {info && info.problems.length > 0 && (
        <>
          <IdentityNote>Dropped from the card entry:</IdentityNote>
          <ProblemList>
            {info.problems.map((problem) => (
              <List.Item key={problem}>{problem}</List.Item>
            ))}
          </ProblemList>
        </>
      )}
    </IdentityStack>
  );
}
