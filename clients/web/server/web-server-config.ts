/**
 * Config object for the web server (dev and prod). Passed in-process; no env handoff.
 */

import pino from "pino";
import type { Logger } from "pino";
import type { MCPConfig, MCPServerConfig } from "../../../core/mcp/types.ts";
// Import directly from the leaf module — not the `core/mcp/remote/index.ts`
// barrel — so Vite's config-time module graph doesn't pull in `createRemoteLogger`
// (which references `pino/browser.js`) or other browser-side re-exports that
// have no business showing up in this Node-only file's import chain.
import {
  API_SERVER_ENV_VARS,
  LEGACY_AUTH_TOKEN_ENV,
} from "../../../core/mcp/remote/constants.ts";
import type { InitialConfigPayload } from "../../../core/mcp/remote/node/server.ts";
import type { SecretStorageInfo } from "../../../core/auth/secret-storage-info.ts";
import { secretStorageSummary } from "../../../core/auth/secret-storage-info.ts";
import { readInspectorVersionSafe } from "../../../core/node/version.ts";
import { openUrl } from "../../../core/node/openUrl.ts";
import { resolveSandboxPort } from "./sandbox-controller.js";
import { resolveAppOriginPort } from "./app-origin-controller.js";
import { isEnvFlagEnabled, resolveBindHostname } from "./resolve-bind-host.js";
import {
  APP_ORIGIN_FULL_ADDRESS_ENV,
  resolveAppOriginPublicOrigin,
  resolveSandboxPublicUrl,
  resolveWebhookReceiverPublicUrl,
  SANDBOX_FULL_ADDRESS_ENV,
  WEBHOOK_PUBLIC_ADDRESS_ENV,
} from "./public-address.js";
import { WEBHOOK_RECEIVER_PATH } from "../../../core/mcp/remote/constants.ts";
import {
  canonicalUrlHost,
  formatHostForUrl,
  isAllInterfacesHost,
  isLoopbackHost,
} from "../../../core/node/hostUrl.ts";
import { resolveTlsConfig, webScheme, type TlsConfig } from "./tls.js";
import { ALLOWED_HOSTS_ENV, parseAllowedHostsEnv } from "./host-allow-list.js";

// The single-source Inspector version (root package.json), read once at load.
// The browser can't read the filesystem the way the CLI/TUI do, so the backend
// reads it here and hands it to the client via GET /api/config. Uses the
// non-throwing read: the version is cosmetic, so a resolution failure hides the
// badge (version omitted from the payload) rather than crashing the backend.
const inspectorVersion = readInspectorVersionSafe(import.meta.url);

