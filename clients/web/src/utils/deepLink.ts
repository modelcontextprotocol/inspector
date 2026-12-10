/**
 * Parses and validates the deep-link query parameters that drive an automated
 * session (auto-connect, optionally opening an app), gated on the session's
 * API token. It is `utils` because it is pure: the caller passes in the query
 * string and token rather than this module reading `window`.
 */

import type { MCPServerConfig } from "@inspector/core/mcp/types.js";

/**
 * Parsed deep-link parameters that drive an automated session: the inspector
 * connects to `serverConfig` on load, then (if `openApp` is set) switches to
 * the Apps tab with that tool selected and `appArgs` pre-filled.
 */
export interface DeepLink {
  serverId: string;
  serverConfig: MCPServerConfig;
  openApp?: string;
  appArgs: Record<string, unknown>;
  /**
   * When true, the Apps screen opens the selected app automatically once it is
   * pre-selected and `appArgs` are seeded — no explicit "Open App" click. Same
   * CSRF gate as `autoConnect`: the URL value must equal the session's API
   * token, so a third-party-minted link cannot auto-invoke a tool.
   */
  autoOpen: boolean;
}

/**
 * Stable, URL-safe id for the ad-hoc server entry a deep link creates. Reusing
 * one id (rather than a fresh uuid per load) means a reload reconnects to the
 * same catalog row instead of accumulating duplicates.
 */
export const DEEP_LINK_SERVER_ID = "deep-link";

const ALLOWED_TRANSPORTS = new Set(["http", "sse"]);

/**
 * The query parameter names a deep link is read from. Kept here so the parser
 * and the {@link deepLinkParseStatus} classifier cannot drift apart. The
 * builders live outside the browser bundle (the CLI's `--web` link and the
 * smoke helpers under `scripts/lib/`) and spell the same names.
 */
const DEEP_LINK_PARAM = {
  serverUrl: "serverUrl",
  autoConnect: "autoConnect",
  transport: "transport",
  openApp: "openApp",
  appArgs: "appArgs",
  autoOpen: "autoOpen",
} as const;

function decodeAppArgs(encoded: string | null): Record<string, unknown> {
  if (!encoded) return {};
  // base64url → base64
  const b64 = encoded.replace(/-/g, "+").replace(/_/g, "/");
  const padded = b64 + "=".repeat((4 - (b64.length % 4)) % 4);
  let json: string;
  try {
    json = atob(padded);
  } catch {
    return {};
  }
  try {
    const parsed: unknown = JSON.parse(json);
    return parsed !== null &&
      typeof parsed === "object" &&
      !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : {};
  } catch {
    return {};
  }
}

/**
 * Reject any `serverUrl` that is not a well-formed `http:`/`https:` URL. The
 * connect form already accepts arbitrary URLs from the user, so this is not a
 * new capability — but a deep link can be crafted by a third party, and we do
 * not want a click to drive a `javascript:` / `file:` / `data:` value into the
 * connect path.
 *
 * Loopback and private-range hosts are intentionally **not** blocked here:
 * connecting to a locally running MCP server is the inspector's primary
 * development use case, and the manual connect form imposes no such
 * restriction either. The CSRF gate on `autoConnect` (see
 * {@link parseDeepLink}) is what prevents a third-party page from driving a
 * connect the user did not initiate.
 *
 * The returned value is `URL.href`, which canonicalizes host case and adds the
 * root path for a bare-host URL — the same shape the OAuth store keys server
 * URLs under, so a token saved by the web inspector is found by the CLI's
 * `--use-stored-auth` lookup (and vice versa) regardless of how the URL was
 * typed.
 */
function validateServerUrl(raw: string): string | undefined {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return undefined;
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") return undefined;
  return url.href;
}

/**
 * Compare a caller-supplied `candidate` against the `secret` in time that does
 * not depend on where the two first differ (#2429). A plain `===` on strings
 * returns at the first mismatched character, so in principle the time it takes
 * leaks how long a correct prefix a guessed token has.
 *
 * The browser has no `crypto.timingSafeEqual` (that is Node-only — the backend
 * uses it for the `x-mcp-remote-auth` header), and `crypto.subtle` is async and
 * absent on non-secure origins, so this is a synchronous XOR accumulator: every
 * UTF-16 code unit of `secret` is visited whatever `candidate` holds, and a
 * length mismatch is folded into the result rather than returned early. Only
 * the secret's length drives the loop, so the time reveals nothing about the
 * candidate beyond what the caller already chose.
 *
 * The secret's **length** is not hidden: the loop runs `secret.length` times.
 * For the default per-launch token that length is fixed by its generator, but
 * a user-supplied token (`MCP_INSPECTOR_API_TOKEN` / `--auth-token`) can have
 * any length, which therefore stays observable in principle. That is the
 * accepted limit of this helper. What it removes is the prefix leak, which is
 * what would let a guess be refined one character at a time.
 */
