/**
 * In-memory OAuth state store (servers + IdP sessions).
 * Persisted via `OAuthStorageBase` + `OAuthPersistBackend` backends.
 */

import type {
  OAuthClientInformation,
  OAuthTokens,
  OAuthMetadata,
  OAuthDiscoveryState,
} from "@modelcontextprotocol/client";
import type {
  IdpSessionState,
  OAuthClientRegistrationKind,
} from "./storage.js";
import type { OAuthPersistSnapshot } from "./oauth-persist.js";
import type { StoredDpopKey } from "./dpop.js";
import { getOwnEntry, setOwnEntry } from "../storage/own-entry.js";

/**
 * `clientInformation` as the Inspector persists it. No SDK release
 * (`@modelcontextprotocol/sdk` 1.x through `@modelcontextprotocol/client`
 * 2.0.0) declares the RFC 7592 registration-management credential in its
 * client-information schemas, and both parse DCR responses with
 * `OAuthClientInformationFullSchema.parse(...)` (zod strip), so the field
 * has never reached this store from a live registration — it exists only in
 * the wire response (which the UI masks for display). The secret split
 * (`oauth-secrets.ts`) handles it purely defensively: if a future SDK
 * preserves the field, it is bearer-grade and must never reach plaintext
 * `oauth.json`. Nothing in the Inspector consumes it.
 */
export type StoredOAuthClientInformation = OAuthClientInformation & {
  registration_access_token?: string;
};

/**
 * OAuth credentials bound to a single authorization-server `issuer` (SEP-2352).
 *
 * Client identifiers are unique to the AS that issued them (RFC 6749 §2.2), and
 * tokens minted by one AS must never be presented to another. The SDK v2 stamps
 * `issuer` on the objects it saves and passes `ctx.issuer` on every read/write;
 * this record is how the Inspector keys that state per authorization server so a
 * resource that migrates between ASes re-registers/re-authorizes cleanly instead
 * of reusing mismatched credentials.
 */
export interface IssuerBoundOAuthState {
  clientInformation?: StoredOAuthClientInformation;
  /** Set when {@link clientInformation} is saved — DCR vs CIMD. */
  clientRegistrationKind?: OAuthClientRegistrationKind;
  tokens?: OAuthTokens;
}

/**
 * The unkeyed tokens, with a mark an EMA save puts on them when the server's
 * issuer-keyed tokens are known to be ordinary grants, so IdP sign-out can keep
 * those (#3315). It sits on the tokens, not beside them, because an earlier
 * version running on the same store replaces this object on every save and so
 * drops a mark it does not know about; a field on the entry would survive.
 * Reads strip it.
 */
export type StoredUnkeyedTokens = OAuthTokens & {
  issuerTokensOrdinary?: boolean;
};

/**
 * OAuth state for a single server.
 *
 * Issuer-bound credentials (client info + tokens) live under {@link byIssuer},
 * keyed by AS `issuer` (SEP-2352). Per-server / per-flow state (code verifier,
 * discovered metadata, discovery state, static client info, EMA marker, and the
 * requested-scope seed) is issuer-independent and stays at the top level.
 *
 * The bare top-level {@link clientInformation} / {@link tokens} fields are the
 * **legacy unkeyed fallback**: a pre-1625 snapshot deserializes with credentials
 * here and no `issuer` stamp. Reads fall back to them when {@link byIssuer} has
 * no entry; the first issuer-stamped save promotes them into {@link byIssuer} and
 * clears the fallback (lazy migration — see `OAuthStorageBase`). New saves never
 * write the bare fields.
 */
export interface ServerOAuthState {
  /** Per-issuer credentials (SEP-2352). */
  byIssuer?: Record<string, IssuerBoundOAuthState>;
  /** Most-recently-saved issuer — answers ctx-less reads (per-request bearer token). */
  activeIssuer?: string;
  preregisteredClientInformation?: StoredOAuthClientInformation;
  codeVerifier?: string;
  scope?: string;
  serverMetadata?: OAuthMetadata;
  /** RFC 9728/8414 discovery cache; persisted alongside {@link codeVerifier} (SEP-2352 callback-leg binding). */
  discoveryState?: OAuthDiscoveryState;
  /**
   * Set when resource tokens were minted via EMA (legs 2–3). It describes the
   * unkeyed {@link tokens}; see {@link issuerTokensAreOrdinary} for what it
   * says about the ones under {@link byIssuer}.
   */
  enterpriseManaged?: boolean;
  /**
   * The DPoP proof key (RFC 9449, #2981) the server's tokens are bound to.
   * Per server rather than per issuer: the SDK asks the provider for its
   * session before it knows which authorization server will answer. Cleared
   * with the tokens — a bound token is useless without it, and it is useless
   * without one. On Node its `privateJwk` lives in the secret store, never in
   * `oauth.json` (see `oauth-secrets.ts`).
   */
  dpopKey?: StoredDpopKey;