export interface WebServerConfig {
  port: number;
  hostname: string;
  authToken: string;
  dangerouslyOmitAuth: boolean;
  /** Single initial MCP server config, or null when no server specified. */
  initialMcpConfig: MCPServerConfig | null;
  /**
   * Absolute path to the `mcp.json` file the backend reads (and writes/watches
   * when {@link writable}). When undefined the backend falls back to the
   * default catalog (`~/.mcp-inspector/mcp.json`). Set by the launcher for
   * `--catalog <path>` (writable) or `--config <path>` (read-only session).
   * Mutually exclusive with {@link initialServers} (#1481).
   */
  mcpConfigPath: string | undefined;
  /**
   * When false, the server list is read-only for the session: the backend
   * rejects `/api/servers` mutations and never seeds/migrates the file, and
   * the web UI hides catalog CRUD. True for the default catalog and
   * `--catalog`; false for `--config` and ad-hoc launches (#1481).
   */
  writable: boolean;
  /**
   * In-memory server list served by the backend instead of reading a file —
   * set by the launcher to seed an ad-hoc `--server-url` / command target
   * (with `--header`) without writing any file. Implies `writable: false`.
   * Mutually exclusive with {@link mcpConfigPath} (#1481/#1483).
   */
  initialServers: MCPConfig | null;
  storageDir: string | undefined;
  allowedOrigins: string[];
  /**
   * Extra hostnames the prod server accepts in the `Host` header
   * (`MCP_INSPECTOR_ALLOWED_HOSTS`), beyond loopback names, IP literals, the
   * bind host and the hosts of {@link allowedOrigins}. See `host-allow-list.ts`.
   */
  allowedHosts?: string[];
  /** Sandbox port (0 = dynamic). */
  sandboxPort: number;
  sandboxHost: string;
  /**
   * Port for the dedicated app origin (#2056) — the listener that serves an
   * MCP App declaring `_meta.ui.domain` so its requests carry a real `Origin`
   * instead of `null`. `0` = dynamic. Bound on {@link sandboxHost}, the same
   * address the sandbox uses.
   */
  appOriginPort: number;
  /**
   * Public sandbox proxy URL advertised in place of the bind-derived one
   * (`MCP_SANDBOX_FULL_ADDRESS`, #1862), or undefined when unset or refused.
   * See `public-address.ts` for what is refused and why.
   */
  sandboxPublicUrl?: string;
  /**
   * Public origin published app documents are served under
   * (`MCP_APP_ORIGIN_FULL_ADDRESS`, #1862), or undefined when unset or refused.
   */
  appOriginPublicOrigin?: string;
  /**
   * The Events webhook receiver's callback URL (#3064): the configured public
   * address (`--webhook-public-address` > `MCP_WEBHOOK_PUBLIC_ADDRESS`), else
   * the bind-derived one on this listener's own address. Settings can
   * re-point it for the life of the process, and a reset returns here.
   * `buildWebServerConfig` always sets it; absent (a hand-built config), the
   * receiver is not mounted.
   */
  webhookReceiverUrl?: string;
  logger: Logger | undefined;
  /** When true, open browser after server starts. */
  autoOpen: boolean;
  /** Root directory for static files (index.html, assets). When runner starts server in-process, pass path to dist/. */
  staticRoot?: string;
  /**
   * PEM key/certificate the UI listener serves https with, or undefined for
   * plain http (#2446). Covers the UI listener only — see `tls.ts`.
   */
  tls?: TlsConfig;
}

function defaultEnvironmentFromProcess(
  extra?: Record<string, string>,
): Record<string, string> {
  const keys =
    process.platform === "win32"
      ? [
          "APPDATA",
          "HOMEDRIVE",
          "HOMEPATH",
          "LOCALAPPDATA",
          "PATH",
          "PROCESSOR_ARCHITECTURE",
          "SYSTEMDRIVE",
          "SYSTEMROOT",
          "TEMP",
          "USERNAME",
          "USERPROFILE",
          "PROGRAMFILES",
        ]
      : ["HOME", "LOGNAME", "PATH", "SHELL", "TERM", "USER"];

  const out: Record<string, string> = {};
  for (const key of keys) {
    const value = process.env[key];
    if (value && !value.startsWith("()")) {
      out[key] = value;
    }
  }
  if (extra) {
    Object.assign(out, extra);
  }
  return out;
}

/**
 * Convert WebServerConfig.initialMcpConfig to the shape expected by GET
 * /api/config, tagging on the single-source Inspector `version` so the browser
 * can display it.
 */
export function webServerConfigToInitialPayload(
  config: WebServerConfig,
  secretStorage?: SecretStorageInfo,
): InitialConfigPayload {
  return {
    ...transportDefaults(config),
    version: inspectorVersion,
    // Omitted rather than defaulted when the caller didn't resolve a store:
    // the UI treats an absent descriptor as "unknown" and shows nothing,
    // which is the only honest rendering. A default of "keychain" would put a
    // confident wrong answer under the field where a secret is typed.
    ...(secretStorage ? { secretStorage } : {}),
  };
}

