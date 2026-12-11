import { describe, it, expect, vi } from "vitest";
import userEvent from "@testing-library/user-event";
import { renderWithMantine, screen } from "../../../test/renderWithMantine";
import { MonitoringOverflowMenu } from "./MonitoringOverflowMenu";

function renderMenu(overrides = {}) {
  const props = {
    sortDirection: "newest-first" as const,
    onSortChange: vi.fn(),
    onClear: vi.fn(),
    onExport: vi.fn(),
    canClear: true,
    canExport: true,
    ...overrides,
  };
  renderWithMantine(<MonitoringOverflowMenu {...props} />);
  return props;
}

async function openMenu() {
  const user = userEvent.setup();
  await user.click(screen.getByRole("button", { name: "More actions" }));
  await screen.findByRole("menu");
  return user;
}

describe("MonitoringOverflowMenu", () => {
  it.each([
    ["Oldest First", "oldest-first"],
    ["Newest First", "newest-first"],
  ])("sorts %s", async (label, value) => {
    const props = renderMenu();
    const user = await openMenu();
    await user.click(screen.getByRole("menuitem", { name: label }));
    expect(props.onSortChange).toHaveBeenCalledWith(value);
  });

  it("calls onClear and onExport", async () => {
    const props = renderMenu();
    let user = await openMenu();
    await user.click(screen.getByRole("menuitem", { name: "Clear" }));
    expect(props.onClear).toHaveBeenCalledTimes(1);
    user = await openMenu();
    await user.click(screen.getByRole("menuitem", { name: "Export" }));
    expect(props.onExport).toHaveBeenCalledTimes(1);
  });

  it("disables Clear and Export independently", async () => {
    renderMenu({ canClear: false, canExport: true });
    await openMenu();
    expect(screen.getByRole("menuitem", { name: "Clear" })).toBeDisabled();
    expect(screen.getByRole("menuitem", { name: "Export" })).toBeEnabled();
  });

  it("marks the active sort order for screen readers (#3167)", async () => {
    renderMenu({ sortDirection: "oldest-first" });
    await openMenu();
    expect(
      screen.getByRole("menuitem", { name: "Oldest First" }),
    ).toHaveAttribute("aria-current", "true");
    expect(
      screen.getByRole("menuitem", { name: "Newest First" }),
    ).not.toHaveAttribute("aria-current");
  });

  it("shows only the actions a panel provides (#3236)", async () => {
    const onRefresh = vi.fn();
    const onClear = vi.fn();
    renderWithMantine(
      <MonitoringOverflowMenu
        onRefresh={onRefresh}
        onClear={onClear}
        clearLabel="Clear Completed"
        canClear
      />,
    );
    let user = await openMenu();
    expect(screen.queryByText("Sort")).toBeNull();
    expect(screen.queryByRole("menuitem", { name: "Export" })).toBeNull();
    await user.click(screen.getByRole("menuitem", { name: "Refresh" }));
    expect(onRefresh).toHaveBeenCalledTimes(1);
    user = await openMenu();
    await user.click(screen.getByRole("menuitem", { name: "Clear Completed" }));
    expect(onClear).toHaveBeenCalledTimes(1);
  });
});
