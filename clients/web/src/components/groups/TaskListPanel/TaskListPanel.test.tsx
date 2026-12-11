import { describe, it, expect, vi } from "vitest";
import userEvent from "@testing-library/user-event";
import type { Task } from "@modelcontextprotocol/client";
import { renderWithMantine, screen } from "../../../test/renderWithMantine";
import { TaskListPanel } from "./TaskListPanel";

const sampleTasks: Task[] = [
  {
    taskId: "task-working-1",
    status: "working",
    ttl: 300000,
    createdAt: "2026-03-29T20:18:20Z",
    lastUpdatedAt: "2026-03-29T20:18:22Z",
    statusMessage: "Synthesizing findings...",
  },
  {
    taskId: "task-input-1",
    status: "input_required",
    ttl: 300000,
    createdAt: "2026-03-29T20:17:55Z",
    lastUpdatedAt: "2026-03-29T20:17:55Z",
  },
  {
    taskId: "task-complete-1",
    status: "completed",
    ttl: 300000,
    createdAt: "2026-03-29T20:16:47Z",
    lastUpdatedAt: "2026-03-29T20:16:51Z",
    statusMessage: "Report generated successfully",
  },
  {
    taskId: "task-failed-1",
    status: "failed",
    ttl: 300000,
    createdAt: "2026-03-29T20:17:27Z",
    lastUpdatedAt: "2026-03-29T20:17:28Z",
    statusMessage: "Connection refused",
  },
];

const baseProps = {
  searchText: "",
  onCancel: vi.fn(),
  onClearCompleted: vi.fn(),
};

