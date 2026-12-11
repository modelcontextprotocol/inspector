/**
 * Runs OAuth in the mcpdo front-end process rather than the daemon, so tokens
 * land in the shared `oauth.json` store the daemon reconnects from. See the
 * comment on `authorizeInFrontend` below.
 */

import { MutableRedirectUrlProvider } from "@inspector/core/auth/index.js";
import { NodeOAuthStorage } from "@inspector/core/auth/node/index.js";
import {
  DEFAULT_RUNNER_OAUTH_CALLBACK_URL,
  formatRunnerOAuthRedirectUrl,
  parseRunnerOAuthCallbackUrl,
} from "@inspector/core/auth/node/runner-oauth-callback.js";
import {
  buildRunnerClientAuthOptions,
  isOAuthCapableServerConfig,
  loadRunnerClientConfig,
} from "@inspector/core/client/runner.js";
import { InspectorClient } from "@inspector/core/mcp/index.js";
import { cleanRoots } from "@inspector/core/mcp/serverList.js";
import {
  createProxyFetch,
  createTransportNode,
} from "@inspector/core/mcp/node/index.js";
import {
  createCliOAuthFetch,
  oauthDebugNavigationHook,
} from "@inspector/core/cli/oauth-debug.js";
import {
  eraToVersionNegotiation,
  type InspectorClientEnvironment,
  type InspectorServerSettings,
  type MCPServerConfig,
} from "@inspector/core/mcp/types.js";
import { readInspectorVersion } from "@inspector/core/node/version.js";
import { CLI_CONNECTION_TIMEOUT_REMEDY } from "@inspector/core/cli/handlers/connect-timeout.js";
import { createCliOAuthNavigation } from "@inspector/core/cli/cli-oauth-navigation.js";
import { connectInspectorWithOAuth } from "@inspector/core/cli/cliOAuth.js";
import { warnOnFetchRefusals } from "@inspector/core/cli/fetchRefusalWarning.js";
import {
  CliExitCodeError,
  EXIT_CODES,
} from "@inspector/core/cli/error-handler.js";
import { isEmaClientNotConfiguredError } from "@inspector/core/auth/ema/clientConfigError.js";
import type { CallbackNavigation } from "@inspector/core/auth/index.js";
import type { FetchRefusal } from "@inspector/core/auth/fetchRefusal.js";
import type { CliOAuthAutoOpenControl } from "@inspector/core/cli/cli-oauth-navigation.js";
import { mcpdoEmaGuidance } from "./ema.js";

/**
 * Run interactive (or stored-auth-only) OAuth in the front-end process so tokens
 * land in the shared `oauth.json` store, then the daemon can reconnect.
 *
 * `makeNavigation` overrides how the authorize URL is surfaced once the
 * flow's interactive window arms it: the default prints the relay-worded
 * prompt line; the detached auth helper injects a navigation that reports
 * the raw URL over its stdout pipe instead (see auth-helper.ts).
 *
 * `oauthDebug` (`connect --oauth-debug`, #2844) traces every OAuth request
 * this flow makes, and the authorize URL, to stderr.
 *
 * `onFetchRefusal` takes over reporting each destination-guard refusal
 * (#2846), which otherwise prints a `Warning:` line to this process's stderr.
 * The detached auth helper passes one because its stderr is discarded: it
 * relays each refusal to the parent over its stdout protocol instead (#2905).
 */