/** The transport-specific defaults half of the `/api/config` payload. */
function transportDefaults(config: WebServerConfig): InitialConfigPayload {
  const mc = config.initialMcpConfig;
  const defaultEnvironment = defaultEnvironmentFromProcess(
    mc && "env" in mc && mc.env ? mc.env : undefined,
  );

  if (!mc) {
    return { defaultEnvironment };
  }

  if (mc.type === "stdio" || mc.type === undefined) {
    return {
      defaultCommand: mc.command,
      defaultArgs: mc.args ?? [],
      defaultTransport: "stdio",
      defaultCwd: mc.cwd,
      defaultEnvironment,
    };
  }
  if (mc.type === "sse") {
    return {
      defaultTransport: "sse",
      defaultServerUrl: mc.url,
      defaultEnvironment,
    };
  }
  if (mc.type === "streamable-http") {
    return {
      defaultTransport: "streamable-http",
      defaultServerUrl: mc.url,
      defaultEnvironment,
    };
  }
  // Forward-compat fallback: if a future SDK ships a new transport type the
  // launcher hasn't taught us about yet, prefer streamable-http (the most
  // permissive shape with `url`) over throwing. Worst case the UI shows the
  // URL the user supplied; throwing here would deny the user a hint at
  // startup. Add a real branch above once the type is known. TS still types
  // `mc` as the stdio arm here, so the cast keeps that type and adds an
  // optional `url` rather than asserting a shape it cannot check.
  const c = mc as typeof mc & { url?: string };
  return {
    defaultTransport: "streamable-http",
    defaultServerUrl: c.url,
    defaultEnvironment,
  };
}

/** Where the network-exposure caveat is documented; linked from the warning below. */
export const HOSTING_ON_A_NETWORK_DOC_URL =
  "https://github.com/modelcontextprotocol/inspector/blob/main/clients/web/README.md#hosting-on-a-network";

/**
 * The warning printed with the banner when the server is bound to a
 * non-loopback host (#2750), or `undefined` for a loopback bind.
 *
 * The API token defends against cross-origin browser requests; it is not access
 * control, because `GET /` hands it to whoever can load the page. A wildcard
 * bind already needs `DANGEROUSLY_BIND_ALL_INTERFACES`, but a specific LAN or
 * public `HOST` is accepted with no opt-in, so this is the one place that
 * exposure is announced. The published Docker image binds `0.0.0.0` by design
 * and therefore always prints it — consistent with every other wildcard bind,
 * and true of the container whenever its port is published beyond loopback.
 */
export function nonLoopbackBindWarning(
  hostname: string,
  dangerouslyOmitAuth: boolean,
): string | undefined {
  if (isLoopbackHost(hostname)) return undefined;
  const exposure = dangerouslyOmitAuth
    ? "Auth is disabled, so anyone who can reach this address can act as you."
    : "The auth token guards against cross-origin browser requests; it is not " +
      "access control. GET / hands the token to anyone who can load this page, " +
      "and they can then act as you.";
  return (
    `   WARNING: bound to the non-loopback address ${canonicalUrlHost(hostname)}. ` +
    `${exposure} That includes other local users on a shared host. Put a real ` +
    `access-control boundary in front (an authenticating reverse proxy, an SSH ` +
    `tunnel, a private network). See ${HOSTING_ON_A_NETWORK_DOC_URL}\n`
  );
}

