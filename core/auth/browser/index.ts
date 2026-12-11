/**
 * Public entry point for core/auth/browser: re-exports the browser navigation
 * provider. The sessionStorage-backed OAuth storage is imported from its own
 * module, so #3214 trimmed it from here.
 */

export { BrowserNavigation } from "./providers.js";
