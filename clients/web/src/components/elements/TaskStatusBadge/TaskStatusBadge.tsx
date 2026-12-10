/**
 * Badge for an MCP task's status, with a human-readable label for each state
 * (`input_required` reads "input required"). Uses the shared filled +
 * `autoContrast` treatment so the label meets WCAG AA in both schemes.
 */

import { Badge } from "@mantine/core";
import type { TaskStatus } from "@modelcontextprotocol/client";
import { filledBadgeColor } from "../filledBadgeColor";

export interface TaskStatusBadgeProps {
  status: TaskStatus;
}

const statusColor: Record<TaskStatus, string> = {
  working: "blue",
  input_required: "yellow",
  completed: "green",
  failed: "red",
  cancelled: "gray",
};

const statusLabel: Record<TaskStatus, string> = {
  working: "working",
  input_required: "input required",
  completed: "completed",
  failed: "failed",
  cancelled: "cancelled",
};

const FilledBadge = Badge.withProps({
  variant: "filled",
  autoContrast: true,
});

export function TaskStatusBadge({ status }: TaskStatusBadgeProps) {
  // `autoContrast` keeps the label legible (WCAG AA) on both the light-mode
  // fills and the darker dark-mode `-filled` shades — see AnnotationBadge.
  return (
    <FilledBadge color={filledBadgeColor(statusColor[status])}>
      {statusLabel[status]}
    </FilledBadge>
  );
}
