import { useState } from "react";
import type { ComponentProps } from "react";
import type { Meta, StoryObj } from "@storybook/react-vite";
import { expect, fn, userEvent, within } from "storybook/test";
import type { StderrLogEntry } from "../../../../../../core/mcp/types.js";
import { ConsoleScreen } from "./ConsoleScreen";
import type { SortDirection } from "../../elements/SortToggle/SortToggle";
import { EMPTY_CONSOLE_UI } from "../screenUiState";
import { expectNoHorizontalOverflow } from "../../../test/scrollAreaStoryAssertions";
import { narrowSidebarDecorator } from "../../../test/narrowSidebarDecorator";

// ConsoleScreen is controlled (the search text lives in the parent as `ui` —
// see #1417). This wrapper holds that state so the play-driven search actually
// filters entries, mirroring how App owns the state.
function StatefulConsoleScreen(args: ComponentProps<typeof ConsoleScreen>) {
  const [ui, setUi] = useState({ ...EMPTY_CONSOLE_UI, ...args.ui });
  return <ConsoleScreen {...args} ui={ui} onUiChange={setUi} />;
}

const meta: Meta<typeof ConsoleScreen> = {
  title: "Screens/ConsoleScreen",
  component: ConsoleScreen,
  parameters: { layout: "fullscreen" },
  args: {
    onClear: fn(),
    onExport: fn(),
    ui: EMPTY_CONSOLE_UI,
    onUiChange: fn(),
    sortDirection: "newest-first",
    onSortChange: fn(),
  },
  render: (args) => <StatefulConsoleScreen {...args} />,
};

export default meta;
type Story = StoryObj<typeof ConsoleScreen>;

const sampleEntries: StderrLogEntry[] = [
  {
    timestamp: new Date("2026-03-17T10:00:00Z"),
    message: "Starting MCP time server…",
  },
  {
    timestamp: new Date("2026-03-17T10:00:01Z"),
    message:
      'Traceback (most recent call last):\n  File "<frozen runpy>", line 198, in _run_module_as_main',
  },
  {
    timestamp: new Date("2026-03-17T10:00:01Z"),
    message: "ModuleNotFoundError: No module named 'mcp_server_time'",
  },
];

export const WithEntries: Story = {
  args: {
    entries: sampleEntries,
  },
};

export const Empty: Story = {
  args: {
    entries: [],
  },
};

export const FilterBySearch: Story = {
  args: {
    entries: sampleEntries,
  },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    // Both the startup line and the error are visible initially.
    await expect(
      canvas.getByText("Starting MCP time server…"),
    ).toBeInTheDocument();
    // Searching for the error text hides the unrelated startup line.
    await userEvent.type(
      canvas.getByPlaceholderText("Search..."),
      "ModuleNotFound",
    );
    await expect(
      canvas.queryByText("Starting MCP time server…"),
    ).not.toBeInTheDocument();
    await expect(
      canvas.getByText(
        "ModuleNotFoundError: No module named 'mcp_server_time'",
      ),
    ).toBeInTheDocument();
  },
};

// A long unbroken stderr token in the sidebar must wrap inside the line, never
// widen the list (#2675).
export const EmbeddedLongContent: Story = {
  args: {
    embedded: true,
    entries: [
      ...sampleEntries,
      {
        timestamp: new Date("2026-03-17T10:00:02Z"),
        message:
          "FileNotFoundError: /usr/local/lib/python3.12/site-packages/mcp_server_time/resources/minted/c05df264-ed9c-44a4-a81d-c2d7f3b9e1a0.gz",
      },
    ],
  },
  decorators: [narrowSidebarDecorator],
  play: async ({ canvasElement }) => {
    await expectNoHorizontalOverflow(canvasElement);
  },
};

// The sidebar panel with live state, so the overflow menu's sort and Clear act
// on the list (#3237).
function EmbeddedDemo(args: ComponentProps<typeof ConsoleScreen>) {
  const [sortDirection, setSortDirection] =
    useState<SortDirection>("newest-first");
  const [shown, setShown] = useState(args.entries);
  return (
    <StatefulConsoleScreen
      {...args}
      embedded
      entries={shown}
      sortDirection={sortDirection}
      onSortChange={setSortDirection}
      onClear={() => setShown([])}
    />
  );
}

// Sort, Clear and Export sit in the title row's overflow menu; Console has no
// compact filter, so the title row is the whole header.
export const Embedded: Story = {
  args: { entries: sampleEntries },
  render: (args) => <EmbeddedDemo {...args} />,
  decorators: [narrowSidebarDecorator],
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await userEvent.click(canvas.getByRole("button", { name: "More actions" }));
    // The menu renders in a portal outside the story's canvas.
    const body = within(canvasElement.ownerDocument.body);
    await expect(
      await body.findByRole("menuitem", { name: "Clear" }),
    ).toBeEnabled();
    await expect(body.getByRole("menuitem", { name: "Export" })).toBeEnabled();
  },
};

// The sidebar panel with nothing captured yet: the menu's Clear and Export are
// disabled.
export const EmbeddedEmpty: Story = {
  args: { entries: [] },
  render: (args) => <EmbeddedDemo {...args} />,
  decorators: [narrowSidebarDecorator],
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await userEvent.click(canvas.getByRole("button", { name: "More actions" }));
    const body = within(canvasElement.ownerDocument.body);
    await expect(
      await body.findByRole("menuitem", { name: "Clear" }),
    ).toBeDisabled();
    await expect(body.getByRole("menuitem", { name: "Export" })).toBeDisabled();
  },
};
