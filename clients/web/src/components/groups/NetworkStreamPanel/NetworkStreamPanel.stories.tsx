import { useState } from "react";
import type { Meta, StoryObj } from "@storybook/react-vite";
import { fn } from "storybook/test";
import type { FetchRequestEntry } from "../../../../../../core/mcp/types.js";
import {
  NetworkStreamPanel,
  type NetworkStreamPanelProps,
} from "./NetworkStreamPanel";
import type { SortDirection } from "../../elements/SortToggle/SortToggle";
import {
  expectNoHorizontalOverflow,
  expectScrollbarGutterIdleHidden,
} from "../../../test/scrollAreaStoryAssertions";
import { narrowSidebarDecorator } from "../../../test/narrowSidebarDecorator";
import {
  expectEmbeddedHeaderControls,
  expectEmbeddedHeaderTitleOnly,
} from "../../../test/embeddedHeaderStoryAssertions";
import { expectRowsMountNearViewport } from "../../../test/lazyRowStoryAssertions";

const meta: Meta<typeof NetworkStreamPanel> = {
  title: "Groups/NetworkStreamPanel",
  component: NetworkStreamPanel,
  parameters: { layout: "fullscreen" },
  args: {
    filterText: "",
    visibleCategories: { auth: true, transport: true, discovery: true },
    onClear: fn(),
    onExport: fn(),
    sortDirection: "newest-first",
    onSortChange: fn(),
    compact: true,
    onToggleCompact: fn(),
  },
};

export default meta;
type Story = StoryObj<typeof NetworkStreamPanel>;

const sample: FetchRequestEntry[] = [
  {
    id: "n-1",
    timestamp: new Date("2026-03-17T10:00:00Z"),
    method: "POST",
    url: "https://example.com/mcp",
    requestHeaders: { "content-type": "application/json" },
    responseStatus: 200,
    duration: 45,
    category: "transport",
  },
  {
    id: "n-2",
    timestamp: new Date("2026-03-17T10:00:05Z"),
    method: "POST",
    url: "https://example.com/oauth/token",
    requestHeaders: {},
    responseStatus: 200,
    duration: 120,
    category: "auth",
  },
];

export const WithEntries: Story = {
  args: { entries: sample },
  // List scrollbar reserves a gutter and stays hidden when idle (#1474).
  play: async ({ canvasElement }) => {
    await expectScrollbarGutterIdleHidden(canvasElement);
  },
};

export const Empty: Story = {
  args: { entries: [] },
};

const longUrlSample: FetchRequestEntry[] = [
  {
    id: "n-long-1",
    timestamp: new Date("2026-03-17T10:00:00Z"),
    method: "GET",
    url: "https://example-server.modelcontextprotocol.io/.well-known/oauth-protected-resource/mcp",
    requestHeaders: {},
    responseStatus: 404,
    duration: 84,
    category: "auth",
  },
  {
    id: "n-long-2",
    timestamp: new Date("2026-03-17T10:00:05Z"),
    method: "GET",
    url: "https://example-server.modelcontextprotocol.io/.well-known/oauth-authorization-server",
    requestHeaders: {},
    responseStatus: 200,
    duration: 79,
    category: "auth",
  },
];

// Reproduces the pinned-column overflow: a long URL must scroll horizontally
// inside its own area rather than widening the card past the column (#1623),
// held to the sidebar's narrowest width (#2675).
export const EmbeddedLongUrls: Story = {
  render: (args) => <EmbeddedDemo {...args} />,
  args: { entries: longUrlSample, embedded: true },
  decorators: [narrowSidebarDecorator],
  play: async ({ canvasElement }) => {
    await expectNoHorizontalOverflow(canvasElement);
  },
};

// A long log, as a load test leaves it (#2932): only the rows near the
// viewport are mounted, and scrolling to the end mounts the oldest request.
const longLog: FetchRequestEntry[] = Array.from(
  { length: 300 },
  (_, index) => ({
    id: `load-${index}`,
    timestamp: new Date(Date.UTC(2026, 2, 17, 10, 0, 0, index)),
    method: "POST",
    url: `https://example.com/mcp/${index}`,
    requestHeaders: { "content-type": "application/json" },
    responseStatus: 200,
    duration: 3,
    category: "transport",
  }),
);

export const EmbeddedLongLog: Story = {
  render: (args) => <EmbeddedDemo {...args} />,
  args: { entries: longLog, embedded: true },
  decorators: [narrowSidebarDecorator],
  play: async ({ canvasElement }) => {
    // Newest first, so the first request is the last row.
    await expectRowsMountNearViewport(
      canvasElement,
      "https://example.com/mcp/0",
    );
  },
};

// The sidebar panel with live state, so the compact category filter, the
// overflow menu and expand/collapse all act on the list (#3167).
function EmbeddedDemo(props: NetworkStreamPanelProps) {
  const [visibleCategories, setVisibleCategories] = useState({
    auth: true,
    transport: true,
    discovery: true,
  });
  const [sortDirection, setSortDirection] =
    useState<SortDirection>("newest-first");
  const [compact, setCompact] = useState(props.compact);
  const [shown, setShown] = useState(props.entries);
  return (
    <NetworkStreamPanel
      {...props}
      entries={shown}
      embedded
      visibleCategories={visibleCategories}
      sortDirection={sortDirection}
      onSortChange={setSortDirection}
      compact={compact}
      onToggleCompact={() => setCompact((c) => !c)}
      onClear={() => setShown([])}
      onToggleCategory={(category, visible) =>
        setVisibleCategories((prev) => ({ ...prev, [category]: visible }))
      }
      onToggleAllCategories={() =>
        setVisibleCategories((prev) =>
          prev.auth && prev.transport
            ? { auth: false, transport: false, discovery: false }
            : { auth: true, transport: true, discovery: true },
        )
      }
    />
  );
}

export const Embedded: Story = {
  args: { entries: sample },
  render: (args) => <EmbeddedDemo {...args} />,
  decorators: [narrowSidebarDecorator],
  play: async ({ canvasElement }) => {
    await expectEmbeddedHeaderControls(canvasElement, {
      filterLabel: "Filter request categories",
      withToggle: true,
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
    await expectEmbeddedHeaderTitleOnly(canvasElement, "Requests (0)");
  },
};
