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

  it("omits the list toggle when none is given", () => {
    renderWithMantine(
      <EmbeddedPanelHeader
        heading={<span>Log Stream</span>}
        filterLabel="Filter log levels"
        filterGroups={filterGroups}
        menu={menu}
      />,
    );
    expect(screen.queryByRole("button", { name: "Expand all" })).toBeNull();
  });

  it("renders the title row alone with no filter and no list toggle", () => {
    renderWithMantine(
      <EmbeddedPanelHeader heading={<span>Server Console</span>} menu={menu} />,
    );
    expect(screen.getByText("Server Console")).toBeInTheDocument();
    // The overflow menu is the only control: no filter trigger, no toggle.
    expect(screen.getAllByRole("button")).toHaveLength(1);
    expect(
      screen.getByRole("button", { name: "More actions" }),
    ).toBeInTheDocument();
  });

  it("keeps the list toggle when there is no filter", () => {
    renderWithMantine(
      <EmbeddedPanelHeader
        heading={<span>Server Console</span>}
        menu={menu}
        listToggle={<Button>Expand all</Button>}
      />,
    );
    expect(screen.getAllByRole("button")).toHaveLength(2);
    expect(
      screen.getByRole("button", { name: "Expand all" }),
    ).toBeInTheDocument();
  });
});