describe("TaskListPanel", () => {
  it("renders the title and tasks grouped by active vs completed", () => {
    renderWithMantine(<TaskListPanel {...baseProps} tasks={sampleTasks} />);
    expect(screen.getByText("Tasks")).toBeInTheDocument();
    expect(screen.getByText("Active (2)")).toBeInTheDocument();
    expect(screen.getByText("Completed (2)")).toBeInTheDocument();
  });

  it("renders the empty state when there are no tasks", () => {
    renderWithMantine(<TaskListPanel {...baseProps} tasks={[]} />);
    expect(screen.getByText("No tasks")).toBeInTheDocument();
  });

  it("renders empty state when status filter eliminates all results", () => {
    renderWithMantine(
      <TaskListPanel
        {...baseProps}
        tasks={sampleTasks}
        statusFilter="cancelled"
      />,
    );
    expect(screen.getByText("No tasks")).toBeInTheDocument();
  });

  it("filters tasks by status filter", () => {
    renderWithMantine(
      <TaskListPanel
        {...baseProps}
        tasks={sampleTasks}
        statusFilter="working"
      />,
    );
    expect(screen.getByText("Active (1)")).toBeInTheDocument();
    expect(screen.queryByText(/^Completed/)).not.toBeInTheDocument();
  });

  it("applies the status filter when embedded, where its control now shows (#3236)", () => {
    renderWithMantine(
      <TaskListPanel
        {...baseProps}
        tasks={sampleTasks}
        statusFilter="working"
        embedded
      />,
    );
    expect(screen.getByText("Active (1)")).toBeInTheDocument();
    expect(screen.queryByText(/^Completed/)).not.toBeInTheDocument();
  });

  it("applies the search text together with the status filter when embedded", () => {
    renderWithMantine(
      <TaskListPanel
        {...baseProps}
        tasks={sampleTasks}
        statusFilter="failed"
        searchText="Connection"
        embedded
      />,
    );
    expect(screen.getByText("Completed (1)")).toBeInTheDocument();
    expect(screen.queryByText(/^Active/)).not.toBeInTheDocument();
  });

  it("filters tasks by search text matching statusMessage", () => {
    renderWithMantine(
      <TaskListPanel
        {...baseProps}
        tasks={sampleTasks}
        searchText="Connection"
      />,
    );
    expect(screen.getByText("Completed (1)")).toBeInTheDocument();
    expect(screen.queryByText(/^Active/)).not.toBeInTheDocument();
  });

  it("filters tasks by taskId", () => {
    renderWithMantine(
      <TaskListPanel
        {...baseProps}
        tasks={sampleTasks}
        searchText="task-input-1"
      />,
    );
    expect(screen.getByText("Active (1)")).toBeInTheDocument();
  });

  it("invokes onClearCompleted when Clear is clicked", async () => {
    const user = userEvent.setup();
    const onClearCompleted = vi.fn();
    renderWithMantine(
      <TaskListPanel
        {...baseProps}
        tasks={sampleTasks}
        onClearCompleted={onClearCompleted}
      />,
    );
    await user.click(screen.getByRole("button", { name: "Clear" }));
    expect(onClearCompleted).toHaveBeenCalledTimes(1);
  });

  it("invokes onCancel with the taskId when Cancel Task is clicked", async () => {
    const user = userEvent.setup();
    const onCancel = vi.fn();
    renderWithMantine(
      <TaskListPanel
        {...baseProps}
        tasks={[sampleTasks[0]]}
        onCancel={onCancel}
      />,
    );
    await user.click(screen.getByRole("button", { name: "Cancel Task" }));
    expect(onCancel).toHaveBeenCalledWith("task-working-1");
  });

  it("renders only the completed section when no active tasks remain", () => {
    renderWithMantine(
      <TaskListPanel {...baseProps} tasks={[sampleTasks[2], sampleTasks[3]]} />,
    );
    expect(screen.getByText("Completed (2)")).toBeInTheDocument();
    expect(screen.queryByText(/^Active/)).not.toBeInTheDocument();
  });

  it("renders only the active section when no completed tasks remain", () => {
    renderWithMantine(
      <TaskListPanel {...baseProps} tasks={[sampleTasks[0], sampleTasks[1]]} />,
    );
    expect(screen.getByText("Active (2)")).toBeInTheDocument();
    expect(screen.queryByText(/^Completed/)).not.toBeInTheDocument();
  });

  it("forwards progress to the matching active TaskCard", () => {
    renderWithMantine(
      <TaskListPanel
        {...baseProps}
        tasks={[sampleTasks[0]]}
        progressByTaskId={{
          "task-working-1": { progress: 3, total: 10, message: "Step 3" },
        }}
      />,
    );
    expect(screen.getByText("Step 3")).toBeInTheDocument();
    expect(screen.getByText("30%")).toBeInTheDocument();
  });

  it("toggles compact mode through the ListToggle", async () => {
    const user = userEvent.setup();
    renderWithMantine(<TaskListPanel {...baseProps} tasks={sampleTasks} />);
    // Initially expanded — Collapse buttons are present
    expect(
      screen.getAllByRole("button", { name: "Collapse" }).length,
    ).toBeGreaterThan(0);

    // The ListToggle is labelled "Collapse all" / "Expand all" — distinct from
    // the per-entry "Collapse" / "Expand" buttons.
    const toggle = screen.getByRole("button", {
      name: /Collapse all|Expand all/,
    });
    await user.click(toggle);

    // After toggle, entries collapsed — they show Expand
    expect(
      screen.getAllByRole("button", { name: "Expand" }).length,
    ).toBeGreaterThan(0);
  });

  describe("embedded in the monitoring sidebar (#3236)", () => {
    async function openFilter() {
      const user = userEvent.setup();
      await user.click(screen.getByRole("button", { name: "Filter tasks" }));
      return user;
    }

    async function openMenu() {
      const user = userEvent.setup();
      await user.click(screen.getByRole("button", { name: "More actions" }));
      await screen.findByRole("menu");
      return user;
    }

    it("shows the compact filter and overflow menu instead of the inline Clear", () => {
      renderWithMantine(
        <TaskListPanel {...baseProps} tasks={sampleTasks} embedded />,
      );
      expect(
        screen.getByRole("button", { name: "Filter tasks" }),
      ).toHaveTextContent("All");
      expect(
        screen.getByRole("button", { name: "More actions" }),
      ).toBeInTheDocument();
      expect(screen.queryByRole("button", { name: "Clear" })).toBeNull();
      expect(
        screen.getByRole("button", { name: /Collapse all|Expand all/ }),
      ).toBeInTheDocument();
    });

    // #3238: with no tasks there is nothing to filter, refresh, clear or
    // expand, so the header is the title alone.
    it("shows the title alone with no tasks", () => {
      renderWithMantine(<TaskListPanel {...baseProps} tasks={[]} embedded />);
      expect(screen.getByText("Tasks")).toBeInTheDocument();
      expect(screen.queryByRole("button", { name: "Filter tasks" })).toBeNull();
      expect(screen.queryByRole("button", { name: "More actions" })).toBeNull();
    });

    it("summarizes the chosen status on the filter trigger", () => {
      renderWithMantine(
        <TaskListPanel
          {...baseProps}
          tasks={sampleTasks}
          statusFilter="input_required"
          embedded
        />,
      );
      expect(
        screen.getByRole("button", { name: "Filter tasks" }),
      ).toHaveTextContent("input required");
    });

    it("emits the chosen status through onStatusFilterChange", async () => {
      const onStatusFilterChange = vi.fn();
      renderWithMantine(
        <TaskListPanel
          {...baseProps}
          tasks={sampleTasks}
          embedded
          onStatusFilterChange={onStatusFilterChange}
        />,
      );
      const user = await openFilter();
      await user.click(
        await screen.findByRole("option", { name: "input required" }),
      );
      expect(onStatusFilterChange).toHaveBeenCalledWith("input_required");
    });

    it("clears the status through Deselect", async () => {
      const onStatusFilterChange = vi.fn();
      renderWithMantine(
        <TaskListPanel
          {...baseProps}
          tasks={sampleTasks}
          statusFilter="working"
          embedded
          onStatusFilterChange={onStatusFilterChange}
        />,
      );
      const user = await openFilter();
      await user.click(await screen.findByRole("option", { name: "Deselect" }));
      expect(onStatusFilterChange).toHaveBeenCalledWith(undefined);
    });

    it("keeps the filter reachable when it hides every task", () => {
      renderWithMantine(
        <TaskListPanel
          {...baseProps}
          tasks={sampleTasks}
          statusFilter="cancelled"
          embedded
        />,
      );
      expect(screen.getByText("No tasks")).toBeInTheDocument();
      expect(
        screen.getByRole("button", { name: "Filter tasks" }),
      ).toBeInTheDocument();
      // Nothing to expand or collapse.
      expect(
        screen.queryByRole("button", { name: /Collapse all|Expand all/ }),
      ).toBeNull();
    });

    it("refreshes and clears completed tasks from the overflow menu", async () => {
      const onRefresh = vi.fn();
      const onClearCompleted = vi.fn();
      renderWithMantine(
        <TaskListPanel
          {...baseProps}
          tasks={sampleTasks}
          embedded
          onRefresh={onRefresh}
          onClearCompleted={onClearCompleted}
        />,
      );
      let user = await openMenu();
      // Tasks have no sort order and nothing to export.
      expect(screen.queryByRole("menuitem", { name: /First/ })).toBeNull();
      expect(screen.queryByRole("menuitem", { name: "Export" })).toBeNull();
      await user.click(screen.getByRole("menuitem", { name: "Refresh" }));
      expect(onRefresh).toHaveBeenCalledTimes(1);
      user = await openMenu();
      await user.click(
        screen.getByRole("menuitem", { name: "Clear Completed" }),
      );
      expect(onClearCompleted).toHaveBeenCalledTimes(1);
    });

    it("offers Clear Completed while a filter hides the completed tasks", async () => {
      renderWithMantine(
        <TaskListPanel
          {...baseProps}
          tasks={sampleTasks}
          statusFilter="working"
          embedded
        />,
      );
      await openMenu();
      expect(
        screen.getByRole("menuitem", { name: "Clear Completed" }),
      ).toBeEnabled();
    });

    it("disables Clear Completed when no task has finished", async () => {
      renderWithMantine(
        <TaskListPanel
          {...baseProps}
          tasks={[sampleTasks[0], sampleTasks[1]]}
          embedded
        />,
      );
      await openMenu();
      expect(
        screen.getByRole("menuitem", { name: "Clear Completed" }),
      ).toBeDisabled();
    });
  });
});
