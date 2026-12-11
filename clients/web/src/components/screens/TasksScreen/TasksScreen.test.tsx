import { describe, it, expect, vi } from "vitest";
import userEvent from "@testing-library/user-event";
import type { Task } from "@modelcontextprotocol/client";
import { renderWithMantine, screen } from "../../../test/renderWithMantine";
import { TasksScreen } from "./TasksScreen";
import { EMPTY_TASKS_UI } from "../screenUiState";

const tasks: Task[] = [
  {
    taskId: "t1",
    status: "working",
    createdAt: new Date().toISOString(),
    lastUpdatedAt: new Date().toISOString(),
    pollInterval: 1000,
    ttl: 60000,
  },
];

const baseProps = {
  tasks,
  ui: EMPTY_TASKS_UI,
  onUiChange: vi.fn(),
  onRefresh: vi.fn(),
  onClearCompleted: vi.fn(),
  onCancel: vi.fn(),
};

describe("TasksScreen", () => {
  it("renders the controls and list", () => {
    renderWithMantine(<TasksScreen {...baseProps} />);
    expect(screen.getAllByText("Tasks").length).toBeGreaterThan(0);
  });

  it("renders an empty list when no tasks are provided", () => {
    renderWithMantine(<TasksScreen {...baseProps} tasks={[]} />);
    expect(screen.getAllByText("Tasks").length).toBeGreaterThan(0);
  });

  it("invokes onRefresh when refresh is clicked", async () => {
    const user = userEvent.setup();
    const onRefresh = vi.fn();
    renderWithMantine(<TasksScreen {...baseProps} onRefresh={onRefresh} />);
    await user.click(screen.getByRole("button", { name: "Refresh" }));
    expect(onRefresh).toHaveBeenCalledTimes(1);
  });

  it("emits the search text through onUiChange", async () => {
    const user = userEvent.setup();
    const onUiChange = vi.fn();
    renderWithMantine(<TasksScreen {...baseProps} onUiChange={onUiChange} />);
    await user.type(screen.getByPlaceholderText("Search..."), "x");
    expect(onUiChange).toHaveBeenCalledWith(
      expect.objectContaining({ search: "x" }),
    );
  });

  it("drops the controls sidebar when embedded, keeping the list", () => {
    renderWithMantine(<TasksScreen {...baseProps} embedded />);
    // The list panel still renders (its "Tasks" heading is present)...
    expect(screen.getAllByText("Tasks").length).toBeGreaterThan(0);
    // ...but the controls sidebar (Refresh + Search) is not rendered.
    expect(screen.queryByRole("button", { name: "Refresh" })).toBeNull();
    expect(screen.queryByPlaceholderText("Search...")).toBeNull();
  });

  it("emits the cleared status filter through onUiChange", async () => {
    const user = userEvent.setup();
    const onUiChange = vi.fn();
    const { container } = renderWithMantine(
      <TasksScreen
        {...baseProps}
        ui={{ ...EMPTY_TASKS_UI, statusFilter: "working" }}
        onUiChange={onUiChange}
      />,
    );
    const clearButton = container.querySelector(
      "button.mantine-InputClearButton-root",
    ) as HTMLButtonElement | null;
    expect(clearButton).not.toBeNull();
    await user.click(clearButton!);
    expect(onUiChange).toHaveBeenCalledWith(
      expect.objectContaining({ statusFilter: undefined }),
    );
  });

  it("emits the sidebar's status choice through onUiChange (#3236)", async () => {
    const user = userEvent.setup();
    const onUiChange = vi.fn();
    renderWithMantine(
      <TasksScreen {...baseProps} onUiChange={onUiChange} embedded />,
    );
    await user.click(screen.getByRole("button", { name: "Filter tasks" }));
    await user.click(await screen.findByRole("option", { name: "failed" }));
    expect(onUiChange).toHaveBeenCalledWith(
      expect.objectContaining({ statusFilter: "failed" }),
    );
  });

  it("refreshes from the sidebar's overflow menu (#3236)", async () => {
    const user = userEvent.setup();
    const onRefresh = vi.fn();
    renderWithMantine(
      <TasksScreen {...baseProps} onRefresh={onRefresh} embedded />,
    );
    await user.click(screen.getByRole("button", { name: "More actions" }));
    await user.click(await screen.findByRole("menuitem", { name: "Refresh" }));
    expect(onRefresh).toHaveBeenCalledTimes(1);
  });
});
