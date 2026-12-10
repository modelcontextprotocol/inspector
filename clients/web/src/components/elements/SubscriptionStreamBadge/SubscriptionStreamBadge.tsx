/**
 * Badge for the modern-era resource-subscription listen stream (#1630). The
 * status-to-copy mapping lives in `subscriptionStreamUtils`; see the comment on
 * `SubscriptionStreamBadge` below.
 */

import { Badge, Tooltip } from "@mantine/core";
import type { ResourceSubscriptionStreamStatus } from "../../../../../../core/mcp/types.js";
import { subscriptionStreamPresentation } from "./subscriptionStreamUtils";

export interface SubscriptionStreamBadgeProps {
  /** Lifecycle status of the modern `subscriptions/listen` stream. */
  status: ResourceSubscriptionStreamStatus;
}

const StreamTooltip = Tooltip.withProps({
  multiline: true,
  w: 260,
  withArrow: true,
});

/**
 * Status indicator for the modern-era resource-subscription listen stream
 * (#1630). Only meaningful on the modern era — the caller gates rendering on
 * `streamState.active`. Renders a labelled dot badge (green/yellow/gray) in the
 * Subscriptions section header, explaining the stream in a tooltip.
 */
export function SubscriptionStreamBadge({
  status,
}: SubscriptionStreamBadgeProps) {
  const { color, label, tooltip } = subscriptionStreamPresentation(status);
  return (
    <StreamTooltip label={tooltip}>
      <Badge variant="dot" color={color}>
        {label}
      </Badge>
    </StreamTooltip>
  );
}
