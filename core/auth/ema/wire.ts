/**
 * The two EMA token requests: leg 2 exchanges the IdP ID Token for an ID-JAG
 * (RFC 8693), and leg 3 redeems the ID-JAG for an MCP access token (RFC 7523).
 * `emaFlow.ts` sequences them.
 *
 * Both requests are made by the SDK — leg 2 by `discoverAndRequestJwtAuthGrant`,
 * leg 3 by `fetchToken` — so they inherit its token-request hardening: the
 * token endpoint must be `https:` (loopback excepted), and a redirect is only
 * followed when it stays on the token endpoint's own origin, so the form body
 * and its credentials never reach another host. What remains here is the part
 * the SDK does not provide:
 *
 * - **Stable error text.** The SDK throws plain `Error`s for the leg-2 failure
 *   modes and an `OAuthError` for leg 3; both are remapped to the messages the
 *   Inspector's UX shows. A redirect the SDK refused to follow is named as such
 *   rather than surfacing as an unparseable error body.
 * - **The leg-3 provider.** `CrossAppAccessProvider` requires a client secret
 *   and `exchangeJwtAuthGrant` takes no DPoP session or custom client
 *   authentication, so neither covers a public client (#2725), `private_key_jwt`
 *   (#2989) or DPoP (#3194). Leg 3 therefore hands `fetchToken` a minimal
 *   provider that supplies the JWT-bearer grant, the client, its
 *   authentication and the DPoP session, and lets the SDK make the request.
 */

import {
  discoverAndRequestJwtAuthGrant,
  fetchToken,
  OAuthError,
} from "@modelcontextprotocol/client";
import type {
  AddClientAuthentication,
  AuthorizationServerMetadata,
  DpopSession,
  OAuthClientInformationMixed,
  OAuthClientProvider,
  OAuthTokens,
} from "@modelcontextprotocol/client";
import type { EnterpriseManagedAuthIdpConfig } from "../../client/types.js";
import { privateKeyJwtClientAuthentication } from "./clientAssertion.js";
import { GRANT_TYPE_JWT_BEARER } from "./constants.js";
import { discoverResourceAsMetadata } from "./resourceContext.js";
import { normalizeIdpIssuer } from "./storage.js";

/**
 * Leg 2 — exchange ID Token for ID-JAG at the enterprise IdP (RFC 8693).
 *
 * Delegates to SDK `discoverAndRequestJwtAuthGrant`. `resource` is required
 * (the SDK always sends it on the wire). Callers should pass
 * `resourceUrl ?? resourceMetadata.resource` from EMA resource context discovery.
 */
export async function exchangeIdJag(params: {
  idp: EnterpriseManagedAuthIdpConfig;
  idToken: string;
  audience: string;
  /** RFC 8707 resource indicator — required by the SDK Layer-2 helper. */
  resource: string;
  scope?: string;
  fetchFn?: typeof fetch;
}): Promise<string> {
  const issuer = normalizeIdpIssuer(params.idp.issuer);
  const resource = params.resource.trim();
  if (!resource) {
    throw new Error("EMA leg 2 requires a resource identifier");
  }

  let result: Awaited<ReturnType<typeof discoverAndRequestJwtAuthGrant>>;
  try {
    result = await discoverAndRequestJwtAuthGrant({
      idpUrl: issuer,
      audience: params.audience,
      resource,
      idToken: params.idToken,
      clientId: params.idp.clientId,
      clientSecret: params.idp.clientSecret,
      scope: params.scope,
      fetchFn: params.fetchFn,
    });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    // Drift-sensitive: `@modelcontextprotocol/client` currently throws plain
    // `Error`s (not typed SdkError codes) for these failure modes. Remap to
    // stable Inspector UX strings by matching SDK wording. Prefer typed errors
    // when the SDK grows them. Canaries in `wire.test.ts` call the real helper
    // so a wording change fails CI instead of silently falling through.
    if (/Failed to discover token endpoint/i.test(message)) {
      throw new Error("IdP metadata missing token_endpoint", { cause: err });
    }
    if (/Invalid token exchange response/i.test(message)) {
      throw new Error("IdP token exchange did not return an ID-JAG", {
        cause: err,
      });
    }
    throw new Error(`EMA leg 2 (IdP token exchange for ID-JAG): ${message}`, {
      cause: err,
    });
  }

  if (!result.jwtAuthGrant) {
    throw new Error("IdP token exchange did not return an ID-JAG");
  }
  return result.jwtAuthGrant;
}

