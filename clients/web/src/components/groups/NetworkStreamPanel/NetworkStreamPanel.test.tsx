import { describe, it, expect, vi } from "vitest";
import userEvent from "@testing-library/user-event";
import type { FetchRequestEntry } from "@inspector/core/mcp/types.js";
import {
  renderWithMantine,
  screen,
  waitFor,
} from "../../../test/renderWithMantine";
import { NetworkStreamPanel } from "./NetworkStreamPanel";

const entry: FetchRequestEntry = {
  id: "n-1",
  timestamp: new Date("2026-03-17T10:00:00Z"),
  method: "POST",
  url: "https://example.com/mcp",
  requestHeaders: {
    authorization: "Bearer abc",
    "content-type": "application/json",
  },
  requestBody: '{"jsonrpc":"2.0","method":"initialize","id":1}',
  responseStatus: 200,
  responseStatusText: "OK",
  responseHeaders: { "content-type": "application/json" },
  responseBody: '{"jsonrpc":"2.0","id":1,"result":{}}',
  category: "transport",
};

const baseProps = {
  entries: [entry],
  filterText: "",
  visibleCategories: { auth: true, transport: true, discovery: true } as const,
  onClear: vi.fn(),
  onExport: vi.fn(),
  sortDirection: "newest-first" as const,
  onSortChange: vi.fn(),
  compact: true,
  onToggleCompact: vi.fn(),
};

