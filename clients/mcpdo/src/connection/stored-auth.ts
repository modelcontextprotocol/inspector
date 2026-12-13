/**
 * mcpdo's view of the shared OAuth store: listing, showing and clearing stored
 * server entries for the `auth/*` commands. Clearing goes through the
 * clear-and-revoke helper both CLIs share (`core/cli/clear-stored-auth.ts`). It
 * re-implements `normalizeServerUrl` locally rather than importing the one-shot
 * CLI.
 */

import {
  getStateFilePath,
  NodeOAuthStorage,
} from "@inspector/core/auth/node/storage-node.js";
import { readOAuthStore } from "@inspector/core/auth/node/oauth-persist-file.js";
import {
  summarizeAccessToken,
  type AccessTokenSummary,
} from "@inspector/core/auth/accessTokenClaims.js";
import type { TokenRevocationOutcome } from "@inspector/core/auth/revocation.js";
import {
  clearAndRevokeStoredAuth,
  clearAndRevokeStoredAuthEntries,
  type ClearStoredAuthOptions,
} from "@inspector/core/cli/clear-stored-auth.js";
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

/** One cleared store entry and what became of its grant. */
export type ClearedStoredAuth = {
  url: string;
  /** Absent when the server opted out of revocation (`oauth.revokeOnClear`). */
  revocation?: TokenRevocationOutcome;
};

/**
 * Clear one server's OAuth state from the shared store and revoke its grant.
 * `name` is the friendly name `key` was resolved from, if any.
 */
export async function clearStoredAuth(
  key: string,
  settingsFor: (url: string, name?: string) => ClearStoredAuthOptions,
  name?: string,
): Promise<ClearedStoredAuth> {
  const url = await resolveStoredAuthKey(key);
  const revocation = await clearAndRevokeStoredAuth(
    url,
    settingsFor(url, name),
  );
  return { url, ...(revocation && { revocation }) };
}

/** Clear every server entry in the shared OAuth store, revoking each grant. */
export async function clearAllStoredAuth(
  settingsFor: (url: string) => ClearStoredAuthOptions,
): Promise<{ cleared: number; servers: ClearedStoredAuth[] }> {
  const { servers } = await listStoredAuth();
  const outcomes = await clearAndRevokeStoredAuthEntries(
    servers.map(({ url }) => ({ ...settingsFor(url), serverUrl: url })),
  );
  return {
    cleared: servers.length,
    servers: servers.map(({ url }, i) => {
      const revocation = outcomes[i];
      return { url, ...(revocation && { revocation }) };
    }),
  };
}