/**
 * A fetch that remembers whether the last response it received was a
 * redirect. The SDK hands back a redirect it refused to follow as the final
 * response and then fails to parse its (empty) body as an OAuth error, which
 * says nothing useful; this lets the caller name the cause instead.
 */
export interface RedirectObservingFetch {
  fetchFn: typeof fetch;
  /** Where the last response pointed, when it was a redirect; else `undefined`. */
  lastRedirect(): string | undefined;
}

export function observeRedirects(
  fetchFn: typeof fetch = fetch,
): RedirectObservingFetch {
  let last: string | undefined;
  const observing: typeof fetch = async (input, init) => {
    // Cleared first, so a request that fails after a followed redirect is not
    // reported as that redirect.
    last = undefined;
    const response = await fetchFn(input, init);
    last =
      response.status >= 300 && response.status < 400
        ? redirectTargetForMessage(
            response.headers.get("location"),
            input instanceof Request ? input.url : String(input),
          )
        : undefined;
    return response;
  };
  return { fetchFn: observing, lastRedirect: () => last };
}

/**
 * Where a redirect points, safe to put in an error message: resolved against
 * the request URL, and reduced to origin and path. A Location can carry
 * credentials in its query, fragment or userinfo, and a relative or
 * protocol-relative one (`//host/path?…`) is not recognized as a URL by the
 * redactors that scrub error text downstream, so the message never holds the
 * raw header value.
 */
export function redirectTargetForMessage(
  location: string | null,
  requestUrl: string,
): string {
  if (location === null) return "(no location)";
  try {
    const target = new URL(location, requestUrl);
    return `${target.origin}${target.pathname}`;
  } catch {
    return "(an unparseable location)";
  }
}

/**
 * Turn a failed SDK token request into an error naming the EMA step. An
 * `OAuthError` keeps the `step: error=<code>: <description>` shape earlier
 * versions produced; a refused redirect is named; the cause is always kept.
 */
export function wrapTokenRequestError(
  err: unknown,
  step: string,
  lastRedirect?: string,
): Error {
  if (lastRedirect !== undefined) {
    return new Error(
      `${step}: the token endpoint redirected to ${lastRedirect}, which was not followed — a token request is only sent to the token endpoint's own origin`,
      { cause: err },
    );
  }
  if (err instanceof OAuthError) {
    const parts = [step, `error=${err.code}`];
    if (err.message && err.message !== err.code) parts.push(err.message);
    return new Error(parts.join(": "), { cause: err });
  }
  const message = err instanceof Error ? err.message : String(err);
  return new Error(`${step}: ${message}`, { cause: err });
}

const LEG_3_STEP = "EMA leg 3 (resource AS JWT bearer grant)";

/**
 * Leg 3 — redeem ID-JAG for MCP resource access token (RFC 7523).
 *
 * Client authentication, in order: a configured private key
 * (`private_key_jwt`, RFC 7523 §2.2 — #2989), then a client secret
 * (`client_secret_post`, or `client_secret_basic` when that is all the AS
 * supports), then none. With a key set no secret is sent, even when one is
 * configured too.
 *
 * With a `dpop` session (#3194) the SDK signs a DPoP proof (RFC 9449 §5) into
 * the request, retries once on `use_dpop_nonce`, and remembers each response's
 * `DPoP-Nonce`.
 *
 * With an `expectedIssuer`, the client information is stamped with it, so the
 * SDK's SEP-2352 issuer binding refuses to send the credential to any other
 * authorization server — a second check behind the one `emaFlow.ts` makes
 * before leg 2.
 */