export function printServerBanner(
  config: WebServerConfig,
  actualPort: number,
  resolvedToken: string,
  sandboxUrl: string | undefined,
  secretStorage?: SecretStorageInfo,
): string {
  // Advertise `localhost` for a wildcard bind (`http://0.0.0.0:PORT` is an
  // awkward URL to click and points the user at a reachable, allow-listed
  // address); otherwise use the SAME canonical host the allow-list emits, so the
  // advertised URL's origin is always a member of `allowedOrigins`
  // (`banner ⊆ allowedOrigins`) — including the IPv4-mapped case where
  // `canonicalUrlHost` unmaps but `formatHostForUrl` wouldn't. `webOrigin`
  // keeps the banner and the list agreeing on the scheme and the default-port
  // form (both drop :80 for http, :443 for https). Computing `h` once keeps the predicate and the value reading the same
  // form; `isAllInterfacesHost` also canonicalizes internally, so this is
  // belt-and-braces, not what makes them agree.
  const h = canonicalUrlHost(config.hostname);
  const bannerHost = isAllInterfacesHost(h) ? "localhost" : h;
  const baseUrl = webOrigin(webScheme(config.tls), bannerHost, actualPort);
  const url =
    config.dangerouslyOmitAuth || !resolvedToken
      ? baseUrl
      : `${baseUrl}?${API_SERVER_ENV_VARS.AUTH_TOKEN}=${resolvedToken}`;

  console.log(`\nMCP Inspector Web is up and running at:\n   ${url}\n`);
  if (sandboxUrl) {
    console.log(`   Sandbox (MCP Apps): ${sandboxUrl}\n`);
  }
  if (config.webhookReceiverUrl) {
    console.log(`   Webhook receiver (Events): ${config.webhookReceiverUrl}\n`);
  }
  if (config.dangerouslyOmitAuth) {
    console.log("   Auth: disabled (DANGEROUSLY_OMIT_AUTH)\n");
  } else {
    console.log(`   Auth token: ${resolvedToken}\n`);
  }

  const exposureWarning = nonLoopbackBindWarning(
    config.hostname,
    config.dangerouslyOmitAuth,
  );
  if (exposureWarning) {
    console.log(exposureWarning);
  }

  // Where a secret typed into this session lands (#1950). Printed for every
  // store, not only the surprising ones: the fallback already warns
  // separately at selection time, and a line that appears only when
  // something is wrong can't be used to confirm that nothing is.
  if (secretStorage) {
    console.log(`   Secrets: ${secretStorageSummary(secretStorage)}\n`);
  }

  if (config.autoOpen) {
    console.log("Opening browser...");
  }

  return url;
}

/**
 * The port suggested in the port-in-use hint, and the one used in its place
 * when the suggestion is itself the port that was refused.
 */
const SUGGESTED_PORT = 8080;
const SUGGESTED_PORT_FALLBACK = 8081;

/**
 * The fatal message when the UI listener's port is taken, in the same scheme
 * the banner would have printed so the two never name different URLs. The
 * second line names CLIENT_PORT, since this is the moment it is needed
 * (#3357); its example is never the port that was just refused.
 */
export function portInUseMessage(config: WebServerConfig): string {
  const example =
    config.port === SUGGESTED_PORT ? SUGGESTED_PORT_FALLBACK : SUGGESTED_PORT;
  return [
    `MCP Inspector PORT IS IN USE at ${webScheme(config.tls)}://${formatHostForUrl(config.hostname)}:${config.port}`,
    `Set the CLIENT_PORT environment variable to a free port and try again, for example CLIENT_PORT=${example}.`,
  ].join("\n");
}

/**
 * Launch the user's browser at `url`, reporting a failure rather than throwing.
 *
 * Both callers — the prod Hono server's `serve()` listen callback and the dev
 * plugin's `logBanner` — are synchronous, so a rejection has nowhere to go and
 * escapes as an unhandled rejection (#1959). On a headless or otherwise
 * browser-less host that rejection is the ordinary outcome, not an edge case,
 * and by the time it happens the server is already listening and
 * `printServerBanner` has printed a perfectly usable URL. So warn and carry
 * on. Shared between the two servers deliberately: two copies of a one-line
 * `.catch` is two chances for one of them to drift back to a bare `open(url)`.
 */
export function openBrowser(url: string): void {
  // Through core's `openUrl`, not a bare `open(url)`: it bounds a stalled
  // opener with a timeout, refuses anything but http(s), and absorbs an
  // `'error'` on the child after launch, which unlistened would crash the
  // server (#2533). That late `'error'` is swallowed there; the refusal, a
  // spawn failure and the timeout all reach the `.catch` below.
  openUrl(url).catch((err: unknown) => {
    // The message only, on one line, matching the CLI's wording
    // (`core/cli/cli-oauth-navigation.ts`). Logging the error object printed
    // a stack plus `spawnargs`, which carry the tokenized launch URL — a
    // second copy of the token for anyone pasting the error (#2645).
    const reason = err instanceof Error ? err.message : String(err);
    console.warn(
      `Could not open a browser automatically (${reason}). Open the URL above manually.`,
    );
  });
}

