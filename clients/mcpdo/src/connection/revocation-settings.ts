/**
 * The per-server settings that decide whether, and how, clearing a stored
 * grant revokes it: the `oauth.revokeOnClear` opt-out and the server's custom
 * headers. `auth/clear` and `disconnect --clear-auth` start from a store URL
 * rather than a catalog entry, so they look the entry up by URL here;
 * `connect --relogin` already holds its own settings.
 */

import type { InspectorServerSettings } from "@inspector/core/mcp/types.js";
import type { ClearStoredAuthOptions } from "@inspector/core/cli/clear-stored-auth.js";
import {
  loadServerEntries,
  type ServerLoadOptions,
} from "@inspector/core/mcp/node/index.js";
import { normalizeServerUrl } from "./stored-auth.js";

/**
 * Revocation settings for one store URL. `name` is the catalog entry the user
 * picked, when they picked one; it decides whose headers are sent.
 */
export type RevocationSettingsLookup = (
  url: string,
  name?: string,
) => ClearStoredAuthOptions;

/** What a server's settings say about revoking its grant. */
export function revocationSettingsFrom(
  settings: InspectorServerSettings | undefined,
): ClearStoredAuthOptions {
  return {
    revoke: settings?.oauthRevokeOnClear !== false,
    ...(settings && { headers: settings.headers }),
  };
}

/**
 * Index the catalog/config by server URL. When several entries share a URL they
 * share its one stored grant, so an opt-out on any of them wins. Their headers
 * can differ, and then the named entry's are used. With no name, nothing in the
 * store says which entry signed in, so the first one's are.
 *
 * Best-effort: the OAuth store does not depend on the catalog, so an unreadable
 * one must not stop a clear. Every URL then gets the default, which revokes.
 */
export async function loadRevocationSettings(
  serverOptions: ServerLoadOptions,
): Promise<RevocationSettingsLookup> {
  const byUrl = new Map<string, Map<string, ClearStoredAuthOptions>>();
  try {
    const entries = await loadServerEntries(serverOptions);
    for (const [name, { config, settings }] of Object.entries(entries)) {
      if (!("url" in config) || !config.url) continue;
      const url = normalizeServerUrl(config.url);
      const byName =
        byUrl.get(url) ?? new Map<string, ClearStoredAuthOptions>();
      byUrl.set(url, byName.set(name, revocationSettingsFrom(settings)));
    }
  } catch {
    byUrl.clear();
  }
  return (url, name) => {
    const byName = byUrl.get(normalizeServerUrl(url));
    if (!byName) return revocationSettingsFrom(undefined);
    const all = [...byName.values()];
    const chosen = (name !== undefined && byName.get(name)) || all[0];
    return { ...chosen, revoke: all.every(({ revoke }) => revoke !== false) };
  };
}
