import type { Meta, StoryObj } from "@storybook/react-vite";
import { expect, within } from "storybook/test";
import { nestedObject } from "../../../test/fixtures/nestedJson";
import { JsonValueViewer } from "./JsonValueViewer";

const meta: Meta<typeof JsonValueViewer> = {
  title: "Elements/JsonValueViewer",
  component: JsonValueViewer,
  args: { copyable: true, mimeType: "application/json" },
};

export default meta;
type Story = StoryObj<typeof JsonValueViewer>;

export const Indented: Story = {
  args: { value: { items: [{ id: 1, name: "Item A" }], total: 1 } },
};

/** Past the depth bound the value is shown compact, on one line. */
export const PastTheDepthBound: Story = {
  args: { value: nestedObject(200) },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await expect(
      await canvas.findByRole("button", { name: "Copy" }),
    ).toBeVisible();
    await expect(
      canvasElement.querySelectorAll(".ace_gutter-cell"),
    ).toHaveLength(1);
  },
};
