/**
 * The page's single `TabEventChannel`, the one held-open backend connection
 * the tab's event streams share. It is `lib` because it instantiates core
 * runtime, holds page-lifetime state and listens for tab visibility.
 */

import { TabEventChannel } from "@inspector/core/mcp/remote/index.js";
import { getAuthToken } from "./authToken";
import { onBrowserTabVisible } from "./browserTabVisibility";

// This tab's one held-open connection to the backend (#3107). A browser
// shares six HTTP/1.1 connections per host across every tab of the origin,
// so the server list, webhook deliveries and every MCP session's events all
// ride one stream here instead of a stream each. Page-scoped: created on
// first use and kept for the page's life — a second channel would be a second
// held connection, the very cost this exists to avoid.

let channel: TabEventChannel | undefined;
let stopProbingOnVisible: (() => void) | undefined;

/** The page's tab event channel, started on first use. */
export function getTabEventChannel(): TabEventChannel {
  if (!channel) {
    channel = new TabEventChannel({
      baseUrl: window.location.origin,
      authToken: getAuthToken(),
    });
    channel.start();
    // A tab that was fine when it loaded can be starved by tabs opened while
    // it sat in the background, so it re-checks whenever it comes back.
    const current = channel;
    stopProbingOnVisible = onBrowserTabVisible(() => current.probe());
  }
  return channel;
}

/** Forget the page's channel (tests only). */
export function resetTabEventChannelForTests(): void {
  stopProbingOnVisible?.();
  stopProbingOnVisible = undefined;
  channel?.stop();
  channel = undefined;
}
