/**
 * Builds the launch URL for, and opens, a fresh Inspector tab with its own
 * backend session. It is `lib` because it reads the window location and auth
 * token and opens a browser window.
 */

import { API_SERVER_ENV_VARS } from "@inspector/core/mcp/remote/constants.js";
import { getAuthToken } from "./authToken";

// Opens a fresh Inspector tab with its own backend session (#3105).
//
// After an OAuth round trip the address bar no longer carries the launch
// query string, so copying it into a new tab does not reproduce the URL the
// launcher printed. Rather than trying to preserve the query across the
// redirect, the Active Sessions modal offers this: it rebuilds the launch URL
// from this origin plus the auth token this tab already recovered.
//
// `noopener` matters beyond the usual opener hardening: a tab opened with an
// opener gets a *copy* of this tab's sessionStorage, which is where the
// per-tab session state lives. Without it the new tab would start out looking
// like this one instead of standing up a session of its own.

/**
 * The URL a new Inspector tab loads: this origin's root, with the auth token
 * in the query string when there is one (auth disabled → no token).
 */
export function buildNewInspectorTabUrl(
  origin: string,
  token: string | undefined,
): string {
  const url = new URL("/", origin);
  if (token) url.searchParams.set(API_SERVER_ENV_VARS.AUTH_TOKEN, token);
  return url.href;
}

/** Open a new Inspector tab on the full launch URL. */
export function openNewInspectorTab(): void {
  window.open(
    buildNewInspectorTabUrl(window.location.origin, getAuthToken()),
    "_blank",
    "noopener,noreferrer",
  );
}
