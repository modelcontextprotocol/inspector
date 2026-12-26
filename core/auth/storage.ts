/**
 * The `OAuthStorage` contract every OAuth persistence backend satisfies
 * (browser sessionStorage, Node file, remote HTTP), its option and snapshot
 * types, and the storage-key helpers. Interface only; the shared implementation
 * is `OAuthStorageBase` in oauth-storage.ts.
 */

import type {
  OAuthClientInformation,
  StoredOAuthClientInformation,
  OAuthTokens,
  OAuthMetadata,
  OAuthDiscoveryState,
} from "@modelcontextprotocol/client";
import type { OAuthClientRegistrationKind } from "./types.js";
import type { CompleteDpopKey } from "./dpop.js";

/**
 * Abstract storage interface for OAuth state
 * Supports browser (sessionStorage), Node.js (file), and remote HTTP backends.
 */
export interface SaveTokensOptions {
  /**
   * Marks resource tokens minted via EMA (legs 2–3), for sign-out cleanup and
   * so {@link GetTokensOptions.enterpriseManaged} can tell them apart.
   */
  enterpriseManaged?: boolean;
  /**
   * Authorization-server `issuer` these tokens are bound to (SEP-2352). When set,
   * tokens are keyed under `(server, issuer)`; when omitted (legacy callers) they
   * write the per-server fallback slot. {@link enterpriseManaged} tokens always
   * write that slot, so they never replace an ordinary grant from the same issuer.
   */
  issuer?: string;
}

export interface GetTokensOptions {
  /**
   * Which grant to read (#3307). One server can hold both an ordinary OAuth
   * grant and EMA-minted tokens, when its EMA setting was changed, and a
   * connection must present only its own kind. `true` returns EMA tokens only,
   * `false` ordinary ones only; omitted, either kind, the ordinary one first.
   */
  enterpriseManaged?: boolean;
}

export type { OAuthClientRegistrationKind };

export interface SaveClientInformationOptions {
  registrationKind: "dcr" | "cimd";
  /**
   * Authorization-server `issuer` this client registration is bound to (SEP-2352).
   * Client identifiers are unique to the AS that issued them (RFC 6749 §2.2).
   */
  issuer?: string;
}

/**
 * A server's revocation-relevant state, taken and deleted in one step by
 * {@link OAuthStorage.takeRevocationSnapshot}. Values are as stored — unparsed
 * — so validation can happen after the mutation rather than inside it.
 */
export interface RevocationSnapshot {
  /** Credentials per authorization-server issuer (SEP-2352). */
  byIssuer: Record<
    string,
    { tokens?: unknown; clientInformation?: unknown } | undefined
  >;
  /** The legacy unkeyed slot, for entries predating issuer binding. */
  legacyTokens?: unknown;
  legacyClientInformation?: unknown;
  /** The static/preconfigured registration, if any. */
  preregisteredClientInformation?: unknown;
  /**
   * The top-level cached authorization-server metadata slot
   * (`saveServerMetadata`). The SDK's OAuth flow does not write it; see
   * {@link RevocationSnapshot.discoveryMetadata} for the one it does write.
   */
  serverMetadata?: unknown;
  /**
   * The authorization-server metadata the SDK persisted with its discovery
   * state (`saveDiscoveryState` → `authorizationServerMetadata`). This is
   * where the standard OAuth flow leaves the document describing the
   * authorization server that minted the stored grant, so revocation has to
   * read it — reading only `serverMetadata` left nothing to revoke against.
   */
  discoveryMetadata?: unknown;
  /**
   * The authorization-server URL recorded with that discovery state, which
   * {@link RevocationSnapshot.discoveryMetadata}'s `issuer` must match
   * (RFC 8414 §3.3) before revocation trusts the document.
   */
  discoveryAuthorizationServerUrl?: unknown;
}

