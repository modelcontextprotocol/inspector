/**
 * Maps persisted OAuth connection state from `@inspector/core` into the
 * `OAuthDetails` display props Connection Info renders, keeping the core shape
 * out of the presentational component.
 */

import type { OAuthConnectionState } from "@inspector/core/auth/types.js";
import type { OAuthDetails } from "./ConnectionInfoContent";

/** Map persisted connection auth state into Connection Info display props. */
export function oauthDetailsFromConnectionState(
  state: OAuthConnectionState,
): OAuthDetails {
  const scopeSource = state.grantedScope ?? state.configuredScope;
  const scopes = scopeSource?.split(" ").filter(Boolean);

  return {
    protocol: state.protocol,
    authorized: state.authorized,
    ...(state.client?.clientId && { clientId: state.client.clientId }),
    ...(state.client?.registrationKind && {
      clientRegistrationKind: state.client.registrationKind,
    }),
    ...(state.authorizationServerMetadata?.authorization_endpoint && {
      authUrl: state.authorizationServerMetadata.authorization_endpoint,
    }),
    ...(scopes && scopes.length > 0 && { scopes }),
    ...(state.tokens?.access_token && {
      accessToken: state.tokens.access_token,
    }),
    // Surfaced for inspection when the AS returned one; omitted entirely
    // otherwise so Connection Info renders no empty row (#2019).
    ...(state.tokens?.id_token && {
      idToken: state.tokens.id_token,
    }),
    ...(state.protocol === "ema" &&
      state.ema?.idpSession && { idpSession: state.ema.idpSession }),
  };
}
