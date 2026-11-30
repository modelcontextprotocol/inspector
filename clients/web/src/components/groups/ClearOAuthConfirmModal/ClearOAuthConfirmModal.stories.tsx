import { AppShell } from "@mantine/core";
import type { Meta, StoryObj } from "@storybook/react-vite";
import { expect, fn, within } from "storybook/test";
import { ClearOAuthConfirmModal } from "./ClearOAuthConfirmModal";

const meta: Meta<typeof ClearOAuthConfirmModal> = {
  title: "Groups/ClearOAuthConfirmModal",
  component: ClearOAuthConfirmModal,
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
    serverName: "oauth-revocation",
    onConfirm: fn(),
    onCancel: fn(),
  },
};

export default meta;
type Story = StoryObj<typeof ClearOAuthConfirmModal>;

export const Open: Story = {
  play: async ({ canvasElement }) => {
    const body = within(canvasElement.ownerDocument.body);
    await expect(await body.findByText(/Are you sure\?/)).toBeInTheDocument();
    await expect(body.getByText("oauth-revocation")).toBeInTheDocument();
  },
};
