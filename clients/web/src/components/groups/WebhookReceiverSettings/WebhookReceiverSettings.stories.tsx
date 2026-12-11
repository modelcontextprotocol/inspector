import type { Meta, StoryObj } from "@storybook/react-vite";
import { expect, fn, userEvent, within } from "storybook/test";
import { WebhookReceiverSettings } from "./WebhookReceiverSettings";

const DEFAULT_URL = "http://localhost:6274/webhooks/events";

const meta: Meta<typeof WebhookReceiverSettings> = {
  title: "Groups/WebhookReceiverSettings",
  component: WebhookReceiverSettings,
  args: {
    url: DEFAULT_URL,
    defaultUrl: DEFAULT_URL,
    onChange: fn(async () => {}),
  },
};

export default meta;
type Story = StoryObj<typeof WebhookReceiverSettings>;

/** The bind-derived default: nothing to reset, nothing to apply yet. */
export const AtDefault: Story = {
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await expect(
      canvas.getByText(`Receiving at ${DEFAULT_URL}`),
    ).toBeInTheDocument();
    await expect(canvas.getByRole("button", { name: "Apply" })).toBeDisabled();
    await expect(canvas.getByRole("button", { name: "Reset" })).toBeDisabled();
  },
};

/** Re-pointed at a tunnel: Reset returns to the default. */
export const PublicAddress: Story = {
  args: { url: "https://your-tunnel.example.com/webhooks/events" },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await expect(
      canvas.getByRole("button", { name: "Reset" }),
    ).not.toBeDisabled();
  },
};

/** The backend refused the address: its reason shows under the field. */
export const Refused: Story = {
  args: {
    onChange: fn(async () => {
      throw new Error("Invalid address: it needs https");
    }),
  },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    const input = canvas.getByLabelText("Public address");
    await userEvent.clear(input);
    await userEvent.type(input, "http://insecure.example.com");
    await userEvent.click(canvas.getByRole("button", { name: "Apply" }));
    await expect(
      await canvas.findByText("Invalid address: it needs https"),
    ).toBeInTheDocument();
  },
};