export async function authorizeInFrontend(
  serverConfig: MCPServerConfig,
  serverSettings: InspectorServerSettings | undefined,
  options?: {
    storedAuthOnly?: boolean;
    oauthDebug?: boolean;
    makeNavigation?: (
      autoOpenControl: CliOAuthAutoOpenControl,
    ) => CallbackNavigation;
    onFetchRefusal?: (refusal: FetchRefusal) => void;
  },
): Promise<void> {
  if (!isOAuthCapableServerConfig(serverConfig)) {
    return;
  }

  const environment: InspectorClientEnvironment = {
    transport: createTransportNode,
    // HTTPS_PROXY / HTTP_PROXY / NO_PROXY, as in the one-shot CLI (#2642):
    // `InspectorClient` always hands the transport a defined fetch, so the
    // transport's own proxy fallback never fires — the proxy has to sit here,
    // at the bottom of the stack, for OAuth discovery and token requests to
    // reach it. Undefined when no proxy variable is set.
    fetch: createProxyFetch(),
    // OAuth on the destination-guarded base (#2749), which refuses link-local
    // and cloud-metadata targets; proxy-aware itself.
    oauthFetch: createCliOAuthFetch(options?.oauthDebug === true),
  };
  const redirectUrlProvider = new MutableRedirectUrlProvider();
  const callbackUrlConfig = parseRunnerOAuthCallbackUrl(
    process.env.MCP_OAUTH_CALLBACK_URL ?? DEFAULT_RUNNER_OAUTH_CALLBACK_URL,
  );
  redirectUrlProvider.redirectUrl =
    formatRunnerOAuthRedirectUrl(callbackUrlConfig);
  // Disarmed until connectInspectorWithOAuth's own interactive-OAuth window
  // runs — mirrors the one-shot CLI's autoOpenControl (clients/cli/src/cli.ts):
  // SDK `auth()` during plain connect() must not print/open before that
  // window (or --stored-auth-only) gates it.
  const autoOpenControl = { armed: false };
  environment.oauth = {
    storage: new NodeOAuthStorage(),
    // mcpdo always attempts interactive OAuth (see the isTTY override below) —
    // whoever is running it (human or agent) may not have a real TTY on
    // stdin/stderr. Reword the printed line so an agent knows it must relay
    // the link to a human rather than treating "Please navigate to" as
    // addressed to itself.
    navigation: options?.makeNavigation
      ? options.makeNavigation(autoOpenControl)
      : createCliOAuthNavigation({
          autoOpenControl,
          disableAutoOpen: options?.storedAuthOnly,
          onAuthorizationUrl: oauthDebugNavigationHook(
            options?.oauthDebug === true,
          ),
          promptMessage: (hrefDisplay, tty) =>
            tty
              ? `Please navigate to: ${hrefDisplay}`
              : `The user needs to navigate to this link to authenticate: ${hrefDisplay}`,
        }),
    redirectUrlProvider,
  };

  const clientConfig = await loadRunnerClientConfig({});
  const clientAuthOptions = buildRunnerClientAuthOptions(
    clientConfig,
    serverSettings,
    {},
  );

  const client = new InspectorClient(serverConfig, {
    environment,
    clientIdentity: {
      name: "inspector-cli",
      version: readInspectorVersion(import.meta.url),
    },
    // Same knobs as the daemon's connect: --connect-timeout or mcp.json (#2615).
    connectionTimeoutRemedy: CLI_CONNECTION_TIMEOUT_REMEDY,
    initialLoggingLevel: "debug",
    progress: false,
    sample: false,
    elicit: false,
    // The configured roots, as the daemon's client advertises them
    // (`daemon/connections.ts`). `connect --oauth-debug` runs this client
    // ahead of the daemon's even for a server that needs no OAuth, so a
    // server that asks for roots at `initialize` must see the same
    // capability here (#2844).
    roots: cleanRoots(serverSettings?.roots ?? []),
    serverSettings,
    ...(serverSettings?.protocolEra && {
      versionNegotiation: eraToVersionNegotiation(serverSettings.protocolEra),
    }),
    ...clientAuthOptions,
  });
  // A destination-guard refusal discovery recovered from would otherwise be
  // invisible, the later failure naming a different URL (#2846). Here and not
  // in the daemon, which has no terminal: this front-end is where OAuth runs.
  const onFetchRefusal = options?.onFetchRefusal;
  if (onFetchRefusal) {
    client.addEventListener("fetchRefused", (event) =>
      onFetchRefusal(event.detail),
    );
  } else {
    warnOnFetchRefusals(client);
  }

  try {
    await connectInspectorWithOAuth(
      client,
      serverConfig,
      redirectUrlProvider,
      callbackUrlConfig,
      serverSettings,
      {
        storedAuthOnly: options?.storedAuthOnly,
        // mcpdo runs as a front-end for whatever invoked it (human terminal or
        // agent subprocess) — always admit interactive OAuth rather than
        // refusing when stdin/stderr aren't a real TTY. The CI-hang concern
        // behind that gate (see clients/cli/README.md OAuth section) doesn't
        // apply here: an agent without a TTY is still expected to relay the
        // printed URL to an attended human, not run unattended. --stored-auth-only
        // (checked above assertInteractiveOAuthAllowed, so unaffected by this)
        // remains the way to opt out of interactive OAuth entirely.
        isTTY: true,
        autoOpenControl,
      },
    );
  } catch (err) {
    // An EMA server without active install-level IdP config: interactive
    // OAuth cannot fix this, so replace the core error (which points at the
    // web Client Settings dialog only) with mcpdo-appropriate guidance.
    if (isEmaClientNotConfiguredError(err)) {
      throw new CliExitCodeError(
        EXIT_CODES.AUTH_REQUIRED,
        mcpdoEmaGuidance(err.reason),
        { code: "auth_required" },
      );
    }
    throw err;
  } finally {
    try {
      await client.disconnect();
    } catch {
      // best-effort
    }
  }
}