export interface OAuthStorage {
  /**
   * Optional preload of persisted state into memory. Getters and setters load
   * automatically when needed; use this only for fail-fast at known boundaries
   * (e.g. OAuth callback resume after a full-page navigation).
   */
  load(): Promise<void>;

  /**
   * Get client information (preregistered or dynamically registered).
   *
   * @param issuer - When set, return the registration bound to this AS `issuer`
   *   (SEP-2352). When omitted, return the active-issuer slot, falling back to
   *   the legacy unkeyed entry.
   */
  getClientInformation(
    serverUrl: string,
    isPreregistered?: boolean,
    issuer?: string,
  ): Promise<OAuthClientInformation | undefined>;

  /**
   * Get how the dynamic client registration slot was established.
   */
  getClientRegistrationKind(
    serverUrl: string,
    issuer?: string,
  ): Promise<OAuthClientRegistrationKind | undefined>;

  /**
   * Save client information (dynamically registered)
   */
  saveClientInformation(
    serverUrl: string,
    clientInformation: OAuthClientInformation,
    options: SaveClientInformationOptions,
  ): Promise<void>;

  /**
   * Save preregistered client information (static client from config). An
   * `issuer` stamp on it (SEP-2352) is kept with the client and returned by
   * the preregistered read (#2751).
   */
  savePreregisteredClientInformation(
    serverUrl: string,
    clientInformation: StoredOAuthClientInformation,
  ): Promise<void>;

  /**
   * Clear client information. When `issuer` is set, clear only that AS's
   * registration; when omitted, clear every issuer's registration plus the
   * legacy unkeyed entry.
   */
  clearClientInformation(
    serverUrl: string,
    isPreregistered?: boolean,
    issuer?: string,
  ): Promise<void>;

  /**
   * Get OAuth tokens. When `issuer` is set, return that AS's tokens (SEP-2352);
   * when omitted, return the active-issuer tokens, falling back to the legacy
   * unkeyed entry (the transport's per-request bearer read).
   */
  getTokens(
    serverUrl: string,
    issuer?: string,
    options?: GetTokensOptions,
  ): Promise<OAuthTokens | undefined>;

  /**
   * Save OAuth tokens
   */
  saveTokens(
    serverUrl: string,
    tokens: OAuthTokens,
    options?: SaveTokensOptions,
  ): Promise<void>;

  /**
   * Clear OAuth tokens. When `issuer` is set, clear only that AS's tokens; when
   * omitted, clear every issuer's tokens plus the legacy unkeyed entry. The
   * server's DPoP key (#2981) goes with the last of them: a key with no token
   * left to present is not kept.
   */
  clearTokens(serverUrl: string, issuer?: string): Promise<void>;

  /**
   * Get the server's DPoP proof key (RFC 9449, #2981), or `undefined` when none
   * is stored or the stored one cannot sign (its private half is missing).
   */
  getDpopKey(serverUrl: string): Promise<CompleteDpopKey | undefined>;

  /**
   * Save the server's DPoP proof key, beside its tokens. Cleared by
   * {@link clearTokens} and {@link clear}, never on its own.
   */
  saveDpopKey(serverUrl: string, key: CompleteDpopKey): Promise<void>;

  /**
   * Get code verifier (for PKCE)
   */
  getCodeVerifier(serverUrl: string): Promise<string | undefined>;

  /**
   * Save code verifier (for PKCE)
   */
  saveCodeVerifier(serverUrl: string, codeVerifier: string): Promise<void>;

  /**
   * Clear code verifier
   */
  clearCodeVerifier(serverUrl: string): Promise<void>;

  /**
   * Get scope
   */
  getScope(serverUrl: string): Promise<string | undefined>;

  /**
   * Save scope
   */
  saveScope(serverUrl: string, scope: string | undefined): Promise<void>;

  /**
   * Clear scope
   */
  clearScope(serverUrl: string): Promise<void>;

