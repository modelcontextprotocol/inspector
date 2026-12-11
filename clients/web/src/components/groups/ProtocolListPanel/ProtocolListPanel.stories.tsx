import { useState } from "react";
import type { Meta, StoryObj } from "@storybook/react-vite";
import type { MessageEntry } from "../../../../../../core/mcp/types.js";
import { fn } from "storybook/test";
import {
  ProtocolListPanel,
  type ProtocolListPanelProps,
} from "./ProtocolListPanel.js";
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

const meta: Meta<typeof ProtocolListPanel> = {
  title: "Groups/ProtocolListPanel",
  component: ProtocolListPanel,
  args: {
    searchText: "",
    visibleDirections: { client: true, server: true },
    pinnedIds: new Set<string>(),
    onClearAll: fn(),
    onExport: fn(),
    onClearSection: fn(),
    onExportSection: fn(),
    onReplay: fn(),
    onTogglePin: fn(),
    sortDirection: "newest-first",
    onSortChange: fn(),
    compact: true,
    onToggleCompact: fn(),
  },
};

export default meta;
type Story = StoryObj<typeof ProtocolListPanel>;

const sampleEntries: MessageEntry[] = [
  {
    id: "req-1",
    timestamp: new Date("2026-03-17T10:00:00Z"),
    direction: "request",
    message: {
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name: "send_message", arguments: { message: "Hello!" } },
    },
    response: {
      jsonrpc: "2.0",
      id: 1,
      result: { content: [{ type: "text", text: "Sent" }] },
    },
    duration: 120,
  },
  {
    id: "req-2",
    timestamp: new Date("2026-03-17T10:01:00Z"),
    direction: "request",
    message: {
      jsonrpc: "2.0",
      id: 2,
      method: "resources/read",
      params: { uri: "file:///config.json" },
    },
    response: {
      jsonrpc: "2.0",
      id: 2,
      result: {
        contents: [{ uri: "file:///config.json", text: "{}" }],
      },
    },
    duration: 45,
  },
  {
    id: "req-3",
    timestamp: new Date("2026-03-17T10:02:00Z"),
    direction: "request",
    message: {
      jsonrpc: "2.0",
      id: 3,
      method: "tools/call",
      params: { name: "delete_records", arguments: { ids: [1, 2, 3] } },
    },
    response: {
      jsonrpc: "2.0",
      id: 3,
      error: { code: -32000, message: "Permission denied" },
    },
    duration: 350,
  },
  {
    id: "req-4",
    timestamp: new Date("2026-03-17T09:30:00Z"),
    direction: "request",
    message: {
      jsonrpc: "2.0",
      id: 4,
      method: "tools/list",
    },
    response: {
      jsonrpc: "2.0",
      id: 4,
      result: { tools: [] },
    },
    duration: 80,
  },
];

export const WithEntries: Story = {
  args: {
    entries: sampleEntries,
    pinnedIds: new Set(["req-4"]),
  },
  // The list ScrollArea reserves a scrollbar gutter (offsetScrollbars) so the
  // bar never overlays the cards, and uses type="scroll" so it stays hidden
  // when idle rather than appearing on hover (#1474).
  play: async ({ canvasElement }) => {
    await expectScrollbarGutterIdleHidden(canvasElement);
  },
};

export const Empty: Story = {
  args: {
    entries: [],
  },
};

// A modern (2026-07-28) connection: the era badge labels the traffic, and an
// MRTR round-trip (original call → input_required → retry → complete) renders as
// one grouped conversation.
const mrtrEntries: MessageEntry[] = [
  {
    id: "mrtr-orig",
    timestamp: new Date("2026-07-28T10:00:00Z"),
    direction: "request",
    origin: "client",
    message: {
      jsonrpc: "2.0",
      id: 10,
      method: "tools/call",
      params: { name: "book_flight", arguments: { destination: "SFO" } },
    },
    response: {
      jsonrpc: "2.0",
      id: 10,
      result: {
        resultType: "input_required",
        requestState: "opaque-token",
        inputRequests: {
          "1": { method: "elicitation/create", params: {} },
        },
      },
    },
  },
  {
    id: "mrtr-retry",
    timestamp: new Date("2026-07-28T10:00:05Z"),
    direction: "request",
    origin: "client",
    message: {
      jsonrpc: "2.0",
      id: 11,
      method: "tools/call",
      params: {
        name: "book_flight",
        requestState: "opaque-token",
        inputResponses: { "1": { content: { name: "Ada" } } },
      },
    },
    response: {
      jsonrpc: "2.0",
      id: 11,
      result: {
        resultType: "complete",
        content: [{ type: "text", text: "Booked" }],
      },
    },
  },
  {
    id: "disc-1",
    timestamp: new Date("2026-07-28T09:59:00Z"),
    direction: "request",
    origin: "client",
    message: { jsonrpc: "2.0", id: 0, method: "server/discover" },
    response: {
      jsonrpc: "2.0",
      id: 0,
      result: { supportedVersions: ["2026-07-28"], capabilities: {} },
    },
  },
];

export const ModernWithMrtr: Story = {
  args: {
    entries: mrtrEntries,
    protocolEra: "modern",
    visibleDirections: { client: true, server: true },
    compact: false,
  },
};

