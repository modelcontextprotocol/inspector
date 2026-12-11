import { useState } from "react";
import type { Meta, StoryObj } from "@storybook/react-vite";
import type { LoggingLevel } from "@modelcontextprotocol/client";
import { fn } from "storybook/test";
import { LogStreamPanel, type LogStreamPanelProps } from "./LogStreamPanel";
import type { SortDirection } from "../../elements/SortToggle/SortToggle";
import type { LogEntryData } from "../../elements/LogEntry/LogEntry";
import {
  expectNoHorizontalOverflow,
  expectScrollbarGutterIdleHidden,
} from "../../../test/scrollAreaStoryAssertions";
import { narrowSidebarDecorator } from "../../../test/narrowSidebarDecorator";
import {
  expectEmbeddedHeaderControls,
  expectEmbeddedHeaderTitleOnly,
} from "../../../test/embeddedHeaderStoryAssertions";

const meta: Meta<typeof LogStreamPanel> = {
  title: "Groups/LogStreamPanel",
  component: LogStreamPanel,
  args: {
    filterText: "",
    visibleLevels: {
      debug: true,
      info: true,
      notice: true,
      warning: true,
      error: true,
      critical: true,
      alert: true,
      emergency: true,
    },
    onClear: fn(),
    onExport: fn(),
    sortDirection: "newest-first",
    onSortChange: fn(),
  },
};

export default meta;
type Story = StoryObj<typeof LogStreamPanel>;

export const Empty: Story = {
  args: {
    entries: [],
  },
};

const logMessages: {
  level: LoggingLevel;
  data: string;
  logger?: string;
}[] = [
  { level: "info", data: "Server started on port 3000" },
  { level: "debug", data: "Loading configuration", logger: "config" },
  {
    level: "warning",
    data: "Deprecated API endpoint called",
    logger: "http",
  },
  { level: "error", data: "Failed to read resource", logger: "resources" },
  {
    level: "info",
    data: "Tool execution completed (245ms)",
    logger: "tools",
  },
  {
    level: "critical",
    data: "Database connection pool exhausted",
    logger: "db",
  },
  { level: "alert", data: "Memory usage exceeds 95%", logger: "system" },
  { level: "emergency", data: "System unresponsive", logger: "system" },
];

const entries: LogEntryData[] = Array.from({ length: 30 }, (_, i) => {
  const src = logMessages[i % logMessages.length];
  return {
    receivedAt: new Date(`2026-03-17T10:00:${String(i + 1).padStart(2, "0")}Z`),
    params: { level: src.level, data: src.data, logger: src.logger },
  };
});

export const WithEntries: Story = {
  args: {
    entries,
  },
  // List scrollbar reserves a gutter and stays hidden when idle (#1474).
  play: async ({ canvasElement }) => {
    await expectScrollbarGutterIdleHidden(canvasElement);
  },
};

// A long unbroken token (a URI, a hash) and a long logger name in the sidebar
// must wrap or shrink inside the row, never widen the list (#2675).
export const EmbeddedLongContent: Story = {
  render: (args) => <EmbeddedDemo {...args} />,
  args: {
    embedded: true,
    entries: [
      {
        receivedAt: new Date("2026-03-17T10:00:01Z"),
        params: {
          level: "info",
          logger: "resources.minted.gzip-file-as-resource",
          data: "Minted demo://resource/minted/c05df264-ed9c-44a4-a81d-c2d7f3b9e1a0/gzip-file-as-resource/compressed-payload.gz",
        },
      },
      {
        receivedAt: new Date("2026-03-17T10:00:02Z"),
        params: { level: "debug", data: "short line" },
      },
    ],
  },
  decorators: [narrowSidebarDecorator],
  play: async ({ canvasElement }) => {
    await expectNoHorizontalOverflow(canvasElement);
  },
};

const ALL_LEVELS: Record<LoggingLevel, boolean> = {
  debug: true,
  info: true,
  notice: true,
  warning: true,
  error: true,
  critical: true,
  alert: true,
  emergency: true,
};

// The sidebar panel with live state, so the compact level filter and the
// overflow menu's sort/clear act on the list (#3167).
function EmbeddedDemo(props: LogStreamPanelProps) {
  const [visibleLevels, setVisibleLevels] = useState(ALL_LEVELS);
  const [sortDirection, setSortDirection] =
    useState<SortDirection>("newest-first");
  const [shown, setShown] = useState(props.entries);
  return (
    <LogStreamPanel
      {...props}
      entries={shown}
      embedded
      visibleLevels={visibleLevels}
      sortDirection={sortDirection}
      onSortChange={setSortDirection}
      onClear={() => setShown([])}
      onToggleLevel={(level, visible) =>
        setVisibleLevels((prev) => ({ ...prev, [level]: visible }))
      }
      onToggleAllLevels={() =>
        setVisibleLevels((prev) =>
          Object.values(prev).every(Boolean)
            ? (Object.fromEntries(
                Object.keys(prev).map((k) => [k, false]),
              ) as Record<LoggingLevel, boolean>)
            : ALL_LEVELS,
        )
      }
    />
  );
}

export const Embedded: Story = {
  args: { entries },
  render: (args) => <EmbeddedDemo {...args} />,
  decorators: [narrowSidebarDecorator],
  play: async ({ canvasElement }) => {
    await expectEmbeddedHeaderControls(canvasElement, {
      filterLabel: "Filter log levels",
      withToggle: false,
    });
  },
};

// The sidebar panel with nothing captured yet: nothing to filter, sort, clear,
// export or expand, so the header is the title alone (#3238).
export const EmbeddedEmpty: Story = {
  render: (args) => <EmbeddedDemo {...args} />,
  args: { entries: [] },
  decorators: [narrowSidebarDecorator],
  play: async ({ canvasElement }) => {
    await expectEmbeddedHeaderTitleOnly(canvasElement, "Log Stream");
  },
};