  /**
   * Get server metadata discovered during OAuth
   */
  getServerMetadata(serverUrl: string): Promise<OAuthMetadata | null>;

  /**
   * Save server metadata discovered during OAuth
   */
  saveServerMetadata(serverUrl: string, metadata: OAuthMetadata): Promise<void>;

  /**
   * Clear server metadata
   */
  clearServerMetadata(serverUrl: string): Promise<void>;

  /**
   * Get the cached RFC 9728/8414 discovery state (SEP-2352). The SDK restores it
   * to skip re-discovery and, on the authorization-code callback leg, to bind the
   * exchange to the AS that minted the code (`AuthorizationServerMismatchError`).
   */
  getDiscoveryState(
    serverUrl: string,
  ): Promise<OAuthDiscoveryState | undefined>;

  /**
   * Save the RFC 9728/8414 discovery state. Persisted alongside the code verifier
   * so it survives the authorization redirect round-trip.
   */
  saveDiscoveryState(
    serverUrl: string,
    state: OAuthDiscoveryState,
  ): Promise<void>;

  /**
   * Clear the cached discovery state (SDK `invalidateCredentials('discovery')`).
   */
  clearDiscoveryState(serverUrl: string): Promise<void>;

  /**
   * Atomically read everything RFC 7009 revocation needs, and clear the
   * server's state in the same step (#2144).
   *
   * Split reads followed by a separate `clear` are a check-then-act: each
   * `await` yields, and an OAuth completion landing in one of those gaps saves
   * a fresh grant that the clear then deletes. Doing both against one
   * synchronous view of the in-memory state closes that window, and the network
   * requests are sent afterwards from the returned snapshot.
   *
   * The values are returned **unparsed**, exactly as stored. Schema validation
   * is pure and belongs after the mutation — running it in between would
   * reintroduce the `await` this exists to remove.
   *
   * ⚠️ In-process only. Nothing in this store takes a cross-process lock —
   * every mutation here is a read-modify-write over a loaded snapshot — so a
   * second Inspector writing concurrently can still lose an update. That is a
   * property of the store, not of this method; `clear` alone has always had it.
   */
  takeRevocationSnapshot(serverUrl: string): Promise<RevocationSnapshot>;

  /**
   * Clear all OAuth data for a server
   */
  clear(serverUrl: string): Promise<void>;

  /**
   * Get cached IdP OIDC session for EMA (keyed by issuer).
   */
  getIdpSession(issuer: string): Promise<IdpSessionState | undefined>;

  /**
   * Save IdP OIDC session fields for EMA.
   */
  saveIdpSession(
    issuer: string,
    session: Partial<IdpSessionState>,
  ): Promise<void>;

  /**
   * Clear cached IdP session for an issuer.
   */
  clearIdpSession(issuer: string): Promise<void>;

  /**
   * Remove every EMA-minted token. A server that also holds an ordinary grant
   * keeps it (#3315); any other EMA server's entry is removed whole.
   */
  clearEnterpriseManagedResourceServers(): Promise<void>;
}

/**
 * Cached IdP OIDC session for EMA leg 1.
 */
export interface IdpSessionState {
  idToken?: string;
  refreshToken?: string;
  /** Epoch ms when the ID Token expires (when known). */
  idTokenExpiresAt?: number;
}

/**
 * Generate server-specific storage key
 */
export function getServerSpecificKey(
  baseKey: string,
  serverUrl: string,
): string {
  return `[${serverUrl}] ${baseKey}`;
}

/**
 * Base storage keys for OAuth data
 */
export const OAUTH_STORAGE_KEYS = {
  CODE_VERIFIER: "mcp_code_verifier",
  TOKENS: "mcp_tokens",
  CLIENT_INFORMATION: "mcp_client_information",
  PREREGISTERED_CLIENT_INFORMATION: "mcp_preregistered_client_information",
  SERVER_METADATA: "mcp_server_metadata",
  SCOPE: "mcp_scope",
} as const;
