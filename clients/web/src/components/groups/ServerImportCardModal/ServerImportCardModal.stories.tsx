import { AppShell } from "@mantine/core";
import type { Meta, StoryObj } from "@storybook/react-vite";
import { expect, fn, within } from "storybook/test";
import { useArgs } from "storybook/preview-api";
import {
  ServerImportCardModal,
  type ServerImportCardModalProps,
} from "./ServerImportCardModal";

function InteractiveRender(args: ServerImportCardModalProps) {
  const [, updateArgs] = useArgs<ServerImportCardModalProps>();
  return (
    <AppShell>
      <AppShell.Main>
        <ServerImportCardModal
          {...args}
          onClose={() => {
            args.onClose();
            updateArgs({ opened: false });
          }}
        />
      </AppShell.Main>
    </AppShell>
  );
}

const meta: Meta<typeof ServerImportCardModal> = {
  title: "Groups/ServerImportCardModal",
  component: ServerImportCardModal,
  parameters: { layout: "fullscreen" },
  render: InteractiveRender,
  args: {
    opened: true,
    existingIds: [],
    onClose: fn(),
    onAddServer: fn(),
    onCheckCard: fn(),
  },
};

export default meta;
type Story = StoryObj<typeof ServerImportCardModal>;

export const Empty: Story = {
  play: async ({ canvasElement }) => {
    const body = within(canvasElement.ownerDocument.body);
    await expect(
      await body.findByText("Import from Server Card (SEP-2127)"),
    ).toBeInTheDocument();
    await expect(body.getByRole("button", { name: "Fetch" })).toBeDisabled();
  },
};
