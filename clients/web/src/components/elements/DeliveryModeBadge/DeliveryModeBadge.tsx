/**
 * Badge naming an Events delivery mode (SEP-3415). The mode is
 * server-controlled text, so unknown modes still render (in gray) and the color
 * lookup is a Map; see the comments below.
 */

import { Badge } from "@mantine/core";
import { filledBadgeColor } from "../filledBadgeColor";

export interface DeliveryModeBadgeProps {
  /**
   * A delivery mode from an event type's `delivery` (SEP-3415). A string
   * rather than the three known modes: a server may advertise one this client
   * does not know, and the list still shows it (in gray) rather than hiding it.
   */
  mode: string;
}

// A Map, not an object literal: the mode is server-controlled, and a name like
// `constructor` or `__proto__` must miss rather than hit an inherited member.
const COLOR_BY_MODE: ReadonlyMap<string, string> = new Map([
  ["poll", "blue"],
  ["push", "orange"],
  ["webhook", "grape"],
]);

const ModeBadge = Badge.withProps({
  variant: "filled",
  autoContrast: true,
  size: "sm",
});

/**
 * Badge naming one Events delivery mode (`poll`, `push`, `webhook`), one
 * distinct color each so an event type's offer reads at a glance in the list.
 * Filled + `autoContrast` like the other semantic badges, for WCAG AA.
 */
export function DeliveryModeBadge({ mode }: DeliveryModeBadgeProps) {
  return (
    <ModeBadge color={filledBadgeColor(COLOR_BY_MODE.get(mode) ?? "gray")}>
      {mode}
    </ModeBadge>
  );
}
