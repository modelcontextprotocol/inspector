import { describe, it, expect, vi } from "vitest";
import userEvent from "@testing-library/user-event";
import type { LoggingLevel } from "@modelcontextprotocol/client";
import { renderWithMantine, screen } from "../../../test/renderWithMantine";
import { LogStreamPanel } from "./LogStreamPanel";
import type { LogEntryData } from "../../elements/LogEntry/LogEntry";
import { unserializableValue } from "../../../test/fixtures/nestedJson";

const allVisible: Record<LoggingLevel, boolean> = {
  debug: true,
  info: true,
  notice: true,
  warning: true,
  error: true,
  critical: true,
  alert: true,
  emergency: true,
};

const entries: LogEntryData[] = [
  {
    receivedAt: new Date("2026-03-17T10:00:00Z"),
    params: { level: "info", data: "Server started", logger: "main" },
  },
  {
    receivedAt: new Date("2026-03-17T10:00:01Z"),
    params: { level: "error", data: "Failed to read", logger: "resources" },
  },
  {
    receivedAt: new Date("2026-03-17T10:00:02Z"),
    params: { level: "debug", data: "Loading config" },
  },
  {
    receivedAt: new Date("2026-03-17T10:00:03Z"),
    params: { level: "warning", data: { code: 42, msg: "deprecated" } },
  },
  {
    receivedAt: new Date("2026-03-17T10:00:04Z"),
    params: { level: "info", data: null },
  },
];

const baseProps = {
  entries,
  filterText: "",
  visibleLevels: allVisible,
  onClear: vi.fn(),
  onExport: vi.fn(),
  sortDirection: "newest-first" as const,
  onSortChange: vi.fn(),
};

