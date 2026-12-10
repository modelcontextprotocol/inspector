import { AppShell } from "@mantine/core";
import type { Meta, StoryObj } from "@storybook/react-vite";
import { expect, fn, within } from "storybook/test";
import type { AuthChallenge } from "@inspector/core/auth/challenge.js";
import { StepUpAuthModal } from "./StepUpAuthModal";

const stepUpChallenge: AuthChallenge = {
  reason: "insufficient_scope",
  requiredScopes: ["weather:read"],
  authorizationScopes: ["mcp", "tools:read", "weather:read"],
  context: { toolName: "get_temp" },
};

const meta: Meta<typeof StepUpAuthModal> = {
  title: "Groups/StepUpAuthModal",
  component: StepUpAuthModal,
  parameters: { layout: "fullscreen" },
  decorators: [
    (Story) => (
      <AppShell>
        <AppShell.Main>
          <Story />
        </AppShell.Main>
      </AppShell>
    ),
  ],
  args: {
    opened: true,
    challenge: stepUpChallenge,
    onAuthorize: fn(),
    onCancel: fn(),
  },
};

export default meta;
type Story = StoryObj<typeof StepUpAuthModal>;

/** SEP-2350: the scope union, tagging carried-over vs newly-required scopes. */
export const ScopeUnion: Story = {
  args: { authorizationScopes: stepUpChallenge.authorizationScopes },
  play: async ({ canvasElement }) => {
    const body = within(canvasElement.ownerDocument.body);
    await expect(
      await body.findByText("Scopes to authorize"),
    ).toBeInTheDocument();
    await expect(body.getByText("new")).toBeInTheDocument();
  },
};

/** Nothing carried over: only the scopes the operation newly requires. */
export const AdditionalScopesOnly: Story = {
  play: async ({ canvasElement }) => {
    const body = within(canvasElement.ownerDocument.body);
    await expect(
      await body.findByText("Additional scopes needed"),
    ).toBeInTheDocument();
  },
};

/** An enterprise-managed (EMA) server: organization / IdP copy. */
export const EnterpriseManaged: Story = {
  args: { enterpriseManaged: true },
  play: async ({ canvasElement }) => {
    const body = within(canvasElement.ownerDocument.body);
    await expect(
      await body.findByText(/Additional organization permissions required/i),
    ).toBeInTheDocument();
  },
};