describe("NetworkStreamPanel", () => {
  it("renders entries when present", () => {
    renderWithMantine(<NetworkStreamPanel {...baseProps} />);
    expect(screen.getByText("https://example.com/mcp")).toBeInTheDocument();
    expect(screen.getByText("Requests (1)")).toBeInTheDocument();
  });

  it("renders the empty state when filters hide everything", () => {
    renderWithMantine(
      <NetworkStreamPanel
        {...baseProps}
        visibleCategories={{ auth: false, transport: false, discovery: false }}
      />,
    );
    expect(screen.getByText("No network requests")).toBeInTheDocument();
  });

  it("filters entries by search text", () => {
    renderWithMantine(<NetworkStreamPanel {...baseProps} filterText="oauth" />);
    expect(screen.getByText("No network requests")).toBeInTheDocument();
  });

  it("filters entries by URL match", () => {
    renderWithMantine(
      <NetworkStreamPanel {...baseProps} filterText="example.com" />,
    );
    expect(screen.getByText("https://example.com/mcp")).toBeInTheDocument();
  });

  it("matches against header keys and values", () => {
    renderWithMantine(
      <NetworkStreamPanel {...baseProps} filterText="content-type" />,
    );
    expect(screen.getByText("https://example.com/mcp")).toBeInTheDocument();
  });

  it("matches against the request body", () => {
    renderWithMantine(
      <NetworkStreamPanel {...baseProps} filterText="initialize" />,
    );
    expect(screen.getByText("https://example.com/mcp")).toBeInTheDocument();
  });

  it("matches against the response body", () => {
    renderWithMantine(
      <NetworkStreamPanel {...baseProps} filterText="jsonrpc" />,
    );
    expect(screen.getByText("https://example.com/mcp")).toBeInTheDocument();
  });

  it("matches against responseStatusText", () => {
    renderWithMantine(<NetworkStreamPanel {...baseProps} filterText="ok" />);
    expect(screen.getByText("https://example.com/mcp")).toBeInTheDocument();
  });

  it("does not match across field boundaries", () => {
    // The method "POST" ends with "ST"; the URL begins with "https". A
    // search for "sthttps" used to match because we joined fields with
    // spaces and ran .includes on the joined string. Should not match.
    renderWithMantine(
      <NetworkStreamPanel {...baseProps} filterText="sthttps" />,
    );
    expect(screen.getByText("No network requests")).toBeInTheDocument();
  });

  it("is case-insensitive", () => {
    renderWithMantine(
      <NetworkStreamPanel {...baseProps} filterText="CONTENT-TYPE" />,
    );
    expect(screen.getByText("https://example.com/mcp")).toBeInTheDocument();
  });

  it("invokes onClear and onExport", async () => {
    const user = userEvent.setup();
    const onClear = vi.fn();
    const onExport = vi.fn();
    renderWithMantine(
      <NetworkStreamPanel
        {...baseProps}
        onClear={onClear}
        onExport={onExport}
      />,
    );
    await user.click(screen.getByRole("button", { name: "Clear" }));
    await user.click(screen.getByRole("button", { name: "Export" }));
    expect(onClear).toHaveBeenCalledTimes(1);
    expect(onExport).toHaveBeenCalledTimes(1);
  });

  it("disables Clear / Export when there are no entries at all", () => {
    renderWithMantine(<NetworkStreamPanel {...baseProps} entries={[]} />);
    expect(screen.getByRole("button", { name: "Clear" })).toBeDisabled();
    expect(screen.getByRole("button", { name: "Export" })).toBeDisabled();
  });

  it("renders entries collapsed when compact is true", () => {
    renderWithMantine(<NetworkStreamPanel {...baseProps} compact />);
    expect(screen.getByRole("button", { name: "Expand" })).toBeInTheDocument();
  });

  it("renders entries expanded when compact is false", () => {
    renderWithMantine(<NetworkStreamPanel {...baseProps} compact={false} />);
    expect(
      screen.getByRole("button", { name: "Collapse" }),
    ).toBeInTheDocument();
  });

  it("invokes onToggleCompact when the ListToggle is clicked", async () => {
    const user = userEvent.setup();
    const onToggleCompact = vi.fn();
    renderWithMantine(
      <NetworkStreamPanel {...baseProps} onToggleCompact={onToggleCompact} />,
    );
    await user.click(screen.getByRole("button", { name: "Expand all" }));
    expect(onToggleCompact).toHaveBeenCalledTimes(1);
  });

  it("renders entries newest-first by default", () => {
    const older: FetchRequestEntry = {
      ...entry,
      id: "older",
      url: "https://example.com/older",
      timestamp: new Date("2026-03-17T09:00:00Z"),
    };
    const newer: FetchRequestEntry = {
      ...entry,
      id: "newer",
      url: "https://example.com/newer",
      timestamp: new Date("2026-03-17T11:00:00Z"),
    };
    renderWithMantine(
      <NetworkStreamPanel {...baseProps} entries={[older, newer]} />,
    );
    const urls = screen.getAllByText(/example\.com\//);
    expect(urls[0]).toHaveTextContent("https://example.com/newer");
    expect(urls[urls.length - 1]).toHaveTextContent(
      "https://example.com/older",
    );
  });

  it("reorders entries when sortDirection is oldest-first", () => {
    const older: FetchRequestEntry = {
      ...entry,
      id: "older",
      url: "https://example.com/older",
      timestamp: new Date("2026-03-17T09:00:00Z"),
    };
    const newer: FetchRequestEntry = {
      ...entry,
      id: "newer",
      url: "https://example.com/newer",
      timestamp: new Date("2026-03-17T11:00:00Z"),
    };
    renderWithMantine(
      <NetworkStreamPanel
        {...baseProps}
        entries={[newer, older]}
        sortDirection="oldest-first"
      />,
    );
    const urls = screen.getAllByText(/example\.com\//);
    expect(urls[0]).toHaveTextContent("https://example.com/older");
    expect(urls[urls.length - 1]).toHaveTextContent(
      "https://example.com/newer",
    );
  });

  it("invokes onSortChange when the user picks a new sort", async () => {
    const user = userEvent.setup();
    const onSortChange = vi.fn();
    renderWithMantine(
      <NetworkStreamPanel {...baseProps} onSortChange={onSortChange} />,
    );
    await user.click(
      screen.getByRole("textbox", { name: "Network sort direction" }),
    );
    await user.click(await screen.findByText("Oldest First"));
    expect(onSortChange).toHaveBeenCalledWith("oldest-first");
  });

  // The rows are memoized and reach the parent's callback through a stable
  // stand-in (#2928); the reveal must still report back to the latest one.
  it("reports a completed reveal to the latest onRevealComplete", async () => {
    const first = vi.fn();
    const latest = vi.fn();
    const { rerender } = renderWithMantine(
      <NetworkStreamPanel {...baseProps} onRevealComplete={first} />,
    );
    rerender(
      <NetworkStreamPanel
        {...baseProps}
        revealId="n-1"
        onRevealComplete={latest}
      />,
    );

    await waitFor(() => expect(latest).toHaveBeenCalledTimes(1));
    expect(first).not.toHaveBeenCalled();
  });

  describe("embedded in the monitoring sidebar (#3167)", () => {
    const authEntry: FetchRequestEntry = {
      ...entry,
      id: "n-2",
      url: "https://example.com/oauth/token",
      category: "auth",
    };

    it("applies the category filter, with expand/collapse in the title row and the menu beside the filter (#3238)", () => {
      renderWithMantine(
        <NetworkStreamPanel
          {...baseProps}
          entries={[entry, authEntry]}
          visibleCategories={{ auth: true, transport: false, discovery: false }}
          embedded
        />,
      );
      expect(screen.getByText("Requests (1)")).toBeInTheDocument();
      const toggle = screen.getByRole("button", { name: "Expand all" });
      const filterRow = screen.getByRole("button", {
        name: "Filter request categories",
      }).parentElement;
      expect(filterRow).not.toContainElement(toggle);
      expect(
        toggle.compareDocumentPosition(filterRow as Node) &
          Node.DOCUMENT_POSITION_FOLLOWING,
      ).toBeTruthy();
      expect(filterRow?.lastElementChild).toBe(
        screen.getByRole("button", { name: "More actions" }),
      );
      expect(screen.queryByRole("button", { name: "Export" })).toBeNull();
    });

    it("forwards the compact filter's toggles", async () => {
      const user = userEvent.setup();
      const onToggleCategory = vi.fn();
      const onToggleAllCategories = vi.fn();
      renderWithMantine(
        <NetworkStreamPanel
          {...baseProps}
          embedded
          onToggleCategory={onToggleCategory}
          onToggleAllCategories={onToggleAllCategories}
        />,
      );
      await user.click(
        screen.getByRole("button", { name: "Filter request categories" }),
      );
      await user.click(await screen.findByRole("option", { name: "auth" }));
      expect(onToggleCategory).toHaveBeenCalledWith("auth", false);
      await user.click(screen.getByRole("option", { name: "Deselect All" }));
      expect(onToggleAllCategories).toHaveBeenCalledTimes(1);
    });

    // The count is the total: a filter that hides every request keeps the
    // filter and menu (so it can be undone) but has no rows to expand.
    it("tolerates a filter click with no handlers wired, and hides only the toggle when the filter hides everything", async () => {
      const user = userEvent.setup();
      renderWithMantine(
        <NetworkStreamPanel
          {...baseProps}
          visibleCategories={{
            auth: false,
            transport: false,
            discovery: false,
          }}
          embedded
        />,
      );
      expect(screen.queryByRole("button", { name: "Expand all" })).toBeNull();
      await user.click(
        screen.getByRole("button", { name: "Filter request categories" }),
      );
      await user.click(await screen.findByRole("option", { name: "auth" }));
      await user.click(screen.getByRole("option", { name: "Select All" }));
      await user.click(screen.getByRole("button", { name: "More actions" }));
      expect(
        await screen.findByRole("menuitem", { name: "Clear" }),
      ).toBeEnabled();
    });

    // #3238: with nothing captured, the header is the title alone.
    it("shows the title alone with no entries", () => {
      renderWithMantine(
        <NetworkStreamPanel {...baseProps} entries={[]} embedded />,
      );
      expect(screen.getByText("Requests (0)")).toBeInTheDocument();
      expect(screen.queryAllByRole("button")).toHaveLength(0);
    });
  });
});
