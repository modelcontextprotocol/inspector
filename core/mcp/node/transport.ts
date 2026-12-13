/**
 * Node transport factory: builds the stdio, SSE or Streamable HTTP transport
 * for a server config and composes the fetch stack under it (request tracking,
 * auth-challenge handling, proxying, destination guard and the protocol
 * workarounds). Node-only because the stdio transport spawns a process; the
 * browser reaches servers through the web backend instead.
 */

import {
  assertServerUrlScheme,
  assertStdioCommand,
  getServerType,
} from "../config.js";
import type {
  MCPServerConfig,
  StdioServerConfig,
  SseServerConfig,
  StreamableHttpServerConfig,
  CreateTransportOptions,
  CreateTransportResult,
  InspectorServerSettings,
} from "../types.js";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import { ChallengeAwareSSEClientTransport } from "./challengeAwareSseTransport.js";
import { LanguageMirroringStreamableHTTPClientTransport } from "./languageMirroringTransport.js";
import { createFetchTracker } from "../fetchTracking.js";
import {
  createAuthChallengeInterceptFetch,
  createAuthChallengeObserverFetch,
} from "./authChallengeFetch.js";
import { createProxyFetch } from "./proxyFetch.js";
import { createGuardedFetch } from "./fetchGuard.js";
import { exemptMcpEndpoint } from "../../auth/requestTimeout.js";
import { routeOAuthRequests } from "../../auth/routeOAuthRequests.js";
import { skipsIssuerMetadataValidation } from "../../auth/ema/resourceContext.js";
import { createEventsMcpNameFetch } from "../../extension/events/headers.js";
import { createNotificationHeadersFetch } from "./notificationHeadersFetch.js";
import { createSuppressNotificationStreamFetch } from "./suppressNotificationStreamFetch.js";
import { createCookieJarWrapper } from "./cookieJarFetch.js";
import { createSseLineCapFetch } from "./sseLineCapFetch.js";
import { createOriginScopedHeadersFetch } from "./originScopedHeadersFetch.js";

/**
 * Build the wire `headers` record from `settings.headers`, dropping rows with
 * empty keys (the form lets users leave new rows blank). Returns `undefined`
 * when the result is empty so we can omit the field instead of sending `{}`.
 */