// The reported case (#2675): a `resources/read` of a minted resource whose URI
// is far wider than the sidebar, beside short entries, plus a push
// notification carrying a long subscription id. The URI must scroll
// inside its own row; no card — short ones included — may widen past the
// column, and every card's controls must stay on screen.
const LONG_URI =
  "demo://resource/minted/c05df264-ed9c-44a4-a81d-c2d7f3b9e1a0/gzip-file-as-resource/compressed-payload-with-a-very-long-name.gz";

const longTargetEntries: MessageEntry[] = [
  sampleEntries[0],
  {
    id: "req-long-uri",
    timestamp: new Date("2026-03-17T10:03:00Z"),
    direction: "request",
    origin: "client",
    message: {
      jsonrpc: "2.0",
      id: 5,
      method: "resources/read",
      params: { uri: LONG_URI },
    },
    response: {
      jsonrpc: "2.0",
      id: 5,
      result: { contents: [{ uri: LONG_URI, text: "H4sIAAAAAAAAA..." }] },
    },
    duration: 12,
  },
  sampleEntries[3],
  {
    id: "notif-long-sub",
    timestamp: new Date("2026-03-17T10:04:00Z"),
    direction: "notification",
    origin: "server",
    message: {
      jsonrpc: "2.0",
      method: "notifications/resources/updated",
      params: {
        uri: LONG_URI,
        _meta: {
          "io.modelcontextprotocol/subscriptionId":
            "listen:c05df264-ed9c-44a4-a81d-c2d7f3b9e1a0",
        },
      },
    },
  },
];

export const EmbeddedLongTarget: Story = {
  render: (args) => <EmbeddedDemo {...args} />,
  args: { entries: longTargetEntries, embedded: true },
  decorators: [narrowSidebarDecorator],
  play: async ({ canvasElement }) => {
    await expectNoHorizontalOverflow(canvasElement);
  },
};

// Same entries expanded, so the request/response JSON — which repeats the URI —
// is held to the same rule as the header.
export const EmbeddedLongTargetExpanded: Story = {
  render: (args) => <EmbeddedDemo {...args} />,
  args: { entries: longTargetEntries, embedded: true, compact: false },
  decorators: [narrowSidebarDecorator],
  play: async ({ canvasElement }) => {
    await expectNoHorizontalOverflow(canvasElement);
  },
};

// A long log, as a load test leaves it (#2932): only the rows near the
// viewport are mounted, and scrolling to the end mounts the oldest call.
const LONG_LOG_LENGTH = 300;

function longLogEntry(index: number): MessageEntry {
  return {
    id: `load-${index}`,
    timestamp: new Date(Date.UTC(2026, 2, 17, 10, 0, 0, index)),
    direction: "request",
    origin: "client",
    message: {
      jsonrpc: "2.0",
      id: index,
      method: "tools/call",
      params: { name: `echo-${index}`, arguments: { message: "hello" } },
    },
    response: {
      jsonrpc: "2.0",
      id: index,
      result: { content: [{ type: "text", text: "hello" }] },
    },
    duration: 3,
  };
}

const longLog = Array.from({ length: LONG_LOG_LENGTH }, (_, index) =>
  longLogEntry(index),
);

export const EmbeddedLongLog: Story = {
  render: (args) => <EmbeddedDemo {...args} />,
  args: { entries: longLog, embedded: true },
  decorators: [narrowSidebarDecorator],
  play: async ({ canvasElement }) => {
    // Newest first, so the first call is the last row.
    await expectRowsMountNearViewport(canvasElement, "echo-0");
  },
};

// The sidebar panel with live state, so the compact direction filter, the
// overflow menu and expand/collapse all act on the list (#3167).
function EmbeddedDemo(props: ProtocolListPanelProps) {
  const [visibleDirections, setVisibleDirections] = useState({
    client: true,
    server: true,
  });
  const [sortDirection, setSortDirection] =
    useState<SortDirection>("newest-first");
  const [compact, setCompact] = useState(props.compact);
  const [methodFilter, setMethodFilter] = useState(props.methodFilter);
  const [shown, setShown] = useState(props.entries);
  return (
    <ProtocolListPanel
      {...props}
      entries={shown}
      embedded
      visibleDirections={visibleDirections}
      sortDirection={sortDirection}
      onSortChange={setSortDirection}
      compact={compact}
      onToggleCompact={() => setCompact((c) => !c)}
      onClearAll={() => {
        setShown([]);
        setMethodFilter(undefined);
      }}
      methodFilter={methodFilter}
      onMethodFilterChange={setMethodFilter}
      onToggleDirection={(direction, visible) =>
        setVisibleDirections((prev) => ({ ...prev, [direction]: visible }))
      }
      onToggleAllDirections={() =>
        setVisibleDirections((prev) =>
          prev.client && prev.server
            ? { client: false, server: false }
            : { client: true, server: true },
        )
      }
    />
  );
}

export const Embedded: Story = {
  args: { entries: sampleEntries, protocolEra: "legacy" },
  render: (args) => <EmbeddedDemo {...args} />,
  decorators: [narrowSidebarDecorator],
  play: async ({ canvasElement }) => {
    await expectEmbeddedHeaderControls(canvasElement, {
      filterLabel: "Filter messages",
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
    await expectEmbeddedHeaderTitleOnly(canvasElement, "Messages");
  },
};
