import type { Meta, StoryObj } from "@storybook/react-vite";
import { expect, fn, userEvent, within } from "storybook/test";
import {
  RUN_HOSTING_CHECKS_LABEL,
  ServerCardSection,
} from "./ServerCardSection";
import {
  FOUND_INLINE,
  FOUND_MATCHING,
  FOUND_REDIRECTED_UNTRUSTED,
  FOUND_WITH_DIFFERENCES,
  LOAD_ERROR,
  LOADING,
  NOT_OFFERED,
} from "../../../test/fixtures/serverCard";

const meta: Meta<typeof ServerCardSection> = {
  title: "Groups/ServerCardSection",
  component: ServerCardSection,
  args: { onRefresh: fn(), onRunHostingChecks: fn() },
};

export default meta;
type Story = StoryObj<typeof ServerCardSection>;

export const Matches: Story = { args: { state: FOUND_MATCHING } };

export const Differences: Story = {
  args: { state: FOUND_WITH_DIFFERENCES },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await expect(
      canvas.getByText(/2 differences from the live connection/),
    ).toBeInTheDocument();
  },
};

/** Reached through a cross-origin redirect: shown, never trusted. */
export const RedirectedUntrusted: Story = {
  args: { state: FOUND_REDIRECTED_UNTRUSTED },
};

export const InlineCatalogEntry: Story = { args: { state: FOUND_INLINE } };

export const NotOffered: Story = { args: { state: NOT_OFFERED } };

export const LoadError: Story = { args: { state: LOAD_ERROR } };

export const Loading: Story = { args: { state: LOADING } };

/** Without a checks handler the action is absent (#3369 supplies it). */
export const WithoutHostingChecks: Story = {
  args: { state: FOUND_MATCHING, onRunHostingChecks: undefined },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await expect(
      canvas.queryByRole("button", { name: RUN_HOSTING_CHECKS_LABEL }),
    ).toBeNull();
  },
};

export const CardJsonOpen: Story = {
  args: { state: FOUND_MATCHING },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await userEvent.click(canvas.getByRole("button", { name: "▸ Card JSON" }));
    await expect(
      canvas.getByRole("button", { name: "▾ Card JSON" }),
    ).toHaveAttribute("aria-expanded", "true");
  },
};
