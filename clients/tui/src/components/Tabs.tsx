/**
 * The TUI's tab bar: renders the visible tabs with their counts and underlines
 * each tab's accelerator letter. Which tabs appear, and how many rows the bar
 * wraps to, come from tabsConfig.ts so App sizes the pane below from the same
 * answer.
 */

import React from "react";
import { Box } from "ink";
import { Text } from "./Text.js";
import { type TabType, visibleTabs as visibleTabsFor } from "./tabsConfig.js";

/**
 * Split a tab label so the accelerator letter can be underlined wherever it
 * appears (not only the first character — e.g. Pro**m**pts, C**o**nsole).
 */
export function splitLabelAtAccelerator(
  label: string,
  accelerator: string,
): { before: string; accel: string; after: string } {
  const idx = label.toLowerCase().indexOf(accelerator.toLowerCase());
  if (idx < 0) {
    return { before: "", accel: label.slice(0, 1), after: label.slice(1) };
  }
  return {
    before: label.slice(0, idx),
    accel: label.slice(idx, idx + 1),
    after: label.slice(idx + 1),
  };
}

interface TabsProps {
  activeTab: TabType;
  onTabChange: (tab: TabType) => void;
  width: number;
  counts?: {
    info?: number;
    auth?: number;
    resources?: number;
    subscriptions?: number;
    prompts?: number;
    skills?: number;
    tools?: number;
    tasks?: number;
    events?: number;
    messages?: number;
    requests?: number;
    logging?: number;
  };
  focused?: boolean;
  showAuth?: boolean;
  showLogging?: boolean;
  showRequests?: boolean;
  /**
   * The Skills tab is shown only when the connected server declared the
   * SEP-2640 Skills extension — unlike Auth/Logging/Requests, which key off the
   * transport, this one keys off a *server* declaration, so it can only be
   * known after connecting.
   */
  showSkills?: boolean;
  /** Server advertised `resources.subscribe` (#2432). */
  showSubscriptions?: boolean;
  /** Server supports Tasks (legacy capability or SEP-2663 extension) (#2432). */
  showTasks?: boolean;
  /** Connection offers the Events extension (#3032). */
  showEvents?: boolean;
}

export function Tabs({
  activeTab,
  width,
  counts = {},
  focused = false,
  showAuth = true,
  showLogging = true,
  showRequests = false,
  showSkills = false,
  showSubscriptions = false,
  showTasks = false,
  showEvents = false,
}: TabsProps) {
  // Shared with `App`, which sizes the pane below this bar from the same list —
  // see `tabBarRows`.
  const visibleTabs = visibleTabsFor({
    showAuth,
    showLogging,
    showRequests,
    showSkills,
    showSubscriptions,
    showTasks,
    showEvents,
  });

  return (
    <Box
      width={width}
      flexShrink={0}
      borderStyle="single"
      borderTop={false}
      borderLeft={false}
      borderRight={false}
      borderBottom={true}
      flexDirection="row"
      justifyContent="space-between"
      flexWrap="wrap"
      paddingX={1}
    >
      {visibleTabs.map((tab) => {
        const isActive = activeTab === tab.id;
        const count = counts[tab.id];
        const countText = count !== undefined ? ` (${count})` : "";
        const { before, accel, after } = splitLabelAtAccelerator(
          tab.label,
          tab.accelerator,
        );

        return (
          <Box key={tab.id} flexShrink={0}>
            <Text
              bold={isActive}
              {...(isActive && focused
                ? {}
                : { color: isActive ? "cyan" : "gray" })}
              backgroundColor={isActive && focused ? "yellow" : undefined}
            >
              {isActive ? "▶ " : "  "}
              {before}
              <Text underline>{accel}</Text>
              {after}
              {countText}
            </Text>
          </Box>
        );
      })}
    </Box>
  );
}
