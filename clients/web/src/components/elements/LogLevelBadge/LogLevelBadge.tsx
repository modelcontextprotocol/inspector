/**
 * Badge for an MCP logging level, colored by severity, with the two most severe
 * levels (alert, emergency) also set in a heavier weight. Uses the shared
 * filled + `autoContrast` treatment so the label meets WCAG AA in both schemes.
 */

import { Badge } from "@mantine/core";
import type { LoggingLevel } from "@modelcontextprotocol/client";
import { filledBadgeColor } from "../filledBadgeColor";

export interface LogLevelBadgeProps {
  level: LoggingLevel;
}

const levelColor: Record<LoggingLevel, string> = {
  debug: "gray",
  info: "blue",
  notice: "teal",
  warning: "yellow",
  error: "red",
  critical: "red",
  alert: "red",
  emergency: "red",
};

const boldLevels: Set<LoggingLevel> = new Set(["alert", "emergency"]);

const FilledBadge = Badge.withProps({
  variant: "filled",
  autoContrast: true,
});

export function LogLevelBadge({ level }: LogLevelBadgeProps) {
  const fw = boldLevels.has(level) ? 500 : undefined;

  // `autoContrast` keeps the label legible (WCAG AA) on both the light-mode
  // fills and the darker dark-mode `-filled` shades — see AnnotationBadge.
  return (
    <FilledBadge color={filledBadgeColor(levelColor[level])} fw={fw}>
      {level}
    </FilledBadge>
  );
}
