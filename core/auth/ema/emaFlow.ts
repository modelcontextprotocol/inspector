/**
 * Orchestrates the Enterprise-Managed Authorization (EMA) flow: the IdP
 * sign-in (leg 1), then minting and refreshing MCP resource tokens through the
 * ID-JAG exchange (leg 2) and its redemption (leg 3). The wire calls themselves
 * are in `wire.ts`, and are made by the SDK.
 *
 * The sequencing stays here because the SDK has no single call for it:
 * `CrossAppAccessProvider` drives the same three legs only for a client with a
 * secret and without DPoP, and it neither caches the IdP session nor pins the
 * resource authorization server's issuer before leg 2.
 */

import type { DpopSession, OAuthTokens } from "@modelcontextprotocol/client";
import type { OAuthStorage } from "../storage.js";
import { dpopSessionFromStoredKey, type CompleteDpopKey } from "../dpop.js";
import type { EnterpriseManagedAuthIdpConfig } from "../../client/types.js";
import {
  completeIdpOidcAuthorization,
  getValidIdToken,
  startIdpOidcAuthorization,
} from "./idpOidc.js";
import {
  discoverEmaResourceContext,
  discoverResourceAsMetadata,
  issuerMatchesExpected,
  type EmaResourceContext,
} from "./resourceContext.js";
import { exchangeIdJag, redeemIdJagForAccessToken } from "./wire.js";
import { resolvePersistedScopeAfterGrant } from "../scopes.js";

export interface EmaFlowConfig {
  serverUrl: string;
  idp: EnterpriseManagedAuthIdpConfig;
  resourceClientId?: string;
  resourceClientSecret?: string;
  /** Leg 3 `private_key_jwt` key (PKCS#8 PEM or private JWK); wins over the secret (#2989). */
  resourceClientPrivateKey?: string;
  /**
   * The `issuer` of the resource authorization server the resource-AS client
   * credentials were registered with. When set, a mint whose discovered
   * authorization server has any other issuer stops before the ID-JAG
   * exchange and before any request to the resource side, so the credentials
   * (and the ID-JAG) only ever go to that server. The mint itself checks it
   * before reading the IdP session, but the silent path may already have
   * read (and refreshed) that session at the user-configured IdP. Unset, the
   * server's protected-resource metadata decides, as before.
   */
  resourceExpectedIssuer?: string;
  scope?: string;
  redirectUrl: string;
  storage: OAuthStorage;
  /**
   * The server's DPoP key and session when `oauth.dpop` is on (#3194), from
   * the same stored per-server key the transport presents proofs with. Leg 3
   * signs its token request with it; the IdP legs (1 and 2) never do — the
   * ID-JAG is not a token presented to the MCP server.
   */
  dpop?: () => Promise<EmaDpopBinding | undefined>;
  fetchFn?: typeof fetch;
}

/** A DPoP key and the session that signs with it (#3194). */
export interface EmaDpopBinding {
  key: CompleteDpopKey;
  session: DpopSession;
}

/**
 * Resolve a provider's DPoP key and a session over exactly that key (#3194).
 * The provider's own session is reused when it signs with the same key, so
 * remembered nonces carry over; otherwise one is built from the key, so the
 * pair can never disagree even if the stored key changed between the reads.
 */
export async function emaDpopBinding(provider: {
  dpop(): Promise<DpopSession | undefined>;
  dpopKeyForRemote(): Promise<CompleteDpopKey | undefined>;
}): Promise<EmaDpopBinding | undefined> {
  const key = await provider.dpopKeyForRemote();
  if (!key) return undefined;
  const session = await provider.dpop();
  return {
    key,
    session:
      session?.thumbprint === key.thumbprint
        ? session
        : await dpopSessionFromStoredKey(key),
  };
}

export type TrySilentEmaAuthResult =
  | { status: "success" }
  | { status: "no_idp_session" }
  | { status: "mint_failed"; error: Error };

function wrapEmaMintError(err: unknown): Error {
  const message = err instanceof Error ? err.message : String(err);
  return new Error(`EMA legs 2–3 (resource token mint): ${message}`, {
    cause: err,
  });
}

/**
 * A completed EMA mint, and the scope it actually asked for.
 *
 * The request is not always `config.scope`: with neither a configured nor a
 * stored scope, {@link discoverEmaResourceContext} resolves it from the
 * protected resource metadata's `scopes_supported`, and that is what both
 * exchanges send. Callers need the resolved value to apply RFC 6749 §5.1 — a
 * token response that omits `scope` granted exactly what was requested.
 */
export interface EmaMintResult {
  tokens: OAuthTokens;
  requestedScope?: string;
  /** The DPoP key leg 3 signed with, saved beside the tokens it bound (#3194). */
  dpopKey?: CompleteDpopKey;
}

