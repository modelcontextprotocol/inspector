/**
 * mcpdo's view of the shared OAuth store: listing, showing and clearing stored
 * server entries for the `auth/*` commands and `--relogin`. It re-implements
 * `normalizeServerUrl` locally rather than importing the one-shot CLI.
 */

import {
  clearAllOAuthClientState,
  getStateFilePath,
  NodeOAuthStorage,
  resetNodeOAuthStorageCache,
} from "@inspector/core/auth/node/storage-node.js";
import { readOAuthStore } from "@inspector/core/auth/node/oauth-persist-file.js";
import {
  summarizeAccessToken,
  type AccessTokenSummary,
} from "@inspector/core/auth/accessTokenClaims.js";
import {
  CliExitCodeError,
  EXIT_CODES,
} from "@inspector/core/cli/error-handler.js";

/** Same canonicalisation as one-shot `normalizeServerUrl` (avoid importing cli.ts). */
export function normalizeServerUrl(serverUrl: string): string {
  try {
    return new URL(serverUrl).href;
  } catch {
    return serverUrl;
  }
}

export type StoredAuthEntry = {
  url: string;
  hasTokens: boolean;
  hasRefreshToken: boolean;
};

export type StoredAuthList = {
  oauthStatePath: string;
  servers: StoredAuthEntry[];
};

type TokenBlob = {
  access_token?: string;
  refresh_token?: string;
};

function tokenFlagsFromState(state: unknown): {
  hasTokens: boolean;
  hasRefreshToken: boolean;
} {
  if (state == null || typeof state !== "object") {
    return { hasTokens: false, hasRefreshToken: false };
  }
  const s = state as {
    tokens?: TokenBlob;
    byIssuer?: Record<string, { tokens?: TokenBlob }>;
  };
  // Aggregate across every token slot: with multiple issuers, returning at
  // the first access-token-bearing slot would make hasRefreshToken depend on
  // object insertion order.
  let hasTokens = Boolean(s.tokens?.access_token);
  let hasRefreshToken = hasTokens && Boolean(s.tokens?.refresh_token);
  for (const slot of Object.values(s.byIssuer ?? {})) {
    if (slot?.tokens?.access_token) {
      hasTokens = true;
      if (slot.tokens.refresh_token) hasRefreshToken = true;
    }
  }
  return { hasTokens, hasRefreshToken };
}

async function readServersMap(
  statePath: string,
): Promise<Record<string, unknown>> {
  // readOAuthStore rejoins secrets (tokens, client secrets) from the secret
  // store into the snapshot — the raw oauth.json blob no longer carries them,
  // so parsing the file directly would report every entry as token-less.
  const snapshot = await readOAuthStore(statePath);
  if (snapshot?.servers && typeof snapshot.servers === "object") {
    return snapshot.servers as Record<string, unknown>;
  }
  return {};
}

/** List every server key in the shared OAuth store (tokens optional). */
export async function listStoredAuth(): Promise<StoredAuthList> {
  const oauthStatePath = getStateFilePath();
  const servers = await readServersMap(oauthStatePath);
  const entries = Object.keys(servers)
    .sort((a, b) => a.localeCompare(b))
    .map((url) => ({
      url,
      ...tokenFlagsFromState(servers[url]),
    }));
  return { oauthStatePath, servers: entries };
}

/**
 * Resolve a user-supplied key to a stored server URL (exact, then normalised).
 */
export async function resolveStoredAuthKey(key: string): Promise<string> {
  const trimmed = key.trim();
  if (!trimmed) {
    throw new CliExitCodeError(
      EXIT_CODES.USAGE,
      "auth/clear requires a server URL key (from auth/list) or --all",
      { code: "usage" },
    );
  }
  const { servers } = await listStoredAuth();
  const urls = servers.map((s) => s.url);
  if (urls.includes(trimmed)) return trimmed;
  const normalized = normalizeServerUrl(trimmed);
  if (urls.includes(normalized)) return normalized;
  // Allow clearing a key that is not listed (no-op clear) when it normalises
  // to a URL — still useful after partial writes.
  if (normalized !== trimmed || /^https?:\/\//i.test(trimmed)) {
    return normalized;
  }
  throw new CliExitCodeError(
    EXIT_CODES.USAGE,
    `No stored auth entry for '${trimmed}'. Use auth/list to see keys.`,
    { code: "usage" },
  );
}

export type StoredAuthShow = {
  url: string;
  hasTokens: boolean;
  hasRefreshToken: boolean;
  /**
   * Decoded (unverified) claims for a JWT access token, or the token
   * response's scope / expires_in for an opaque one (#2845). Never the token
   * itself — this output is meant to be pasted into an issue.
   */
  accessToken?: AccessTokenSummary;
};

/** Read one server's stored access token and summarise it for display. */
export async function showStoredAuth(key: string): Promise<StoredAuthShow> {
  const url = await resolveStoredAuthKey(key);
  const tokens = await new NodeOAuthStorage().getTokens(url);
  if (!tokens?.access_token) {
    return { url, hasTokens: false, hasRefreshToken: false };
  }
  return {
    url,
    hasTokens: true,
    hasRefreshToken: Boolean(tokens.refresh_token),
    accessToken: summarizeAccessToken(tokens),
  };
}

/** Clear one server's OAuth state from the shared store. */
export async function clearStoredAuth(key: string): Promise<{ url: string }> {
  const url = await resolveStoredAuthKey(key);
  const storage = new NodeOAuthStorage();
  await storage.clear(url);
  resetNodeOAuthStorageCache();
  return { url };
}

/** Clear every server entry in the shared OAuth store. */
export async function clearAllStoredAuth(): Promise<{ cleared: number }> {
  const before = await listStoredAuth();
  await clearAllOAuthClientState();
  resetNodeOAuthStorageCache();
  return { cleared: before.servers.length };
}

/**
 * Drop stored OAuth state for an HTTP(S) server URL so the next connect cannot
 * silently reuse tokens (`--relogin`). No-op when `serverUrl` is missing
 * (stdio / no URL-keyed entry) — interactive login still only runs if auth is required.
 */
export async function clearStoredAuthForRelogin(
  serverUrl: string | undefined,
): Promise<void> {
  if (!serverUrl?.trim()) return;
  const url = normalizeServerUrl(serverUrl.trim());
  const storage = new NodeOAuthStorage();
  await storage.clear(url);
  resetNodeOAuthStorageCache();
}
