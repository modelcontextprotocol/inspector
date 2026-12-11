/**
 * The IdP leg of enterprise-managed authorization (EMA): OIDC discovery against
 * the enterprise IdP, the authorization-code login, refresh, and a cached "give
 * me a valid ID Token" accessor. The ID Token it yields is what the later legs
 * exchange for resource-server tokens.
 *
 * The token requests themselves — the code exchange and the refresh — are the
 * SDK's (`startAuthorization`, `exchangeAuthorization`, `refreshAuthorization`),
 * so they share its token-endpoint hardening. What stays here is what the SDK
 * has no notion of: an OIDC Discovery 1.0 lookup tried before RFC 8414 (the
 * only document that carries `end_session_endpoint`), and an IdP session keyed
 * by issuer that caches the ID Token and refreshes it on expiry. The SDK's
 * `auth()` orchestrates a login against the MCP server's own authorization
 * server and persists access tokens, not an ID Token for a second AS.
 */

import {
  discoverAuthorizationServerMetadata,
  exchangeAuthorization,
  refreshAuthorization,
  startAuthorization,
} from "@modelcontextprotocol/client";
import type {
  OAuthClientInformation,
  OAuthMetadata,
  OAuthTokens,
} from "@modelcontextprotocol/client";
import { OAuthMetadataSchema } from "@modelcontextprotocol/core";
import type { OAuthStorage } from "../storage.js";
import type { EnterpriseManagedAuthIdpConfig } from "../../client/types.js";
import { generateOAuthState, parseHttpUrl } from "../utils.js";
import { IDP_OIDC_SCOPES } from "./constants.js";
import { isJwtExpired, jwtExpiresAtMs } from "./jwt.js";
import { idpOAuthStorageKey, normalizeIdpIssuer } from "./storage.js";
import { observeRedirects, wrapTokenRequestError } from "./wire.js";

function idpClientInformation(
  idp: EnterpriseManagedAuthIdpConfig,
): OAuthClientInformation {
  return {
    client_id: idp.clientId,
    client_secret: idp.clientSecret,
    token_endpoint_auth_method: "client_secret_post",
  } as OAuthClientInformation;
}

async function resolveIdpMetadata(
  issuer: string,
  storage: OAuthStorage,
  fetchFn?: typeof fetch,
): Promise<OAuthMetadata> {
  const storageKey = idpOAuthStorageKey(issuer);
  const cached = await storage.getServerMetadata(storageKey);
  if (cached?.token_endpoint) {
    return cached;
  }
  return discoverIdpMetadata(issuer, fetchFn);
}

/** The OpenID Connect Discovery 1.0 well-known path. */
const OIDC_WELL_KNOWN = "/.well-known/openid-configuration";

/**
 * Fetch the issuer's OpenID Connect Discovery document directly.
 *
 * The EMA IdP leg is an OIDC flow (it requests the `openid` scope and consumes
 * an ID token), so OIDC Discovery 1.0 is the spec-correct metadata document for
 * it — and the only one that can carry `end_session_endpoint`, which
 * `clearEmaIdpSession` reads from the login-time cache to offer RP-initiated
 * logout. The SDK's `discoverAuthorizationServerMetadata` tries the RFC 8414
 * path first, and an IdP that serves both documents answers there with plain
 * OAuth metadata that legitimately omits the OIDC-only fields.
 *
 * Returns `undefined` on any failure — non-2xx, network error, or a body that
 * is not valid authorization-server metadata — so the caller can fall back to
 * the SDK's discovery, which raises its own errors for an issuer that is
 * genuinely unreachable.
 */
