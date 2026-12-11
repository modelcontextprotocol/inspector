import type { Meta, StoryObj } from "@storybook/react-vite";
import { expect, fn, within } from "storybook/test";
import { noopPagination } from "../../../test/fixtures/pagination";
import { eventTypes, unknownModeType } from "../../../test/fixtures/events";
import { EventControls } from "./EventControls";

const meta: Meta<typeof EventControls> = {
  title: "Groups/EventControls",
  component: EventControls,
  args: {
    eventTypes,
    pagination: noopPagination,
    listChanged: false,
    onRefreshList: fn(),
    onSearchChange: fn(),
    onSelectEventType: fn(),
  },
};

export default meta;
type Story = StoryObj<typeof EventControls>;

export const Default: Story = {
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await expect(
      canvas.getByRole("heading", { name: /Events/ }),
    ).toBeInTheDocument();
    await expect(canvas.getByText(eventTypes[0].name)).toBeInTheDocument();
  },
};

export const WithSelection: Story = {
  args: { selectedName: eventTypes[1].name },
};

export const ListChanged: Story = {
  args: { listChanged: true },
};

/** Types the client withheld for invalid `x-mcp-header` annotations (SEP-2243). */
export const WithExcluded: Story = {
  args: {
    excludedEventTypes: [
      {
        eventType: unknownModeType,
        reason: "x-mcp-header names a property that is not a string",
      },
    ],
  },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await expect(canvas.getByText("Excluded (SEP-2243)")).toBeInTheDocument();
    await expect(canvas.getByText(unknownModeType.name)).toBeInTheDocument();
  },
};

export const Empty: Story = {
  args: { eventTypes: [] },
};
