import { useState } from "react";
import type { Meta, StoryObj } from "@storybook/react-vite";
import { expect, fn, screen, userEvent, within } from "storybook/test";
import { MonitoringOverflowMenu } from "./MonitoringOverflowMenu";
import type { SortDirection } from "../SortToggle/SortToggle";

const meta: Meta<typeof MonitoringOverflowMenu> = {
  title: "Elements/MonitoringOverflowMenu",
  component: MonitoringOverflowMenu,
  args: {
    sortDirection: "newest-first",
    onSortChange: fn(),
    onClear: fn(),
    onExport: fn(),
    canClear: true,
    canExport: true,
  },
};

export default meta;
type Story = StoryObj<typeof MonitoringOverflowMenu>;

function StatefulMenu({ hasEntries }: { hasEntries: boolean }) {
  const [sortDirection, setSortDirection] =
    useState<SortDirection>("newest-first");
  return (
    <MonitoringOverflowMenu
      canClear={hasEntries}
      canExport={hasEntries}
      sortDirection={sortDirection}
      onSortChange={setSortDirection}
      onClear={() => undefined}
      onExport={() => undefined}
    />
  );
}

// Interactive: the sort check follows the chosen item.
export const Default: Story = {
  render: () => <StatefulMenu hasEntries />,
};

// No entries: Clear and Export are disabled; sort stays available.
export const NoEntries: Story = {
  render: () => <StatefulMenu hasEntries={false} />,
};

// Clicking Export calls onExport.
export const ExportsFromMenu: Story = {
  play: async ({ canvasElement, args }) => {
    const canvas = within(canvasElement);
    await userEvent.click(
      await canvas.findByRole("button", { name: "More actions" }),
    );
    await userEvent.click(
      await screen.findByRole("menuitem", { name: "Export" }),
    );
    await expect(args.onExport).toHaveBeenCalled();
  },
};
