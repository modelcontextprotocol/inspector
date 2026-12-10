/**
 * Public entry point for core/auth/ema (enterprise-managed authorization):
 * re-exports the flow, transport provider, IdP session and error helpers so
 * callers import one path.
 */

export {
  GRANT_TYPE_JWT_BEARER,
  GRANT_TYPE_TOKEN_EXCHANGE,
  IDP_OIDC_SCOPES,
  TOKEN_TYPE_ID_JAG,
  TOKEN_TYPE_ID_TOKEN,
} from "./constants.js";
export {
  completeEmaIdpAuthorizationAndMint,
  mintEmaResourceTokens,
  refreshEmaResourceTokens,
  startEmaIdpAuthorization,
  trySilentEmaAuth,
  type EmaFlowConfig,
  type TrySilentEmaAuthResult,
} from "./emaFlow.js";
export { EmaTransportOAuthProvider } from "./transportProvider.js";
export { isJwtExpired, jwtExpiresAtMs } from "./jwt.js";
export {
  clearEmaIdpSession,
  getEmaIdpLoginState,
  normalizeIdpIssuer,
  type ClearEmaIdpSessionResult,
  type EmaIdpLoginState,
} from "./idpSession.js";
export {
  discoverEmaResourceContext,
  resolveEmaScopes,
} from "./resourceContext.js";
export {
  EmaClientNotConfiguredError,
  emaClientNotConfiguredMessage,
  isEmaClientNotConfiguredError,
  type EmaClientNotConfiguredReason,
} from "./clientConfigError.js";
