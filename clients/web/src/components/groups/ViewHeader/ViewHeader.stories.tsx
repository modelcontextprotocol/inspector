import { AppShell } from "@mantine/core";
import type { Meta, StoryObj } from "@storybook/react-vite";
import { fn } from "storybook/test";
import { ViewHeader } from "./ViewHeader";

const meta: Meta<typeof ViewHeader> = {
  title: "Groups/ViewHeader",
  component: ViewHeader,
  decorators: [
    (Story) => (
      <AppShell header={{ height: 60 }}>
        <AppShell.Header>
          <Story />
        </AppShell.Header>
      </AppShell>
    ),
  ],
};

export default meta;
type Story = StoryObj<typeof ViewHeader>;

export const Connected: Story = {
  args: {
    connected: true,
    serverInfo: { name: "my-mcp-server", version: "1.2.0" },
    status: "connected",
    latencyMs: 23,
    activeTab: "Tools",
    availableTabs: [
      "Tools",
      "Resources",
      "Prompts",
      "Tasks",
      "Logs",
      "Protocol",
    ],
    onTabChange: fn(),
    onDisconnect: fn(),
    onToggleTheme: fn(),
    onOpenClientSettings: fn(),
    onOpenActiveSessions: fn(),
  },
};

/** Connected over HTTP: the Clear OAuth icon sits to the right of Disconnect (#3065, #3101). */
export const ConnectedWithOAuth: Story = {
  args: {
    ...Connected.args,
    onClearOAuth: fn(),
  },
};

export const Unconnected: Story = {
  args: {
    connected: false,
    onToggleTheme: fn(),
    onOpenClientSettings: fn(),
    onOpenActiveSessions: fn(),
  },
};

/** Disconnected, with a selected server that has stored OAuth (#3099). */
export const UnconnectedWithSelectedOAuth: Story = {
  args: {
    connected: false,
    clearSelectedOAuth: {
      serverName: "oauth-revocation",
      revokes: true,
      onClear: fn(),
    },
    onToggleTheme: fn(),
    onOpenClientSettings: fn(),
    onOpenActiveSessions: fn(),
  },
};
