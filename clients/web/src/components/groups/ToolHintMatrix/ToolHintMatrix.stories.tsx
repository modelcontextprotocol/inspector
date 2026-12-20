import type { Meta, StoryObj } from "@storybook/react-vite";
import { expect, fn, userEvent, within } from "storybook/test";
import { ToolHintMatrix } from "./ToolHintMatrix";
import { longToolList } from "../../screens/ToolsScreen/ToolsScreen.fixtures";

const meta: Meta<typeof ToolHintMatrix> = {
  title: "Groups/ToolHintMatrix",
  component: ToolHintMatrix,
  args: { tools: longToolList, partial: false, onFilterChange: fn() },
};

export default meta;
type Story = StoryObj<typeof ToolHintMatrix>;

export const Default: Story = {
  play: async ({ canvasElement, args }) => {
    const canvas = within(canvasElement);
    await userEvent.click(
      await canvas.findByRole("button", { name: /^readOnlyHint: omitted/ }),
    );
    await expect(args.onFilterChange).toHaveBeenCalledWith({
      hint: "readOnlyHint",
      state: "omitted",
    });
  },
};

export const ActiveFilter: Story = {
  args: { filter: { hint: "readOnlyHint", state: "true" } },
};

export const MorePagesAvailable: Story = {
  args: { partial: true },
};
