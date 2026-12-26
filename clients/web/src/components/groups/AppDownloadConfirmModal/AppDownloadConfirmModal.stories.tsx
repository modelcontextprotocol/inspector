import { AppShell } from "@mantine/core";
import type { Meta, StoryObj } from "@storybook/react-vite";
import { expect, fn, userEvent, within } from "storybook/test";
import { AppDownloadConfirmModal } from "./AppDownloadConfirmModal";

const meta: Meta<typeof AppDownloadConfirmModal> = {
  title: "Groups/AppDownloadConfirmModal",
  component: AppDownloadConfirmModal,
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
    entry: {
      id: "app-download-0",
      appTitle: "Weather Dashboard",
      count: 2,
      items: ["forecast.csv", "↗ https://example.com/radar.pdf"],
    },
    onSettle: fn(),
  },
};

export default meta;
type Story = StoryObj<typeof AppDownloadConfirmModal>;

export const Pending: Story = {
  play: async ({ canvasElement }) => {
    const body = within(canvasElement.ownerDocument.body);
    await expect(await body.findByText("forecast.csv")).toBeInTheDocument();
    await expect(
      body.getByText("↗ https://example.com/radar.pdf"),
    ).toBeInTheDocument();
  },
};

export const Approve: Story = {
  play: async ({ canvasElement, args }) => {
    const body = within(canvasElement.ownerDocument.body);
    await userEvent.click(
      await body.findByRole("button", { name: "Download" }),
    );
    await expect(args.onSettle).toHaveBeenCalledWith("app-download-0", true);
  },
};

export const Decline: Story = {
  play: async ({ canvasElement, args }) => {
    const body = within(canvasElement.ownerDocument.body);
    await userEvent.click(await body.findByRole("button", { name: "Cancel" }));
    await expect(args.onSettle).toHaveBeenCalledWith("app-download-0", false);
  },
};

/** Shown right after another prompt was withdrawn: Download waits, Cancel does not. */
export const Held: Story = {
  args: {
    entry: {
      id: "app-download-1",
      appTitle: "Weather Dashboard",
      count: 1,
      items: ["forecast.csv"],
      approvalHeld: true,
    },
  },
  play: async ({ canvasElement }) => {
    const body = within(canvasElement.ownerDocument.body);
    await expect(
      await body.findByRole("button", { name: "Download" }),
    ).toBeDisabled();
    await expect(body.getByRole("button", { name: "Cancel" })).toBeEnabled();
  },
};
