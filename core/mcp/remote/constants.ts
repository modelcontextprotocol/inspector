/**
 * Environment variable names for the remote server.
 * This is shared between browser and Node.js code, so it's in the base remote directory.
 */
/** Legacy env var name; prefer AUTH_TOKEN. Honored when AUTH_TOKEN is not set. */
export const LEGACY_AUTH_TOKEN_ENV = "MCP_PROXY_AUTH_TOKEN";

export const API_SERVER_ENV_VARS = {
  /**
   * Auth token for authenticating requests to the remote API server.
   * Used by the x-mcp-remote-auth header (or Authorization header if changed).
   */
  AUTH_TOKEN: "MCP_INSPECTOR_API_TOKEN",
} as const;

/**
 * The request header that carries the API token to the web backend, as
 * `x-mcp-remote-auth: Bearer <token>`. Every `/api/*` route requires it unless
 * auth is disabled (`DANGEROUSLY_OMIT_AUTH`). HTTP header names are
 * case-insensitive; this is the lowercase spelling every caller sends.
 */
export const REMOTE_AUTH_HEADER = "x-mcp-remote-auth";

/**
 * Name of the global property the web backend injects into `index.html` so the
 * browser can recover the API token without depending on the
 * `?MCP_INSPECTOR_API_TOKEN=…` query string surviving navigation (or a manual
 * reload at the bare URL). The dev Vite plugin and the prod Hono server both
 * embed `<script>window.__INSPECTOR_API_TOKEN__ = "…"</script>` on the served
 * page; `App.tsx`'s `getAuthToken()` reads it ahead of the URL / sessionStorage
 * fallbacks. See `clients/web/server/inject-auth-token.ts`.
 */
export const INSPECTOR_API_TOKEN_GLOBAL = "__INSPECTOR_API_TOKEN__";

/**
 * The path the web backend receives Events webhook deliveries on (#3064). One
 * shared path for every subscription: each delivery names its subscription in
 * `X-MCP-Subscription-Id`, which the receiver demuxes by. It lives outside
 * `/api/*` because the MCP server POSTing to it cannot hold the API token —
 * the Standard Webhooks signature is that route's trust boundary instead.
 */
export const WEBHOOK_RECEIVER_PATH = "/webhooks/events";

/**
 * The env var that sets the public base URL webhook deliveries reach the
 * receiver at (a tunnel or reverse proxy the user runs). The launcher flag
 * `--webhook-public-address` takes precedence; unset, the address is derived
 * from the bind. See `clients/web/server/public-address.ts`.
 */
export const WEBHOOK_PUBLIC_ADDRESS_ENV = "MCP_WEBHOOK_PUBLIC_ADDRESS";
