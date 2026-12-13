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

/** Revocation settings for one store URL. */
export type RevocationSettingsLookup = (url: string) => ClearStoredAuthOptions;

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
 * share its one stored grant, so an opt-out on any of them wins.
 *
 * Best-effort: the OAuth store does not depend on the catalog, so an unreadable
 * one must not stop a clear. Every URL then gets the default, which revokes.
 */
export async function loadRevocationSettings(
  serverOptions: ServerLoadOptions,
): Promise<RevocationSettingsLookup> {
  const byUrl = new Map<string, ClearStoredAuthOptions>();
  try {
    const entries = await loadServerEntries(serverOptions);
    for (const { config, settings } of Object.values(entries)) {
      if (!("url" in config) || !config.url) continue;
      const url = normalizeServerUrl(config.url);
      if (byUrl.get(url)?.revoke === false) continue;
      byUrl.set(url, revocationSettingsFrom(settings));
    }
  } catch {
    byUrl.clear();
  }
  return (url) =>
    byUrl.get(normalizeServerUrl(url)) ?? revocationSettingsFrom(undefined);
}
