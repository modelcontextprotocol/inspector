/**
 * Filter options and colors shared by the monitor screens' controls and the
 * sidebar's compact filters. See the comment below for why this is its own
 * module.
 */

import type { LoggingLevel, TaskStatus } from "@modelcontextprotocol/client";
import type {
  FetchRequestCategory,
  MessageOrigin,
} from "@inspector/core/mcp/types.js";

// The options each monitor screen filters by, with their display colors. Shared
// by the full-size controls (LogControls, NetworkControls,
// MessageDirectionFilter, TaskControls) and the sidebar panels' compact filter
// (#3167, #3236), so the two can't drift. Its own module so the component files export only components
// (react-refresh constraint).

export const LOG_LEVELS: LoggingLevel[] = [
  "debug",
  "info",
  "notice",
  "warning",
  "error",
  "critical",
  "alert",
  "emergency",
];

/** Whether a Select value names one of the MCP logging levels. */
export function isLoggingLevel(value: string): value is LoggingLevel {
  return (LOG_LEVELS as string[]).includes(value);
}

export const LEVEL_COLORS: Record<LoggingLevel, { c: string }> = {
  debug: { c: "dimmed" },
  info: { c: "blue" },
  notice: { c: "teal" },
  warning: { c: "yellow" },
  error: { c: "red" },
  critical: { c: "red" },
  alert: { c: "red" },
  emergency: { c: "red" },
};

export const NETWORK_CATEGORIES: FetchRequestCategory[] = [
  "auth",
  "transport",
  "discovery",
];

export const CATEGORY_COLORS: Record<FetchRequestCategory, string> = {
  auth: "violet",
  transport: "blue",
  discovery: "teal",
};

// The two message directions, in display order. Label + color mirror the
// MessageDirectionBadge: outgoing (client → server) is green, incoming
// (server → client) is violet.
export const MESSAGE_DIRECTIONS: {
  origin: MessageOrigin;
  label: string;
  color: string;
}[] = [
  { origin: "client", label: "client → server", color: "green" },
  { origin: "server", label: "server → client", color: "violet" },
];

// The task statuses, in the full-size Tasks filter's order (#3236).
export const TASK_STATUSES: TaskStatus[] = [
  "working",
  "input_required",
  "completed",
  "failed",
  "cancelled",
];

// Each status's label and color in the sidebar's compact filter. Mirrors the
// TaskStatusBadge, so a status reads the same in the filter and on the card.
export const TASK_STATUS_STYLES: Record<
  TaskStatus,
  { label: string; color: string }
> = {
  working: { label: "working", color: "blue" },
  input_required: { label: "input required", color: "yellow" },
  completed: { label: "completed", color: "green" },
  failed: { label: "failed", color: "red" },
  cancelled: { label: "cancelled", color: "gray" },
};
