/**
 * Re-exports the OAuth user-facing copy and predicates from
 * `@inspector/core/auth/oauthUx`, so web components import them from one local
 * module. Pure re-exports, which is why this lives in `utils/` rather than
 * `lib/`.
 */

export {
  authRecoveryRestoredMessage,
  authRecoveryRetryFailedMessage,
  authRecoveryAbandonedMessage,
  oauthPreRedirectToastCopy,
  oauthResumeAbandonedMessage,
  oauthResumeSuccessMessage,
  isReAuthBannerReason,
  reAuthBannerMessage,
  issuerBindingFailureCopy,
  lostAuthorizationStateActionLabel,
  lostAuthorizationStateMessage,
  lostAuthorizationStateTitle,
  insecureTokenEndpointMessage,
  insecureTokenEndpointTitle,
  type OAuthInteractiveAuthKind,
  type OAuthPreRedirectContext,
  type OAuthRecoverySource,
} from "@inspector/core/auth/oauthUx.js";
