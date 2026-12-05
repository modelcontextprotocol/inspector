/**
 * The TUI's view of the fetch log: every entry redacted, computed once per
 * entry (#3077).
 *
 * The fetch log keeps real header and body values so the web Network tab can
 * mask them and reveal them on request. The TUI has no reveal control, so its
 * Requests tab shows — and copies — `redactFetchRequestEntry` copies instead.
 *
 * Redacting parses and re-serializes both bodies, and the log hands back a
 * fresh array on every append, body fill-in and stream-counter tick. Mapping
 * the whole history each time would reprocess every retained body on the TUI
 * thread for a one-entry change. The log never mutates an entry — an update
 * replaces it with a new object — so a cache keyed by entry identity is exact:
 * an unchanged entry hits, a replaced one misses, and a dropped one is
 * collected with its key.
 */

import type { FetchRequestEntry } from "@inspector/core/mcp/index.js";
import { redactFetchRequestEntry } from "@inspector/core/mcp/fetchTracking.js";

const redacted = new WeakMap<FetchRequestEntry, FetchRequestEntry>();

/** `entry` with every credential redacted, from the cache when it is unchanged. */
export function redactedFetchRequest(
  entry: FetchRequestEntry,
): FetchRequestEntry {
  const cached = redacted.get(entry);
  if (cached) return cached;
  const copy = redactFetchRequestEntry(entry);
  redacted.set(entry, copy);
  return copy;
}

/** The whole log, redacted entry by entry through {@link redactedFetchRequest}. */
export function redactedFetchRequests(
  entries: readonly FetchRequestEntry[],
): FetchRequestEntry[] {
  return entries.map(redactedFetchRequest);
}
