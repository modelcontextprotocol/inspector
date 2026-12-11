import { describe, it, expect, vi } from "vitest";
import { Button } from "@mantine/core";
import { renderWithMantine, screen } from "../../../test/renderWithMantine";
import { EmbeddedPanelHeader } from "./EmbeddedPanelHeader";

const menu = {
  sortDirection: "newest-first" as const,
  onSortChange: vi.fn(),
  onClear: vi.fn(),
  onExport: vi.fn(),
  canClear: true,
  canExport: true,
};

const filterGroups = [
  {
    kind: "multi" as const,
    label: "Level",
    options: [{ value: "info", label: "info", color: "blue" }],
    selected: { info: true },
    onToggle: vi.fn(),
    onToggleAll: vi.fn(),
  },
];

// The row holding the heading: `heading` is a bare span here, so its parent.
function titleRow(text: string): HTMLElement {
  const row = screen.getByText(text).parentElement;
  if (!row) throw new Error(`no row around "${text}"`);
  return row;
}

describe("EmbeddedPanelHeader", () => {
  it("renders the heading, overflow menu, filter and list toggle", () => {
    renderWithMantine(
      <EmbeddedPanelHeader
        heading={<span>Log Stream</span>}
        filterLabel="Filter log levels"
        filterGroups={filterGroups}
        menu={menu}
        listToggle={<Button>Expand all</Button>}
      />,
    );
    expect(screen.getByText("Log Stream")).toBeInTheDocument();
    expect(
      screen.getByRole("button", { name: "More actions" }),
    ).toBeInTheDocument();
    expect(
      screen.getByRole("button", { name: "Filter log levels" }),
    ).toBeInTheDocument();
    expect(
      screen.getByRole("button", { name: "Expand all" }),
    ).toBeInTheDocument();
  });

  // #3238: the toggle, used most, takes the title row's right; the menu, used
  // least, takes the right of the row below, opposite the filter.
  it("puts the list toggle in the title row and the menu opposite the filter", () => {
    renderWithMantine(
      <EmbeddedPanelHeader
        heading={<span>Log Stream</span>}
        filterLabel="Filter log levels"
        filterGroups={filterGroups}
        menu={menu}
        listToggle={<Button>Expand all</Button>}
      />,
    );
    const row = titleRow("Log Stream");
    const toggle = screen.getByRole("button", { name: "Expand all" });
    const filter = screen.getByRole("button", { name: "Filter log levels" });
    const overflow = screen.getByRole("button", { name: "More actions" });

    expect(row).toContainElement(toggle);
    expect(row).not.toContainElement(overflow);
    const controlsRow = row.nextElementSibling;
    expect(controlsRow).toContainElement(filter);
    expect(overflow.parentElement).toBe(controlsRow);
    expect(controlsRow?.firstElementChild).toBe(filter);
    expect(controlsRow?.lastElementChild).toBe(overflow);
  });

  it("keeps the menu opposite the filter when there is no list toggle", () => {
    renderWithMantine(
      <EmbeddedPanelHeader
        heading={<span>Log Stream</span>}
        filterLabel="Filter log levels"
        filterGroups={filterGroups}
        menu={menu}
      />,
    );
    expect(screen.queryByRole("button", { name: "Expand all" })).toBeNull();
    const row = titleRow("Log Stream");
    expect(row).not.toContainElement(
      screen.getByRole("button", { name: "More actions" }),
    );
    expect(row.nextElementSibling?.lastElementChild).toBe(
      screen.getByRole("button", { name: "More actions" }),
    );
  });

  it("puts the menu in the title row when there is no filter or toggle", () => {
    renderWithMantine(
      <EmbeddedPanelHeader heading={<span>Server Console</span>} menu={menu} />,
    );
    // The overflow menu is the only control, and no row follows the title.
    expect(screen.getAllByRole("button")).toHaveLength(1);
    const row = titleRow("Server Console");
    expect(row).toContainElement(
      screen.getByRole("button", { name: "More actions" }),
    );
    expect(row.nextElementSibling).toBeNull();
  });

  it("puts the menu after the toggle in the title row when there is no filter", () => {
    renderWithMantine(
      <EmbeddedPanelHeader
        heading={<span>Server Console</span>}
        menu={menu}
        listToggle={<Button>Expand all</Button>}
      />,
    );
    const toggle = screen.getByRole("button", { name: "Expand all" });
    const overflow = screen.getByRole("button", { name: "More actions" });
    expect(screen.getAllByRole("button")).toHaveLength(2);
    expect(titleRow("Server Console")).toContainElement(overflow);
    expect(toggle.nextElementSibling).toBe(overflow);
  });

  it("shows the title alone when the panel has no items", () => {
    renderWithMantine(
      <EmbeddedPanelHeader
        heading={<span>Log Stream</span>}
        filterLabel="Filter log levels"
        filterGroups={filterGroups}
        menu={menu}
        listToggle={<Button>Expand all</Button>}
        hasItems={false}
      />,
    );
    expect(screen.getByText("Log Stream")).toBeInTheDocument();
    expect(screen.queryAllByRole("button")).toHaveLength(0);
    expect(titleRow("Log Stream").nextElementSibling).toBeNull();
  });
});
