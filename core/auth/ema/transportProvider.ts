/**
 * The OAuthClientProvider handed to the MCP transport when a server uses
 * enterprise-managed authorization. See the comment on
 * `EmaTransportOAuthProvider` below for how it refreshes resource tokens and
 * redirects to the IdP instead of the resource authorization server.
 */

import type { OAuthClientProvider } from "@modelcontextprotocol/client";
import type {
  DpopSession,
  OAuthClientInformationContext,
  OAuthClientInformationMixed,
  OAuthClientMetadata,
  OAuthDiscoveryState,
  OAuthTokens,
  StoredOAuthTokens,
} from "@modelcontextprotocol/client";
import type { BaseOAuthClientProvider } from "../providers.js";
import type { CompleteDpopKey } from "../dpop.js";
import {
  refreshEmaResourceTokens,
  startEmaIdpAuthorization,
  type EmaFlowConfig,
} from "./emaFlow.js";
import { isJwtExpired } from "./jwt.js";
import { issuerMatchesExpected } from "./resourceContext.js";

function isAccessTokenUsable(tokens: OAuthTokens, skewMs = 60_000): boolean {
  if (!tokens.access_token) return false;
  return !isJwtExpired(tokens.access_token, skewMs);
}

/**
 * OAuth provider for MCP transport when enterprise-managed authorization is enabled.
 *
 * Proactively refreshes resource tokens (EMA legs 2–3) via {@link tokens} before
 * requests. On 401 when the IdP session is still valid, the SDK {@link auth}
 * call may still reach {@link redirectToAuthorization}; we ignore the resource-AS
 * URL and redirect to the IdP instead.
 */
export class EmaTransportOAuthProvider implements OAuthClientProvider {
  private readonly inner: BaseOAuthClientProvider;
  private readonly emaConfig: EmaFlowConfig;

  constructor(inner: BaseOAuthClientProvider, emaConfig: EmaFlowConfig) {
    this.inner = inner;
    this.emaConfig = emaConfig;
  }

  get redirectUrl(): string {
    return this.inner.redirectUrl;
  }

  get clientMetadataUrl(): string | undefined {
    return this.inner.clientMetadataUrl;
  }

  get clientMetadata(): OAuthClientMetadata {
    return this.inner.clientMetadata;
  }

  state(): string | Promise<string> {
    return this.inner.state();
  }

  // SEP-2352: `ctx` carries the authorization-server `issuer` the SDK resolved,
  // and the inner provider keys registrations by it. Dropping it here made every
  // EMA read and write land on the unkeyed slot — and, since #2242, left
  // `resolveSdkRegistrationKind` with no issuer to check, so a CIMD registration
  // made over an EMA connection was recorded as DCR (Copilot).
  //
  // The expected-issuer pin (`EmaFlowConfig.resourceExpectedIssuer`) applies
  // here too: the SDK reads client information before it refreshes or
  // exchanges anything, so refusing an issuer other than the configured one
  // keeps the SDK's own token requests (a refresh of an EMA-minted token, say)
  // from presenting the resource-AS credentials to another server — the same
  // guarantee `mintEmaResourceTokens` gives legs 2 and 3.
  clientInformation(
    ctx?: OAuthClientInformationContext,
  ):
    | OAuthClientInformationMixed
    | undefined
    | Promise<OAuthClientInformationMixed | undefined> {
    const expected = this.emaConfig.resourceExpectedIssuer?.trim();
    if (
      expected &&
      ctx?.issuer !== undefined &&
      !issuerMatchesExpected(expected, ctx.issuer)
    ) {
      throw new Error(
        `The MCP server's authorization server is ${ctx.issuer}, not the expected issuer ${expected} configured for this server; no credentials were sent`,
      );
    }
    return this.inner.clientInformation(ctx);
  }

  saveClientInformation(
    clientInformation: OAuthClientInformationMixed,
    ctx?: OAuthClientInformationContext,
  ): void | Promise<void> {
    return this.inner.saveClientInformation(clientInformation, ctx);
  }

  // Without these the SDK persists no discovery state for an EMA connection, so
  // it re-discovers on every call, cannot perform its SEP-2352 callback-leg
  // authorization-server binding check (it warns as much), and — since #2242 —
  // leaves the registration-kind resolver nothing to read back.
  saveDiscoveryState(state: OAuthDiscoveryState): void | Promise<void> {
    return this.inner.saveDiscoveryState(state);
  }

  discoveryState():
    | OAuthDiscoveryState
    | undefined
    | Promise<OAuthDiscoveryState | undefined> {
    return this.inner.discoveryState();
  }

  async tokens(): Promise<OAuthTokens | undefined> {
    const stored = await this.inner.tokens();
    if (stored && isAccessTokenUsable(stored)) {
      return stored;
    }
    const refreshed = await refreshEmaResourceTokens(this.emaConfig);
    if (refreshed) {
      return refreshed;
    }
    return undefined;
  }

  // #2805: the per-server "send scope on refresh" setting lives on the inner
  // provider. Without this the SDK would find no `scopeForRefresh` here and
  // refresh an EMA connection's resource tokens with no `scope` regardless.
  scopeForRefresh(tokens: StoredOAuthTokens): Promise<string | undefined> {
    return this.inner.scopeForRefresh(tokens);
  }

  // #3194: the transport's `withDpopFromProvider` presents a `token_type:
  // DPoP` token with proofs from this session — the same stored per-server
  // key leg 3 signed its token request with (`EmaFlowConfig.dpop`), so the
  // proof matches the token's `cnf.jkt`. `undefined` with DPoP off.
  dpop(): Promise<DpopSession | undefined> {
    return this.inner.dpop();
  }

  // #3194: the web backend presents the tokens, so it needs the key too
  // (`RemoteClientTransport` attaches it to the auth state it pushes).
  dpopKeyForRemote(): Promise<CompleteDpopKey | undefined> {
    return this.inner.dpopKeyForRemote();
  }

  saveTokens(tokens: OAuthTokens): void | Promise<void> {
    return this.emaConfig.storage.saveTokens(this.emaConfig.serverUrl, tokens, {
      enterpriseManaged: true,
    });
  }

  async redirectToAuthorization(_authorizationUrl: URL): Promise<void> {
    const idpAuthorizationUrl = await startEmaIdpAuthorization(this.emaConfig);
    this.inner.clearCapturedAuthUrl();
    // The IdP is a different authorization server than the one the inner
    // provider was configured for, so the per-server custom authorization
    // parameters (#2018) must not be appended here — hence the "external"
    // entry point rather than `redirectToAuthorization`.
    this.inner.redirectToExternalAuthorization(idpAuthorizationUrl);
  }

  saveCodeVerifier(codeVerifier: string): void | Promise<void> {
    return this.inner.saveCodeVerifier(codeVerifier);
  }

  codeVerifier(): string | Promise<string> {
    return this.inner.codeVerifier();
  }
}