export async function mintEmaResourceTokens(
  config: EmaFlowConfig,
  resourceContext?: EmaResourceContext,
): Promise<EmaMintResult> {
  const ctx =
    resourceContext ??
    (await discoverEmaResourceContext(
      config.serverUrl,
      config.scope,
      config.fetchFn,
    ));
  if (!config.resourceClientId) {
    throw new Error(
      "EMA requires resource authorization server clientId (per-server oauth.clientId)",
    );
  }
  // No secret check: a resource AS that registers public clients
  // (`token_endpoint_auth_method: none`) issues no secret, and leg 3 already
  // redeems without one (#2725).

  // The ID-JAG's `aud` must equal the resource AS's issuer exactly (RFC 8414
  // treats it as an opaque string), so leg 2 sends the `issuer` its metadata
  // advertises, not a URL derived from PRM: `https://x/` and `https://x` are
  // different issuers, and a `URL` round-trip adds a slash to an origin-only
  // value while stripping one loses Auth0's (#3098). The SDK's discovery has
  // already checked that issuer against the URL it fetched (RFC 8414 §3.3),
  // and leg 3 reuses the same metadata rather than fetching it again.
  const resourceAsMetadata = await discoverResourceAsMetadata(
    ctx.resourceAsUrl,
    config.fetchFn,
  );
  const audience = resourceAsMetadata.issuer;
  // Before anything is sent to the resource side: the configured expected
  // issuer limits the resource-AS credentials, and the ID-JAG minted for
  // them, to that authorization server.
  const expectedIssuer = config.resourceExpectedIssuer?.trim();
  if (expectedIssuer && !issuerMatchesExpected(expectedIssuer, audience)) {
    throw new Error(
      `The MCP server's authorization server is ${audience}, not the expected issuer ${expectedIssuer} configured for this server; no credentials were sent`,
    );
  }

  const idToken = await getValidIdToken({
    idp: config.idp,
    storage: config.storage,
    fetchFn: config.fetchFn,
  });
  if (!idToken) {
    throw new Error("Valid IdP ID Token required for EMA token mint");
  }

  // SDK leg-2 helper requires `resource` on the wire; fall back to PRM `resource`.
  const resource = ctx.resourceUrl?.href ?? ctx.resourceMetadata.resource;
  const idJag = await exchangeIdJag({
    idp: config.idp,
    idToken,
    audience,
    resource,
    scope: ctx.scope,
    fetchFn: config.fetchFn,
  });

  const dpop = await config.dpop?.();
  const tokens = await redeemIdJagForAccessToken({
    resourceAsUrl: ctx.resourceAsUrl,
    resourceAsMetadata,
    idJag,
    resourceClientId: config.resourceClientId,
    resourceClientSecret: config.resourceClientSecret,
    resourceClientPrivateKey: config.resourceClientPrivateKey,
    expectedIssuer,
    resource: ctx.resourceUrl?.href,
    scope: ctx.scope,
    dpop: dpop?.session,
    fetchFn: config.fetchFn,
  });
  return {
    tokens,
    requestedScope: ctx.scope,
    ...(dpop && { dpopKey: dpop.key }),
  };
}

/**
 * Save a mint's tokens and the scope they carry, together.
 *
 * Every EMA mint ends here — silent, refresh, and interactive alike — because
 * all three can be the moment a newly configured or metadata-derived scope
 * first takes effect. Persisting tokens without the scope leaves the previous
 * stored value standing as though it described the new token (#2117).
 */
async function saveMintedTokens(
  config: EmaFlowConfig,
  { tokens, requestedScope, dpopKey }: EmaMintResult,
): Promise<void> {
  await config.storage.saveTokens(config.serverUrl, tokens, {
    enterpriseManaged: true,
  });
  // #3194: the key that signed leg 3 goes beside the tokens it bound, so the
  // pair stays consistent even if another holder cleared or replaced the
  // stored key while the request was in flight — as `saveTokens` does on the
  // SDK path.
  if (dpopKey) {
    await config.storage.saveDpopKey(config.serverUrl, dpopKey);
  }
  const scopeToPersist = resolvePersistedScopeAfterGrant(
    tokens.scope,
    requestedScope,
  );
  if (scopeToPersist) {
    await config.storage.saveScope(config.serverUrl, scopeToPersist);
  }
}

/** Silent path: cached IdP session + legs 2–3. */
export async function trySilentEmaAuth(
  config: EmaFlowConfig,
): Promise<TrySilentEmaAuthResult> {
  const idToken = await getValidIdToken({
    idp: config.idp,
    storage: config.storage,
    fetchFn: config.fetchFn,
  });
  if (!idToken) {
    return { status: "no_idp_session" };
  }
  try {
    await saveMintedTokens(config, await mintEmaResourceTokens(config));
    return { status: "success" };
  } catch (err) {
    return { status: "mint_failed", error: wrapEmaMintError(err) };
  }
}

export async function startEmaIdpAuthorization(
  config: EmaFlowConfig,
): Promise<URL> {
  const { authorizationUrl } = await startIdpOidcAuthorization({
    idp: config.idp,
    redirectUrl: config.redirectUrl,
    storage: config.storage,
    fetchFn: config.fetchFn,
  });
  return authorizationUrl;
}

export async function completeEmaIdpAuthorizationAndMint(
  config: EmaFlowConfig,
  authorizationCode: string,
  iss?: string,
): Promise<EmaMintResult> {
  try {
    await completeIdpOidcAuthorization({
      idp: config.idp,
      authorizationCode,
      iss,
      redirectUrl: config.redirectUrl,
      storage: config.storage,
      fetchFn: config.fetchFn,
    });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    throw new Error(`EMA leg 1 (IdP authorization code exchange): ${message}`, {
      cause: err,
    });
  }

  let minted: EmaMintResult;
  try {
    minted = await mintEmaResourceTokens(config);
  } catch (err) {
    throw wrapEmaMintError(err);
  }

  await saveMintedTokens(config, minted);
  return minted;
}

/** Re-run legs 2–3 on 401 when IdP session is still valid. */
export async function refreshEmaResourceTokens(
  config: EmaFlowConfig,
): Promise<OAuthTokens | undefined> {
  const idToken = await getValidIdToken({
    idp: config.idp,
    storage: config.storage,
    fetchFn: config.fetchFn,
  });
  if (!idToken) {
    return undefined;
  }
  const minted = await mintEmaResourceTokens(config);
  await saveMintedTokens(config, minted);
  return minted.tokens;
}
