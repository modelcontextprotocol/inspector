/**
 * Small environment-neutral helpers over an `MCPServerConfig`: its transport
 * type, whether OAuth applies to it, the URL OAuth state is keyed by, and the
 * server-URL scheme and stdio-command checks. Kept free of Node imports so the
 * browser can use them; the file-backed config loading lives in
 * core/mcp/node/config.ts.
 */

import type {
  MCPServerConfig,
  ServerType,
  StdioServerConfig,
} from "./types.js";

/**
 * Returns the transport type for an MCP server configuration.
 * If type is omitted, defaults to "stdio". Throws if type is invalid.
 */
export function getServerType(config: MCPServerConfig): ServerType {
  if (!("type" in config) || config.type === undefined) {
    return "stdio";
  }
  const type = config.type;
  if (type === "stdio") {
    return "stdio";
  }
  if (type === "sse") {
    return "sse";
  }
  if (type === "streamable-http") {
    return "streamable-http";
  }
  throw new Error(
    `Invalid server type: ${type}. Valid types are: stdio, sse, streamable-http`,
  );
}

/** OAuth and enterprise-managed auth apply only to remote HTTP-based transports. */
export function isOAuthCapableServerType(type: ServerType): boolean {
  return type === "sse" || type === "streamable-http";
}

/**
 * MCP server URL used as the OAuth storage key (includes path, for discovery).
 * Undefined for stdio transports.
 */
export function getOAuthServerUrl(config: MCPServerConfig): string | undefined {
  if (config.type === "sse" || config.type === "streamable-http") {
    return config.url;
  }
  return undefined;
}

/** The URL schemes a remote (SSE / streamable-HTTP) MCP server can be at. */
const SERVER_URL_SCHEMES: ReadonlySet<string> = new Set(["http:", "https:"]);

/**
 * Thrown by {@link assertServerUrlScheme}. Its own type so the CLI's
 * classifier can recognize it before its message heuristics, which a scheme
 * such as `aborted:` would otherwise match.
 */
export class UnsupportedServerUrlSchemeError extends Error {
  readonly scheme: string;

  constructor(scheme: string) {
    super(
      `Unsupported server URL scheme: ${scheme}. Use an http:// or https:// URL.`,
    );
    this.name = "UnsupportedServerUrlSchemeError";
    this.scheme = scheme;
  }
}

/**
 * Refuse a server URL whose scheme no transport speaks (#3070), before any
 * request is made. An `ftp://` URL used to reach `fetch`, which rejected it
 * as `fetch failed` (cause `unknown scheme`) — and the CLI classified that as
 * `unreachable`, exit 4, which tells a caller to retry: a job that retries on
 * 4 would retry it forever. Refused here it is a usage error, exit 1, like an
 * unknown `--transport`.
 *
 * Names the scheme and not the URL: the redaction the CLI's error envelope
 * applies only recognizes `http(s)://` URLs, so a secret in the query of an
 * `ftp://` one would reach stderr verbatim. A URL that does not parse at all
 * is left for the caller's own `new URL()` to report.
 */
export function assertServerUrlScheme(url: string): void {
  let protocol: string;
  try {
    protocol = new URL(url).protocol;
  } catch {
    return;
  }
  if (!SERVER_URL_SCHEMES.has(protocol)) {
    throw new UnsupportedServerUrlSchemeError(protocol);
  }
}

/**
 * Thrown by {@link assertStdioCommand}. Its own type so the CLI's classifier
 * can report it as a usage error, like {@link UnsupportedServerUrlSchemeError}.
 */
export class MissingStdioCommandError extends Error {
  constructor(hasUrl: boolean) {
    super(
      hasUrl
        ? 'Server entry has a "url" but is configured as stdio, which needs a "command". Set its "type" to "streamable-http" or "sse".'
        : 'Server entry is configured as stdio but has no "command" to run.',
    );
    this.name = "MissingStdioCommandError";
  }
}

/**
 * Refuse a stdio entry with no command (#3273) before it reaches spawn, which
 * reports it as `The "file" argument must be of type string`. The usual cause
 * is a remote entry with no `type`, which `mcp.json` reads as stdio, so that
 * case names the fix. The URL itself is left out of the message because it can
 * carry a secret.
 */
export function assertStdioCommand(config: StdioServerConfig): void {
  // `command` is required by the type, but the entry is hand-editable JSON.
  if (typeof config.command === "string" && config.command !== "") return;
  throw new MissingStdioCommandError("url" in config);
}