async function fetchOpenIdConfiguration(
  issuer: string,
  issuerUrl: URL,
  fetchFn?: typeof fetch,
): Promise<OAuthMetadata | undefined> {
  // OIDC Discovery 1.0 §4.1: the well-known path is appended after the
  // issuer's path component.
  const url = new URL(
    `${issuerUrl.pathname.replace(/\/$/, "")}${OIDC_WELL_KNOWN}`,
    issuerUrl.origin,
  );
  try {
    const response = await (fetchFn ?? fetch)(url);
    if (!response.ok) return undefined;
    const parsed = OAuthMetadataSchema.safeParse(await response.json());
    if (!parsed.success) return undefined;
    // OIDC Discovery 1.0 §4.3: the document's `issuer` MUST be identical to
    // the issuer the document was fetched for — an exact string match against
    // the configured issuer, not a normalized one (`issuerUrl.href` won't do:
    // URL canonicalization appends a trailing slash to an origin-only URL).
    // The SDK's RFC 8414 fallback enforces its own issuer-echo check, so this
    // direct path must too — a mismatched document is treated as invalid,
    // falling back to the SDK.
    if (parsed.data.issuer !== issuer) {
      return undefined;
    }
    return parsed.data;
  } catch {
    return undefined;
  }
}

export async function discoverIdpMetadata(
  issuer: string,
  fetchFn?: typeof fetch,
): Promise<OAuthMetadata> {
  const issuerUrl = parseHttpUrl(issuer, "EMA IdP issuer (Client Settings)");
  const oidcMetadata = await fetchOpenIdConfiguration(
    issuer.trim(),
    issuerUrl,
    fetchFn,
  );
  if (oidcMetadata) {
    return oidcMetadata;
  }
  const metadata = await discoverAuthorizationServerMetadata(issuerUrl, {
    fetchFn,
  });
  if (!metadata) {
    throw new Error(
      `Failed to discover OIDC metadata for IdP issuer ${issuer}`,
    );
  }
  return OAuthMetadataSchema.parse(metadata);
}

export async function startIdpOidcAuthorization(params: {
  idp: EnterpriseManagedAuthIdpConfig;
  redirectUrl: string;
  storage: OAuthStorage;
  fetchFn?: typeof fetch;
}): Promise<{ authorizationUrl: URL }> {
  const issuer = normalizeIdpIssuer(params.idp.issuer);
  const metadata = await resolveIdpMetadata(
    issuer,
    params.storage,
    params.fetchFn,
  );
  const clientInformation = idpClientInformation(params.idp);
  const storageKey = idpOAuthStorageKey(issuer);
  const state = generateOAuthState();
  const issuerUrl = parseHttpUrl(issuer, "EMA IdP issuer (Client Settings)");
  const { authorizationUrl, codeVerifier } = await startAuthorization(
    issuerUrl,
    {
      metadata,
      clientInformation,
      redirectUrl: params.redirectUrl,
      scope: IDP_OIDC_SCOPES,
      state,
    },
  );
  await params.storage.saveCodeVerifier(storageKey, codeVerifier);
  await params.storage.savePreregisteredClientInformation(
    storageKey,
    clientInformation,
  );
  // Stash IdP metadata for token exchange on callback.
  await params.storage.saveServerMetadata(storageKey, metadata);
  return { authorizationUrl };
}