describe("LogStreamPanel", () => {
  it("renders the title and toolbar buttons", () => {
    renderWithMantine(<LogStreamPanel {...baseProps} />);
    expect(screen.getByText("Log Stream")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Clear" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Export" })).toBeInTheDocument();
    expect(
      screen.queryByRole("button", { name: "Copy All" }),
    ).not.toBeInTheDocument();
  });

  it("renders log entries when provided", () => {
    renderWithMantine(<LogStreamPanel {...baseProps} />);
    expect(screen.getByText("Server started")).toBeInTheDocument();
    expect(screen.getByText("Failed to read")).toBeInTheDocument();
    expect(screen.getByText("Loading config")).toBeInTheDocument();
  });

  it("serializes object data as JSON", () => {
    renderWithMantine(<LogStreamPanel {...baseProps} />);
    expect(
      screen.getByText('{"code":42,"msg":"deprecated"}'),
    ).toBeInTheDocument();
  });

  it("renders empty state when there are no entries", () => {
    renderWithMantine(<LogStreamPanel {...baseProps} entries={[]} />);
    expect(screen.getByText("No log entries")).toBeInTheDocument();
  });

  it("renders empty state when all entries are filtered out", () => {
    const hideAll: Record<LoggingLevel, boolean> = {
      debug: false,
      info: false,
      notice: false,
      warning: false,
      error: false,
      critical: false,
      alert: false,
      emergency: false,
    };
    renderWithMantine(
      <LogStreamPanel {...baseProps} visibleLevels={hideAll} />,
    );
    expect(screen.getByText("No log entries")).toBeInTheDocument();
  });

  it("filters entries by visibleLevels", () => {
    const onlyError: Record<LoggingLevel, boolean> = {
      debug: false,
      info: false,
      notice: false,
      warning: false,
      error: true,
      critical: false,
      alert: false,
      emergency: false,
    };
    renderWithMantine(
      <LogStreamPanel {...baseProps} visibleLevels={onlyError} />,
    );
    expect(screen.getByText("Failed to read")).toBeInTheDocument();
    expect(screen.queryByText("Server started")).not.toBeInTheDocument();
    expect(screen.queryByText("Loading config")).not.toBeInTheDocument();
  });

  it("filters entries by filterText against the data", () => {
    renderWithMantine(<LogStreamPanel {...baseProps} filterText="server" />);
    expect(screen.getByText("Server started")).toBeInTheDocument();
    expect(screen.queryByText("Failed to read")).not.toBeInTheDocument();
  });

  it("filters entries by filterText against the logger name", () => {
    renderWithMantine(<LogStreamPanel {...baseProps} filterText="resources" />);
    expect(screen.getByText("Failed to read")).toBeInTheDocument();
    expect(screen.queryByText("Server started")).not.toBeInTheDocument();
  });

  it("filters entries by filterText against the level", () => {
    renderWithMantine(<LogStreamPanel {...baseProps} filterText="debug" />);
    expect(screen.getByText("Loading config")).toBeInTheDocument();
    expect(screen.queryByText("Failed to read")).not.toBeInTheDocument();
  });

  it("invokes onClear when Clear is clicked", async () => {
    const user = userEvent.setup();
    const onClear = vi.fn();
    renderWithMantine(<LogStreamPanel {...baseProps} onClear={onClear} />);
    await user.click(screen.getByRole("button", { name: "Clear" }));
    expect(onClear).toHaveBeenCalledTimes(1);
  });

  it("invokes onExport when Export is clicked", async () => {
    const user = userEvent.setup();
    const onExport = vi.fn();
    renderWithMantine(<LogStreamPanel {...baseProps} onExport={onExport} />);
    await user.click(screen.getByRole("button", { name: "Export" }));
    expect(onExport).toHaveBeenCalledTimes(1);
  });

  it("renders entries newest-first by default", () => {
    renderWithMantine(<LogStreamPanel {...baseProps} />);
    const items = screen.getAllByText(
      /Server started|Failed to read|Loading config|deprecated/,
    );
    // Newest receivedAt is the warning entry; oldest is "Server started".
    expect(items[0]).toHaveTextContent('{"code":42,"msg":"deprecated"}');
    expect(items[items.length - 1]).toHaveTextContent("Server started");
  });

  it("reorders entries when sortDirection is oldest-first", () => {
    renderWithMantine(
      <LogStreamPanel {...baseProps} sortDirection="oldest-first" />,
    );
    const items = screen.getAllByText(
      /Server started|Failed to read|Loading config|deprecated/,
    );
    expect(items[0]).toHaveTextContent("Server started");
    expect(items[items.length - 1]).toHaveTextContent(
      '{"code":42,"msg":"deprecated"}',
    );
  });

  it("invokes onSortChange when the user picks a new sort", async () => {
    const user = userEvent.setup();
    const onSortChange = vi.fn();
    renderWithMantine(
      <LogStreamPanel {...baseProps} onSortChange={onSortChange} />,
    );
    await user.click(
      screen.getByRole("textbox", { name: "Logs sort direction" }),
    );
    await user.click(await screen.findByText("Oldest First"));
    expect(onSortChange).toHaveBeenCalledWith("oldest-first");
  });

  describe("embedded in the monitoring sidebar (#3167)", () => {
    it("applies the level filter and moves sort/clear/export to the menu", async () => {
      const user = userEvent.setup();
      const onClear = vi.fn();
      const onExport = vi.fn();
      const onSortChange = vi.fn();
      renderWithMantine(
        <LogStreamPanel
          {...baseProps}
          visibleLevels={{ ...allVisible, error: false }}
          onClear={onClear}
          onExport={onExport}
          onSortChange={onSortChange}
          embedded
        />,
      );
      expect(screen.queryByText("Failed to read")).toBeNull();
      expect(screen.getByText("Loading config")).toBeInTheDocument();
      // No header buttons: they live in the overflow menu, at the right of
      // the filter's row (#3238).
      expect(screen.queryByRole("button", { name: "Clear" })).toBeNull();
      const filterRow = screen.getByRole("button", {
        name: "Filter log levels",
      }).parentElement;
      expect(filterRow?.lastElementChild).toBe(
        screen.getByRole("button", { name: "More actions" }),
      );
      await user.click(screen.getByRole("button", { name: "More actions" }));
      await user.click(
        await screen.findByRole("menuitem", { name: "Oldest First" }),
      );
      expect(onSortChange).toHaveBeenCalledWith("oldest-first");
      await user.click(screen.getByRole("button", { name: "More actions" }));
      await user.click(await screen.findByRole("menuitem", { name: "Clear" }));
      expect(onClear).toHaveBeenCalled();
      await user.click(screen.getByRole("button", { name: "More actions" }));
      await user.click(await screen.findByRole("menuitem", { name: "Export" }));
      expect(onExport).toHaveBeenCalled();
    });

    it("forwards the compact filter's toggles", async () => {
      const user = userEvent.setup();
      const onToggleLevel = vi.fn();
      const onToggleAllLevels = vi.fn();
      renderWithMantine(
        <LogStreamPanel
          {...baseProps}
          embedded
          onToggleLevel={onToggleLevel}
          onToggleAllLevels={onToggleAllLevels}
        />,
      );
      await user.click(
        screen.getByRole("button", { name: "Filter log levels" }),
      );
      await user.click(await screen.findByRole("option", { name: "warning" }));
      expect(onToggleLevel).toHaveBeenCalledWith("warning", false);
      await user.click(screen.getByRole("option", { name: "Deselect All" }));
      expect(onToggleAllLevels).toHaveBeenCalledTimes(1);
    });

    it("tolerates a filter click with no handlers wired", async () => {
      const user = userEvent.setup();
      renderWithMantine(<LogStreamPanel {...baseProps} embedded />);
      await user.click(
        screen.getByRole("button", { name: "Filter log levels" }),
      );
      await user.click(await screen.findByRole("option", { name: "info" }));
      await user.click(screen.getByRole("option", { name: "Deselect All" }));
      expect(
        screen.getByRole("button", { name: "Filter log levels" }),
      ).toHaveTextContent("All");
    });

    // #3238: with nothing logged there is nothing to filter, sort, clear or
    // export, so the header is the title alone.
    it("shows the title alone with no entries", () => {
      renderWithMantine(
        <LogStreamPanel {...baseProps} entries={[]} embedded />,
      );
      expect(screen.getByText("Log Stream")).toBeInTheDocument();
      expect(screen.queryByRole("button", { name: "More actions" })).toBeNull();
      expect(
        screen.queryByRole("button", { name: "Filter log levels" }),
      ).toBeNull();
    });

    // The count is the total: a filter that hides every entry keeps its
    // controls, or it could not be undone.
    it("keeps the filter and menu when the level filter hides every entry", () => {
      const noneVisible = Object.fromEntries(
        Object.keys(allVisible).map((level) => [level, false]),
      ) as Record<LoggingLevel, boolean>;
      renderWithMantine(
        <LogStreamPanel {...baseProps} visibleLevels={noneVisible} embedded />,
      );
      expect(screen.queryByText("Loading config")).toBeNull();
      expect(
        screen.getByRole("button", { name: "Filter log levels" }),
      ).toBeInTheDocument();
      expect(
        screen.getByRole("button", { name: "More actions" }),
      ).toBeInTheDocument();
    });
  });

  it("searches past an entry whose data cannot be serialized", () => {
    const deep: LogEntryData = {
      receivedAt: new Date("2026-03-17T10:00:05Z"),
      params: {
        level: "info",
        data: unserializableValue(),
        logger: "deep-logger",
      },
    };
    const props = { ...baseProps, entries: [...entries, deep] };
    const { rerender } = renderWithMantine(
      <LogStreamPanel {...props} filterText="server started" />,
    );
    expect(screen.getByText("Server started")).toBeInTheDocument();
    expect(screen.queryByText("[deep-logger]")).toBeNull();
    // Its other fields stay searchable.
    rerender(<LogStreamPanel {...props} filterText="deep-logger" />);
    expect(screen.getByText("[deep-logger]")).toBeInTheDocument();
  });
});