export async function redeemIdJagForAccessToken(params: {
  resourceAsUrl: URL;
  /** Already-discovered metadata for `resourceAsUrl`; discovered here when absent. */
  resourceAsMetadata?: AuthorizationServerMetadata;
  idJag: string;
  resourceClientId: string;
  resourceClientSecret?: string;
  /** PKCS#8 PEM or private JWK; when set, leg 3 authenticates with `private_key_jwt`. */
  resourceClientPrivateKey?: string;
  /** The issuer these resource-AS credentials belong to, when configured. */
  expectedIssuer?: string;
  resource?: string;
  scope?: string;
  /** Signs a DPoP proof on the request when set (#3194). */
  dpop?: DpopSession;
  fetchFn?: typeof fetch;
}): Promise<OAuthTokens> {
  const asMetadata =
    params.resourceAsMetadata ??
    (await discoverResourceAsMetadata(params.resourceAsUrl, params.fetchFn));
  if (!asMetadata.token_endpoint) {
    throw new Error("Resource AS metadata missing token_endpoint");
  }

  const privateKey = params.resourceClientPrivateKey?.trim();
  // Parsed before any request, so an unusable key fails without a round trip.
  const addClientAuthentication = privateKey
    ? await privateKeyJwtClientAuthentication({
        privateKey,
        clientId: params.resourceClientId,
      })
    : undefined;
  // With a key, the secret is withheld: the SDK applies no client
  // authentication of its own when `addClientAuthentication` is set.
  const clientSecret = privateKey ? undefined : params.resourceClientSecret;
  const expectedIssuer = params.expectedIssuer?.trim();
  const clientInformation: OAuthClientInformationMixed = {
    client_id: params.resourceClientId,
    ...(clientSecret && { client_secret: clientSecret }),
    token_endpoint_auth_method: clientSecret ? "client_secret_post" : "none",
    ...(expectedIssuer && { issuer: expectedIssuer }),
  };

  const provider = jwtBearerGrantProvider({
    idJag: params.idJag,
    clientInformation,
    addClientAuthentication,
    dpop: params.dpop,
  });
  const observed = observeRedirects(params.fetchFn);
  try {
    return await fetchToken(provider, params.resourceAsUrl, {
      metadata: asMetadata,
      ...(params.resource && { resource: params.resource }),
      ...(params.scope && { scope: params.scope }),
      fetchFn: observed.fetchFn,
    });
  } catch (err) {
    throw wrapTokenRequestError(err, LEG_3_STEP, observed.lastRedirect());
  }
}

/**
 * The provider `fetchToken` reads leg 3's request from. Only the members the
 * SDK's token path consults do anything; the interactive ones are never
 * reached, because `prepareTokenRequest` always supplies the grant.
 */
function jwtBearerGrantProvider(params: {
  idJag: string;
  clientInformation: OAuthClientInformationMixed;
  addClientAuthentication?: AddClientAuthentication;
  dpop?: DpopSession;
}): OAuthClientProvider {
  return {
    redirectUrl: undefined,
    clientMetadata: { redirect_uris: [] },
    clientInformation: () => params.clientInformation,
    prepareTokenRequest: (scope?: string) => {
      const body = new URLSearchParams({
        grant_type: GRANT_TYPE_JWT_BEARER,
        assertion: params.idJag,
      });
      if (scope) body.set("scope", scope);
      return body;
    },
    ...(params.addClientAuthentication && {
      addClientAuthentication: params.addClientAuthentication,
    }),
    dpop: () => params.dpop,
    /* v8 ignore start -- required by the interface, never called by
       `fetchToken`: it reads no stored tokens, saves none, and never starts
       an authorization. */
    tokens: () => undefined,
    saveTokens: () => undefined,
    redirectToAuthorization: () => undefined,
    saveCodeVerifier: () => undefined,
    codeVerifier: () => "",
    /* v8 ignore stop */
  };
}