function headersFromSettings(
  settings: InspectorServerSettings | undefined,
): Record<string, string> | undefined {
  if (!settings || settings.headers.length === 0) return undefined;
  const out: Record<string, string> = {};
  for (const { key, value } of settings.headers) {
    if (key.trim() === "") continue;
    out[key] = value;
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

/**
 * The base fetch for a transport whose caller supplies none — the web backend.
 *
 * MCP-endpoint requests go out on the proxy-aware plain fetch. Everything else
 * on the chain is the OAuth work the SDK runs from inside the transport on a
 * 401 or a refresh, with the tokens the browser handed the backend and on URLs
 * the server under test chose, so it goes through the destination guard
 * (#2749), as the browser's own OAuth does via `/api/fetch`.
 */
export function createBackendBaseFetch(config: MCPServerConfig): typeof fetch {
  return routeOAuthRequests(
    createProxyFetch() ?? globalThis.fetch,
    createGuardedFetch(),
    exemptMcpEndpoint(
      () => ("url" in config ? config.url : undefined),
      () => getServerType(config) === "sse",
    ),
  );
}

/**
 * Creates the appropriate transport for an MCP server configuration.
 */
export function createTransportNode(
  config: MCPServerConfig,
  options: CreateTransportOptions = {},
): CreateTransportResult {
  const serverType = getServerType(config);
  const {
    fetchFn: optionsFetchFn,
    onStderr,
    pipeStderr = false,
    onFetchRequest,
    onFetchResponseBody,
    onFetchStreamUpdate,
    authProvider,
    settings,
    interceptAuthChallenges = false,
    onAuthChallengeObserved,
  } = options;
  // Any of the three tracking callbacks earns a tracker: each is optional on
  // the tracker itself, and a caller that wants only stream updates (or only
  // bodies) must not be silently handed the bare fetch (#2318).
  const wantsFetchTracking = Boolean(
    onFetchRequest || onFetchResponseBody || onFetchStreamUpdate,
  );

  // `optionsFetchFn` is the caller's whole fetch stack and already sits on top of
  // a proxy-aware base when one is needed — the Node clients install
  // `createProxyFetch()` as `environment.fetch`, and `InspectorClient` wraps
  // that. The fallback is for the one caller that supplies nothing: the web
  // backend (`core/mcp/remote/node/server.ts`), which calls this directly,
  // and it routes OAuth through the destination guard (#2749).
  const baseFetch = optionsFetchFn ?? createBackendBaseFetch(config);
  // #2983: the per-server, security-weakening opt-out of the RFC 8414 §3.3
  // issuer check, for the `auth()` the SDK transport runs itself on a 401.
  // Spread into the SSE and streamable-HTTP transports; absent unless the
  // setting is explicitly `true`, which leaves the SDK's check on.
  // An EMA expected issuer keeps the check on regardless.
  const skipIssuerMetadataValidation = skipsIssuerMetadataValidation({
    skipIssuerMetadataValidation: settings?.oauthSkipIssuerMetadataValidation,
    enterpriseManaged: settings?.enterpriseManaged,
    expectedIssuer: settings?.oauthExpectedIssuer,
  })
    ? { skipIssuerMetadataValidation: true }
    : {};
  // Purely passive, so — unlike proxying and interception — it is safe to
  // apply to any fetch, including a caller's explicit one.
  const withChallengeObserver = (inner: typeof fetch): typeof fetch =>
    onAuthChallengeObserved
      ? createAuthChallengeObserverFetch(inner, onAuthChallengeObserved)
      : inner;
  const withTracking = (inner: typeof fetch): typeof fetch =>
    wantsFetchTracking
      ? createFetchTracker(inner, {
          trackRequest: onFetchRequest,
          updateResponseBody: onFetchResponseBody,
          updateStream: onFetchStreamUpdate,
        })
      : inner;
  // The observer sits *under* the interceptor so it still reports the
  // challenge on the path where interception throws — and, more to the point,
  // on the legacy first-auth path where interception is off entirely.
  //
  // The network tracker sits under the interceptor too (#2297). Above it, the
  // tracker never saw the 401/403 at all: the interceptor cancels the body and
  // throws, so the entry was recorded from the thrown error alone — no status,
  // no `WWW-Authenticate`, and no response body, which is exactly the detail
  // someone debugging an OAuth challenge needs. Below it, the tracker records
  // the real response and reads its body (bounded) before the interceptor
  // cancels it.
  //
  // The SSE line cap sits innermost, directly on the base fetch, so every
  // stream any layer above sees is already bounded: the tracker's watcher
  // reads a clone of the capped body (a tee, so the cap's error ends both
  // branches and releases the connection), and the SDK's parser can never be
  // handed an unterminated line longer than the cap. It wraps a caller's own
  // fetch too — the Node clients pass theirs as `fetchFn` — because the
  // parser it protects is the SDK's, whichever fetch fed it.
  const trackedBase = withTracking(
    withChallengeObserver(createSseLineCapFetch(baseFetch)),
  );

  // Opt-in cookie jar (#2936): one per transport, shared by every fetch the
  // transport makes, so an affinity cookie learned on any response pins the
  // whole session. It sits above the tracker, so the Network log records the
  // `Cookie` header actually sent (#2385) and the `Set-Cookie` the jar read —
  // both redacted there — and below the auth-challenge interceptor, so a
  // 401/403 that the interceptor turns into a throw still updates the jar
  // before the OAuth retry. Off, the chains below are exactly what they were.
  const withCookieJar =
    settings?.cookieJar === true && "url" in config
      ? createCookieJarWrapper(new URL(config.url))
      : (inner: typeof fetch): typeof fetch => inner;
  const jarredBase = withCookieJar(trackedBase);
  const fetchWithOptionalAuthIntercept = interceptAuthChallenges
    ? createAuthChallengeInterceptFetch(jarredBase)
    : jarredBase;

  if (serverType === "stdio") {
    const stdioConfig = config as StdioServerConfig;
    assertStdioCommand(stdioConfig);
    const transport = new StdioClientTransport({
      command: stdioConfig.command,
      args: stdioConfig.args || [],
      env: stdioConfig.env,
      cwd: stdioConfig.cwd,
      stderr: pipeStderr ? "pipe" : undefined,
    });

    // Set up stderr listener if requested
    if (pipeStderr && transport.stderr && onStderr) {
      transport.stderr.on("data", (data: Buffer) => {
        const logEntry = data.toString().trim();
        if (logEntry) {
          onStderr({
            timestamp: new Date(),
            message: logEntry,
          });
        }
      });
    }

    return { transport: transport };
  } else if (serverType === "sse") {
    const sseConfig = config as SseServerConfig;
    // A catalog or config entry never passes the ad-hoc check (#3070).
    assertServerUrlScheme(sseConfig.url);
    const url = new URL(sseConfig.url);

    // A caller-supplied eventSourceInit.fetch wins as-is (explicit fetch is not
    // re-wrapped for proxying, though it is still line-capped — the cap guards
    // the SDK's parser, not the network path); the default path uses fetchWithOptionalAuthIntercept
    // (the proxy-aware baseFetch plus the optional auth-challenge intercept).
    // The challenge observer is applied either way: it is passive, and without
    // it a first-time legacy SSE authorization through an explicit fetch would
    // lose the challenge's `resource_metadata` the same way (Copilot).
    const configuredSseFetch = sseConfig.eventSourceInit?.fetch as
      | typeof fetch
      | undefined;
    const trackedFetch = configuredSseFetch
      ? withCookieJar(
          withTracking(
            withChallengeObserver(createSseLineCapFetch(configuredSseFetch)),
          ),
        )
      : fetchWithOptionalAuthIntercept;

    const headers = headersFromSettings(settings);

    const eventSourceInit = {
      ...sseConfig.eventSourceInit,
      ...(headers && { headers }),
      fetch: trackedFetch,
    };

    const requestInit: RequestInit = {
      ...sseConfig.requestInit,
      ...(headers && { headers }),
    };

    // Rejects a refused connect with the challenge itself (#3292) — see
    // challengeAwareSseTransport.ts.
    const transport = new ChallengeAwareSSEClientTransport(url, {
      authProvider,
      ...skipIssuerMetadataValidation,
      eventSourceInit,
      requestInit,
      // #3018: the SDK merges `requestInit` into the OAuth requests it makes
      // itself; this takes the configured headers back off any that leave the
      // server's origin — see originScopedHeadersFetch.ts.
      fetch: createOriginScopedHeadersFetch(
        fetchWithOptionalAuthIntercept,
        url.origin,
        requestInit.headers,
      ),
    });

    return { transport };
  } else {
    // streamable-http
    const httpConfig = config as StreamableHttpServerConfig;
    assertServerUrlScheme(httpConfig.url);
    const url = new URL(httpConfig.url);

    const headers = headersFromSettings(settings);

    const requestInit: RequestInit = {
      ...httpConfig.requestInit,
      ...(headers && { headers }),
    };

    // Both wrappers sit above the tracker and the cookie jar. Header
    // stamping, so the tracker records the headers actually sent (#2385);
    // stream suppression outermost of all, so a suppressed GET is answered
    // before it reaches the tracker — it is never sent, and the Network log
    // should not show a request the server never saw (#2317). They touch
    // disjoint requests (notification POSTs vs. the endpoint's SSE GET), so
    // their relative order is free.
    // `Mcp-Name` on `events/*` requests (SEP-3415, #3028): the SDK derives
    // it only for the core methods it knows, and refuses it on the
    // per-request `headers` option — see core/extension/events/headers.ts.
    // Stamped next to the notification headers so the tracker records it.
    const stampedFetch = createEventsMcpNameFetch(
      createNotificationHeadersFetch(fetchWithOptionalAuthIntercept),
    );
    const httpFetch =
      settings?.suppressNotificationStream === true
        ? createSuppressNotificationStreamFetch(stampedFetch, url)
        : stampedFetch;

    // SEP-2792: mirror each message's `_meta` language preference to
    // `Accept-Language` (#2987) — see languageMirroringTransport.ts.
    const transport = new LanguageMirroringStreamableHTTPClientTransport(url, {
      authProvider,
      ...skipIssuerMetadataValidation,
      requestInit,
      // #3018: the SDK merges `requestInit` into the OAuth requests it makes
      // itself; this takes the configured headers back off any that leave the
      // server's origin — see originScopedHeadersFetch.ts.
      fetch: createOriginScopedHeadersFetch(
        httpFetch,
        url.origin,
        requestInit.headers,
      ),
      // SEP-2350: how the transport reacts to a `403 insufficient_scope`
      // challenge. Defaults to the SDK's `reauthorize` when unset.
      ...(settings?.oauthOnInsufficientScope && {
        onInsufficientScope: settings.oauthOnInsufficientScope,
      }),
    });

    return { transport };
  }
}
