import type { Meta, StoryObj } from "@storybook/react-vite";
import type { EventsWebhooksInfo } from "@inspector/core/extension/events/serverIdentity.js";
import { WebhookServerIdentity } from "./WebhookServerIdentity";

const INFO: EventsWebhooksInfo = {
  signingKeys: [
    {
      kty: "OKP",
      crv: "Ed25519",
      kid: "fixture-2026-12",
      x: "11qYAYKxCrfVS_7TyWQHOg7hcvPapiMlrwIaaPcHURo",
    },
  ],
  egressIpRanges: ["203.0.113.0/24", "2001:db8::/32"],
  problems: [],
};

const meta: Meta<typeof WebhookServerIdentity> = {
  title: "Elements/WebhookServerIdentity",
  component: WebhookServerIdentity,
  args: { identity: { kind: "trusted", info: INFO } },
};

export default meta;
type Story = StoryObj<typeof WebhookServerIdentity>;

export const Trusted: Story = {};
export const TrustedWithProblems: Story = {
  args: {
    identity: {
      kind: "trusted",
      info: {
        signingKeys: INFO.signingKeys,
        egressIpRanges: ["203.0.113.0/24"],
        problems: [
          'signingKeys.keys[1] is not an ed25519 key (kty "OKP", crv "Ed25519")',
          "egressIpRanges[1] is not a CIDR",
        ],
      },
    },
  },
};
export const Untrusted: Story = {
  args: {
    identity: {
      kind: "untrusted",
      reason: "http",
      info: INFO,
    },
  },
};
export const Unmatched: Story = {
  args: {
    identity: {
      kind: "unmatched",
      info: { signingKeys: [], egressIpRanges: [], problems: [] },
    },
  },
};
export const NoKeys: Story = { args: { identity: { kind: "none" } } };
export const Pending: Story = { args: { identity: { kind: "pending" } } };