export function constantTimeEqual(candidate: string, secret: string): boolean {
  let diff = candidate.length ^ secret.length;
  for (let i = 0; i < secret.length; i++) {
    // Past the candidate's end charCodeAt is NaN, which `| 0` maps to 0; the
    // length term above has already recorded that mismatch.
    diff |= (candidate.charCodeAt(i) | 0) ^ secret.charCodeAt(i);
  }
  return diff === 0;
}

/**
 * Shallow equality for the subset of {@link MCPServerConfig} a deep link can
 * produce. Used by the auto-connect effect to decide whether the persisted
 * `deep-link` catalog row needs updating before connecting — comparing only
 * `url` (the previous behavior) misses a stale `type` (sse↔streamable-http)
 * and would connect with the wrong transport.
 */
export function deepLinkConfigEquals(
  a: MCPServerConfig,
  b: MCPServerConfig,
): boolean {
  if (a.type !== b.type) return false;
  const aUrl = "url" in a ? a.url : undefined;
  const bUrl = "url" in b ? b.url : undefined;
  return aUrl === bUrl;
}

/**
 * Outcome of {@link parseDeepLink} for the page's initial URL, surfaced as
 * `data-deeplink` on the `connection-status` testid so an automated driver can
 * distinguish "no deep link" from "deep link present but rejected" (token
 * mismatch / bad serverUrl) — both look the same to a poll on `data-status`.
 */
export type DeepLinkParseStatus = "none" | "parsed" | "rejected";

/**
 * Classify the initial-URL deep-link outcome without re-parsing. `undefined`
 * from {@link parseDeepLink} is ambiguous (no params vs. rejected); this
 * inspects the raw search string to tell them apart.
 */
export function deepLinkParseStatus(
  search: string,
  parsed: DeepLink | undefined,
): DeepLinkParseStatus {
  if (parsed) return "parsed";
  const params = new URLSearchParams(search);
  return params.has(DEEP_LINK_PARAM.serverUrl) ||
    params.has(DEEP_LINK_PARAM.autoConnect)
    ? "rejected"
    : "none";
}

/**
 * Parse the page's query string into a {@link DeepLink}. Returns `undefined`
 * when no deep link is present **or** when the security gate fails.
 *
 * Security gate: `autoConnect` must equal the session's API auth token. The
 * token is per-launch random and only known to whatever started the web server,
 * so a deep link minted by an external page cannot satisfy this check — it
 * defeats the "send a developer a crafted localhost URL" SSRF / auto-invocation
 * vector while keeping the one-URL automated flow (the launcher knows the
 * token, so it can always build a valid link).
 *
 * Carrying the token in the URL is the same exposure surface as the existing
 * `?MCP_INSPECTOR_API_TOKEN=…` query param the launcher banner already prints
 * (see `getAuthToken()` in `App.tsx`): the value is ephemeral (regenerated per
 * launch), the page is loopback-only, and it never crosses to a third-party
 * referer because the inspector's own backend serves every navigation.
 */
export function parseDeepLink(
  search: string,
  authToken: string | undefined,
): DeepLink | undefined {
  const params = new URLSearchParams(search);
  const rawServerUrl = params.get(DEEP_LINK_PARAM.serverUrl);
  const autoConnect = params.get(DEEP_LINK_PARAM.autoConnect);
  if (!rawServerUrl || !autoConnect) return undefined;

  if (!authToken || !constantTimeEqual(autoConnect, authToken)) {
    return undefined;
  }

  const serverUrl = validateServerUrl(rawServerUrl);
  if (!serverUrl) return undefined;

  const transportParam = params.get(DEEP_LINK_PARAM.transport) ?? "http";
  const transport = ALLOWED_TRANSPORTS.has(transportParam)
    ? transportParam
    : "http";
  const serverConfig: MCPServerConfig =
    transport === "sse"
      ? { type: "sse", url: serverUrl }
      : { type: "streamable-http", url: serverUrl };

  const openApp = params.get(DEEP_LINK_PARAM.openApp) ?? undefined;
  const appArgs = decodeAppArgs(params.get(DEEP_LINK_PARAM.appArgs));
  // autoOpen is gated on the same per-launch token as autoConnect, and
  // compared the same constant-time way (#2429).
  const autoOpenParam = params.get(DEEP_LINK_PARAM.autoOpen);
  const autoOpen =
    autoOpenParam !== null && constantTimeEqual(autoOpenParam, authToken);

  return {
    serverId: DEEP_LINK_SERVER_ID,
    serverConfig,
    openApp,
    appArgs,
    autoOpen,
  };
}
