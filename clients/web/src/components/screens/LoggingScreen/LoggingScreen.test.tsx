import { useState } from "react";
import { describe, it, expect, vi } from "vitest";
import userEvent from "@testing-library/user-event";
import { renderWithMantine, screen } from "../../../test/renderWithMantine";
import {
  LoggingScreen,
  type LoggingScreenProps,
  type LogsUiState,
} from "./LoggingScreen";
import { EMPTY_LOGS_UI } from "../screenUiState";

const baseProps = {
  entries: [],
  currentLevel: "info" as const,
  ui: EMPTY_LOGS_UI,
  onUiChange: vi.fn(),
  onSetLevel: vi.fn(),
  onClear: vi.fn(),
  onExport: vi.fn(),
  sortDirection: "newest-first" as const,
  onSortChange: vi.fn(),
};

// LoggingScreen is controlled: filter text + visible-level set live in the
// parent (App) as one `ui` object so they persist across tab navigation
// (#1417). This host holds that state so typing/toggling drives the rendered
// list, mirroring how App owns it. Props passed in override defaults; the
// stateful `ui` wiring is applied last so callers can still observe changes
// via the spied `onUiChange` callback.
function ControlledLoggingScreen(props: Partial<LoggingScreenProps>) {
  const [ui, setUi] = useState<LogsUiState>({ ...EMPTY_LOGS_UI, ...props.ui });
  return (
    <LoggingScreen
      {...baseProps}
      {...props}
      ui={ui}
      onUiChange={(value) => {
        setUi(value);
        props.onUiChange?.(value);
      }}
    />
  );
}