export interface BuildWebServerConfigOptions {
  initialMcpConfig?: MCPServerConfig | null;
  /** Catalog/session file the backend should serve; see {@link WebServerConfig.mcpConfigPath}. */
  mcpConfigPath?: string;
  /** Read-only when false; see {@link WebServerConfig.writable}. Defaults to true. */
  writable?: boolean;
  /** In-memory ad-hoc list; see {@link WebServerConfig.initialServers}. */
  initialServers?: MCPConfig | null;
  /** `--webhook-public-address`; wins over `MCP_WEBHOOK_PUBLIC_ADDRESS`. */
  webhookPublicAddress?: string;
}

/**
 * Loopback hostnames that all address the local machine. `localhost` resolves
 * to *either* `127.0.0.1` (IPv4) or `::1` (IPv6) depending on the OS resolver,
 * and Node/Vite may bind the IPv6 form — so the browser can legitimately end up
 * at `http://[::1]:PORT` even though the banner printed `http://localhost:PORT`.
 * IPv6 is the **bracketed** form only (`[::1]`): the sole caller looks up
 * `canonicalUrlHost(hostname)`, which always brackets an IPv6 literal.
 */
const LOOPBACK_HOSTNAMES = new Set(["localhost", "127.0.0.1", "[::1]"]);

/**
 * Build an origin string. The port is omitted when it's the scheme's default
 * (80 for http, 443 for https): browsers drop the default port from `Origin`,
 * and the guard is an exact string match, so `http://host:80` could never
 * match a real request.
 */
function webOrigin(
  scheme: "http" | "https",
  host: string,
  port: number,
): string {
  const defaultPort = scheme === "https" ? 443 : 80;
  return port === defaultPort
    ? `${scheme}://${host}`
    : `${scheme}://${host}:${port}`;
}

/** The three interchangeable loopback origin forms for a port. */
function loopbackOrigins(scheme: "http" | "https", port: number): string[] {
  return [
    webOrigin(scheme, "localhost", port),
    webOrigin(scheme, "127.0.0.1", port),
    webOrigin(scheme, "[::1]", port),
  ];
}

/**
 * The default allowed-origins list for a given bind host/port.
 *
 * When the bind host is loopback, `localhost`, `127.0.0.1`, and `[::1]` are
 * interchangeable ways to reach the same server, so the origin the browser
 * actually sends is nondeterministic (it depends on how `localhost` resolved
 * and which family got bound). Returning all three loopback origin forms keeps
 * the DNS-rebinding guard effective — still scoped to loopback at this exact
 * port — while not 403-ing a browser that landed on `[::1]` instead of the
 * `localhost` the banner advertised. The host is canonicalized first
 * ({@link canonicalUrlHost}), so a non-canonical spelling of a loopback address
 * still lands in the loopback branch.
 *
 * An **all-interfaces** bind (`0.0.0.0` / `::`, the opt-in path the Docker image
 * uses) also serves loopback, so it gets the loopback trio *plus the canonical
 * wildcard origins* `http://0.0.0.0:PORT` and `http://[::]:PORT`. Both are
 * locally connectable, the image/docs describe binding to `0.0.0.0:6274`, and a
 * dual-stack `::` bind serves IPv4 too — so a browser may send either. We emit
 * the **canonical** pair rather than the typed `HOST` spelling because browsers
 * canonicalize the address before building the `Origin` (`HOST=0` / `0x0` /
 * `0.0.0` all send `http://0.0.0.0:PORT`, `::0` sends `http://[::]:PORT`), so
 * echoing the raw spelling would emit an entry the browser can never match.
 * Including these weakens nothing (no attacker document can claim a loopback /
 * `0.0.0.0` origin without the user having navigated there). Reaching the server
 * at a non-loopback address — a LAN IP, a public hostname — still needs
 * `ALLOWED_ORIGINS`, since those origins can't be enumerated from the wildcard.
 *
 * For a specific non-loopback host (a real IP/hostname) we return the single
 * exact origin — canonicalized and, for an IPv6 literal, bracketed, so it
 * matches the `Origin` header the browser actually sends.
 *
 * Every origin carries `scheme` — `https` when the UI listener serves TLS
 * (#2446) — since the browser's `Origin` includes it and an `http://` entry
 * can never match a page loaded over https.
 */
