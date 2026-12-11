/**
 * Badge for one MCP annotation facet (audience, priority, or a tool behavior
 * hint), with a distinct color per facet and priority bucketed into
 * high/medium/low. Uses the shared filled + `autoContrast` treatment so the
 * label meets WCAG AA in both color schemes; see the comment in
 * `AnnotationBadge`.
 */

import { Badge } from "@mantine/core";
import type { Role } from "@modelcontextprotocol/client";
import { filledBadgeColor } from "../filledBadgeColor";

export type AnnotationFacet =
  | "audience"
  | "priority"
  | "readOnlyHint"
  | "destructiveHint"
  | "idempotentHint"
  | "openWorldHint"
  | "longRunHint";

export interface AnnotationBadgeProps {
  facet: AnnotationFacet;
  value: Role[] | number | boolean;
}

const colorMap: Record<AnnotationFacet, string> = {
  audience: "blue",
  priority: "orange",
  readOnlyHint: "green",
  destructiveHint: "red",
  idempotentHint: "teal",
  openWorldHint: "grape",
  longRunHint: "yellow",
};

const FilledBadge = Badge.withProps({
  variant: "filled",
  fw: 500,
  autoContrast: true,
});

function formatLabel(
  facet: AnnotationFacet,
  value: Role[] | number | boolean,
): string {
  switch (facet) {
    case "audience":
      return `audience: ${(value as Role[]).join(", ")}`;
    case "priority": {
      const n = value as number;
      if (n >= 0.7) return "priority: high";
      if (n >= 0.4) return "priority: medium";
      return "priority: low";
    }
    case "readOnlyHint":
      return "read-only";
    case "destructiveHint":
      return "destructive";
    case "idempotentHint":
      return "idempotent";
    case "openWorldHint":
      return "open-world";
    case "longRunHint":
      return "long-running";
  }
}

export function AnnotationBadge({ facet, value }: AnnotationBadgeProps) {
  const color = filledBadgeColor(colorMap[facet]);
  // `autoContrast` picks black or white text per the fill's luminance in each
  // scheme, so the label stays legible (WCAG AA) on both the lighter light-mode
  // fills and the darker dark-mode `-filled` shades — unlike a fixed
  // scheme→black/white mapping, which inverted the contrast in dark mode.
  // Amber fills are pinned to shade 5 first (see `filledBadgeColor`).
  return <FilledBadge color={color}>{formatLabel(facet, value)}</FilledBadge>;
}