export async function completeIdpOidcAuthorization(params: {
  idp: EnterpriseManagedAuthIdpConfig;
  authorizationCode: string;
  /**
   * RFC 9207 `iss` from the IdP callback. Forwarded to the SDK, which rejects
   * the exchange when the IdP metadata advertises
   * `authorization_response_iss_parameter_supported` but no `iss` arrives.
   */
  iss?: string;
  redirectUrl: string;
  storage: OAuthStorage;
  fetchFn?: typeof fetch;
}): Promise<{
  idToken: string;
  refreshToken?: string;
  idTokenExpiresAt?: number;
}> {
  const issuer = normalizeIdpIssuer(params.idp.issuer);
  const storageKey = idpOAuthStorageKey(issuer);
  const metadata = await params.storage.getServerMetadata(storageKey);
  if (!metadata) {
    throw new Error("IdP OAuth metadata not found — restart EMA IdP login");
  }
  const clientInformation =
    (await params.storage.getClientInformation(storageKey, true)) ??
    (await params.storage.getClientInformation(storageKey));
  if (!clientInformation) {
    throw new Error("IdP client information not found — restart EMA IdP login");
  }
  const codeVerifier = await params.storage.getCodeVerifier(storageKey);
  if (!codeVerifier) {
    throw new Error("IdP PKCE verifier not found — restart EMA IdP login");
  }

  const issuerUrl = parseHttpUrl(issuer, "EMA IdP issuer (Client Settings)");
  const tokens = await exchangeAuthorization(issuerUrl, {
    metadata,
    clientInformation,
    authorizationCode: params.authorizationCode,
    iss: params.iss,
    codeVerifier,
    redirectUri: params.redirectUrl,
    fetchFn: params.fetchFn,
  });

  const idToken = tokens.id_token;
  if (!idToken) {
    throw new Error("IdP token response did not include an ID Token");
  }

  await params.storage.clearCodeVerifier(storageKey);
  const idTokenExpiresAt = jwtExpiresAtMs(idToken);
  await params.storage.saveIdpSession(issuer, {
    idToken,
    refreshToken: tokens.refresh_token,
    idTokenExpiresAt,
  });

  return {
    idToken,
    refreshToken: tokens.refresh_token,
    idTokenExpiresAt,
  };
}

/** Redeem a cached IdP refresh token for a new ID Token (OIDC refresh grant). */
export async function refreshIdpOidcSession(params: {
  idp: EnterpriseManagedAuthIdpConfig;
  storage: OAuthStorage;
  fetchFn?: typeof fetch;
}): Promise<string> {
  const issuer = normalizeIdpIssuer(params.idp.issuer);
  const session = await params.storage.getIdpSession(issuer);
  if (!session?.refreshToken) {
    throw new Error("IdP refresh token not available");
  }

  const metadata = await resolveIdpMetadata(
    issuer,
    params.storage,
    params.fetchFn,
  );
  if (!metadata.token_endpoint) {
    throw new Error("IdP metadata missing token_endpoint");
  }

  // The SDK makes the request, so the IdP's token endpoint gets the same
  // hardening as every other token request: `https:` (loopback excepted), and
  // no redirect that would carry the refresh token and client secret to
  // another origin.
  const observed = observeRedirects(params.fetchFn);
  let json: OAuthTokens;
  try {
    json = await refreshAuthorization(
      parseHttpUrl(issuer, "EMA IdP issuer (Client Settings)"),
      {
        metadata,
        clientInformation: idpClientInformation(params.idp),
        refreshToken: session.refreshToken,
        fetchFn: observed.fetchFn,
      },
    );
  } catch (err) {
    throw wrapTokenRequestError(
      err,
      "EMA IdP refresh (OIDC refresh_token grant)",
      observed.lastRedirect(),
    );
  }

  const idToken = json.id_token;
  if (!idToken) {
    throw new Error("IdP refresh did not return an ID Token");
  }

  await params.storage.saveIdpSession(issuer, {
    idToken,
    // `refreshAuthorization` carries the presented refresh token forward when
    // the IdP rotates none, so this is always set.
    refreshToken: json.refresh_token,
    idTokenExpiresAt: jwtExpiresAtMs(idToken),
  });

  return idToken;
}

/**
 * Returns a non-expired IdP ID Token from storage, refreshing via refresh_token
 * when the cached ID Token has expired but a refresh token remains.
 */
export async function getValidIdToken(params: {
  idp: EnterpriseManagedAuthIdpConfig;
  storage: OAuthStorage;
  fetchFn?: typeof fetch;
}): Promise<string | undefined> {
  const issuer = normalizeIdpIssuer(params.idp.issuer);
  const session = await params.storage.getIdpSession(issuer);
  if (!session?.idToken) {
    return undefined;
  }
  if (!isJwtExpired(session.idToken)) {
    return session.idToken;
  }
  if (!session.refreshToken) {
    return undefined;
  }
  try {
    return await refreshIdpOidcSession(params);
  } catch {
    return undefined;
  }
}
