import type { Meta, StoryObj } from "@storybook/react-vite";
import { Stack, Title } from "@mantine/core";
import { expect, fn, within } from "storybook/test";
import { EmbeddedPanelHeader } from "./EmbeddedPanelHeader";
import { ListToggle } from "../../elements/ListToggle/ListToggle";
import { narrowSidebarDecorator } from "../../../test/narrowSidebarDecorator";

// Fills the decorator's flex host the way an embedded panel fills the sidebar
// column, so the title row spans the sidebar's width.
const SidebarColumn = Stack.withProps({ flex: 1 });

const PanelHeading = Title.withProps({ order: 2, size: "h4" });

const meta: Meta<typeof EmbeddedPanelHeader> = {
  title: "Groups/EmbeddedPanelHeader",
  component: EmbeddedPanelHeader,
  args: {
    heading: <PanelHeading>Requests (17)</PanelHeading>,
    filterLabel: "Filter request categories",
    filterGroups: [
      {
        kind: "multi",
        label: "Category",
        options: [
          { value: "auth", label: "auth", color: "grape" },
          { value: "transport", label: "transport", color: "blue" },
        ],
        selected: { auth: true, transport: true },
        onToggle: fn(),
        onToggleAll: fn(),
      },
    ],
    menu: {
      sortDirection: "newest-first",
      onSortChange: fn(),
      onClear: fn(),
      onExport: fn(),
      canClear: true,
      canExport: true,
    },
  },
  decorators: [
    (Story) => (
      <SidebarColumn>
        <Story />
      </SidebarColumn>
    ),
    narrowSidebarDecorator,
  ],
};

export default meta;
type Story = StoryObj<typeof EmbeddedPanelHeader>;

// The expand/collapse toggle at the title row's right, and the overflow menu
// beside the compact filter in the row below (#3238).
export const WithListToggle: Story = {
  args: {
    listToggle: <ListToggle compact onToggle={fn()} />,
  },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    const toggle = canvas.getByRole("button", { name: "Expand all" });
    const overflow = canvas.getByRole("button", { name: "More actions" });
    const filter = canvas.getByRole("button", {
      name: "Filter request categories",
    });
    await expect(toggle.parentElement).toHaveTextContent("Requests (17)");
    await expect(overflow.parentElement).toBe(filter.parentElement);
  },
};

// A panel with no toggle to show (Logs, or an empty list): the title row holds
// the heading alone, and the menu stays beside the filter.
export const WithoutListToggle: Story = {
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await expect(canvas.queryByRole("button", { name: "Expand all" })).toBe(
      null,
    );
    await expect(
      canvas.getByRole("button", { name: "More actions" }).parentElement,
    ).toBe(
      canvas.getByRole("button", { name: "Filter request categories" })
        .parentElement,
    );
  },
};
