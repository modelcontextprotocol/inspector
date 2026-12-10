/**
 * The two EMA token requests: leg 2 exchanges the IdP ID Token for an ID-JAG
 * (RFC 8693), and leg 3 redeems the ID-JAG for an MCP access token (RFC 7523).
 * `emaFlow.ts` sequences them; see the comment on each function below.
 */

import { discoverAndRequestJwtAuthGrant } from "@modelcontextprotocol/client";
import type {
  AuthorizationServerMetadata,
  OAuthClientInformation,
  OAuthTokens,
} from "@modelcontextprotocol/client";
import { OAuthTokensSchema } from "@modelcontextprotocol/core";
import type { EnterpriseManagedAuthIdpConfig } from "../../client/types.js";
import { createClientAssertion } from "./clientAssertion.js";
import { GRANT_TYPE_JWT_BEARER } from "./constants.js";
import { parseHttpUrl } from "../utils.js";
import { discoverResourceAsMetadata } from "./resourceContext.js";
import { normalizeIdpIssuer } from "./storage.js";
import {
  parseOAuthTokenErrorResponse,
  postOAuthTokenRequest,
} from "./tokenEndpoint.js";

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
 * Leg 3 — redeem ID-JAG for MCP resource access token (RFC 7523).
 *
 * Client authentication, in order: a configured private key
 * (`private_key_jwt`, RFC 7523 §2.2 — #2989), then a client secret
 * (`client_secret_post`), then none. With a key set no secret is sent, even
 * when one is configured too.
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
  resource?: string;
  scope?: string;
  fetchFn?: typeof fetch;
}): Promise<OAuthTokens> {
  const asMetadata =
    params.resourceAsMetadata ??
    (await discoverResourceAsMetadata(params.resourceAsUrl, params.fetchFn));
  if (!asMetadata.token_endpoint) {
    throw new Error("Resource AS metadata missing token_endpoint");
  }

  const tokenEndpoint = parseHttpUrl(
    asMetadata.token_endpoint,
    "resource authorization server token_endpoint (from AS discovery)",
  );
  const privateKey = params.resourceClientPrivateKey?.trim();
  // With a key, the secret is withheld: `none` here makes the shared request
  // helper send `client_id` alone, and the assertion is added to the body.
  const clientSecret = privateKey ? undefined : params.resourceClientSecret;
  const clientInformation = {
    client_id: params.resourceClientId,
    ...(clientSecret && { client_secret: clientSecret }),
    token_endpoint_auth_method: clientSecret ? "client_secret_post" : "none",
  } as OAuthClientInformation;

  const body = new URLSearchParams({
    grant_type: GRANT_TYPE_JWT_BEARER,
    assertion: params.idJag,
  });
  if (params.scope) {
    body.set("scope", params.scope);
  }
  if (params.resource) {
    body.set("resource", params.resource);
  }
  if (privateKey) {
    const assertion = await createClientAssertion({
      privateKey,
      clientId: params.resourceClientId,
      tokenEndpoint,
    });
    body.set("client_assertion_type", assertion.client_assertion_type);
    body.set("client_assertion", assertion.client_assertion);
  }

  const response = await postOAuthTokenRequest(
    tokenEndpoint,
    body,
    asMetadata,
    clientInformation,
    params.fetchFn,
  );
  if (!response.ok) {
    throw await parseOAuthTokenErrorResponse(
      response,
      "EMA leg 3 (resource AS JWT bearer grant)",
    );
  }

  return OAuthTokensSchema.parse(await response.json());
}
