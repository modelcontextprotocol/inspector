import { describe, it, expect, vi } from "vitest";
import userEvent from "@testing-library/user-event";
import type { Tool } from "@modelcontextprotocol/client";
import {
  renderWithMantine,
  screen,
  within,
} from "../../../test/renderWithMantine";
import { ToolHintMatrix } from "./ToolHintMatrix";

const inputSchema = { type: "object" } as const;
const tools: Tool[] = [
  { name: "yes", inputSchema, annotations: { readOnlyHint: true } },
  { name: "no", inputSchema, annotations: { readOnlyHint: false } },
  { name: "none", inputSchema },
];

const baseProps = { tools, partial: false, onFilterChange: vi.fn() };

function rowText(hint: string) {
  const row = screen.getByRole("row", { name: new RegExp(`^${hint}`) });
  return within(row)
    .getAllByRole("cell")
    .map((cell) => cell.textContent);
}

describe("ToolHintMatrix", () => {
  it("shows true, false and omitted counts for every hint", () => {
    renderWithMantine(<ToolHintMatrix {...baseProps} />);
    expect(
      screen.getAllByRole("columnheader").map((th) => th.textContent),
    ).toEqual(["Hint", "True", "False", "Omitted"]);
    expect(rowText("readOnlyHint")).toEqual(["1", "1", "1"]);
    expect(rowText("destructiveHint")).toEqual(["0", "0", "3"]);
    expect(rowText("idempotentHint")).toEqual(["0", "0", "3"]);
    expect(rowText("openWorldHint")).toEqual(["0", "0", "3"]);
  });

  it("makes only nonzero counts clickable and emits the cell", async () => {
    const onFilterChange = vi.fn();
    renderWithMantine(
      <ToolHintMatrix {...baseProps} onFilterChange={onFilterChange} />,
    );
    expect(screen.getAllByRole("button")).toHaveLength(6);
    await userEvent.click(
      screen.getByRole("button", { name: "readOnlyHint: omitted, 1 tool" }),
    );
    expect(onFilterChange).toHaveBeenCalledWith({
      hint: "readOnlyHint",
      state: "omitted",
    });
  });

  it("clears the filter from the active cell, even at zero", async () => {
    const onFilterChange = vi.fn();
    renderWithMantine(
      <ToolHintMatrix
        {...baseProps}
        filter={{ hint: "destructiveHint", state: "true" }}
        onFilterChange={onFilterChange}
      />,
    );
    const active = screen.getByRole("button", {
      name: "destructiveHint: true, 0 tools",
    });
    expect(active).toHaveAttribute("aria-pressed", "true");
    await userEvent.click(active);
    expect(onFilterChange).toHaveBeenCalledWith(undefined);
  });

  it("says the counts are partial only while pages remain", () => {
    const { rerender } = renderWithMantine(<ToolHintMatrix {...baseProps} />);
    expect(screen.queryByText(/Loaded tools only/)).not.toBeInTheDocument();
    rerender(<ToolHintMatrix {...baseProps} partial />);
    expect(screen.getByText(/Loaded tools only/)).toBeInTheDocument();
  });
});
