/**
 * Connect-timeout defaults, limits and wording shared by the one-shot CLI and
 * mcpdo, so both bound an unreachable server the same way and word the
 * `--connect-timeout` error and remedy identically.
 */

import {
  DEFAULT_MAX_FETCH_REQUESTS,
  DEFAULT_TASK_TTL_MS,
  MAX_CONNECTION_TIMEOUT_MS,
  type InspectorServerSettings,
} from "../../mcp/types.js";

export { MAX_CONNECTION_TIMEOUT_MS };

/**
 * The usage error `--connect-timeout` raises for a value `setTimeout` cannot
 * schedule (#3071). Rejected rather than clamped: a flag is typed by the user
 * at this invocation, so saying so is clearer than silently substituting a
 * different bound. Shared so the one-shot CLI and mcpdo word it identically.
 */
export const CONNECT_TIMEOUT_TOO_LARGE_MESSAGE = `--connect-timeout must be at most ${MAX_CONNECTION_TIMEOUT_MS} ms (about 24.8 days); use 0 for no timeout.`;

/**
 * Default connect timeout (ms) for ad-hoc server invocations. Without this an
 * unreachable server hangs the CLI indefinitely.
 */
export const DEFAULT_CONNECT_TIMEOUT_MS = 15000;

/**
 * The remedy the one-shot CLI and mcpdo append to a connect-time timeout error
 * (#2615): both accept `--connect-timeout`, and both read `connectionTimeout`
 * from the server's catalog or config entry — neither has the web's Server
 * Settings. The entry's file can be at any path, so no filename is named.
 */
export const CLI_CONNECTION_TIMEOUT_REMEDY =
  "To accommodate a slower server, pass a larger --connect-timeout <ms>, or set connectionTimeout on the server's catalog or config entry.";

/**
 * Apply a connection timeout to a resolved server's settings, building a
 * minimal {@link InspectorServerSettings} when none came from the file.
 */
export function withConnectTimeout(
  settings: InspectorServerSettings | undefined,
  connectionTimeout: number | undefined,
): InspectorServerSettings | undefined {
  if (connectionTimeout === undefined) return settings;
  if (settings) return { ...settings, connectionTimeout };
  return {
    headers: [],
    metadata: {},
    env: [],
    connectionTimeout,
    requestTimeout: 0,
    taskTtl: DEFAULT_TASK_TTL_MS,
    maxFetchRequests: DEFAULT_MAX_FETCH_REQUESTS,
    autoRefreshOnListChanged: false,
    paginatedLists: false,
    roots: [],
  };
}
