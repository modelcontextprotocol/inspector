/**
 * Tests for `useTerminalDimensions` (`src/hooks/useTerminalDimensions.ts`,
 * #3145): stdout's size when it reports one, the fallbacks when it does not,
 * and a fresh read on `resize`.
 */
import React from "react";
import { afterEach, describe, it, expect, vi } from "vitest";
import { Text } from "ink";
import { render } from "./helpers/renderTui";
import { useTerminalDimensions } from "../src/hooks/useTerminalDimensions.js";

function Harness({ width, height }: { width: number; height: number }) {
  const d = useTerminalDimensions(width, height);
  return <Text>{`${d.width}x${d.height}`}</Text>;
}

const original = {
  columns: process.stdout.columns,
  rows: process.stdout.rows,
};

function setStdoutSize(columns: number | undefined, rows: number | undefined) {
  Object.defineProperty(process.stdout, "columns", {
    value: columns,
    configurable: true,
    writable: true,
  });
  Object.defineProperty(process.stdout, "rows", {
    value: rows,
    configurable: true,
    writable: true,
  });
}

afterEach(() => {
  setStdoutSize(original.columns, original.rows);
});

describe("useTerminalDimensions", () => {
  it("falls back to the passed size when stdout reports none", async () => {
    setStdoutSize(undefined, undefined);
    const { lastFrame, unmount } = render(<Harness width={40} height={12} />);
    await vi.waitFor(() => expect(lastFrame()).toContain("40x12"));
    unmount();
  });

  it("reads stdout's size and re-reads it on resize", async () => {
    setStdoutSize(100, 30);
    const { lastFrame, unmount } = render(<Harness width={40} height={12} />);
    await vi.waitFor(() => expect(lastFrame()).toContain("100x30"));
    setStdoutSize(120, 40);
    process.stdout.emit("resize");
    await vi.waitFor(() => expect(lastFrame()).toContain("120x40"));
    unmount();
  });
});
