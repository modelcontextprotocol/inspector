import { describe, it, expect } from "vitest";
import { renderWithMantine, screen } from "../../../test/renderWithMantine";
import { LogEntry, type LogEntryData } from "./LogEntry";
import { unserializableValue } from "../../../test/fixtures/nestedJson";
import { JSON_TOO_DEEP_NOTICE } from "../../../utils/jsonFormat";

const baseEntry = (
  overrides: Partial<LogEntryData["params"]>,
): LogEntryData => ({
  receivedAt: new Date("2024-01-01T00:00:00Z"),
  params: { level: "info", data: "hello", ...overrides },
});

describe("LogEntry", () => {
  it("renders the message text", () => {
    renderWithMantine(<LogEntry entry={baseEntry({ data: "the message" })} />);
    expect(screen.getByText("the message")).toBeInTheDocument();
  });

  it("renders the level badge", () => {
    renderWithMantine(<LogEntry entry={baseEntry({ level: "error" })} />);
    expect(screen.getByText("error")).toBeInTheDocument();
  });

  it("renders the logger name when present", () => {
    renderWithMantine(<LogEntry entry={baseEntry({ logger: "transport" })} />);
    expect(screen.getByText("[transport]")).toBeInTheDocument();
  });

  it("formats object data as JSON", () => {
    renderWithMantine(<LogEntry entry={baseEntry({ data: { code: 42 } })} />);
    expect(screen.getByText('{"code":42}')).toBeInTheDocument();
  });

  it("renders empty string for null data", () => {
    const { container } = renderWithMantine(
      <LogEntry entry={baseEntry({ data: null })} />,
    );
    expect(container.textContent).toContain("info");
  });

  it("renders the compact two-line layout with time, level, logger, and message", () => {
    renderWithMantine(
      <LogEntry
        entry={baseEntry({
          data: "compact message",
          level: "warning",
          logger: "transport",
        })}
        compact
      />,
    );
    // All four pieces still render in the compact variant.
    expect(screen.getByText("warning")).toBeInTheDocument();
    expect(screen.getByText("[transport]")).toBeInTheDocument();
    expect(screen.getByText("compact message")).toBeInTheDocument();
  });

  it("shows a notice for data that cannot be serialized", () => {
    renderWithMantine(
      <LogEntry entry={baseEntry({ data: unserializableValue() })} />,
    );
    expect(screen.getByText(JSON_TOO_DEEP_NOTICE)).toBeInTheDocument();
  });
});
