import type { Meta, StoryObj } from "@storybook/react-vite";
import { fn } from "storybook/test";
import { ListPaginationControls } from "./ListPaginationControls";

const meta: Meta<typeof ListPaginationControls> = {
  title: "Elements/ListPaginationControls",
  component: ListPaginationControls,
  args: {
    onPaginatedChange: fn(),
    onLoadMore: fn(),
    multiPage: true,
  },
};

export default meta;
type Story = StoryObj<typeof ListPaginationControls>;

export const AllPages: Story = {
  args: {
    paginated: false,
    canLoadMore: false,
    loadedPages: 0,
  },
};

export const SinglePageWithMore: Story = {
  args: {
    paginated: true,
    canLoadMore: true,
    loadedPages: 2,
  },
};

export const SinglePageAtEnd: Story = {
  args: {
    paginated: true,
    canLoadMore: false,
    loadedPages: 3,
  },
};

export const SinglePageFirstPage: Story = {
  args: {
    paginated: true,
    canLoadMore: true,
    loadedPages: 1,
  },
};

export const SinglePageOnly: Story = {
  args: {
    paginated: true,
    canLoadMore: false,
    loadedPages: 1,
  },
};

// A list that fits in one page: both modes look the same, so the control
// renders nothing (#3364).
export const SinglePageList: Story = {
  args: {
    paginated: false,
    canLoadMore: false,
    loadedPages: 0,
    multiPage: false,
  },
};
