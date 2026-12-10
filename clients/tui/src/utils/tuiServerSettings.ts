/**
 * Adjusts the server settings the TUI passes to InspectorClient. See the
 * comment on `tuiServerSettings` below for why `paginatedLists` is cleared.
 */

import type { InspectorServerSettings } from "@inspector/core/mcp/types.js";

/**
 * The per-server settings the TUI hands to `InspectorClient` (#3041).
 *
 * `mcp.json` is shared with the web client, so a server entry can carry
 * `paginatedLists: true` from web's "Fetch Lists One Page at a Time" setting.
 * Core reads that flag as "a `Paged*State` owns page 1": the tools, resources,
 * prompts and events `Managed*State`s skip their connect-time load and leave
 * it to the paged state (#1721). The TUI builds only `Managed*State`s and has
 * no page-at-a-time UI, so with the flag left on nothing ever loads those
 * lists — the tabs read `(0)` with no error and no way to fetch them.
 *
 * So the TUI clears the flag on the copy it gives the client, and loads every
 * list in full on connect, as it does for a server without the setting. This
 * is in-memory only: the TUI never writes `mcp.json`, so web still finds the
 * setting where the user left it.
 */
export function tuiServerSettings(
  settings: InspectorServerSettings,
): InspectorServerSettings {
  if (!settings.paginatedLists) return settings;
  return { ...settings, paginatedLists: false };
}
