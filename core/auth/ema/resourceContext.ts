/**
 * Resource-side discovery for enterprise-managed authorization (EMA): the MCP
 * server's RFC 9728 protected-resource metadata, its authorization server's
 * metadata, and the scope to request. A configured scope wins; otherwise every
 * advertised `scopes_supported` value is requested. Also the comparison the
 * per-server expected-issuer pin uses against the discovered metadata.
 */

import {
  discoverAuthorizationServerMetadata,
  discoverOAuthProtectedResourceMetadata,
  selectResourceURL,
} from "@modelcontextprotocol/client";
import type { OAuthClientProvider } from "@modelcontextprotocol/client";
import type { OAuthProtectedResourceMetadata } from "@modelcontextprotocol/client";
import { getAuthorizationServerUrl } from "../discovery.js";

export interface EmaResourceContext {
  resourceMetadata: OAuthProtectedResourceMetadata;
  resourceAsUrl: URL;
  resourceUrl?: URL;
  scope?: string;
}

export function resolveEmaScopes(
  resourceMetadata: OAuthProtectedResourceMetadata | null | undefined,
  configuredScope?: string,
): string | undefined {
  const trimmed = configuredScope?.trim();
  if (trimmed) return trimmed;
  const supported = resourceMetadata?.scopes_supported;
  if (supported && supported.length > 0) {
    return supported.join(" ");
  }
  return undefined;
}

export async function discoverEmaResourceContext(
  serverUrl: string,
  configuredScope?: string,
  fetchFn?: typeof fetch,
): Promise<EmaResourceContext> {
  const resourceMetadata = await discoverOAuthProtectedResourceMetadata(
    serverUrl,
    undefined,
    fetchFn,
  );
  /* v8 ignore start -- defensive: the SDK's discoverOAuthProtectedResourceMetadata
     validates the response against a Zod schema that requires `resource` to be a
     valid URL, so a metadata object reaching here always has a truthy `resource`.
     This guard is unreachable through the public discovery path. */
  if (!resourceMetadata.resource) {
    throw new Error(
      "EMA requires protected resource metadata with a resource identifier",
    );
  }
  /* v8 ignore stop */
  const resourceAsUrl = getAuthorizationServerUrl(serverUrl, resourceMetadata);
  const resourceUrl = await selectResourceURL(
    serverUrl,
    // `selectResourceURL` only reads `clientMetadata.scope` off the provider, so
    // we pass a minimal stub carrying just that. A partial literal has too little
    // overlap with the full `OAuthClientProvider` interface for a single cast, so
    // the double cast bridges the deliberately-incomplete shape here.
    {
      clientMetadata: {
        scope: configuredScope ?? "",
        redirect_uris: [],
      },
    } as unknown as OAuthClientProvider,
    resourceMetadata,
  );
  const scope = resolveEmaScopes(resourceMetadata, configuredScope);
  return {
    resourceMetadata,
    resourceAsUrl,
    resourceUrl: resourceUrl ?? undefined,
    scope,
  };
}

export async function discoverResourceAsMetadata(
  resourceAsUrl: URL,
  fetchFn?: typeof fetch,
) {
  const metadata = await discoverAuthorizationServerMetadata(resourceAsUrl, {
    fetchFn,
  });
  if (!metadata) {
    throw new Error(
      "Failed to discover resource authorization server metadata",
    );
  }
  return metadata;
}

/**
 * Whether a discovered authorization-server `issuer` is the configured one.
 * Exact, apart from the single trailing-slash difference the SDK's SEP-2352
 * binding also tolerates — so the check here and the SDK's own at leg 3 agree.
 */
export function issuerMatchesExpected(
  expected: string,
  actual: string,
): boolean {
  // The SDK's own SEP-2352 comparison (`issuersMatch`), so this check and the
  // SDK's issuer binding never disagree: equal, or equal once a single
  // trailing slash is dropped from one side — never from both.
  return (
    expected === actual ||
    (expected.endsWith("/") && expected.slice(0, -1) === actual) ||
    (actual.endsWith("/") && actual.slice(0, -1) === expected)
  );
}

/**
 * Whether the RFC 8414 §3.3 issuer check on authorization-server metadata is
 * really skipped, given the per-server opt-out (#2983). An EMA server with an
 * expected issuer keeps the check regardless: the pin compares against the
 * metadata's `issuer`, which only means something when that value is tied to
 * the URL the document came from. The expected issuer is the user's explicit
 * statement of which authorization server is legitimate, so it wins over the
 * opt-out.
 */
export function skipsIssuerMetadataValidation(options: {
  skipIssuerMetadataValidation?: boolean;
  enterpriseManaged?: boolean;
  expectedIssuer?: string;
}): boolean {
  if (options.skipIssuerMetadataValidation !== true) return false;
  return !(
    options.enterpriseManaged === true && options.expectedIssuer?.trim()
  );
}