export function defaultAllowedOrigins(
  hostname: string,
  port: number,
  scheme: "http" | "https" = "http",
): string[] {
  // The loopback lookup and the emitted origin both read the canonicalized `h`
  // (the wildcard check via `isAllInterfacesHost` canonicalizes internally), so
  // every branch reasons about the same address.
  const h = canonicalUrlHost(hostname);
  if (LOOPBACK_HOSTNAMES.has(h)) {
    return loopbackOrigins(scheme, port);
  }
  if (isAllInterfacesHost(h)) {
    return [
      ...loopbackOrigins(scheme, port),
      webOrigin(scheme, "0.0.0.0", port),
      webOrigin(scheme, "[::]", port),
    ];
  }
  // `h` is already the canonical, URL-ready host (bracketed for IPv6).
  return [webOrigin(scheme, h, port)];
}

/**
 * The shortest custom API token accepted without a warning (#2827) — the
 * length of a 128-bit secret in hex. The token generated when none is set is
 * `randomBytes(32)` in hex (64 characters), so this only ever fires for one an
 * operator chose.
 */
export const MIN_RECOMMENDED_AUTH_TOKEN_LENGTH = 32;

/**
 * The startup warning for a custom `MCP_INSPECTOR_API_TOKEN` (or its legacy
 * name) shorter than {@link MIN_RECOMMENDED_AUTH_TOKEN_LENGTH}, or `null` when
 * there is nothing to say: no custom token (one is generated) or one long
 * enough. A warning rather than a refusal — a short token still gates
 * `/api/*`, and a deployment that set one deliberately (a test rig, a fixed
 * token in a script) keeps working; what it should not do is pass silently,
 * since the token is the only thing between a page that can reach the port
 * and every MCP server the Inspector can spawn.
 */
export function weakAuthTokenWarning(token: string): string | null {
  if (token === "" || token.length >= MIN_RECOMMENDED_AUTH_TOKEN_LENGTH) {
    return null;
  }
  return (
    `Warning: the custom API token (${API_SERVER_ENV_VARS.AUTH_TOKEN}) is ${token.length} character${token.length === 1 ? "" : "s"} long; ` +
    `use at least ${MIN_RECOMMENDED_AUTH_TOKEN_LENGTH} random characters (e.g. \`openssl rand -hex 32\`), ` +
    `or unset it to have one generated.`
  );
}

/**
 * Build WebServerConfig from process.env and optional initial MCP server config.
 * Used by the launcher runner, Vite dev (`buildWebServerConfigFromEnv`), and prod standalone.
 */