  /** @deprecated Legacy unkeyed fallback — see {@link ServerOAuthState}. */
  clientInformation?: StoredOAuthClientInformation;
  /** @deprecated Legacy unkeyed fallback — see {@link ServerOAuthState}. */
  clientRegistrationKind?: OAuthClientRegistrationKind;
  /** @deprecated Legacy unkeyed fallback — see {@link ServerOAuthState}. */
  tokens?: StoredUnkeyedTokens;
}

/** Whether any issuer slot of this server holds tokens. */
export function hasIssuerTokens(state: ServerOAuthState): boolean {
  return Object.values(state.byIssuer ?? {}).some(
    (slot) => slot?.tokens !== undefined,
  );
}

/**
 * Whether the tokens under {@link ServerOAuthState.byIssuer} are known to be
 * ordinary grants, which IdP sign-out must leave alone (#3315).
 *
 * On an entry an earlier version flagged they may not be. Before #3307 an
 * ordinary connection could read the EMA tokens, and the SDK then saved them,
 * or a refresh of them, under the issuer. Such an entry looks the same as one
 * with a genuine ordinary grant, so it counts as unknown, and sign-out clears
 * it whole: losing a grant is better than keeping an EMA token.
 */
export function issuerTokensAreOrdinary(state: ServerOAuthState): boolean {
  if (state.enterpriseManaged !== true || !hasIssuerTokens(state)) return true;
  return state.tokens?.issuerTokensOrdinary === true;
}

/**
 * OAuth store state (all servers) plus mutation helpers.
 */
export interface OAuthStoreState {
  servers: Record<string, ServerOAuthState>;
  idpSessions: Record<string, IdpSessionState>;
  getServerState: (serverUrl: string) => ServerOAuthState;
  setServerState: (serverUrl: string, state: Partial<ServerOAuthState>) => void;
  clearServerState: (serverUrl: string) => void;
  getIdpSession: (issuer: string) => IdpSessionState;
  setIdpSession: (issuer: string, updates: Partial<IdpSessionState>) => void;
  clearIdpSession: (issuer: string) => void;
  clearEnterpriseManagedResourceServers: () => void;
}

/**
 * Mutable in-memory OAuth state keyed by server URL and IdP issuer.
 */
export class OAuthMemoryStore {
  private servers: Record<string, ServerOAuthState> = {};
  private idpSessions: Record<string, IdpSessionState> = {};

  constructor(initial?: OAuthPersistSnapshot) {
    if (initial) {
      this.replace(initial);
    }
  }

  getState(): OAuthStoreState {
    return {
      servers: this.servers,
      idpSessions: this.idpSessions,
      getServerState: (serverUrl: string) => {
        // Own-property read: a missing `__proto__` key must answer `{}`,
        // not the inherited `Object.prototype`.
        return getOwnEntry(this.servers, serverUrl) || {};
      },
      setServerState: (
        serverUrl: string,
        updates: Partial<ServerOAuthState>,
      ) => {
        this.servers = {
          ...this.servers,
          // Computed keys define own properties, so this write is safe for
          // `__proto__`; only the merge-base read needs the own guard.
          [serverUrl]: {
            ...getOwnEntry(this.servers, serverUrl),
            ...updates,
          },
        };
      },
      clearServerState: (serverUrl: string) => {
        const rest = { ...this.servers };
        delete rest[serverUrl];
        this.servers = rest;
      },
      getIdpSession: (issuer: string) => {
        return getOwnEntry(this.idpSessions, issuer) || {};
      },
      setIdpSession: (issuer: string, updates: Partial<IdpSessionState>) => {
        this.idpSessions = {
          ...this.idpSessions,
          [issuer]: {
            ...getOwnEntry(this.idpSessions, issuer),
            ...updates,
          },
        };
      },
      clearIdpSession: (issuer: string) => {
        const rest = { ...this.idpSessions };
        delete rest[issuer];
        this.idpSessions = rest;
      },
      clearEnterpriseManagedResourceServers: () => {
        const rest = { ...this.servers };
        for (const [url, serverState] of Object.entries(this.servers)) {
          if (serverState.enterpriseManaged !== true) continue;
          if (
            hasIssuerTokens(serverState) &&
            issuerTokensAreOrdinary(serverState)
          ) {
            setOwnEntry(rest, url, {
              ...serverState,
              tokens: undefined,
              enterpriseManaged: undefined,
            });
          } else {
            delete rest[url];
          }
        }
        this.servers = rest;
      },
    };
  }

  snapshot(): OAuthPersistSnapshot {
    return {
      servers: { ...this.servers },
      idpSessions: { ...this.idpSessions },
    };
  }

  replace(snapshot: OAuthPersistSnapshot): void {
    this.servers = { ...(snapshot.servers ?? {}) };
    this.idpSessions = { ...(snapshot.idpSessions ?? {}) };
  }
}
