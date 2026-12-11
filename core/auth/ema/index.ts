/**
 * Public entry point for core/auth/ema (enterprise-managed authorization):
 * re-exports the IdP session helpers callers import through this path. The
 * flow, transport provider and error helpers are imported from their own
 * modules, so #3214 trimmed them from here.
 */

export {
  clearEmaIdpSession,
  getEmaIdpLoginState,
  normalizeIdpIssuer,
  type EmaIdpLoginState,
} from "./idpSession.js";
