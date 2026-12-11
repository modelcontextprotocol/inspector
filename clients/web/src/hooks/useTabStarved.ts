/**
 * Read-during-render view of whether this tab is starved of backend
 * connections, as measured by the tab event channel.
 */

import { useCallback, useSyncExternalStore } from "react";
import type { TabEventChannel } from "@inspector/core/mcp/remote/index.js";

/**
 * Whether this tab is starved of connections to the backend (#3107): the
 * browser's per-host connection cap is spent by other Inspector tabs, so
 * this tab's requests queue in the browser instead of reaching the backend.
 * Read during render from the channel, which measures it.
 */
export function useTabStarved(channel: TabEventChannel): boolean {
  const subscribe = useCallback(
    (onChange: () => void) => channel.onStarvedChange(onChange),
    [channel],
  );
  const read = useCallback(() => channel.isStarved(), [channel]);
  return useSyncExternalStore(subscribe, read);
}
