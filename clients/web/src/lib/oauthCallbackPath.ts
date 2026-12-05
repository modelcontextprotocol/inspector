/**
 * The path the web client's OAuth redirect URI uses, and the single place
 * every reader of it goes through (#3024).
 *
 * The path is configurable (Client Settings → `client.json`'s
 * `oauthCallbackPath`), so two things that used to share a constant now share
 * this module instead: the redirect URI sent with the authorization request
 * and the token exchange (`redirectUrlProvider` in `authToken.ts`), and the
 * pathname check that recognizes the page load the authorization server sends
 * back (`useOAuthRecovery`, `useConnectionLifecycle`). They must agree, or the
 * callback lands on a page that does not know it is one, or the exchange sends
 * a `redirect_uri` the authorization request did not.
 *
 * ⚠️ **The callback load cannot wait for `client.json`.** It is a fresh page
 * load, the check runs as soon as the server list hydrates, and `client.json`
 * arrives on its own fetch in no guaranteed order. So every value applied here
 * is also written to `sessionStorage`, which the next load in this tab — the
 * callback — reads back synchronously before anything is fetched. The OAuth
 * redirect is a same-tab navigation, so the tab that started the flow is the
 * tab that finishes it. When `client.json` does arrive it is applied again;
 * normally it carries the same value.
 *
 * `lib`, not `utils`: it holds module state and touches `sessionStorage`.
 */
import {
  DEFAULT_OAUTH_CALLBACK_PATH,
  getOAuthCallbackPathError,
} from "@inspector/core/client/config-parse.js";

/** sessionStorage key caching the last applied callback path for this tab. */
export const OAUTH_CALLBACK_PATH_KEY = "mcp-inspector:oauth-callback-path";

/** Unset until first read, so the cache is consulted at most once per load. */
let activePath: string | undefined;

function isUsablePath(path: string | null | undefined): path is string {
  return (
    typeof path === "string" &&
    path !== "" &&
    getOAuthCallbackPathError(path) === undefined
  );
}

function readCachedPath(): string | undefined {
  try {
    const cached = window.sessionStorage.getItem(OAUTH_CALLBACK_PATH_KEY);
    return isUsablePath(cached) ? cached : undefined;
  } catch {
    // sessionStorage may be unavailable (privacy mode, sandboxing); the
    // default is the only value this load can know before `client.json`.
    return undefined;
  }
}

/** The callback path this page should send and recognize. */
export function getOAuthCallbackPath(): string {
  if (activePath === undefined) {
    activePath = readCachedPath() ?? DEFAULT_OAUTH_CALLBACK_PATH;
  }
  return activePath;
}

/**
 * Apply the configured callback path — from a loaded or saved `client.json` —
 * and cache it for the next load in this tab. An empty or invalid value means
 * the default.
 */
export function setOAuthCallbackPath(path: string | undefined): void {
  const trimmed = path?.trim();
  activePath = isUsablePath(trimmed) ? trimmed : DEFAULT_OAUTH_CALLBACK_PATH;
  try {
    window.sessionStorage.setItem(OAUTH_CALLBACK_PATH_KEY, activePath);
  } catch {
    // Best effort, as above: this load still uses the value.
  }
}

/** True when `pathname` is the page load an OAuth redirect lands on. */
export function isOAuthCallbackPathname(pathname: string): boolean {
  return pathname === getOAuthCallbackPath();
}

/** Test hook: forget the active path so the next read re-reads the cache. */
export function resetOAuthCallbackPathForTests(): void {
  activePath = undefined;
}
