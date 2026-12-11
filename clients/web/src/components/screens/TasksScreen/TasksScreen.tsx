/**
 * The Tasks tab: search and status filter beside the task list, also embedded
 * in the monitoring sidebar, where the list's own compact header carries the
 * status filter and Refresh (#3236). Filter state is lifted to App so it
 * survives tab changes (#1417) and is shared by both views.
 */

import { Card, Stack } from "@mantine/core";
import type { Task, TaskStatus } from "@modelcontextprotocol/client";
import { TaskControls } from "../../groups/TaskControls/TaskControls";
import { TaskListPanel } from "../../groups/TaskListPanel/TaskListPanel";
import type { TaskProgress } from "../../groups/TaskCard/TaskCard";
import { ScreenLayout } from "../screenLayout";

export interface TasksScreenProps {
  tasks: Task[];
  progressByTaskId?: Record<string, TaskProgress>;
  ui: TasksUiState;
  onUiChange: (next: TasksUiState) => void;
  onRefresh: () => void;
  onClearCompleted: () => void;
  onCancel: (taskId: string) => void;
  /**
   * True when rendered inside the monitoring sidebar: the screen fills its
   * parent's height (instead of the viewport calc) and drops the controls
   * card, whose status filter and Refresh move into the list's compact header
   * (#3236). Mirrors `LoggingScreen`.
   */
  embedded?: boolean;
}

// Search + status filter — controlled by the parent (App) as one object so they
// persist across tab navigation within a live session (#1417).
export interface TasksUiState {
  search: string;
  statusFilter?: TaskStatus;
}

const Sidebar = Stack.withProps({
  w: 340,
  flex: "0 0 auto",
});

const SidebarCard = Card.withProps({
  withBorder: true,
  padding: "lg",
});

export function TasksScreen({
  tasks,
  progressByTaskId,
  ui,
  onUiChange,
  onRefresh,
  onClearCompleted,
  onCancel,
  embedded = false,
}: TasksScreenProps) {
  const { search, statusFilter } = ui;
  function setStatusFilter(value: TaskStatus | undefined) {
    onUiChange({ ...ui, statusFilter: value });
  }
  return (
    // Embedded fills the monitoring sidebar column (100%); standalone keeps the
    // ScreenLayout's default full-screen height. Only override `h` when embedded
    // — passing `h={undefined}` would clobber the default (withProps spreads).
    // Embedded also halves the top padding (`pt: md` vs `xl`) so the panel sits
    // closer to the sidebar's tab/search controls (see LoggingScreen).
    <ScreenLayout {...(embedded ? { h: "100%", pt: "md" } : {})}>
      {embedded ? null : (
        <Sidebar>
          <SidebarCard>
            <TaskControls
              searchText={search}
              statusFilter={statusFilter}
              onSearchChange={(value) => onUiChange({ ...ui, search: value })}
              onStatusFilterChange={setStatusFilter}
              onRefresh={onRefresh}
            />
          </SidebarCard>
        </Sidebar>
      )}
      <TaskListPanel
        tasks={tasks}
        progressByTaskId={progressByTaskId}
        searchText={search}
        statusFilter={statusFilter}
        onCancel={onCancel}
        onClearCompleted={onClearCompleted}
        embedded={embedded}
        onStatusFilterChange={setStatusFilter}
        onRefresh={onRefresh}
      />
    </ScreenLayout>
  );
}
