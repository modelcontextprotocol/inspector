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

// The expand/collapse toggle at the title row's right, and the overflow menu at
// the right of the row below, opposite the compact filter (#3238).
export const WithListToggle: Story = {
  args: {
    listToggle: <ListToggle compact onToggle={fn()} />,
  },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    const toggle = canvas.getByRole("button", { name: "Expand all" });
    const overflow = canvas.getByRole("button", { name: "More actions" });
    const filterRow = canvas.getByRole("button", {
      name: "Filter request categories",
    }).parentElement;
    await expect(filterRow).not.toContainElement(toggle);
    await expect(filterRow?.lastElementChild).toBe(overflow);
    // Both rows end at the same edge, so the two controls share a column.
    await expect(toggle.getBoundingClientRect().right).toBeCloseTo(
      overflow.getBoundingClientRect().right,
      0,
    );
  },
};

// A panel with no toggle to show (Logs): the title row holds the heading
// alone, and the menu stays opposite the filter.
export const WithoutListToggle: Story = {
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await expect(canvas.queryByRole("button", { name: "Expand all" })).toBe(
      null,
    );
    await expect(
      canvas.getByRole("button", { name: "Filter request categories" })
        .parentElement?.lastElementChild,
    ).toBe(canvas.getByRole("button", { name: "More actions" }));
  },
};

// A panel with no compact filter (Console): no row below the title, so the menu
// takes the title row's right, after any toggle.
export const WithoutFilter: Story = {
  args: {
    heading: <PanelHeading>Server Console</PanelHeading>,
    filterLabel: undefined,
    filterGroups: undefined,
  },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await expect(canvas.queryByRole("button", { name: /^Filter / })).toBe(null);
    await expect(
      canvas.getByRole("button", { name: "More actions" }),
    ).toBeInTheDocument();
  },
};

// An empty panel: nothing to filter, sort, clear, export or expand, so the
// header is the title alone (#3238).
export const Empty: Story = {
  args: {
    heading: <PanelHeading>Requests (0)</PanelHeading>,
    listToggle: <ListToggle compact onToggle={fn()} />,
    hasItems: false,
  },
  play: async ({ canvasElement }) => {
    await expect(within(canvasElement).queryAllByRole("button")).toHaveLength(
      0,
    );
  },
};
