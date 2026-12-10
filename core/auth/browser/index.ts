/**
 * Public entry point for core/auth/browser: re-exports the
 * sessionStorage-backed OAuth storage and browser navigation provider so web
 * callers import one path.
 */

export { BrowserOAuthStorage, getBrowserOAuthStorage } from "./storage.js";
export { BrowserNavigation, BrowserOAuthClientProvider } from "./providers.js";
export type { OAuthNavigationCallback } from "./providers.js";
