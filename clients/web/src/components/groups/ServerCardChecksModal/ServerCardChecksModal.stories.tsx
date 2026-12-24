import { AppShell } from "@mantine/core";
import type { Meta, StoryObj } from "@storybook/react-vite";
import { expect, fn, within } from "storybook/test";
import {
  ServerCardChecksModal,
  type ServerCardChecksModalProps,
} from "./ServerCardChecksModal";
import { CARD_REPORT, CATALOG_REPORT } from "./ServerCardChecksModal.fixtures";

function InteractiveRender(args: ServerCardChecksModalProps) {
  return (
    <AppShell>
      <AppShell.Main>
        <ServerCardChecksModal {...args} />
      </AppShell.Main>
    </AppShell>
  );
}

const meta: Meta<typeof ServerCardChecksModal> = {
  title: "Groups/ServerCardChecksModal",
  component: ServerCardChecksModal,
  parameters: { layout: "fullscreen" },
  render: InteractiveRender,
  args: {
    opened: true,
    onClose: fn(),
    onRerun: fn(),
  },
};

export default meta;
type Story = StoryObj<typeof ServerCardChecksModal>;

export const CardReport: Story = {
  args: {
    state: { status: "done", target: CARD_REPORT.url, report: CARD_REPORT },
  },
  play: async ({ canvasElement }) => {
    const body = within(canvasElement.ownerDocument.body);
    await expect(
      await body.findByText("12 passed · 1 warning · 2 failed · 1 skipped"),
    ).toBeInTheDocument();
  },
};

export const CatalogReport: Story = {
  args: {
    state: {
      status: "done",
      target: "example.com",
      report: CATALOG_REPORT,
    },
  },
};

export const Running: Story = {
  args: { state: { status: "running", target: "weather.example.com" } },
};

export const Failed: Story = {
  args: {
    state: {
      status: "error",
      target: "not a host",
      message: "Not a URL or a domain: not a host",
    },
  },
};