describe("LoggingScreen", () => {
  it("renders the log stream panel", () => {
    renderWithMantine(<LoggingScreen {...baseProps} />);
    expect(screen.getByText("Log Stream")).toBeInTheDocument();
    expect(screen.getByText("No log entries")).toBeInTheDocument();
  });

  it("renders log entries", () => {
    const entries = [
      {
        receivedAt: new Date(),
        params: { level: "info" as const, data: "hello" },
      },
    ];
    renderWithMantine(<LoggingScreen {...baseProps} entries={entries} />);
    expect(screen.getByText("hello")).toBeInTheDocument();
  });

  it("invokes onClear when clear is clicked", async () => {
    const user = userEvent.setup();
    const onClear = vi.fn();
    const entries = [
      { receivedAt: new Date(), params: { level: "info" as const, data: "x" } },
    ];
    renderWithMantine(
      <LoggingScreen {...baseProps} entries={entries} onClear={onClear} />,
    );
    await user.click(screen.getByRole("button", { name: "Clear" }));
    expect(onClear).toHaveBeenCalledTimes(1);
  });

  it("disables Clear / Export when there are no entries", () => {
    renderWithMantine(<LoggingScreen {...baseProps} />);
    expect(screen.getByRole("button", { name: "Clear" })).toBeDisabled();
    expect(screen.getByRole("button", { name: "Export" })).toBeDisabled();
    expect(
      screen.queryByRole("button", { name: "Copy All" }),
    ).not.toBeInTheDocument();
  });

  it("toggles a single level on level button click", async () => {
    const user = userEvent.setup();
    const entries = [
      { receivedAt: new Date(), params: { level: "info" as const, data: "x" } },
    ];
    renderWithMantine(<ControlledLoggingScreen entries={entries} />);
    expect(screen.getByText("x")).toBeInTheDocument();
    const debugButton = screen.getByRole("button", { name: "info" });
    await user.click(debugButton);
    expect(screen.queryByText("x")).not.toBeInTheDocument();
  });

  it("Deselect All hides all entries; Select All restores them", async () => {
    const user = userEvent.setup();
    const entries = [
      { receivedAt: new Date(), params: { level: "info" as const, data: "x" } },
    ];
    renderWithMantine(<ControlledLoggingScreen entries={entries} />);
    await user.click(screen.getByRole("button", { name: "Deselect All" }));
    expect(screen.queryByText("x")).not.toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Select All" }));
    expect(screen.getByText("x")).toBeInTheDocument();
  });

  it("filters log text via the search input", async () => {
    const user = userEvent.setup();
    const entries = [
      {
        receivedAt: new Date(),
        params: { level: "info" as const, data: "alpha" },
      },
      {
        receivedAt: new Date(),
        params: { level: "info" as const, data: "beta" },
      },
    ];
    renderWithMantine(<ControlledLoggingScreen entries={entries} />);
    await user.type(screen.getByPlaceholderText("Search..."), "alpha");
    expect(screen.getByText("alpha")).toBeInTheDocument();
    expect(screen.queryByText("beta")).not.toBeInTheDocument();
  });

  it("invokes onSetLevel via the Set button", async () => {
    const user = userEvent.setup();
    const onSetLevel = vi.fn();
    renderWithMantine(<LoggingScreen {...baseProps} onSetLevel={onSetLevel} />);
    await user.click(screen.getByRole("button", { name: "Set" }));
    expect(onSetLevel).toHaveBeenCalledWith("info");
  });

  it("shows the per-request control instead of the Set button on the modern era (#1629)", () => {
    renderWithMantine(<LoggingScreen {...baseProps} protocolEra="modern" />);
    expect(screen.queryByRole("button", { name: "Set" })).toBeNull();
    expect(screen.getByText("Log Level per Request")).toBeInTheDocument();
  });

  it("forwards the chosen modern level via onSetModernLogLevel", async () => {
    const user = userEvent.setup();
    const onSetModernLogLevel = vi.fn();
    renderWithMantine(
      <LoggingScreen
        {...baseProps}
        protocolEra="modern"
        modernLogLevel={null}
        onSetModernLogLevel={onSetModernLogLevel}
      />,
    );
    await user.click(screen.getAllByDisplayValue("Off (no logs)")[0]);
    const debugOption = await screen.findByRole("option", {
      name: "debug",
      hidden: true,
    });
    await user.click(debugOption);
    expect(onSetModernLogLevel).toHaveBeenCalledWith("debug");
  });

  it("drops the filter sidebar when embedded, keeping the stream", () => {
    renderWithMantine(<LoggingScreen {...baseProps} embedded />);
    expect(screen.getByText("Log Stream")).toBeInTheDocument();
    // The sidebar (LogControls, with its Set button) is not rendered.
    expect(screen.queryByRole("button", { name: "Set" })).toBeNull();
  });

  it("applies the level filter as well as the search text when embedded", () => {
    const entries = [
      {
        receivedAt: new Date(),
        params: { level: "info" as const, data: "hello" },
      },
      {
        receivedAt: new Date(),
        params: { level: "error" as const, data: "hello again" },
      },
    ];
    renderWithMantine(
      <LoggingScreen
        {...baseProps}
        entries={entries}
        ui={{
          ...EMPTY_LOGS_UI,
          // The compact filter carries the level filter into the column (#3167).
          visibleLevels: { ...EMPTY_LOGS_UI.visibleLevels, info: false },
          filterText: "hello",
        }}
        embedded
      />,
    );
    expect(screen.queryByText("hello")).toBeNull();
    expect(screen.getByText("hello again")).toBeInTheDocument();
  });

  it("toggles a level from the column's compact filter (#3167)", async () => {
    const user = userEvent.setup();
    const onUiChange = vi.fn();
    // An entry to filter: an empty panel shows no compact filter (#3238).
    renderWithMantine(
      <LoggingScreen
        {...baseProps}
        entries={[
          {
            receivedAt: new Date(),
            params: { level: "info" as const, data: "x" },
          },
        ]}
        onUiChange={onUiChange}
        embedded
      />,
    );
    await user.click(screen.getByRole("button", { name: "Filter log levels" }));
    await user.click(await screen.findByRole("option", { name: "debug" }));
    expect(onUiChange).toHaveBeenLastCalledWith({
      ...EMPTY_LOGS_UI,
      visibleLevels: { ...EMPTY_LOGS_UI.visibleLevels, debug: false },
    });
    await user.click(screen.getByRole("option", { name: "Deselect All" }));
    expect(onUiChange).toHaveBeenCalledTimes(2);
  });

  it("hides entries not matching the column search when embedded", () => {
    const entries = [
      {
        receivedAt: new Date(),
        params: { level: "info" as const, data: "hello" },
      },
    ];
    renderWithMantine(
      <LoggingScreen
        {...baseProps}
        entries={entries}
        ui={{ ...EMPTY_LOGS_UI, filterText: "zzz-no-match" }}
        embedded
      />,
    );
    expect(screen.queryByText("hello")).toBeNull();
  });
});
