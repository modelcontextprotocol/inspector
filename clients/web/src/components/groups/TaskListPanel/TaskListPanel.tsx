/**
 * The Tasks screen's main panel: tasks split into active and completed
 * sections, filtered by search and status. Embedded in the monitoring sidebar
 * it fills its flex parent and takes the compact header the other monitor
 * panels use: a status filter, and an overflow menu holding Refresh and Clear
 * Completed (#3236).
 */

import { useMemo, useState } from "react";
import { Button, Group, Paper, Stack, Text, Title } from "@mantine/core";
import type { Task, TaskStatus } from "@modelcontextprotocol/client";
import { TaskCard } from "../TaskCard/TaskCard";
import type { TaskProgress } from "../TaskCard/TaskCard";
import { EmbeddableScrollArea } from "../../elements/EmbeddableScrollArea/EmbeddableScrollArea";
import { ListToggle } from "../../elements/ListToggle/ListToggle";
import { useScrollMemory } from "../../../hooks/useScrollMemory";
import { EmbeddedPanelHeader } from "../EmbeddedPanelHeader/EmbeddedPanelHeader";
import type { CompactFilterGroup } from "../../elements/CompactFilter/CompactFilter";
import { TASK_STATUSES, TASK_STATUS_STYLES } from "../monitorFilterOptions";

// h2 under the page's visually hidden h1 (#2827), sized as the h4 it was so
// the look is unchanged; sections below it are h3 (axe `heading-order`).
const PanelHeading = Title.withProps({ order: 2, size: "h4" });

// h3: a section under this screen's h2 panel heading (#2827), sized as the h5
// it was so the look is unchanged.
const SubHeading = Title.withProps({ order: 3, size: "h5" });

export interface TaskListPanelProps {
  tasks: Task[];
  progressByTaskId?: Record<string, TaskProgress>;
  searchText: string;
  statusFilter?: TaskStatus;
  onCancel: (taskId: string) => void;
  onClearCompleted: () => void;
  /**
   * True when rendered inside the monitoring sidebar. Switches the scroll region
   * from the viewport-height calc to filling its flex parent (via
   * `EmbeddableScrollArea`), so it fits below the column's controls without
   * viewport math (#1616).
   */
  embedded?: boolean;
  /** Choose the status to show, or undefined for all — the sidebar's compact
   *  filter (#3236). */
  onStatusFilterChange?: (status: TaskStatus | undefined) => void;
  /** Reload the task list — the sidebar's overflow menu (#3236). */
  onRefresh?: () => void;
}

const STATUS_FILTER_OPTIONS = TASK_STATUSES.map((status) => ({
  value: status,
  ...TASK_STATUS_STYLES[status],
}));

const PanelContainer = Paper.withProps({
  withBorder: true,
  p: "lg",
  flex: 1,
  variant: "panel",
});

const ClearHistoryButton = Button.withProps({
  variant: "subtle",
  size: "sm",
});

const HeaderRow = Group.withProps({
  justify: "space-between",
  mb: "sm",
});

const EmptyState = Text.withProps({
  c: "dimmed",
  ta: "center",
  py: "xl",
});

function formatActiveTitle(count: number): string {
  return `Active (${count})`;
}

function formatCompletedTitle(count: number): string {
  return `Completed (${count})`;
}

function isActiveStatus(status: TaskStatus): boolean {
  return status === "working" || status === "input_required";
}

function matchesFilters(
  task: Task,
  searchText: string,
  statusFilter: TaskStatus | undefined,
): boolean {
  if (statusFilter && task.status !== statusFilter) return false;
  if (searchText) {
    const term = searchText.toLowerCase();
    const searchable =
      `${task.taskId} ${task.status} ${task.statusMessage ?? ""}`.toLowerCase();
    if (!searchable.includes(term)) return false;
  }
  return true;
}

export function TaskListPanel({
  tasks,
  progressByTaskId,
  searchText,
  statusFilter,
  onCancel,
  onClearCompleted,
  embedded = false,
  onStatusFilterChange,
  onRefresh,
}: TaskListPanelProps) {
  const viewportRef = useScrollMemory("tasks-list");
  const [compact, setCompact] = useState(false);

  const filteredTasks = useMemo(
    () => tasks.filter((t) => matchesFilters(t, searchText, statusFilter)),
    [tasks, searchText, statusFilter],
  );

  const activeTasks = useMemo(
    () => filteredTasks.filter((t) => isActiveStatus(t.status)),
    [filteredTasks],
  );

  const completedTasks = useMemo(
    () => filteredTasks.filter((t) => !isActiveStatus(t.status)),
    [filteredTasks],
  );

  const hasResults = filteredTasks.length > 0;
  // Clear Completed removes every finished task, not just the ones the filters
  // show, so the menu offers it whenever any exists.
  const hasCompleted = tasks.some((t) => !isActiveStatus(t.status));

  const listToggle = hasResults ? (
    <ListToggle compact={compact} onToggle={() => setCompact((c) => !c)} />
  ) : undefined;

  const statusFilterGroup: CompactFilterGroup = {
    kind: "single",
    label: "Status",
    options: STATUS_FILTER_OPTIONS,
    value: statusFilter,
    // Resolve the option's string back to the typed status it was built from;
    // undefined (Deselect, or the chosen status clicked again) clears it.
    onChange: (value) =>
      onStatusFilterChange?.(TASK_STATUSES.find((s) => s === value)),
  };

  return (
    <PanelContainer>
      {embedded ? (
        <EmbeddedPanelHeader
          heading={<PanelHeading>Tasks</PanelHeading>}
          // Every task, across both sections and before the filter or search
          // (#3238), so a filter that hides them all can still be undone.
          hasItems={tasks.length > 0}
          filterLabel="Filter tasks"
          filterGroups={[statusFilterGroup]}
          menu={{
            onRefresh,
            onClear: onClearCompleted,
            clearLabel: "Clear Completed",
            canClear: hasCompleted,
          }}
          listToggle={listToggle}
        />
      ) : (
        <HeaderRow>
          <PanelHeading>Tasks</PanelHeading>
          {listToggle}
        </HeaderRow>
      )}

      {!hasResults ? (
        <EmptyState>No tasks</EmptyState>
      ) : (
        <EmbeddableScrollArea embedded={embedded} viewportRef={viewportRef}>
          <Stack gap="md">
            {activeTasks.length > 0 && (
              <>
                <SubHeading>{formatActiveTitle(activeTasks.length)}</SubHeading>
                {activeTasks.map((task) => (
                  <TaskCard
                    key={task.taskId}
                    task={task}
                    progress={progressByTaskId?.[task.taskId]}
                    isListExpanded={!compact}
                    onCancel={() => onCancel(task.taskId)}
                    embedded={embedded}
                  />
                ))}
              </>
            )}

            {completedTasks.length > 0 && (
              <>
                {/* In the sidebar, Clear lives in the overflow menu. */}
                <Group justify="space-between">
                  <SubHeading>
                    {formatCompletedTitle(completedTasks.length)}
                  </SubHeading>
                  {embedded ? null : (
                    <ClearHistoryButton onClick={onClearCompleted}>
                      Clear
                    </ClearHistoryButton>
                  )}
                </Group>
                {completedTasks.map((task) => (
                  <TaskCard
                    key={task.taskId}
                    task={task}
                    progress={progressByTaskId?.[task.taskId]}
                    isListExpanded={!compact}
                    onCancel={() => onCancel(task.taskId)}
                    embedded={embedded}
                  />
                ))}
              </>
            )}
          </Stack>
        </EmbeddableScrollArea>
      )}
    </PanelContainer>
  );
}
