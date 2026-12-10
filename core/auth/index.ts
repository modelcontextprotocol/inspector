/**
 * Public entry point for core/auth: re-exports the OAuth pieces callers import
 * through this path rather than from the leaf module. Trimmed in #3214 to what
 * is actually imported here; everything else is imported from its own module.
 */

// Connection state
export {
  buildOAuthConnectionState,
  hasPersistedOAuthServerState,
  isServerOAuthConfigured,
  protocolFromOAuthConfig,
} from "./connection-state.js";

// Providers
export type { RedirectUrlProvider } from "./providers.js";
export {
  MutableRedirectUrlProvider,
  ConsoleNavigation,
  CallbackNavigation,
} from "./providers.js";

// Utilities
export {
  parseOAuthCallbackParams,
  parseOAuthState,
  generateOAuthErrorDescription,
  formatOAuthFailureDetail,
  isUnauthorizedError,
} from "./utils.js";

// Auth challenges and step-up copy
export { AuthRecoveryRequiredError } from "./challenge.js";
export {
  isStandardOAuthStepUp,
  stepUpConfirmMessage,
  stepUpInsufficientScopeMessage,
} from "./oauthUx.js";