export function buildWebServerConfig(
  options: BuildWebServerConfigOptions = {},
): WebServerConfig {
  const {
    initialMcpConfig = null,
    mcpConfigPath,
    writable = true,
    initialServers = null,
    webhookPublicAddress,
  } = options;
  // Treat an empty CLIENT_PORT as unset (matches resolveSandboxPort's handling
  // of MCP_SANDBOX_PORT / SERVER_PORT), then require a fixed port: the origin
  // allow-list and the sandbox CSP are both built from it, so `0` (OS-assigned),
  // a non-numeric value, or trailing garbage would make them reference a port
  // the server isn't on — every connect 403s and the MCP Apps iframe is blocked.
  // The `^\d+$` test rejects `parseInt`'s partial parses (`6274abc`, `80.9`).
  // Fail fast with an actionable message (run-web surfaces it cleanly).
  const rawPort = process.env.CLIENT_PORT?.trim() || "6274";
  const port = parseInt(rawPort, 10);
  if (!/^\d+$/.test(rawPort) || port < 1 || port > 65535) {
    throw new Error(
      `Invalid CLIENT_PORT="${process.env.CLIENT_PORT}": the web server needs a fixed port in 1–65535 (0 / dynamic is unsupported — the origin allow-list and sandbox CSP are derived from it).`,
    );
  }
  const hostname = resolveBindHostname();
  // Read before the allow-list below, whose default origins take its scheme.
  // Throws on a half-set pair or an unreadable/unusable file; run-web and the
  // Vite config both surface that message as a startup error.
  const tls = resolveTlsConfig();
  // Only an explicit `true`/`1` omits auth — `!!value` read `=false` as "on"
  // and silently disabled the /api/* bearer gate (#2331).
  const dangerouslyOmitAuth = isEnvFlagEnabled(
    process.env.DANGEROUSLY_OMIT_AUTH,
  );
  const authToken = dangerouslyOmitAuth
    ? ""
    : ((process.env[API_SERVER_ENV_VARS.AUTH_TOKEN] as string | undefined) ??
      (process.env[LEGACY_AUTH_TOKEN_ENV] as string | undefined) ??
      "");

  const weakToken = weakAuthTokenWarning(authToken);
  if (weakToken) console.warn(weakToken);

  const sandboxPort = resolveSandboxPort();
  // The app-origin listener starts BEFORE the web server binds (both in prod
  // `startHonoServer` and in the Vite plugin), so a configured collision is not
  // a harmless race — the app origin wins the port and the Inspector itself
  // then dies with EADDRINUSE. `CLIENT_PORT=6278` is now such a config, and it
  // was perfectly valid before this feature existed.
  //
  // Resolved to a dynamic port rather than by refusing to boot: of the three
  // listeners this is the only one that can move (the sandbox URL and the web
  // port are both advertised to the browser as fixed), and its own EADDRINUSE
  // path already degrades this way. Losing a predictable app origin costs an
  // app declaring `_meta.ui.domain` its forwarded port; refusing to boot costs
  // the user the whole Inspector over a feature they may not be using.
  const requestedAppOriginPort = resolveAppOriginPort();
  const appOriginCollidesWith =
    requestedAppOriginPort !== 0 &&
    (requestedAppOriginPort === port
      ? "the web server (CLIENT_PORT)"
      : requestedAppOriginPort === sandboxPort
        ? "the MCP Apps sandbox (MCP_SANDBOX_PORT)"
        : null);
  if (appOriginCollidesWith) {
    console.warn(
      `App origin: port ${requestedAppOriginPort} is already ${appOriginCollidesWith}; ` +
        `using an OS-assigned port instead. Apps declaring _meta.ui.domain will still ` +
        `render, but the origin they are served from is no longer predictable — set ` +
        `MCP_APP_ORIGIN_PORT to a free one if your app's backend allowlists it.`,
    );
  }
  const appOriginPort = appOriginCollidesWith ? 0 : requestedAppOriginPort;

  let logger: Logger | undefined;
  if (process.env.MCP_LOG_FILE) {
    logger = pino(
      { level: "info" },
      pino.destination({
        dest: process.env.MCP_LOG_FILE,
        append: true,
        mkdir: true,
      }),
    );
  }

  // Parse ALLOWED_ORIGINS into canonical origins. Each entry is normalized via
  // `new URL(o).origin` (drops a trailing slash/path and any userinfo, lowercases
  // and punycodes the host, drops the default :80) so the natural copy-paste
  // forms — `http://localhost:6274/` from the address bar, an uppercase or IDN
  // host, an explicit `:80` — match the canonical `Origin` the browser sends
  // rather than 403ing on an exact-string compare. Unparseable, opaque, and
  // wildcard entries are warned and dropped (see inline).
  //
  // When nothing survives (unset, `""`, `" "`, `","`, or all-invalid) we fall
  // back to `defaultAllowedOrigins` below — critically NOT to `[]`, which the
  // origin middleware treats as *allow-all*, silently disabling the guard.
  const configuredOrigins = process.env.ALLOWED_ORIGINS?.split(",")
    .map((o) => o.trim())
    .filter(Boolean)
    .map((o) => {
      try {
        const { origin } = new URL(o);
        // A scheme-less entry (`localhost:6274`) doesn't throw — `new URL` reads
        // the host as the scheme and `.origin` is the literal string "null"
        // (also non-special schemes: `file:`, `about:`, `javascript:`, `data:`,
        // and browser-extension schemes like `chrome-extension:`). Reject it:
        // it's not the origin the user meant, AND "null" is a real header value
        // browsers send from opaque origins (a sandboxed iframe, a `data:` doc),
        // so allow-listing it would erode the guard. Entries need an http(s)
        // scheme — the app is served over http(s), and a browser's `Origin` on
        // any request (including a WebSocket handshake) is its page's http(s)
        // origin, never a `ws:` one, so a `ws://` entry could never match anyway.
        if (origin === "null") throw new Error("opaque origin");
        // A wildcard (`http://*.example.com`) survives `new URL` but can never
        // match the exact-compare origin guard — yet `*.example.com` IS a legal
        // CSP host-source, so it would silently work for the sandbox iframe and
        // silently 403 every connect (the most confusing split). Reject it so it
        // fails loudly and consistently; list exact origins instead.
        if (origin.includes("*")) throw new Error("wildcard origin");
        return origin;
      } catch {
        console.warn(`Ignoring invalid ALLOWED_ORIGINS entry: ${o}`);
        return null;
      }
    })
    .filter((o): o is string => o !== null);
  const allowedOrigins = configuredOrigins?.length
    ? configuredOrigins
    : defaultAllowedOrigins(hostname, port, webScheme(tls));

  // Resolved after the allow-list because both are checked against it: neither
  // listener may share an origin with the Inspector page (#1862). The sandbox
  // goes first so the app origin can be checked against it too.
  const sandboxPublicUrl = resolveSandboxPublicUrl(
    process.env[SANDBOX_FULL_ADDRESS_ENV],
    allowedOrigins,
  );
  const appOriginPublicOrigin = resolveAppOriginPublicOrigin(
    process.env[APP_ORIGIN_FULL_ADDRESS_ENV],
    allowedOrigins,
    sandboxPublicUrl,
  );

  // The receiver is a route on this listener, so its default address is the
  // banner's: `localhost` for a wildcard bind, else the canonical bind host.
  const canonicalHost = canonicalUrlHost(hostname);
  const bindReceiverUrl = `${webOrigin(
    webScheme(tls),
    isAllInterfacesHost(canonicalHost) ? "localhost" : canonicalHost,
    port,
  )}${WEBHOOK_RECEIVER_PATH}`;
  const webhookReceiverUrl = resolveWebhookReceiverPublicUrl(
    webhookPublicAddress,
    process.env[WEBHOOK_PUBLIC_ADDRESS_ENV],
    bindReceiverUrl,
  );

  return {
    port,
    hostname,
    authToken,
    dangerouslyOmitAuth,
    initialMcpConfig,
    mcpConfigPath,
    writable,
    initialServers,
    storageDir: process.env.MCP_STORAGE_DIR,
    allowedOrigins,
    allowedHosts: parseAllowedHostsEnv(process.env[ALLOWED_HOSTS_ENV]),
    sandboxPort,
    sandboxHost: hostname,
    appOriginPort,
    sandboxPublicUrl,
    appOriginPublicOrigin,
    webhookReceiverUrl,
    logger,
    autoOpen: resolveAutoOpen(),
    ...(tls ? { tls } : {}),
  };
}

/**
 * Build WebServerConfig from process.env only. Used by `vite dev` (the Hono dev plugin reads env, not argv).
 */
export function buildWebServerConfigFromEnv(): WebServerConfig {
  return buildWebServerConfig({ initialMcpConfig: null });
}

/**
 * Three-way resolution for `autoOpen`:
 *   - explicit `MCP_AUTO_OPEN_ENABLED=true`  → always open (overrides VITEST)
 *   - explicit `MCP_AUTO_OPEN_ENABLED=false` → never open
 *   - anything else                          → open by default UNLESS Vitest
 *     is running (Vitest sets `VITEST=true`; vite.config.ts is shared with
 *     vitest projects and the Hono plugin would otherwise shell out to
 *     `open()` on every test invocation).
 */
function resolveAutoOpen(): boolean {
  const flag = process.env.MCP_AUTO_OPEN_ENABLED;
  if (flag === "true") return true;
  if (flag === "false") return false;
  return !process.env.VITEST;
}
