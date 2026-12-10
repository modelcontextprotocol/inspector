/**
 * The one-shot CLI's command surface: `runCli` builds the commander program,
 * resolves the target server and its settings, reuses or refreshes stored
 * OAuth credentials, connects an InspectorClient, runs the requested method
 * and writes the outcome. The method handlers themselves live in `core/cli/`,
 * shared with mcpdo; this file owns argv parsing and the per-run wiring
 * around them. `runCli` is imported in-process by the launcher and the test
 * runner, so it must not leave process-wide state (e.g. `--quiet`'s muted
 * `console.warn`) behind when it returns.
 */

import { Command, Option } from "commander";
import {
  CATALOG_METHODS,
  collectCompletionFlags,
  emitCompletionIfRequested,
  isCatalogMethod,
  registerCompletionOption,
} from "./completion.js";
type McpResponse = Record<string, unknown>;
import {
  awaitableError,
  awaitableLog,
} from "@inspector/core/cli/utils/awaitable-log.js";
import { parsePromptArgPair } from "@inspector/core/cli/utils/prompt-args.js";
import {
  collectToolArgText,
  type ToolArgValueParser,
} from "@inspector/core/cli/utils/tool-arg-types.js";
import {
  ImpreciseJsonIntegerError,
  parseJsonExact,
  parseJsonOrString,
} from "@inspector/core/cli/utils/exact-json.js";
import { misspelledFlagWarnings } from "@inspector/core/cli/suggest-flag.js";
import type {
  InspectorServerSettings,
  MCPServerConfig,
  InspectorClientEnvironment,
  ServerProtocolEra,
} from "@inspector/core/mcp/types.js";
import { eraToVersionNegotiation } from "@inspector/core/mcp/types.js";
import {
  CLI_CONNECTION_TIMEOUT_REMEDY,
  CONNECT_TIMEOUT_TOO_LARGE_MESSAGE,
  DEFAULT_CONNECT_TIMEOUT_MS,
  MAX_CONNECTION_TIMEOUT_MS,
  withConnectTimeout,
} from "@inspector/core/cli/handlers/connect-timeout.js";
import {
  listServerEntries,
  showServerEntry,
} from "@inspector/core/cli/handlers/servers-list.js";
import {
  isCatalogWriteMethod,
  runCatalogWrite,
} from "./handlers/servers-write.js";
import { writeFormattedResult } from "@inspector/core/cli/handlers/format-output.js";
import {
  parseOutputFileFormat,
  validateOutputOptions,
  type OutputFileFormat,
} from "@inspector/core/cli/handlers/output-file.js";
import { clearStoredAuthForRelogin } from "./clear-stored-auth-for-relogin.js";
import { withServerOriginHeaders } from "@inspector/core/auth/serverOriginHeaders.js";
import {
  createCliOAuthFetch,
  oauthDebugNavigationHook,
  traceCliOAuthFetch,
} from "@inspector/core/cli/oauth-debug.js";
import { InspectorClient } from "@inspector/core/mcp/index.js";
import { cleanRoots } from "@inspector/core/mcp/serverList.js";
import { UI_EXTENSION_KEY } from "@inspector/core/mcp/extensions.js";
import {
  createGuardedFetch,
  createProxyFetch,
  createTransportNode,
  loadServerEntries,
  selectServerEntry,
  parseKeyValuePair as parseEnvPair,
  parseHeaderPair,
  parseProtocolEra,
  resolveCatalogPath,
  skillCatalogLimitParser,
} from "@inspector/core/mcp/node/index.js";
import type { JsonValue } from "@inspector/core/mcp/index.js";
import type { StrictJsonValue } from "@inspector/core/json/jsonUtils.js";
import { isSerializableJson } from "@inspector/core/json/jsonUtils.js";
import {
  canonicalUrlHost,
  isAllInterfacesHost,
} from "@inspector/core/node/hostUrl.js";
import { getStateFilePath } from "@inspector/core/auth/node/storage-node.js";
import { SecretFileLockHeldError } from "@inspector/core/auth/node/secret-store.js";
import { consumeMethodOutcome } from "./handlers/consume-outcome.js";
import { assertMethodFlagsApply } from "./method-flags.js";
import {
  positiveIntegerParser,
  positiveNumberParser,
  LOAD_FLAG_CONFLICT,
  loadSummaryWarnings,
  resolveLoadOptions,
  DEFAULT_LOAD_PROGRESS_SEC,
  formatLoadProgress,
  type LoadOptions,
  type LoadProgress,
  type LoadSummary,
} from "@inspector/core/cli/handlers/load-test.js";
import { formatLoadSummaryHuman } from "@inspector/core/cli/handlers/load-format.js";
import { runLoadOrFanout } from "@inspector/core/cli/handlers/load-fanout.js";
import { preflightLoadTools } from "@inspector/core/cli/handlers/load-test.js";
import {
  LOAD_WORKER_ENTRY_ENV,
  forkLoadWorker,
  processWorkerPort,
  readLoadShard,
  runAsLoadWorker,
  runLoadWorkers,
  shardLoadOptions,
  workerArgv,
  type LoadWorkerHandle,
} from "@inspector/core/cli/handlers/load-workers.js";
import {
  checkLoadRegression,
  compareLoadToBaseline,
  formatLoadBaselineComparison,
  maxRegressionParser,
  resolveLoadBaseline,
  type LoadBaselineGate,
} from "@inspector/core/cli/handlers/load-baseline.js";
import { openLoadSampleFile } from "@inspector/core/cli/handlers/load-samples.js";
import { styleFromOpts } from "@inspector/core/cli/style.js";
import {
  sanitizeDeep,
  sanitizeText,
  stringifySafe,
} from "@inspector/core/cli/sanitize.js";
import {
  readLoadArgsFile,
  readLoadScenarioFile,
} from "@inspector/core/cli/handlers/load-files.js";
import {
  loadRampParser,
  loadStepByParser,
  loadStepsParser,
  resolveLoadStages,
  type LoadRamp,
  type LoadStepBy,
} from "@inspector/core/cli/handlers/load-stages.js";
import { assertLoadArgsTemplate } from "@inspector/core/cli/handlers/load-template.js";
import {
  assertNotInterrupted,
  withLoadInterrupt,
} from "./handlers/load-interrupt.js";
import {
  checkLoadThresholds,
  fractionParser,
  maxP50Parser,
  maxP95Parser,
  maxP99Parser,
  minThroughputParser,
  resolveLoadThresholds,
  type LoadThresholds,
} from "@inspector/core/cli/handlers/load-thresholds.js";
import { runMethod } from "@inspector/core/cli/handlers/run-method.js";
import {
  isOneShotMethod,
  ONE_SHOT_METHODS,
  type MethodArgs,
} from "@inspector/core/cli/handlers/method-types.js";
export type { CliAppInfo } from "@inspector/core/cli/handlers/method-types.js";
export { emitResult } from "./handlers/emit-result.js";
export { collectAppInfo } from "@inspector/core/cli/handlers/collect-app-info.js";
import { type OAuthPersistSnapshot } from "@inspector/core/auth/oauth-persist.js";
import type { ServerOAuthState } from "@inspector/core/auth/store.js";
import { getOwnEntry } from "@inspector/core/storage/own-entry.js";
import {
  readOAuthStore,
  updateOAuthServerEntry,
} from "@inspector/core/auth/node/oauth-persist-file.js";
import {
  discoverAuthorizationServerMetadataFromCandidates,
  getAuthorizationServerUrl,
  getAuthorizationServerUrlCandidates,
} from "@inspector/core/auth/discovery.js";
import { withRfc8414OidcCompat } from "@inspector/core/auth/oidcDiscoveryCompat.js";
import { withOAuthRequestTimeout } from "@inspector/core/auth/requestTimeout.js";
import { withFetchRefusalReporting } from "@inspector/core/auth/fetchRefusal.js";
import {
  warnOnFetchRefusals,
  writeFetchRefusalWarning,
  type WarningSink,
} from "@inspector/core/cli/fetchRefusalWarning.js";
import {
  refreshAuthorization,
  discoverAuthorizationServerMetadata,
} from "@modelcontextprotocol/client";
import type {
  OAuthClientInformation,
  OAuthTokens,
} from "@modelcontextprotocol/client";
import {
  CliExitCodeError,
  EXIT_CODES,
  UsageError,
} from "@inspector/core/cli/error-handler.js";
import { MutableRedirectUrlProvider } from "@inspector/core/auth/index.js";
import { NodeOAuthStorage } from "@inspector/core/auth/node/index.js";
import { createCliOAuthNavigation } from "@inspector/core/cli/cli-oauth-navigation.js";
import {
  connectInspectorWithOAuth,
  withCliAuthRecoveryRetry,
} from "@inspector/core/cli/cliOAuth.js";
import {
  DEFAULT_RUNNER_OAUTH_CALLBACK_URL,
  formatRunnerOAuthRedirectUrl,
  parseRunnerOAuthCallbackUrl,
  type RunnerOAuthCallbackConfig,
} from "@inspector/core/auth/node/runner-oauth-callback.js";
import type { ClientConfig } from "@inspector/core/client/types.js";
import {
  buildRunnerClientAuthOptions,
  isOAuthCapableServerConfig,
  loadRunnerClientConfig,
  type RunnerClientConfigOverrides,
} from "@inspector/core/client/runner.js";
import { type LoggingLevel } from "@modelcontextprotocol/client";
import { LoggingLevelSchema } from "@modelcontextprotocol/core";
import { readInspectorVersion } from "@inspector/core/node/version.js";

export const validLogLevels: LoggingLevel[] = Object.values(
  LoggingLevelSchema.enum,
);

/** Client identity name the CLI reports to servers. */
const CLI_CLIENT_NAME = "inspector-cli";

export { DEFAULT_CONNECT_TIMEOUT_MS, withConnectTimeout };

type OutputFormat = "text" | "json";

async function callMethod(
  serverConfig: MCPServerConfig,
  serverSettings: InspectorServerSettings | undefined,
  args: MethodArgs & { method: string },
  clientConfig: ClientConfig,
  cliAuthOverrides: RunnerClientConfigOverrides,
  callbackUrlConfig: RunnerOAuthCallbackConfig,
  storedAuthOnly: boolean,
  relogin: boolean,
  revoke: boolean,
  oauthDebug: boolean,
  load?: LoadOptions,
  loadThresholds?: LoadThresholds,
  loadBaseline?: LoadBaselineGate,
  /** The CLI's own arguments, for `--load-workers` to re-run (#2914). */
  invocationArgs: string[] = [],
): Promise<void> {
  // `--load-workers` (#2914) is HTTP/SSE only, like `--load-connections`:
  // each worker process opens its own session, and over stdio that is its
  // own server process.
  if (
    load?.workers !== undefined &&
    !isOAuthCapableServerConfig(serverConfig)
  ) {
    throw new CliExitCodeError(
      EXIT_CODES.USAGE,
      "--load-workers above 1 requires an HTTP or SSE server; over stdio each worker process would spawn its own server process.",
      { code: LOAD_FLAG_CONFLICT },
    );
  }
  // `--load-connections` (#2746) is HTTP/SSE only. Over stdio every connection
  // spawns its own server process, so N of them test N isolated servers rather
  // than one server under N sessions. Checked before anything connects.
  if (
    load?.fanout !== undefined &&
    load.fanout.subscribers > 1 &&
    !isOAuthCapableServerConfig(serverConfig)
  ) {
    throw new CliExitCodeError(
      EXIT_CODES.USAGE,
      "--load-subscribers above 1 requires an HTTP or SSE server; over stdio each session would spawn its own server process.",
      { code: LOAD_FLAG_CONFLICT },
    );
  }
  if (load?.churn !== undefined && !isOAuthCapableServerConfig(serverConfig)) {
    throw new CliExitCodeError(
      EXIT_CODES.USAGE,
      "--load-churn requires an HTTP or SSE server; over stdio each session would spawn its own server process.",
      { code: LOAD_FLAG_CONFLICT },
    );
  }
  if (
    load?.connections !== undefined &&
    load.connections > 1 &&
    !isOAuthCapableServerConfig(serverConfig)
  ) {
    throw new CliExitCodeError(
      EXIT_CODES.USAGE,
      "--load-connections above 1 requires an HTTP or SSE server; over stdio each connection would spawn its own server process.",
      { code: LOAD_FLAG_CONFLICT },
    );
  }

  // Clear after parse-time validation so a bad flag combo never deletes store
  // entries. Deletes the shared URL-keyed OAuth entry (not "ignore for this run").
  if (relogin) {
    if (!("url" in serverConfig && serverConfig.url)) {
      throw new UsageError(
        "--relogin requires an HTTP/SSE server URL (no OAuth store entry for stdio)",
      );
    }
    // RFC 7009 (#2144). The flag and the per-server setting are both opt-outs,
    // so either one turns the revocation off; neither can turn it on for the
    // other. Reported rather than thrown — `--relogin` is a local delete and
    // must not start failing because an authorization server is unreachable.
    const revocation = await clearStoredAuthForRelogin(serverConfig.url, {
      revoke: revoke && serverSettings?.oauthRevokeOnClear !== false,
      ...(serverSettings && { headers: serverSettings.headers }),
    });
    // A warning, not the result — `--quiet` drops it (#2435). The relogin
    // itself still happened; only the advisory line is suppressed.
    if (revocation?.status === "failed" && !args.quiet) {
      process.stderr.write(
        `Warning: could not revoke the OAuth grant at the authorization server (${revocation.detail}); it may still be valid there.\n`,
      );
    }
  }

  // Version comes from the single source of truth — the root package.json —
  // via the shared core reader, not the CLI's own manifest.
  const clientIdentity = {
    name: CLI_CLIENT_NAME,
    version: readInspectorVersion(import.meta.url),
  };

  const environment: InspectorClientEnvironment = {
    transport: createTransportNode,
    // Proxy support sits at the bottom of the fetch stack so InspectorClient's
    // wrappers compose over it — and so OAuth discovery/token requests, which
    // also run through `environment.fetch`, are proxied too (#2067). Undefined
    // when no proxy env var is set, which leaves the built-in fetch in place.
    fetch: createProxyFetch(),
    // OAuth on its own base, which refuses link-local and cloud-metadata
    // destinations a hostile server could steer discovery at (#2749). It is
    // proxy-aware itself, so the proxy still covers OAuth. `--oauth-debug`
    // (#2844) traces every request on it to stderr — discovery, registration
    // and the token exchange all run here.
    oauthFetch: createCliOAuthFetch(oauthDebug),
  };
  const redirectUrlProvider = new MutableRedirectUrlProvider();
  // Disarmed until the CLI-owned interactive OAuth flow runs — SDK `auth()`
  // during connect must not open a browser before `--stored-auth-only` / gates.
  const autoOpenControl = { armed: false };
  if (isOAuthCapableServerConfig(serverConfig)) {
    redirectUrlProvider.redirectUrl =
      formatRunnerOAuthRedirectUrl(callbackUrlConfig);
    environment.oauth = {
      storage: new NodeOAuthStorage(),
      navigation: createCliOAuthNavigation({
        autoOpenControl,
        disableAutoOpen: storedAuthOnly,
        onAuthorizationUrl: oauthDebugNavigationHook(oauthDebug),
      }),
      redirectUrlProvider,
    };
  }

  const clientAuthOptions = buildRunnerClientAuthOptions(
    clientConfig,
    serverSettings,
    cliAuthOverrides,
  );

  // Named so `--load-connections` (#2746) can open more clients exactly like
  // this one: same transport, headers, identity and OAuth store.
  const inspectorClientOptions: ConstructorParameters<
    typeof InspectorClient
  >[1] = {
    environment,
    clientIdentity,
    initialLoggingLevel: "debug",
    // A stdio server's stderr is inherited by default, so its startup banners
    // and logs interleave with the CLI's own output. `--quiet` pipes it
    // instead; InspectorClient drains the pipe into its `stderrLog` event,
    // which nothing here subscribes to, so the lines are discarded without the
    // child ever blocking on a full pipe (#2435).
    pipeStderr: args.quiet === true,
    // Name the CLI's own knobs on a connect timeout, not the web's Server
    // Settings (#2615).
    connectionTimeoutRemedy: CLI_CONNECTION_TIMEOUT_REMEDY,
    progress: false,
    sample: false,
    elicit: false,
    // Advertise the roots configured for this server in mcp.json, exactly as
    // web does (`App.tsx`) so both answer `roots/list` with the same content.
    // Passing the option (even empty) is what negotiates `capabilities.roots`
    // at `initialize` and registers the `roots/list` handler. Omitting it meant
    // a server that asks for roots on its own — `server-filesystem` does, at
    // `initialize` — got -32601, and `--method roots/set` could not announce
    // the change at all: the SDK refuses `roots/list_changed` from a client
    // that never declared it, which `setRoots` logged as a send failure (#1797).
    roots: cleanRoots(serverSettings?.roots ?? []),
    // Per-server default `_meta` from mcp.json, exactly as web (`App.tsx`) and
    // the TUI pass it — the setting belongs to the server, not to the client
    // that happens to read it, and `InspectorClient` only reads the option
    // rather than falling back to `serverSettings.metadata` (#2093). Already a
    // JSON object (#1910), so there is no pair-array flattening left to do;
    // `{}` means "no defaults". `--metadata` stays per-invocation and wins on a
    // key collision, since call-time keys override defaults in `mergeMeta`.
    ...(serverSettings?.metadata &&
      Object.keys(serverSettings.metadata).length > 0 && {
        defaultMetadata: serverSettings.metadata,
      }),
    serverSettings,
    // Per-server protocol era (SEP §7.8) from mcp.json → SDK versionNegotiation.
    // Absent era defaults to legacy in the InspectorClient constructor (#1626).
    ...(serverSettings?.protocolEra && {
      versionNegotiation: eraToVersionNegotiation(serverSettings.protocolEra),
    }),
    // The CLI cannot render an MCP App, so it does not advertise the UI
    // extension by default (#2403). `--advertise-apps` claims it explicitly,
    // for a server that only exposes its App tools to a client that does —
    // which is what an `--app-info` probe against such a server needs.
    ...(args.advertiseApps && {
      advertisedExtensions: { [UI_EXTENSION_KEY]: true },
    }),
    ...clientAuthOptions,
  };
  const inspectorClient = new InspectorClient(
    serverConfig,
    inspectorClientOptions,
  );
  // A destination-guard refusal OAuth discovery recovered from is otherwise
  // invisible: the later failure names a different URL (#2846). The main
  // client only — `--load-connections` clients share its config, and would
  // print the same warning N more times. Advisory, so `--quiet` drops it
  // (#2435).
  if (!args.quiet) warnOnFetchRefusals(inspectorClient);

  // Opens one extra `--load-connections` client (#2746), connected. Stored
  // auth only: the connection above already completed any login the run
  // needed, and N connections must never start N interactive OAuth flows. The
  // shared in-process OAuth store is what hands every connection the same
  // token. Quiet, so N connects print no N status lines. On a failed connect
  // it disconnects what it made; a connected client is the caller's to close.
  const openLoadConnection = async (): Promise<InspectorClient> => {
    const client = new InspectorClient(serverConfig, inspectorClientOptions);
    try {
      await connectInspectorWithOAuth(
        client,
        serverConfig,
        redirectUrlProvider,
        callbackUrlConfig,
        serverSettings,
        { storedAuthOnly: true, autoOpenControl, quiet: true },
      );
      return client;
    } catch (err) {
      await client.disconnect().catch(() => {});
      throw err;
    }
  };

  try {
    await connectInspectorWithOAuth(
      inspectorClient,
      serverConfig,
      redirectUrlProvider,
      callbackUrlConfig,
      serverSettings,
      { storedAuthOnly, autoOpenControl, quiet: args.quiet },
    );

    // `--load` (#2439): many calls of one tool — or of a `--load-scenario`
    // mix (#2839) — then a single summary, in place of the one result a
    // plain `tools/call` prints.
    if (load) {
      // A `--load-workers` worker process (#2914): run its share, send the
      // results to the parent, print nothing.
      const shard = readLoadShard();
      if (shard !== undefined) {
        await runLoadShard(inspectorClient, args, load, shard);
        return;
      }
      // A `--load-workers` parent (#2914) looks the tools up itself, under
      // its auth recovery, before any worker starts: the workers are
      // stored-auth-only, so a login that listing needs must happen here.
      if (load.workers !== undefined) {
        await withCliAuthRecoveryRetry(
          inspectorClient,
          serverConfig,
          redirectUrlProvider,
          callbackUrlConfig,
          serverSettings,
          () => preflightLoadTools(inspectorClient, args, load),
          { storedAuthOnly, autoOpenControl, quiet: args.quiet },
        );
      }
      // `--output` (#2838): every measured call as NDJSON. Opened here, after
      // the connect succeeded, and closed whatever the run's outcome.
      const samples =
        args.output !== undefined ? openLoadSampleFile(args.output) : undefined;
      // Ctrl+C / SIGTERM end the run early rather than the process (#2834),
      // so the partial summary below still gets out.
      let summary: LoadSummary;
      try {
        const workers = load.workers;
        summary = await withLoadInterrupt(
          (signal) =>
            workers !== undefined
              ? runLoadWorkers(
                  workers,
                  forkSelfAsLoadWorker(invocationArgs, workers),
                  load,
                  {
                    signal,
                    ...(load.progressMs !== undefined && {
                      progress: {
                        everyMs: load.progressMs,
                        emit: writeLoadProgress,
                      },
                    }),
                  },
                )
              : withCliAuthRecoveryRetry(
                  inspectorClient,
                  serverConfig,
                  redirectUrlProvider,
                  callbackUrlConfig,
                  serverSettings,
                  () =>
                    runLoadOrFanout(inspectorClient, args, load, {
                      openConnection: openLoadConnection,
                      signal,
                      parseToolArgValue,
                      ...(load.progressMs !== undefined && {
                        progress: {
                          everyMs: load.progressMs,
                          emit: writeLoadProgress,
                        },
                      }),
                      ...(samples && { onSample: samples.write }),
                    }),
                  { storedAuthOnly, autoOpenControl, quiet: args.quiet },
                ),
          { quiet: args.quiet },
        );
      } catch (err) {
        // The run's own error wins; the file is closed as best it can be.
        await samples?.close().catch(() => {});
        throw err;
      }
      // Flushed before the summary goes out, so a script that waits for the
      // summary can read a complete file; a write failure is raised after
      // the summary, which is still worth printing.
      const written = samples?.close().then(
        () => undefined,
        (err: unknown) => err,
      );
      const writeFailure = await written;
      await writeLoadSummary(summary, args.format);
      // Advisory, so `--quiet` drops them (#2435): a missed `--load-rate`
      // (#2837) and an early stop the summary also records (#2835).
      if (!args.quiet) {
        for (const warning of loadSummaryWarnings(summary)) {
          // Built locally today (see `loadSummaryWarnings`); sanitized anyway,
          // like every other stderr line, so a detail that one day quotes a
          // server stays inert.
          await awaitableError(`${sanitizeText(warning)}\n`);
        }
      }
      if (writeFailure !== undefined) throw writeFailure;
      // After the summary is out, so a cut-short or breached run still shows
      // its numbers. An interrupted run exits 130 and is not graded.
      assertNotInterrupted(summary);
      // `--load-baseline` (#2910): a run shaped unlike its baseline is a
      // usage error, raised before any grading; otherwise the comparison is
      // printed — advisory, so `--quiet` drops it — and graded after the
      // absolute thresholds.
      const comparison =
        loadBaseline !== undefined
          ? compareLoadToBaseline(summary, loadBaseline.baseline)
          : undefined;
      if (comparison !== undefined && !args.quiet) {
        for (const line of formatLoadBaselineComparison(comparison)) {
          await awaitableError(`${sanitizeText(line)}\n`);
        }
      }
      checkLoadThresholds(summary, loadThresholds);
      if (comparison !== undefined) {
        checkLoadRegression(comparison, loadBaseline!.maxRegressionPct);
      }
      return;
    }

    const outcome = await withCliAuthRecoveryRetry(
      inspectorClient,
      serverConfig,
      redirectUrlProvider,
      callbackUrlConfig,
      serverSettings,
      () => runMethod(inspectorClient, args, { parseToolArgValue }),
      { storedAuthOnly, autoOpenControl, quiet: args.quiet },
    );

    await consumeMethodOutcome(outcome, args);
  } finally {
    await inspectorClient.disconnect();
  }
}

/**
 * Canonicalise a server URL the same way the web inspector does before storing
 * OAuth state (`new URL().href` lowercases the host, normalises the scheme, and
 * adds a trailing `/` for bare-origin URLs). The CLI must look up by the same
 * key the web side wrote, so a trailing-slash or case mismatch doesn't miss a
 * token that's sitting one key over. Falls back to the raw string when the URL
 * can't be parsed (e.g. an ad-hoc non-URL target).
 */
export function normalizeServerUrl(serverUrl: string): string {
  try {
    return new URL(serverUrl).href;
  } catch {
    return serverUrl;
  }
}

/**
 * A stored server's OAuth state, in the shared store's own shape: credentials
 * live under `byIssuer[issuer]` (SEP-2352, #1625), with the bare top-level
 * `tokens` / `clientInformation` kept only as the legacy pre-issuer fallback.
 */
type StoredServerState = ServerOAuthState;
/** The stored-server map shape the CLI reads out of the OAuth state file. */
export type StoredServers = Record<string, StoredServerState>;

/**
 * The credentials that answer a stored server's ctx-less read, plus the issuer
 * slot they came from (`undefined` for the legacy unkeyed fallback).
 */
export interface StoredCredentials {
  issuer?: string;
  tokens?: OAuthTokens;
  clientInformation?: OAuthClientInformation;
}

/**
 * Resolve the credentials a stored server's state answers with, the same way
 * the shared store does for a read with no `issuer` (`OAuthStorageBase`): the
 * `activeIssuer` slot of `byIssuer` first, then the legacy top-level fields. It
 * never picks an arbitrary issuer — with no `activeIssuer` only the legacy
 * fields can answer (#2517).
 *
 * Tokens and client information are taken from the **same** source, so a
 * refresh never pairs one AS's refresh token with another AS's client: an
 * issuer slot's tokens never borrow the legacy unkeyed client, which may have
 * been registered with a different AS. A preregistered (static) client is
 * issuer-independent and wins over either, as it does in the auth provider.
 */
export function resolveStoredCredentials(
  state: StoredServerState,
): StoredCredentials {
  const issuer = state.activeIssuer;
  // Own-property read: a persisted `__proto__` issuer must not resolve to
  // the inherited `Object.prototype`.
  const slot =
    issuer !== undefined ? getOwnEntry(state.byIssuer, issuer) : undefined;
  if (slot?.tokens) {
    return {
      issuer,
      tokens: slot.tokens,
      clientInformation:
        state.preregisteredClientInformation ?? slot.clientInformation,
    };
  }
  return {
    tokens: state.tokens,
    clientInformation:
      state.preregisteredClientInformation ?? state.clientInformation,
  };
}

/**
 * Read the shared OAuth state ({@link OAuthPersistSnapshot}) fresh on every
 * call — required for `--wait-for-auth` polling. Returns the full snapshot,
 * with tokens and client secrets rejoined from the secret store (where the
 * backend now keeps them), or an empty one when the file is absent or not a
 * recognized OAuth state shape (both read as `null`). Operational failures
 * — the state file locked by another Inspector process, an unreachable or
 * unreadable secret store — propagate instead of masquerading as "no stored
 * token": the credentials may exist, and `classifyError` maps these to a
 * `store_unavailable` envelope rather than `auth_required`. Only the
 * `--wait-for-auth` polling loop tolerates them (see
 * {@link waitForStoredToken}).
 */
async function readOAuthSnapshot(
  statePath: string,
): Promise<OAuthPersistSnapshot> {
  const snapshot = await readOAuthStore(statePath);
  return snapshot ?? { servers: {}, idpSessions: {} };
}

/**
 * Read just the `servers` map. Thin wrapper over {@link readOAuthSnapshot} for
 * the read-only lookups (`findStoredToken`, `--wait-for-auth`, key listing).
 */
async function readOAuthServers(statePath: string): Promise<StoredServers> {
  return (await readOAuthSnapshot(statePath)).servers as StoredServers;
}

/**
 * Look up a stored server's OAuth state, trying the URL-normalised key first
 * (how the web store writes it) and the raw string second. Returns the matched
 * key so a write-back updates the same entry.
 */
function findStoredServerState(
  servers: StoredServers,
  serverUrl: string,
): { key: string; state: StoredServerState } | undefined {
  const normalized = normalizeServerUrl(serverUrl);
  if (servers[normalized])
    return { key: normalized, state: servers[normalized] };
  if (servers[serverUrl]) return { key: serverUrl, state: servers[serverUrl] };
  return undefined;
}

/**
 * Look up a stored access token for `serverUrl`, trying the URL-normalised key
 * first (how the web store writes it) and the raw string second.
 */
function findStoredToken(
  servers: StoredServers,
  serverUrl: string,
): string | undefined {
  const found = findStoredServerState(servers, serverUrl);
  return found
    ? resolveStoredCredentials(found.state).tokens?.access_token
    : undefined;
}

/**
 * Injectable dependencies for {@link refreshStoredAuthToken}, so the refresh
 * grant + auth-server discovery can be faked in unit tests without standing up
 * a real OAuth token endpoint. Both default to the SDK implementations.
 */
export interface RefreshStoredAuthDeps {
  refresh?: typeof refreshAuthorization;
  discover?: typeof discoverAuthorizationServerMetadata;
  /** Where a destination-guard refusal warning goes (#2846). stderr by default. */
  warn?: WarningSink;
  /** `--oauth-debug` (#2844): trace the discovery and refresh grant. */
  oauthDebug?: boolean;
  /**
   * The run's `--header` values (#2985), sent with the discovery and refresh
   * requests that go to the server's own origin.
   */
  headers?: Record<string, string>;
}

/**
 * Run the OAuth `refresh_token` grant for a stored server and persist the
 * rotated tokens back to `statePath` (same `{servers,idpSessions}` shape the
 * web backend writes), returning the fresh access token.
 *
 * Reuses the SDK's {@link refreshAuthorization} (not a hand-rolled token
 * request) with the stored `clientInformation` + `serverMetadata`; when the
 * metadata wasn't persisted it is discovered from the resolved authorization
 * server. A missing refresh token or client information, or a failed grant,
 * throws {@link CliExitCodeError} with {@link EXIT_CODES.AUTH_REQUIRED} so the
 * caller exits with the documented code and a clear message.
 */
export async function refreshStoredAuthToken(
  serverUrl: string,
  statePath: string,
  deps: RefreshStoredAuthDeps = {},
): Promise<string> {
  const refresh = deps.refresh ?? refreshAuthorization;
  // #2172: this path calls SDK discovery directly rather than through
  // `InspectorClient.effectiveAuthFetch`, so it needs the same compatibility
  // wrapper — otherwise a stored refresh token with no persisted
  // `serverMetadata` still cannot refresh against an authorization server that
  // publishes RFC 8414 metadata at the OIDC well-known path (Copilot).
  //
  // Built over `createGuardedFetch()` for the same reason `environment.oauthFetch`
  // is: this whole function runs outside `InspectorClient`, so nothing else
  // puts the destination guard (#2749) or a proxy (#2067) under it — the guard
  // is proxy-aware, so a server reachable only through `HTTPS_PROXY` is still
  // reached through it. The same fetch is handed to the token request below,
  // so neither leg bypasses either (Copilot).
  // #2319: this path runs outside `InspectorClient`, so nothing else bounds it
  // — the discovery and the token request below would otherwise hang forever
  // against an authorization server that accepts the connection and never
  // answers. Innermost, so the compat wrapper's own probe requests inherit the
  // deadline too.
  //
  // #2846: refusals are reported innermost, before discovery's candidate walk
  // can swallow one and fall back to the next URL. `--oauth-debug` (#2844)
  // traces just above that, as on the connect path, so each request is shown
  // as it goes on the wire.
  //
  // #2985: this path runs outside `InspectorClient` too, so the custom headers
  // are added here — above the trace, so `--oauth-debug` shows them.
  const storedAuthFetch = withRfc8414OidcCompat(
    withOAuthRequestTimeout(
      withServerOriginHeaders(
        traceCliOAuthFetch(
          withFetchRefusalReporting(createGuardedFetch(), (refusal) =>
            writeFetchRefusalWarning(refusal, deps.warn),
          ),
          deps.oauthDebug === true,
        ),
        () => serverUrl,
        () =>
          Object.entries(deps.headers ?? {}).map(([key, value]) => ({
            key,
            value,
          })),
      ),
    ),
  );
  const discover: typeof discoverAuthorizationServerMetadata =
    deps.discover ??
    ((authorizationServerUrl, options) =>
      discoverAuthorizationServerMetadata(authorizationServerUrl, {
        ...options,
        // A caller-supplied fetch is left alone — it is theirs to compose. The
        // walker below passes no options, so in practice this is ours.
        fetchFn: options?.fetchFn ?? storedAuthFetch,
      }));

  const servers = await readOAuthServers(statePath);
  const found = findStoredServerState(servers, serverUrl);
  const credentials: StoredCredentials = found
    ? resolveStoredCredentials(found.state)
    : {};
  const refreshToken = credentials.tokens?.refresh_token;
  const clientInformation = credentials.clientInformation;
  if (!found || !refreshToken) {
    throw new CliExitCodeError(
      EXIT_CODES.AUTH_REQUIRED,
      `No stored refresh token for ${normalizeServerUrl(serverUrl)} in ${statePath}. Complete the OAuth flow in the web inspector first.`,
      { code: "no_stored_token", url: serverUrl },
    );
  }
  if (!clientInformation) {
    throw new CliExitCodeError(
      EXIT_CODES.AUTH_REQUIRED,
      `Stored auth for ${normalizeServerUrl(serverUrl)} has a refresh token but no client information; cannot refresh. Re-authorize in the web inspector.`,
      { code: "no_client_information", url: serverUrl },
    );
  }

  // With stored metadata the issuer settles it. Without, the MCP server URL
  // stands in as the authorization server — and a path-hosted server has two
  // plausible answers, so walk them rather than committing to the path-scoped
  // one: a server that merely lives under a path while publishing its metadata
  // at the domain root must keep working (#2110). The candidate that *answered*
  // becomes `authServerUrl`, since it is also the base the token request below
  // is made against.
  let authServerUrl: URL;
  let metadata = found.state.serverMetadata ?? undefined;
  if (found.state.serverMetadata?.issuer) {
    authServerUrl = new URL(found.state.serverMetadata.issuer);
  } else {
    const discovered = await discoverAuthorizationServerMetadataFromCandidates(
      getAuthorizationServerUrlCandidates(serverUrl),
      discover,
    );
    authServerUrl =
      discovered?.authorizationServerUrl ??
      getAuthorizationServerUrl(serverUrl);
    metadata = discovered?.metadata;
  }

  let tokens: OAuthTokens;
  try {
    tokens = await refresh(authServerUrl, {
      metadata,
      clientInformation,
      refreshToken,
      resource: new URL(serverUrl),
      fetchFn: storedAuthFetch,
    });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    throw new CliExitCodeError(
      EXIT_CODES.AUTH_REQUIRED,
      `Failed to refresh the stored OAuth token for ${normalizeServerUrl(serverUrl)}: ${message}. Re-authorize in the web inspector.`,
      { code: "refresh_failed", url: serverUrl },
    );
  }

  // Persist the rotated tokens back under the same key, against the entry as
  // it is on disk NOW — not the snapshot read before the network round trip.
  // The update runs under the shared state-file lock on a fresh, store-joined
  // read, so a same-server write that landed during the refresh (a web OAuth
  // flow adding an issuer slot, switching `activeIssuer`, saving new tokens)
  // survives: only the refreshed slot's `tokens` change (#2574).
  //
  // The rotated tokens go back to the slot they were read from: the active
  // issuer's `byIssuer` entry (#2517), or the legacy top-level fields for a
  // pre-issuer entry — never a slot the old tokens did not come from. And only
  // while that slot still holds the refresh token this grant spent: a slot
  // whose tokens were cleared or replaced meanwhile (a sign-out, a same-issuer
  // re-authorization) keeps its fresh state, as does a removed slot or entry.
  // The fresh token is still returned for this run either way.
  const { issuer } = credentials;
  const unchanged = (current: OAuthTokens | undefined): boolean =>
    current?.refresh_token === refreshToken;
  await updateOAuthServerEntry(statePath, found.key, (fresh) => {
    if (fresh === undefined) return undefined;
    if (issuer === undefined) {
      return unchanged(fresh.tokens) ? { ...fresh, tokens } : fresh;
    }
    const slot = getOwnEntry(fresh.byIssuer, issuer);
    if (slot === undefined || !unchanged(slot.tokens)) return fresh;
    return {
      ...fresh,
      // A computed key defines an own property, so `__proto__` is safe.
      byIssuer: { ...fresh.byIssuer, [issuer]: { ...slot, tokens } },
    };
  });

  return tokens.access_token;
}

/** Sentinel: the wait deadline elapsed while a read was still in flight. */
const DEADLINE_ELAPSED = Symbol("deadline-elapsed");

/**
 * Race `promise` against the absolute `deadline` (epoch ms). Resolves with
 * {@link DEADLINE_ELAPSED} if the deadline passes first; the abandoned
 * promise's eventual rejection is swallowed (a lock-acquisition failure
 * landing after abandonment must not become an unhandled rejection).
 */
async function raceDeadline<T>(
  promise: Promise<T>,
  deadline: number,
): Promise<T | typeof DEADLINE_ELAPSED> {
  promise.catch(() => {});
  const remaining = deadline - Date.now();
  if (remaining <= 0) return DEADLINE_ELAPSED;
  let timer: NodeJS.Timeout | undefined;
  const elapsed = new Promise<typeof DEADLINE_ELAPSED>((resolve) => {
    timer = setTimeout(() => resolve(DEADLINE_ELAPSED), remaining);
  });
  try {
    return await Promise.race([promise, elapsed]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Poll the OAuth state file until a token for `serverUrl` appears (or the
 * timeout elapses). Used by `--wait-for-auth` so an automated caller can hand
 * off to a human for the OAuth dance and resume once the token lands. The
 * lookup is normalised, so a trailing-slash mismatch between the URL the human
 * opened and the one the agent passed still resolves.
 *
 * Read-failure policy: a held lock ({@link SecretFileLockHeldError}) is the
 * success case in progress — the browser flow this waits on *writes* the same
 * state file under the same lock — so it is never treated as an error here.
 * Any other read failure keeps the loop polling (the store may heal mid-wait,
 * e.g. a keychain unlocking), but is retained so a deadline hit rethrows the
 * real operational problem — `classifyError` maps it to its own envelope —
 * instead of masking it as `auth_wait_timeout`, which re-authorizing cannot
 * fix. A later successful read clears the retained error.
 *
 * The deadline bounds the *whole* loop, reads included: a single read can
 * block for the state-file lock's full acquisition budget (~15s, see
 * `RETRY_BUDGET_MS` in core/auth/node/file-lock.ts), which would let
 * `--wait-for-auth 1` run fifteen times past its own deadline. Each read is
 * raced against the remaining budget ({@link raceDeadline}) and abandoned
 * when it elapses — safe, because the read's only side effect (lazy
 * plaintext migration) is atomic under the file lock, and the process is
 * about to exit through `handleError` anyway.
 */
export async function waitForStoredToken(
  serverUrl: string,
  statePath: string,
  timeoutSec: number,
  readServers: (statePath: string) => Promise<StoredServers> = readOAuthServers,
): Promise<string> {
  const key = normalizeServerUrl(serverUrl);
  const deadline = Date.now() + timeoutSec * 1000;
  let servers: StoredServers = {};
  let lastError: unknown;
  for (;;) {
    try {
      const read = await raceDeadline(readServers(statePath), deadline);
      if (read !== DEADLINE_ELAPSED) {
        servers = read;
        lastError = undefined;
      }
    } catch (error) {
      if (!(error instanceof SecretFileLockHeldError)) lastError = error;
    }
    const token = findStoredToken(servers, serverUrl);
    if (token) return token;
    if (Date.now() >= deadline) {
      if (lastError !== undefined) throw lastError;
      const stored = Object.keys(servers);
      throw new CliExitCodeError(
        EXIT_CODES.AUTH_REQUIRED,
        `--wait-for-auth timed out after ${timeoutSec}s; no stored OAuth token for ${key} in ${statePath}.` +
          (stored.length > 0
            ? ` Stored keys: ${stored.join(", ")}.`
            : " No tokens stored yet."),
        { code: "auth_wait_timeout", url: serverUrl },
      );
    }
    await new Promise((r) =>
      setTimeout(r, Math.min(500, deadline - Date.now())),
    );
  }
}

/**
 * Derive the web deep-link `transport` value (`http` | `sse`) for a handoff.
 * Mirrors `resolveServerConfigs` (core/mcp/node/config.ts) URL-path
 * auto-detection (`/sse` → sse,
 * everything else → http) but, unlike that resolver, defaults to `http` instead
 * of throwing on an ambiguous path — the handoff is best-effort, and the web
 * {@link parseDeepLink} likewise defaults an unknown/missing transport to http.
 */
export function deepLinkTransport(
  serverUrl: string,
  transport: "sse" | "http" | "stdio" | undefined,
): "http" | "sse" {
  if (transport === "sse") return "sse";
  if (transport === "http") return "http";
  try {
    if (new URL(serverUrl).pathname.endsWith("/sse")) return "sse";
  } catch {
    // Unparseable URL: fall through to the http default. The web parser rejects
    // a non-http(s) serverUrl anyway, so guessing a transport for it is moot.
  }
  return "http";
}

/**
 * Build the JSON `--print-handoff` emits: everything an automated caller needs
 * to relay to a human so they can complete OAuth in a browser and have the
 * token land where the CLI will find it.
 *
 * The `deepLink` is the canonical web format owned by
 * `clients/web/src/utils/deepLink.ts` (#1576): `?serverUrl&transport&autoConnect`,
 * where `autoConnect` is the CSRF gate (must equal `MCP_INSPECTOR_API_TOKEN`).
 * `transport` is derived from the resolved server via {@link deepLinkTransport}
 * rather than hardcoded, so an SSE server hands off a `transport=sse` link.
 */
function buildHandoff(
  serverUrl: string,
  statePath: string,
  transport: "sse" | "http" | "stdio" | undefined,
): McpResponse {
  const host = process.env.HOST || "127.0.0.1";
  // The deep link is a URL handed to a human, so advertise localhost for a
  // wildcard bind (like the web banner/sandbox URL) rather than the awkward
  // http://0.0.0.0 / http://[::] — both are allow-listed, but neither is a nice
  // URL to click; otherwise use the canonical host so it matches the allow-list.
  const linkHost = isAllInterfacesHost(host)
    ? "localhost"
    : canonicalUrlHost(host);
  const clientPort = process.env.CLIENT_PORT || "6274";
  // The web UI listener serves https only when BOTH TLS paths are set (#2446;
  // `resolveTlsConfig` in clients/web/server/tls.ts, where a blank value counts
  // as unset). An http link to that listener cannot load (#2770). A half pair
  // stays http: the web server refuses to start on one, so there is no https
  // listener to point at. The sandbox and app-origin ports stay plain http
  // under TLS by design, so only the deep link's scheme follows this.
  const scheme =
    process.env.INSPECTOR_TLS_KEY_PATH?.trim() &&
    process.env.INSPECTOR_TLS_CERT_PATH?.trim()
      ? "https"
      : "http";
  const sandboxPort = process.env.MCP_SANDBOX_PORT || "6275";
  // The dedicated app origin (#2056). Forwarded alongside the other two: an App
  // whose UI resource declares `_meta.ui.domain` is served from this port and
  // the browser reaches it DIRECTLY, so a handoff that forwards only 6274/6275
  // renders that app from an unreachable origin.
  const appOriginPort = process.env.MCP_APP_ORIGIN_PORT || "6278";
  // Treat an empty MCP_INSPECTOR_API_TOKEN the same as unset — an empty token
  // can't satisfy the deep-link autoConnect gate.
  const apiToken = process.env.MCP_INSPECTOR_API_TOKEN || undefined;
  const normalizedUrl = normalizeServerUrl(serverUrl);
  // Canonical #1576 deep-link shape: the normalized serverUrl (matching the
  // OAuth-store key form the web app reuses) plus the resolved transport, gated
  // by `autoConnect=<token>` — the same per-launch token the web parser
  // requires. Omitted when no token is set; the `note` below flags that the
  // link will be rejected until the web inspector is launched with a token.
  const params = new URLSearchParams({
    serverUrl: normalizedUrl,
    transport: deepLinkTransport(serverUrl, transport),
  });
  if (apiToken) params.set("autoConnect", apiToken);
  return {
    serverUrl: normalizedUrl,
    deepLink: `${scheme}://${linkHost}:${clientPort}/?${params.toString()}`,
    portForwardCmd: `coder port-forward <workspace> --tcp ${clientPort}:${clientPort} --tcp ${sandboxPort}:${sandboxPort} --tcp ${appOriginPort}:${appOriginPort}`,
    oauthStatePath: statePath,
    apiToken: apiToken ?? null,
    note:
      apiToken === undefined
        ? "MCP_INSPECTOR_API_TOKEN is not set; the deep-link autoConnect gate will reject — launch the web inspector with a known token first."
        : undefined,
  };
}

function parseKeyValuePair(
  value: string,
  previous: Record<string, StrictJsonValue> = {},
): Record<string, StrictJsonValue> {
  const parts = value.split("=");
  const key = parts[0];
  const val = parts.slice(1).join("=");

  // Only the key must be non-empty: `k=` is the empty string, as
  // `--prompt-args q=` already is (#3069). `JSON.parse("")` throws, so the
  // fallback below keeps it a string.
  if (!key || parts.length < 2) {
    throw new UsageError(
      `Invalid parameter format: ${value}. Use key=value format.`,
    );
  }

  // `StrictJsonValue`: `JSON.parse` cannot produce `undefined`, and these values
  // become `_meta`, which must reach the wire exactly as written (#1910).
  // Not JSON at all — a bare word or an unquoted string — is sent as a
  // string, which is what the user plainly meant. An integer a double would
  // round (#3068) is valid JSON the CLI refuses rather than sends changed,
  // naming the key, never the value.
  const parsedValue = parseJsonOrString(
    val,
    `value for "${key}"`,
  ) as StrictJsonValue;

  // Valid JSON syntax is not the same as sendable JSON: `1e400` parses to
  // `Infinity`, which `JSON.stringify` writes as `null`. Rejecting is better
  // than accepting the flag and silently transmitting a different value —
  // and better than falling back to the literal string, which would also not
  // be what was asked for.
  if (!isSerializableJson(parsedValue)) {
    // Names the key, never the value: the pair can carry a credential
    // (`credentials={"accessToken":"…","n":1e400}`) and this message lands in
    // stderr and CI logs.
    throw new UsageError(
      `Invalid value for "${key}": numbers must be finite (a literal like 1e400 overflows to Infinity and cannot be sent).`,
    );
  }

  return { ...previous, [key as string]: parsedValue };
}

/**
 * The JSON half of {@link parseKeyValuePair}, for a `--tool-arg` value the
 * tool's `inputSchema` does not declare a string (#3075). `--tool-arg` keeps
 * its values as raw text until the tool is looked up, and this is how the
 * ones that still need parsing get exactly the parse they always had.
 */
const parseToolArgValue: ToolArgValueParser = (key, raw) =>
  parseKeyValuePair(`${key}=${raw}`)[key]!;

type ParseResult =
  | {
      shortCircuit?: undefined;
      serverConfig: MCPServerConfig;
      serverSettings: InspectorServerSettings | undefined;
      methodArgs: MethodArgs & { method: string };
      loadThresholds?: LoadThresholds;
      loadBaseline?: LoadBaselineGate;
      clientConfigPath?: string;
      clientId?: string;
      clientSecret?: string;
      clientMetadataUrl?: string;
      callbackUrl?: string;
      storedAuthOnly?: boolean;
      relogin?: boolean;
      revoke?: boolean;
      oauthDebug?: boolean;
      load?: LoadOptions;
    }
  // Short-circuit modes (`--list-stored-auth`, `--print-handoff`) do their own
  // output and need no server connection; runCli returns immediately.
  | { shortCircuit: true };

/** Commander's own test for "looks like an option": a dash plus at least one character. */
function isOptionToken(arg: string): boolean {
  return arg.length > 1 && arg.startsWith("-");
}

/**
 * An HTTP(S) URL or a Windows drive path (`C:\…`, `C:/…`): the two target
 * shapes that contain a colon. Neither is a `--header` value, so a token of
 * this shape is where a header list ends and the target begins. Deliberately
 * narrow — `X-Path:/mcp` is a valid header (`parseHeaderPair` takes the value
 * straight after the colon) and must stay one.
 */
const URL_OR_DRIVE = /^(?:https?:\/\/|[A-Za-z]:[\\/])/i;

function isKeyValueToken(arg: string): boolean {
  return arg.includes("=");
}

function isHeaderToken(arg: string): boolean {
  return arg.includes(":") && !URL_OR_DRIVE.test(arg);
}

/**
 * The CLI's variadic options, each with the shape its values take. Commander
 * would otherwise hand a variadic option every following non-dash token, so an
 * ad-hoc target placed straight after one (`--tool-arg a=1 node server.js`)
 * was swallowed as more values and failed with "Invalid parameter format:
 * node" (#2860).
 */
const VARIADIC_VALUE_SHAPES: ReadonlyMap<string, (arg: string) => boolean> =
  new Map([
    ["--tool-arg", isKeyValueToken],
    ["--event-arg", isKeyValueToken],
    ["--prompt-args", isKeyValueToken],
    ["--metadata", isKeyValueToken],
    ["--tool-metadata", isKeyValueToken],
    ["--header", isHeaderToken],
  ]);

/**
 * Bound each variadic option to the run of tokens that look like its values
 * (#2860). The first value is always the option's, exactly as before — so
 * `--tool-arg node` still reports the malformed pair — and each further token
 * stays with it only while it has the value's shape (`key=value`, or
 * `Name: value` for `--header`). The first token that does not is left where
 * it is, for Commander to read as the target.
 *
 * Every kept value is rewritten to the `--flag=value` form, which Commander
 * reads as one complete value and never continues past; that is what stops the
 * swallowing. No invocation that parsed before changes meaning: a token
 * without the value's shape could only ever fail as a malformed value.
 *
 * `takesValue` holds every flag spelling whose option requires an argument.
 * Commander gives such an option the next token unconditionally, so that token
 * is copied through untouched: `--client-secret --header` passes the literal
 * secret `--header`, never a variadic flag.
 */
function boundVariadicOptions(
  args: readonly string[],
  takesValue: ReadonlySet<string>,
): string[] {
  const out: string[] = [];
  let i = 0;
  while (i < args.length) {
    const arg = args[i]!;
    const isValue = VARIADIC_VALUE_SHAPES.get(arg);
    const first = args[i + 1];
    if (!isValue && takesValue.has(arg) && first !== undefined) {
      out.push(arg, first);
      i += 2;
      continue;
    }
    if (!isValue || first === undefined) {
      out.push(arg);
      i += 1;
      continue;
    }
    out.push(`${arg}=${first}`);
    i += 2;
    while (i < args.length && !isOptionToken(args[i]!) && isValue(args[i]!)) {
      out.push(`${arg}=${args[i]!}`);
      i += 1;
    }
  }
  return out;
}

async function parseArgs(argv?: string[]): Promise<ParseResult> {
  const program = new Command();
  // On a parse/usage ERROR (exitCode !== 0), throw the CommanderError instead
  // of letting commander call process.exit(). The binary entry (index.ts) still
  // routes any thrown error through handleError → process.exit, so external
  // behavior is unchanged — but in-process callers (the test harness in
  // __tests__/helpers/cli-runner.ts) can now catch the error instead of having
  // commander tear down the whole test worker. For --help / --version
  // (exitCode 0) we return without throwing, so commander falls through to its
  // normal clean process.exit(0) after printing — preserving that UX. See #1484.
  // Commander's own `error: …` line for a usage error is held back here and
  // written from `exitOverride` below — unless `--quiet` was already parsed,
  // in which case it is dropped: the error is still thrown and reaches the
  // envelope with the same message, so stderr stays the one envelope line
  // (#2435). Deciding on Commander's parsed state rather than scanning argv
  // means a `-q` that is another option's value (`--client-secret -q`) is not
  // mistaken for the flag, and `-qe KEY=V` is. Commander parses left to right,
  // so a `-q` placed *after* the bad option is not seen yet and the line
  // prints. `--help` / `--version` write through `writeOut`, untouched.
  let commanderError = "";
  program.configureOutput({
    writeErr: (text) => {
      commanderError += text;
    },
  });
  program.exitOverride((err) => {
    /* v8 ignore next -- the `exitCode === 0` arm only fires for --help/--version,
       which cannot run through the in-process test runner (it would call the
       real process.exit(0) and tear down the vitest worker). That UX is covered
       out-of-process in e2e.test.ts; here only the throwing arm is exercised. */
    if (err.exitCode !== 0) {
      if (program.opts().quiet !== true) {
        process.stderr.write(commanderError);
      }
      // An unknown option, a missing option value, an unexpected argument: a
      // refusal of the command line, so the envelope says `usage` (#3138)
      // rather than the `error` a bare CommanderError would classify as.
      throw new UsageError(err.message);
    }
  });
  // The ad-hoc target is whatever Commander does not consume as one of the
  // Inspector's own options (#2631): its positionals plus any unknown flag, in
  // their original order. So Inspector options may sit before, between or
  // after the target's tokens, and a flag the Inspector does not define
  // (`--crashable`) reaches the server. Splitting the target off as the leading
  // run of non-dash tokens before parsing — the previous approach — lost the
  // whole target as soon as any flag preceded it.
  //
  // A bare `--` has two readings, chosen by what comes first:
  // - `<target…> -- <options…>` (the line starts with a target token): the
  //   documented CLI form. Everything before `--` is the target verbatim, so a
  //   server flag that collides with an Inspector option (`--config`) can be
  //   passed there; what follows is parsed as Inspector options.
  // - `<options…> -- <args…>` (the line starts with an option, or with `--`):
  //   conventional end-of-options. Everything after `--` is appended to the
  //   target verbatim. The old split read this shape as a target starting with
  //   a dash, which could never run, so no working invocation changes meaning.
  const rawArgs = argv ?? process.argv;
  const scriptArgs = rawArgs.slice(2);
  const dashDashIndex = scriptArgs.indexOf("--");
  let leadingTarget: string[] = [];
  let trailingTarget: string[] = [];
  let optionArgs = scriptArgs;
  if (dashDashIndex >= 0) {
    const before = scriptArgs.slice(0, dashDashIndex);
    const after = scriptArgs.slice(dashDashIndex + 1);
    if (before.length > 0 && !isOptionToken(before[0]!)) {
      leadingTarget = before;
      optionArgs = after;
    } else {
      optionArgs = before;
      trailingTarget = after;
    }
  }
  const preArgs: string[] = [
    rawArgs[0] ?? "node",
    rawArgs[1] ?? "inspector-cli",
  ];

  program
    .name("inspector-cli")
    // `-V, --version` prints the root package version and exits 0 through the
    // exitOverride's non-throwing arm above, like `--help` (#2632).
    .version(
      readInspectorVersion(import.meta.url),
      "-V, --version",
      "Print the Inspector version",
    )
    .allowUnknownOption()
    .argument(
      "[target...]",
      "Command and arguments or URL of the MCP server (or use --config and --server)",
    )
    .option(
      "--catalog <path>",
      "Writable catalog file (created if missing; default: ~/.mcp-inspector/mcp.json, or MCP_CATALOG_PATH)",
    )
    .option(
      "--config <path>",
      "Read-only session config file (served as-is, never written or seeded; errors if absent)",
    )
    .option("--server <name>", "Server name from config/catalog file")
    .option("--rename <name>", "New name for the entry (servers/edit only)")
    .option(
      "-e <env>",
      "Environment variables for the server (KEY=VALUE)",
      parseEnvPair,
      {},
    )
    .option("--method <method>", "Method to invoke")
    .option("--tool-name <toolName>", "Tool name (for tools/call method)")
    .option(
      "--tool-arg <pairs...>",
      "Tool argument as key=value pair (typed by the tool's inputSchema: a string property keeps the text as typed, others are JSON-parsed)",
      collectToolArgText,
      {},
    )
    .option(
      "--uri <uri>",
      "URI of the resource (resources/read, resources/directory/read) or of the skill (skills/get)",
    )
    .option(
      "--cursor <cursor>",
      "Opaque cursor. For resources/directory/read, pass back the nextCursor from the previous page; for events/poll, pass back the cursor the previous poll returned (omitted: start from now).",
    )
    .option("--event-name <name>", "Event type name (for events/poll)")
    .option(
      "--event-arg <pairs...>",
      "Event subscription argument as key=value pair (for events/poll)",
      parseKeyValuePair,
      {},
    )
    .option(
      "--prompt-name <promptName>",
      "Name of the prompt (for prompts/get method)",
    )
    .option(
      "--prompt-args <pairs...>",
      "Prompt arguments as key=value pairs (values are sent verbatim as strings)",
      parsePromptArgPair,
      {},
    )
    .option(
      "--log-level <level>",
      "Logging level (for logging/setLevel method)",
      (value: string) => {
        if (!validLogLevels.includes(value as LoggingLevel)) {
          throw new UsageError(
            `Invalid log level: ${value}. Valid levels are: ${validLogLevels.join(", ")}`,
          );
        }
        return value as LoggingLevel;
      },
    )
    .option("--cwd <path>", "Working directory for stdio server process")
    .option(
      "--transport <type>",
      "Transport type (sse, http, or stdio). Auto-detected from URL: /mcp → http, /sse → sse, commands → stdio",
      (value: string) => {
        const validTransports = ["sse", "http", "stdio"];
        if (!validTransports.includes(value)) {
          throw new UsageError(
            `Invalid transport type: ${value}. Valid types are: ${validTransports.join(", ")}`,
          );
        }
        return value as "sse" | "http" | "stdio";
      },
    )
    .option("--server-url <url>", "Server URL for SSE/HTTP transport")
    .option(
      "--header <headers...>",
      'HTTP headers as "HeaderName: Value" pairs (for HTTP/SSE transports)',
      parseHeaderPair,
      {},
    )
    .option(
      "--metadata <pairs...>",
      "General metadata as key=value pairs (applied to all methods)",
      parseKeyValuePair,
      {},
    )
    .option(
      "--tool-metadata <pairs...>",
      "Tool-specific metadata as key=value pairs (for tools/call method only)",
      parseKeyValuePair,
      {},
    )
    .option(
      "--app-info",
      "Probe the tool's MCP App UI metadata (resourceUri, csp, permissions, domain) and emit it as one JSON line; exit 2 when the tool has no app. Use with --method tools/call --tool-name <name> (the tool itself is not invoked) or --method tools/list (one NDJSON line per tool).",
    )
    .option(
      "--advertise-apps",
      "Advertise the MCP Apps UI extension (io.modelcontextprotocol/ui) at initialize. Off by default because the CLI cannot render an App; set it when a server only exposes its App tools to a client that claims App support, e.g. for an --app-info probe.",
    )
    .option(
      "--strict",
      "Report tool-schema portability problems in full (path, issue, suggested fix) on stderr, and exit 6 if any is error-severity. Use with --method tools/list. Without it, a one-line count is printed instead.",
    )
    .option(
      "--verify",
      "Run the SEP-2640 conformance and digest checks over the skills returned, emit one JSON report per skill on stdout, and exit 7 if any fails, 8 if any could not be fully checked within the read bounds, or 13 if skills/list returned no skills to check. Use with --method skills/list or --method skills/get.",
    )
    .option(
      "--require-digests",
      'With --verify: exit 9 when a skill advertises no digests (resources: "dynamic"), instead of reporting it as unverifiable and exiting 0.',
    )
    .option(
      "--load",
      "Load-test one tool: call it repeatedly and concurrently, then print a latency and error-rate summary instead of a result. Use with --method tools/call --tool-name <name>, or --method tools/call --load-scenario <file> for a weighted mix. Bounded by --load-duration (default 10s) and/or --load-requests.",
    )
    .option(
      "--load-scenario <file>",
      "With --load: run the weighted mix of tools/call, resources/read and prompts/get steps in this JSON file instead of one tool, and break the summary down per step. Replaces --tool-name, --tool-arg, --tool-args-json and --tool-metadata.",
    )
    .option(
      "--load-args-file <file>",
      "With --load: NDJSON file of argument objects, one per line; each call merges the next row over --tool-arg (row wins), cycling. Placeholders {{seq}}, {{worker}}, {{uuid}} and {{rand:<min>-<max>}} work in rows and in --tool-arg values.",
    )
    .option(
      "--load-args-random",
      "With --load-args-file: pick each call's row at random instead of in turn.",
    )
    .option(
      "--load-steps <list>",
      "With --load: run consecutive stages at these levels (comma-separated, e.g. 10,25,50,100), each for --load-step-duration, with one summary row per stage. Levels are concurrency unless --load-step-by rate.",
      loadStepsParser,
    )
    .option(
      "--load-ramp <from:to:sec>",
      "With --load: a staircase of stages from <from> to <to> over <sec> seconds, one stage per --load-step-duration, levels spaced evenly (concurrency unless --load-step-by rate).",
      loadRampParser,
    )
    .option(
      "--load-step-by <what>",
      "With --load-steps or --load-ramp: what each level sets, concurrency (default) or rate (calls per second over --load-concurrency workers).",
      loadStepByParser,
    )
    .option(
      "--load-step-duration <sec>",
      "With --load-steps or --load-ramp: how long each stage runs (default 10).",
      positiveNumberParser("--load-step-duration"),
    )
    .option(
      "--load-interval <sec>",
      "With --load: also report the run as a time series of buckets this many seconds long (completions, errors, latency per bucket) in an intervals array.",
      positiveNumberParser("--load-interval"),
    )
    .option(
      "--load-warmup <sec>",
      "With --load: run this many seconds first at the same concurrency and rate, and leave those calls out of every statistic.",
      positiveNumberParser("--load-warmup"),
    )
    .option(
      "--load-progress <sec>",
      "With --load: print a progress line on stderr this often (default 5; --quiet turns it off).",
      positiveNumberParser("--load-progress"),
    )
    .option(
      "--load-open-loop",
      "With --load-rate: open-loop mode. Keep every slot of the rate grid instead of dropping the ones no worker is free for, and time each call from its scheduled start, so queueing shows in the latency.",
    )
    .option(
      "--load-stop-on-breach",
      "With --load-steps or --load-ramp and a --load-max-* threshold: stop after the first stage that breaches it (the run still exits 10).",
    )
    .option(
      "--load-churn",
      "With --load: session churn. Each worker connects, makes --load-churn-calls calls, disconnects, and repeats, so session setup and teardown are under load too; connect times and failures are reported apart from call latency. HTTP or SSE only; not with --load-connections.",
    )
    .option(
      "--load-churn-calls <n>",
      "With --load-churn: calls per session before it is closed (positive integer; default 1).",
      positiveIntegerParser("--load-churn-calls"),
    )
    .option(
      "--load-subscribe <uri>",
      "With --load: notification fan-out. Subscribe --load-subscribers sessions to this resource and report how notifications/resources/updated reaches them: per-notification delivery latency, misses per session, and subscribe cost. With --tool-name (or --load-scenario) each successful call is a trigger and latency runs from its start; without one the run listens for --load-duration to the server's own updates. Triggers run one at a time.",
    )
    .option(
      "--load-subscribers <n>",
      "With --load-subscribe: sessions to subscribe, this connection included (positive integer; default 1; above 1 needs an HTTP or SSE server).",
      positiveIntegerParser("--load-subscribers"),
    )
    .option(
      "--load-subscribe-wait <sec>",
      "With --load-subscribe: how long subscribers get to catch up after the run before a notification counts as missed (default 2).",
      positiveNumberParser("--load-subscribe-wait"),
    )
    .option(
      "--load-workers <n>",
      "With --load: spread the run over this many generator processes, each with its share of --load-concurrency, --load-requests and --load-rate, and merge their results into one summary (positive integer; default 1). For when the generator, not the server, is the bottleneck. HTTP or SSE only; not with --load-steps, --load-ramp, --load-interval, --load-connections, --load-churn, --load-subscribe or --output.",
      positiveIntegerParser("--load-workers"),
    )
    .option(
      "--load-concurrency <n>",
      "With --load: most calls in flight at once (positive integer; default 10).",
      positiveIntegerParser("--load-concurrency"),
    )
    .option(
      "--load-connections <n>",
      "With --load: spread the calls over this many independent connections (sessions) to an HTTP or SSE server, opened before timing starts (positive integer, at most --load-concurrency; default 1).",
      positiveIntegerParser("--load-connections"),
    )
    .option(
      "--load-duration <sec>",
      "With --load: stop starting calls after this many seconds; in-flight calls still finish (default 10 when --load-requests is not set).",
      positiveNumberParser("--load-duration"),
    )
    .option(
      "--load-requests <n>",
      "With --load: stop after starting this many calls (positive integer).",
      positiveIntegerParser("--load-requests"),
    )
    .option(
      "--load-rate <n>",
      "With --load: start at most this many calls per second, spread evenly (positive number; default unlimited).",
      positiveNumberParser("--load-rate"),
    )
    .option(
      "--load-max-error-rate <fraction>",
      "With --load: exit 10 (load_error_rate_exceeded) when the share of failed calls is above this value, after printing the summary (0 to 1; 0 fails on any failed call).",
      fractionParser("--load-max-error-rate"),
    )
    .option(
      "--load-max-p99 <ms>",
      "With --load: exit 10 (load_p99_exceeded) when the p99 latency of the successful calls is above this many milliseconds, or when no call succeeded, after printing the summary (positive number).",
      maxP99Parser,
    )
    .option(
      "--load-max-p50 <ms>",
      "With --load: exit 10 (load_p50_exceeded) when the p50 latency of the successful calls is above this many milliseconds, or when no call succeeded, after printing the summary (positive number).",
      maxP50Parser,
    )
    .option(
      "--load-max-p95 <ms>",
      "With --load: exit 10 (load_p95_exceeded) when the p95 latency of the successful calls is above this many milliseconds, or when no call succeeded, after printing the summary (positive number).",
      maxP95Parser,
    )
    .option(
      "--load-min-throughput <n>",
      "With --load: exit 10 (load_throughput_below) when fewer than this many calls per second succeeded (okThroughput), after printing the summary (positive number).",
      minThroughputParser,
    )
    .option(
      "--load-baseline <file>",
      "With --load: compare the run's p50, p99, error rate and ok throughput against a summary saved from an earlier run with --format json, printing the comparison on stderr. The runs must be shaped alike (same tool or scenario, concurrency, bounds, rate, connections and stages), or the run exits 1 (load_baseline_mismatch).",
    )
    .option(
      "--load-max-regression <pct>",
      "With --load-baseline: exit 10 (load_regression) when p50 or p99 is higher, or ok throughput lower, than the baseline by more than this percentage, or the error rate higher by more than this many percentage points (e.g. 10 or 10%).",
      maxRegressionParser,
    )
    .option(
      "--connect-timeout <ms>",
      `Connection timeout in ms (default ${DEFAULT_CONNECT_TIMEOUT_MS} for ad-hoc --server-url / target invocations; 0 = no timeout).`,
      (v: string) => {
        // A blank value (an unset shell variable) is NaN, not Number("")'s 0,
        // which would silently mean "no timeout" (#3072).
        const n = v.trim() === "" ? NaN : Number(v);
        if (!Number.isFinite(n) || n < 0) {
          throw new UsageError(
            `--connect-timeout must be a non-negative number.`,
          );
        }
        if (n > MAX_CONNECTION_TIMEOUT_MS) {
          throw new UsageError(CONNECT_TIMEOUT_TOO_LARGE_MESSAGE);
        }
        return n;
      },
    )
    .option(
      "--protocol-era <era>",
      "Protocol era to negotiate: legacy, auto, or modern. Overrides the file-level protocolEra for --catalog/--config runs; ad-hoc --server-url / target runs otherwise default to legacy.",
      parseProtocolEra,
    )
    .option(
      "--skill-catalog-max-skills <n>",
      "Skills catalog budget for --verify: the most skills one run reads (positive integer; default 256). Overrides the server's skillCatalogMaxSkills in the catalog/config file.",
      skillCatalogLimitParser("--skill-catalog-max-skills"),
    )
    .option(
      "--skill-catalog-max-bytes <n>",
      "Skills catalog budget for --verify: the most bytes one run reads across all skills (positive integer; default 67108864, 64 MiB). Overrides the server's skillCatalogMaxBytes in the catalog/config file.",
      skillCatalogLimitParser("--skill-catalog-max-bytes"),
    )
    .option(
      "--format <format>",
      "Output format: text (default; pretty-printed) or json (one JSON object on stdout, no banners).",
      (v: string): OutputFormat => {
        if (v !== "text" && v !== "json") {
          throw new UsageError(`--format must be 'text' or 'json'.`);
        }
        return v;
      },
    )
    .option(
      "-q, --quiet",
      "Suppress everything except the result payload on stdout (or the error envelope on stderr): status lines, warnings, advisory summaries, and a stdio server's own stderr. Interactive OAuth prompts still appear when a login is needed.",
    )
    .option(
      "--output <path>",
      "Write the result to this file instead of stdout (the parent directory must exist; an existing file is replaced).",
    )
    .option(
      "--output-format <format>",
      "Encoding of the --output file: json (default; the whole result, pretty-printed) or raw (the result's text, or the decoded bytes of a single image/audio/blob block). raw needs --method tools/call or resources/read.",
      parseOutputFileFormat,
    )
    .option(
      "--tool-args-json <json>",
      'Tool arguments as a single JSON object (e.g. \'{"zip":"10001"}\'). Values are passed verbatim — no key=value coercion. Mutually exclusive with --tool-arg.',
    )
    .option(
      "--client-config <path>",
      "Install-level client config (default: ~/.mcp-inspector/storage/client.json, or MCP_CLIENT_CONFIG_PATH)",
    )
    .option(
      "--client-id <id>",
      "OAuth client ID (static client) for HTTP servers",
    )
    .option(
      "--client-secret <secret>",
      "OAuth client secret (for confidential clients)",
    )
    .option(
      "--client-metadata-url <url>",
      "OAuth Client ID Metadata Document URL (CIMD) for HTTP servers",
    )
    .option(
      "--callback-url <url>",
      `OAuth redirect/callback listener URL; must be loopback (default: ${DEFAULT_RUNNER_OAUTH_CALLBACK_URL}, or MCP_OAUTH_CALLBACK_URL)`,
    )
    .option(
      "--dpop",
      "Sender-constrain this server's OAuth tokens with DPoP (RFC 9449): the token request and every resource request carry a proof signed with a per-server key. Turns on oauth.dpop for this run (a catalog/config entry's own oauth.dpop already does); on servers/add and servers/edit, writes it to the entry. Off by default; not applied under enterprise-managed authorization. Cannot be combined with --use-stored-auth or --wait-for-auth, which present the stored token as a plain Bearer header.",
    )
    .option(
      "--use-stored-auth",
      "Read the OAuth access token for --server-url from the OAuth state file (written by the web inspector) and inject it as Authorization: Bearer.",
    )
    .option(
      "--stored-auth-only",
      "Never start interactive OAuth; use the shared store if present, otherwise fail with auth_required. Preferred for CI/non-interactive runs. No-op when the server does not require auth.",
    )
    .option(
      "--relogin",
      "Delete stored OAuth for this server URL from the shared store before connect (HTTP/SSE URL keys only); interactive login runs only if the server requires auth. Rejected for stdio (no URL-keyed store entry)",
    )
    .option(
      "--no-revoke",
      "Requires --relogin. Skips the RFC 7009 revocation request that would otherwise end the grant at the authorization server when the local state is deleted. Also skipped when the server entry sets oauth.revokeOnClear to false.",
    )
    .option(
      "--oauth-debug",
      "Print each OAuth step to stderr as it happens: protected-resource and authorization-server metadata URLs and statuses, the client registration request and response, the authorization URL, and the token request and response. Tokens, codes, verifiers and client secrets are redacted. Printed even under --quiet.",
    )
    .option(
      "--wait-for-auth <sec>",
      "Poll the OAuth state file until a token for --server-url appears (or the timeout elapses), then proceed as if --use-stored-auth were set. Use after handing off to a human to complete OAuth in a browser.",
      (v: string) => {
        const n = Number(v);
        if (!Number.isFinite(n) || n <= 0) {
          throw new UsageError(
            `--wait-for-auth must be a positive number of seconds.`,
          );
        }
        // The wait is one `setTimeout` race, which overflows to 1 ms past
        // 2^31-1 ms and floods stderr with TimeoutOverflowWarning (#3071).
        if (n * 1000 > MAX_CONNECTION_TIMEOUT_MS) {
          throw new UsageError(
            `--wait-for-auth must be at most ${MAX_CONNECTION_TIMEOUT_MS / 1000} seconds (about 24.8 days).`,
          );
        }
        return n;
      },
    )
    .option(
      "--list-stored-auth",
      "Print the server URLs that have a stored OAuth token (one JSON object on stdout) and exit. No server connection is made.",
    )
    .option(
      "--print-handoff",
      "Print a JSON handoff block (deepLink, portForwardCmd, oauthStatePath, apiToken) for --server-url and exit. No server connection is made.",
    )
    // The launcher's mode flag, accepted and ignored wherever it appears. It
    // must be a known option now that unknown flags are forwarded to the
    // target (#2631): forwarded, a stray `--cli` would reach a stdio server as
    // an argument and make a URL target fail ("Arguments cannot be passed").
    .addOption(new Option("--cli").hideHelp());

  registerCompletionOption(program);
  // Bound the variadic options only now, once every option is registered:
  // which flags take a required value is read off the program itself.
  const takesValue = new Set(
    program.options
      .filter((option) => option.required)
      .flatMap((option) => [option.long, option.short])
      .filter((flag): flag is string => flag !== undefined),
  );
  program.parse([...preArgs, ...boundVariadicOptions(optionArgs, takesValue)]);
  // `--completion <shell>` (#2434): print the script and exit, no connect.
  if (await emitCompletionIfRequested(program)) return { shortCircuit: true };

  // A target cannot begin with a dash, so unknown flags ahead of its first
  // token are not server arguments. They are dropped, as every unknown flag
  // was before #2631 — callers pass e.g. a stray `--cli` — rather than turned
  // into the command, which would make a catalog run a failed ad-hoc launch.
  const parsedTarget = [...program.args];
  if (leadingTarget.length === 0) {
    while (parsedTarget.length > 0 && isOptionToken(parsedTarget[0]!)) {
      parsedTarget.shift();
    }
  }
  const targetArgs = [...leadingTarget, ...parsedTarget, ...trailingTarget];

  // `--quiet` mutes `console.warn` for the rest of the run; `runCli` restores
  // it (#2435). Core reports advisories that way from many places the CLI
  // reaches (the secret-store notice, `roots` / OAuth-endpoint settings it
  // ignores, lock and persistence trouble), so muting the channel is the only
  // complete answer. What `--quiet` keeps — the result, the envelope, the
  // `--strict` report, the OAuth URL and step-up prompt — is written to the
  // streams directly, never through `console.warn`.
  if (program.opts().quiet === true) console.warn = discardWarning;

  // A forwarded flag one or two edits from an Inspector option was most likely
  // meant as one (#3074): `--tool-agr a=1` reaches the server and the tool is
  // called on `{}`, exit 0. Forwarding stays as is; this only says so. Only
  // the tokens Commander left over are checked — what sits on the far side of
  // a `--` was handed to the server verbatim, on purpose. Through
  // `console.warn`, so `--quiet` mutes it like every other advisory.
  // The completion script's flag list: every visible option plus Commander's
  // implicit `--help`, which `program.options` does not hold.
  const knownFlags = collectCompletionFlags(program)
    .map((flag) => flag.long)
    .filter((flag): flag is string => flag !== undefined);
  for (const warning of misspelledFlagWarnings(parsedTarget, knownFlags)) {
    console.warn(warning);
  }

  const options = program.opts() as {
    catalog?: string;
    config?: string;
    server?: string;
    rename?: string;
    e?: Record<string, string>;
    method?: string;
    toolName?: string;
    /** Raw text; typed against the tool's schema after the lookup (#3075). */
    toolArg?: Record<string, string>;
    eventName?: string;
    eventArg?: Record<string, JsonValue>;
    uri?: string;
    promptName?: string;
    promptArgs?: Record<string, string>;
    logLevel?: LoggingLevel;
    metadata?: Record<string, StrictJsonValue>;
    toolMetadata?: Record<string, StrictJsonValue>;
    cwd?: string;
    transport?: "sse" | "http" | "stdio";
    serverUrl?: string;
    header?: Record<string, string>;
    appInfo?: boolean;
    advertiseApps?: boolean;
    strict?: boolean;
    verify?: boolean;
    requireDigests?: boolean;
    cursor?: string;
    connectTimeout?: number;
    protocolEra?: ServerProtocolEra;
    skillCatalogMaxSkills?: number;
    skillCatalogMaxBytes?: number;
    format?: OutputFormat;
    quiet?: boolean;
    output?: string;
    outputFormat?: OutputFileFormat;
    toolArgsJson?: string;
    clientConfig?: string;
    clientId?: string;
    clientSecret?: string;
    clientMetadataUrl?: string;
    callbackUrl?: string;
    dpop?: boolean;
    useStoredAuth?: boolean;
    storedAuthOnly?: boolean;
    relogin?: boolean;
    revoke?: boolean;
    oauthDebug?: boolean;
    waitForAuth?: number;
    listStoredAuth?: boolean;
    printHandoff?: boolean;
    load?: boolean;
    loadConcurrency?: number;
    loadConnections?: number;
    loadDuration?: number;
    loadRequests?: number;
    loadRate?: number;
    loadScenario?: string;
    loadArgsFile?: string;
    loadArgsRandom?: boolean;
    loadSteps?: number[];
    loadRamp?: LoadRamp;
    loadStepBy?: LoadStepBy;
    loadStepDuration?: number;
    loadStopOnBreach?: boolean;
    loadInterval?: number;
    loadWarmup?: number;
    loadProgress?: number;
    loadOpenLoop?: boolean;
    loadChurn?: boolean;
    loadChurnCalls?: number;
    loadSubscribe?: string;
    loadSubscribers?: number;
    loadSubscribeWait?: number;
    loadWorkers?: number;
    loadMaxErrorRate?: number;
    loadMaxP99?: number;
    loadMaxP50?: number;
    loadMaxP95?: number;
    loadMinThroughput?: number;
    loadBaseline?: string;
    loadMaxRegression?: number;
  };

  // `--use-stored-auth` / `--wait-for-auth` inject the stored access token as a
  // static `Authorization: Bearer` header, outside the OAuth provider that
  // signs DPoP proofs, so a DPoP-bound token sent that way is refused by the
  // resource server. Refused here rather than accepted and silently ignored;
  // `--stored-auth-only` reads the same store through the provider (#3193).
  if (
    options.dpop === true &&
    (options.useStoredAuth || options.waitForAuth !== undefined)
  ) {
    throw new UsageError(
      `--dpop cannot be combined with ${options.waitForAuth !== undefined ? "--wait-for-auth" : "--use-stored-auth"}, which presents the stored token as a plain Bearer header with no DPoP proof. Use --stored-auth-only --dpop to present the stored token through the OAuth provider instead.`,
    );
  }

  if (options.relogin) {
    if (options.storedAuthOnly) {
      throw new UsageError(
        "--relogin cannot be combined with --stored-auth-only",
      );
    }
    if (options.useStoredAuth || options.waitForAuth !== undefined) {
      throw new UsageError(
        "--relogin cannot be combined with --use-stored-auth or --wait-for-auth",
      );
    }
    if (options.listStoredAuth || options.printHandoff) {
      throw new UsageError(
        "--relogin cannot be combined with --list-stored-auth or --print-handoff",
      );
    }
    if (
      options.method === "servers/list" ||
      options.method === "servers/show" ||
      isCatalogWriteMethod(options.method)
    ) {
      throw new UsageError(
        "--relogin cannot be combined with a --method servers/* catalog command (no OAuth connect)",
      );
    }
  }

  // `--no-revoke` only means anything alongside `--relogin` — it suppresses the
  // RFC 7009 request that clear makes. Accepted on its own it is inert, and
  // worse than inert: it reads as "this run will not revoke anything", which is
  // true only because nothing was going to be cleared. Rejected here, ahead of
  // the short-circuit returns, for the same reason `--strict` is (#2144).
  if (options.revoke === false && !options.relogin) {
    throw new UsageError(
      "--no-revoke requires --relogin (it has no other effect).",
    );
  }

  // `--output` / `--output-format` (#2431), ahead of the short-circuit returns
  // for the same reason as `--strict` below.
  validateOutputOptions(options);

  // `--strict` is checked HERE, ahead of every short-circuit return below
  // (`--list-stored-auth`, `--print-handoff`, `servers/list`, `servers/show`),
  // rather than beside the other method-shaped validations further down. Those
  // returns never reach the lint, so a later check would let
  // `--strict --method servers/list` succeed while silently ignoring a flag
  // documented as tools/list-only — the same "accepted but inert" failure the
  // `--app-info` pairing rejection exists to prevent.
  if (options.strict) {
    if (options.method !== "tools/list") {
      throw new UsageError("--strict requires --method tools/list.");
    }
    // `tools/list --app-info` returns NDJSON straight from `runMethod` and
    // never reaches `emitResult`, where the lint runs. Accepting the pair
    // would hand a CI caller a gate that can never fail.
    if (options.appInfo) {
      throw new UsageError(
        "--strict cannot be combined with --app-info; run tools/list twice, once for each.",
      );
    }
  }

  // `--verify` is checked here for exactly the reason `--strict` is: the
  // short-circuit returns below never reach `runMethod`, so validating further
  // down would let `--verify --method servers/list` succeed while silently
  // ignoring a flag documented as skills-only.
  if (options.verify) {
    if (options.method !== "skills/list" && options.method !== "skills/get") {
      throw new UsageError(
        "--verify requires --method skills/list or --method skills/get.",
      );
    }
  }
  // Same reasoning: a policy flag with no report to apply it to would be
  // accepted and then silently do nothing.
  if (options.requireDigests && !options.verify) {
    throw new UsageError("--require-digests requires --verify.");
  }
  // The skills catalog budget is read only by `verifySkills`, so without
  // `--verify` it bounds nothing — and a job that set it would look bounded
  // when it is not (#2420).
  if (options.skillCatalogMaxSkills !== undefined && !options.verify) {
    throw new UsageError("--skill-catalog-max-skills requires --verify.");
  }
  if (options.skillCatalogMaxBytes !== undefined && !options.verify) {
    throw new UsageError("--skill-catalog-max-bytes requires --verify.");
  }

  // `--load` (#2439) is checked here for the same reason as `--strict`: the
  // short-circuit returns below would otherwise accept it and do nothing.
  const loadBounds = [
    ["--load-concurrency", options.loadConcurrency],
    ["--load-connections", options.loadConnections],
    ["--load-duration", options.loadDuration],
    ["--load-requests", options.loadRequests],
    ["--load-rate", options.loadRate],
    ["--load-scenario", options.loadScenario],
    ["--load-args-file", options.loadArgsFile],
    ["--load-args-random", options.loadArgsRandom],
    ["--load-steps", options.loadSteps],
    ["--load-ramp", options.loadRamp],
    ["--load-step-by", options.loadStepBy],
    ["--load-step-duration", options.loadStepDuration],
    ["--load-stop-on-breach", options.loadStopOnBreach],
    ["--load-interval", options.loadInterval],
    ["--load-warmup", options.loadWarmup],
    ["--load-progress", options.loadProgress],
    ["--load-open-loop", options.loadOpenLoop],
    ["--load-churn", options.loadChurn],
    ["--load-churn-calls", options.loadChurnCalls],
    ["--load-subscribe", options.loadSubscribe],
    ["--load-subscribers", options.loadSubscribers],
    ["--load-subscribe-wait", options.loadSubscribeWait],
    ["--load-workers", options.loadWorkers],
    ["--load-max-error-rate", options.loadMaxErrorRate],
    ["--load-max-p99", options.loadMaxP99],
    ["--load-max-p50", options.loadMaxP50],
    ["--load-max-p95", options.loadMaxP95],
    ["--load-min-throughput", options.loadMinThroughput],
    ["--load-baseline", options.loadBaseline],
    ["--load-max-regression", options.loadMaxRegression],
  ] as const;
  for (const [flag, value] of loadBounds) {
    if (value !== undefined && !options.load) {
      throw loadFlagConflict(`${flag} requires --load.`);
    }
  }
  if (options.load) {
    if (options.method !== "tools/call") {
      throw loadFlagConflict("--load requires --method tools/call.");
    }
    // Each of these shapes a single result; a load run prints a summary.
    if (options.appInfo) {
      throw loadFlagConflict("--load cannot be combined with --app-info.");
    }
    if (options.listStoredAuth || options.printHandoff) {
      throw loadFlagConflict(
        "--load cannot be combined with --list-stored-auth or --print-handoff.",
      );
    }
    // `--output` with `--load` writes one NDJSON line per call (#2838); it
    // has a single format, so `--output-format` has nothing to choose.
    if (options.outputFormat !== undefined) {
      throw loadFlagConflict(
        "--load cannot be combined with --output-format; --output with --load always writes NDJSON, one line per call.",
      );
    }
    // Each worker process would write its own file (#2914).
    if (
      options.output !== undefined &&
      options.loadWorkers !== undefined &&
      options.loadWorkers > 1
    ) {
      throw loadFlagConflict(
        "--load-workers cannot be combined with --output; each worker process would write its own samples.",
      );
    }
    // The scenario names each step's tool and arguments (#2839), so a flag
    // that names them too would be silently overridden.
    if (options.loadScenario !== undefined) {
      const named = [
        ["--tool-name", options.toolName !== undefined],
        ["--tool-arg", Object.keys(options.toolArg ?? {}).length > 0],
        ["--tool-args-json", options.toolArgsJson !== undefined],
        ["--tool-metadata", Object.keys(options.toolMetadata ?? {}).length > 0],
      ] as const;
      for (const [flag, given] of named) {
        if (given) {
          throw loadFlagConflict(
            `--load-scenario cannot be combined with ${flag}; each scenario step names its own tool and arguments.`,
          );
        }
      }
      // A scenario step carries its own `args`; rows would have no step to
      // merge into (#2840).
      if (options.loadArgsFile !== undefined) {
        throw loadFlagConflict(
          "--load-args-file cannot be combined with --load-scenario; put placeholders in each step's args instead.",
        );
      }
    }
    if (options.loadArgsRandom && options.loadArgsFile === undefined) {
      throw loadFlagConflict("--load-args-random requires --load-args-file.");
    }
  }

  // `--advertise-apps` is checked here for the same reason: it shapes the
  // `initialize` handshake, and the short-circuit paths below never open an
  // MCP connection, so accepting it there would silently ignore it.
  if (
    options.advertiseApps &&
    (options.listStoredAuth ||
      options.printHandoff ||
      options.method === "servers/list" ||
      options.method === "servers/show" ||
      isCatalogWriteMethod(options.method))
  ) {
    throw new UsageError(
      "--advertise-apps requires a command that connects to a server; it has no effect with --list-stored-auth, --print-handoff, or a --method servers/* catalog command.",
    );
  }

  // Method-specific inputs (`--tool-name`, `--uri`, `--cursor`, …) are
  // checked here, ahead of the short-circuit returns, for the same reason as
  // `--strict` above: a flag the selected method does not read must fail, not
  // be accepted and ignored (#3073). After the `--load` checks, so a load run
  // keeps its own, more specific conflict messages.
  //
  // An unsupported `--method` is refused first, though (#3133): weighing a
  // flag against a method the CLI cannot run names the flag as the mistake
  // when the method is. `--list-stored-auth` and `--print-handoff` run no
  // method, so they keep ignoring `--method` as they always have.
  if (
    options.method !== undefined &&
    !options.listStoredAuth &&
    !options.printHandoff
  ) {
    assertMethodSupported(options.method);
  }
  assertMethodFlagsApply(options);

  // State-path precedence (getStateFilePath): MCP_INSPECTOR_OAUTH_STATE_PATH →
  // <MCP_STORAGE_DIR>/oauth.json → ~/.mcp-inspector/storage/oauth.json — the
  // same file the web backend writes, so tokens are shared across surfaces.
  const oauthStatePath = getStateFilePath();

  // Short-circuit modes that need no server connection.
  if (options.listStoredAuth) {
    const servers = await readOAuthServers(oauthStatePath);
    const withToken = Object.entries(servers)
      .filter(([, v]) =>
        Boolean(resolveStoredCredentials(v).tokens?.access_token),
      )
      .map(([k]) => k);
    await awaitableLog(
      stringifySafe({ oauthStatePath, storedServerUrls: withToken }) + "\n",
    );
    return { shortCircuit: true };
  }
  if (options.printHandoff) {
    if (!options.serverUrl) {
      throw new UsageError("--print-handoff requires --server-url");
    }
    await awaitableLog(
      stringifySafe(
        buildHandoff(options.serverUrl, oauthStatePath, options.transport),
      ) + "\n",
    );
    return { shortCircuit: true };
  }

  // Validate --method before stored-auth network work (refresh / wait) so a
  // typo or stream method fails locally without burning a token round-trip.
  // Whether a given --method is supported was already checked above, ahead of
  // the method-specific flags (#3133); only its absence is left to refuse.
  if (!options.method) {
    throw new UsageError(
      "Method is required. Use --method to specify the method to invoke.",
    );
  }
  if (options.rename !== undefined && options.method !== "servers/edit") {
    throw new UsageError("--rename is only valid with --method servers/edit.");
  }

  // Catalog add / edit / remove (#2433) — no MCP connection. Resolves its own
  // writable catalog path, since the positional target / --server-url here
  // describe the entry being written, not an ad-hoc server to connect to.
  if (isCatalogWriteMethod(options.method)) {
    const written = await runCatalogWrite(options.method, {
      server: options.server,
      rename: options.rename,
      catalog: options.catalog,
      config: options.config,
      target: targetArgs,
      transport: options.transport,
      serverUrl: options.serverUrl,
      cwd: options.cwd,
      env: options.e,
      headers: options.header as Record<string, string> | undefined,
      protocolEra: options.protocolEra,
      dpop: options.dpop === true,
    });
    await writeFormattedResult(
      written,
      options.format === "json" ? "json" : "text",
    );
    return { shortCircuit: true };
  }

  // Honour MCP_CATALOG_PATH only when no other source is named. Applying it
  // unconditionally meant a homespace that exports the env var could never run
  // `--server-url …` (#1573) or `--config <file>` (#3021): serverSourceConflict
  // rejects catalog + ad-hoc and catalog + config.
  const adHoc =
    targetArgs.length > 0 ||
    Boolean(options.transport) ||
    Boolean(options.serverUrl?.trim());

  const serverOptions = {
    catalogPath: resolveCatalogPath({
      catalog: options.catalog?.trim(),
      config: options.config,
      adHoc,
    }),
    configPath: options.config?.trim() || undefined,
    target: targetArgs.length > 0 ? targetArgs : undefined,
    transport: options.transport,
    serverUrl: options.serverUrl,
    cwd: options.cwd,
    env: options.e,
    // `--header` is merged into the resolved server's settings (overriding any
    // file-level headers); file timeouts/OAuth are preserved. See #1482.
    headers: options.header as Record<string, string> | undefined,
    // `--protocol-era` feeds `settings.protocolEra` the same way, so an ad-hoc
    // launch can pick a non-legacy era without an mcp.json entry (#2208).
    protocolEra: options.protocolEra,
    // `--skill-catalog-max-*` feed the per-server skills catalog budget the
    // web sets in Server Settings, read by `verifySkills` (#2420).
    skillCatalogMaxSkills: options.skillCatalogMaxSkills,
    skillCatalogMaxBytes: options.skillCatalogMaxBytes,
    // `--dpop` turns on `oauth.dpop` the same way, so an ad-hoc `--server-url`
    // run can opt in without an mcp.json entry (#3193).
    dpop: options.dpop === true,
  };

  // Catalog list / show — no MCP connection. Run before stored-auth refresh so
  // a catalog-only command never triggers a token round-trip it won't use.
  if (options.method === "servers/list") {
    const servers = await listServerEntries(serverOptions);
    await writeFormattedResult(
      { servers },
      options.format === "json" ? "json" : "text",
    );
    return { shortCircuit: true };
  }
  if (options.method === "servers/show") {
    if (!options.server?.trim()) {
      throw new UsageError(
        "servers/show requires --server <name> to select a catalog entry.",
      );
    }
    const server = await showServerEntry(options.server, serverOptions);
    await writeFormattedResult(
      server,
      options.format === "json" ? "json" : "text",
    );
    return { shortCircuit: true };
  }

  if (options.waitForAuth !== undefined || options.useStoredAuth) {
    if (!options.serverUrl) {
      throw new UsageError(
        `${options.waitForAuth !== undefined ? "--wait-for-auth" : "--use-stored-auth"} requires --server-url`,
      );
    }
    // Read the OAuth state file directly so the lookup is normalised the same
    // way the web inspector wrote it (`new URL().href`), and so `--wait-for-
    // auth` sees fresh on-disk state on each poll. When a `refresh_token` is
    // stored, the CLI runs the SDK refresh grant and injects the fresh access
    // token (persisting the rotation) rather than blindly injecting a possibly-
    // stale stored access token (#1665) — the stored blob carries no expiry, so
    // the refresh token is the durable credential. Without a refresh token it
    // falls back to injecting the stored access token; a stale one surfaces as
    // HTTP 401 → exit 3 (auth_required).
    let token: string;
    if (options.waitForAuth !== undefined) {
      token = await waitForStoredToken(
        options.serverUrl,
        oauthStatePath,
        options.waitForAuth,
      );
    } else {
      const servers = await readOAuthServers(oauthStatePath);
      const stored = findStoredServerState(servers, options.serverUrl);
      const storedTokens = stored
        ? resolveStoredCredentials(stored.state).tokens
        : undefined;
      if (storedTokens?.refresh_token) {
        const storedAccess = storedTokens.access_token;
        try {
          token = await refreshStoredAuthToken(
            options.serverUrl,
            oauthStatePath,
            {
              // A warning, not the result — `--quiet` drops it, as it does
              // every other advisory line (#2435, #2846).
              ...(options.quiet === true && { warn: discardWarning }),
              oauthDebug: options.oauthDebug === true,
              ...(options.header && {
                headers: options.header as Record<string, string>,
              }),
            },
          );
        } catch (err) {
          // A failed refresh (transient auth-server hiccup, missing client
          // info) shouldn't turn a previously-working invocation into a hard
          // failure when a still-usable access token is also on disk — fall
          // back to injecting it (a genuinely stale one surfaces as HTTP 401 →
          // exit 3, the same as without a refresh token). With no stored access
          // token to fall back on, the refresh error stands.
          if (!storedAccess) throw err;
          token = storedAccess;
        }
      } else {
        const found = findStoredToken(servers, options.serverUrl);
        if (!found) {
          const key = normalizeServerUrl(options.serverUrl);
          const storedKeys = Object.keys(servers);
          throw new CliExitCodeError(
            EXIT_CODES.AUTH_REQUIRED,
            `No stored OAuth token for ${key} in ${oauthStatePath}. Complete the OAuth flow in the web inspector first.` +
              (storedKeys.length > 0
                ? ` Stored keys: ${storedKeys.join(", ")}.`
                : ""),
            { code: "no_stored_token", url: options.serverUrl },
          );
        }
        token = found;
      }
    }
    serverOptions.headers = {
      ...(serverOptions.headers ?? {}),
      Authorization: `Bearer ${token}`,
    };
  }

  // Shared with the TUI: resolves the catalog/config source (or ad-hoc target),
  // enforces the conflict matrix, and lifts disk headers/timeouts/OAuth into
  // per-server settings. `--server` selects one when the file has several.
  const entries = await loadServerEntries(serverOptions);
  const selected = selectServerEntry(entries, options.server);
  const serverConfig = selected.config;
  // Ad-hoc invocations get a default connect timeout so a black-holed host
  // fails fast; catalog/config runs keep their file-level timeout unless
  // `--connect-timeout` is passed explicitly.
  const serverSettings = withConnectTimeout(
    selected.settings,
    options.connectTimeout ?? (adHoc ? DEFAULT_CONNECT_TIMEOUT_MS : undefined),
  );

  if (
    options.appInfo &&
    options.method !== "tools/call" &&
    options.method !== "tools/list"
  ) {
    throw new UsageError(
      "--app-info requires --method tools/call (with --tool-name) or --method tools/list.",
    );
  }

  // NOTE: `--strict`'s validations are deliberately NOT here — they run before
  // the short-circuit returns further up, so a `servers/*` invocation cannot
  // accept the flag and ignore it.

  // --tool-args-json passes arguments verbatim with no key=value coercion (so
  // `"012"` stays a string and nested objects work without shell escaping).
  // --tool-arg stays raw text here (#3075): runMethod / the load engine type
  // each value by the tool's inputSchema once they have looked the tool up.
  const toolArgText =
    options.toolArg && Object.keys(options.toolArg).length > 0
      ? options.toolArg
      : undefined;
  let toolArg: Record<string, JsonValue> | undefined;
  if (options.toolArgsJson !== undefined) {
    if (toolArgText) {
      throw new UsageError(
        "--tool-args-json cannot be combined with --tool-arg; pick one.",
      );
    }
    let parsed: unknown;
    try {
      parsed = parseJsonExact(options.toolArgsJson);
    } catch (e) {
      // "Passed verbatim" includes the digits of an integer (#3068).
      if (e instanceof ImpreciseJsonIntegerError) {
        throw new UsageError(`Invalid --tool-args-json: ${e.message}`, {
          cause: e,
        });
      }
      throw new UsageError(
        `--tool-args-json is not valid JSON: ${e instanceof Error ? e.message : String(e)}`,
        { cause: e },
      );
    }
    if (
      parsed === null ||
      typeof parsed !== "object" ||
      Array.isArray(parsed)
    ) {
      throw new UsageError("--tool-args-json must be a JSON object.");
    }
    // Valid JSON syntax is not sendable JSON: `1e400` parses to `Infinity`,
    // which `JSON.stringify` writes as `null`, so the tool would receive a
    // value the user never typed (#3067). Worded after mcpdo's message and,
    // like `--tool-arg`'s, never echoes the value — it can carry a credential.
    if (!isSerializableJson(parsed)) {
      throw new UsageError(
        "Invalid --tool-args-json: numbers must be finite. A literal like 1e400 overflows to Infinity, which has no JSON representation (it would silently reach the tool as null).",
      );
    }
    toolArg = parsed as Record<string, JsonValue>;
  }

  // A reversed `{{rand:9-1}}` in a flag argument fails here, before anything
  // connects, rather than on every call (#2840).
  // (The two are mutually exclusive, so at most one is set.)
  if (options.load) {
    assertLoadArgsTemplate(toolArgText ?? toolArg, "--tool-arg");
  }

  const methodArgs: MethodArgs & { method: string } = {
    method: options.method,
    toolName: options.toolName,
    toolArg,
    toolArgText,
    uri: options.uri,
    promptName: options.promptName,
    promptArgs: options.promptArgs,
    logLevel: options.logLevel,
    // `--metadata`/`--tool-metadata` values are parsed as JSON, and `_meta`
    // takes any JSON — so they go through unflattened (#1910). They used to be
    // squeezed through `metaValueToString`, which sent `{"a":1}` as the
    // *string* `'{"a":1}'`.
    metadata: options.metadata,
    toolMeta: options.toolMetadata,
    appInfo: options.appInfo === true,
    advertiseApps: options.advertiseApps === true,
    strict: options.strict === true,
    verify: options.verify === true,
    requireDigests: options.requireDigests === true,
    cursor: options.cursor,
    eventName: options.eventName,
    eventArgs: options.eventArg,
    format: options.format,
    quiet: options.quiet === true,
    output: options.output,
    outputFormat: options.outputFormat,
  };

  // Separate from `resolveLoadOptions`: these grade a finished run rather than
  // bound it. `undefined` when neither flag is set (#2745).
  const loadThresholds = resolveLoadThresholds({
    maxErrorRate: options.loadMaxErrorRate,
    maxP50Ms: options.loadMaxP50,
    maxP95Ms: options.loadMaxP95,
    maxP99Ms: options.loadMaxP99,
    minThroughput: options.loadMinThroughput,
  });
  // `--load-baseline` (#2910): read now, before anything connects, so a bad
  // path or a file that is not a summary fails without running the load.
  const loadBaseline = resolveLoadBaseline({
    baseline: options.loadBaseline,
    maxRegressionPct: options.loadMaxRegression,
  });

  return {
    loadThresholds,
    ...(loadBaseline && { loadBaseline }),
    serverConfig,
    serverSettings,
    methodArgs,
    clientConfigPath: options.clientConfig,
    clientId: options.clientId,
    clientSecret: options.clientSecret,
    clientMetadataUrl: options.clientMetadataUrl,
    callbackUrl: options.callbackUrl,
    storedAuthOnly: options.storedAuthOnly === true,
    relogin: options.relogin === true,
    // Commander's `--no-revoke` defaults this to true; only an explicit
    // `--no-revoke` makes it false.
    revoke: options.revoke !== false,
    oauthDebug: options.oauthDebug === true,
    ...(options.load && {
      load: resolveCliLoadOptions(options, loadThresholds),
    }),
  };
}

/**
 * Refuse a `--method` the one-shot CLI cannot run. Called ahead of the
 * method-specific flag checks (#3133), so the unsupported method is what the
 * error names rather than a flag weighed against it.
 */
function assertMethodSupported(method: string): void {
  if (!isCatalogMethod(method) && !isOneShotMethod(method)) {
    throw new UsageError(
      `Unsupported method: ${method}. Supported --cli methods: ${[...ONE_SHOT_METHODS, ...CATALOG_METHODS].join(", ")}.`,
    );
  }
}

/**
 * A `--load` flag combination the CLI refuses, under the envelope code mcpdo
 * uses for the same mistakes (#2834), so a script can branch on one code
 * whichever CLI it drove. Still exit 1, as before.
 */
function loadFlagConflict(message: string): CliExitCodeError {
  return new CliExitCodeError(EXIT_CODES.USAGE, message, {
    code: LOAD_FLAG_CONFLICT,
  });
}

/**
 * {@link resolveLoadOptions}, with its one refusal (`--load-connections`
 * above `--load-concurrency`) raised as a {@link loadFlagConflict}. The engine
 * only ever throws an `Error` there.
 */
function resolveCliLoadOptions(
  options: {
    loadConcurrency?: number;
    loadConnections?: number;
    loadDuration?: number;
    loadRequests?: number;
    loadRate?: number;
    loadScenario?: string;
    loadArgsFile?: string;
    loadArgsRandom?: boolean;
    loadSteps?: number[];
    loadRamp?: LoadRamp;
    loadStepBy?: LoadStepBy;
    loadStepDuration?: number;
    loadStopOnBreach?: boolean;
    loadInterval?: number;
    loadWarmup?: number;
    loadProgress?: number;
    loadOpenLoop?: boolean;
    loadChurn?: boolean;
    loadChurnCalls?: number;
    loadSubscribe?: string;
    loadSubscribers?: number;
    loadSubscribeWait?: number;
    loadWorkers?: number;
    quiet?: boolean;
  },
  thresholds: LoadThresholds | undefined,
): LoadOptions {
  // Stages (#2841) first: their refusals are flag conflicts, which should not
  // wait on reading a file.
  let stages: ReturnType<typeof resolveLoadStages>;
  try {
    stages = resolveLoadStages({
      steps: options.loadSteps,
      ramp: options.loadRamp,
      stepBy: options.loadStepBy,
      stepDurationSec: options.loadStepDuration,
      stopOnBreach: options.loadStopOnBreach,
      thresholds,
      concurrency: options.loadConcurrency,
      rate: options.loadRate,
      durationSec: options.loadDuration,
      requests: options.loadRequests,
    });
  } catch (err) {
    throw loadFlagConflict((err as Error).message);
  }
  // Read before anything connects; a bad file is a usage error of its own
  // (`load_scenario_invalid`, `load_args_invalid`), so neither is folded into
  // the conflict below.
  const scenario =
    options.loadScenario !== undefined
      ? readLoadScenarioFile(options.loadScenario)
      : undefined;
  const argRows =
    options.loadArgsFile !== undefined
      ? {
          rows: readLoadArgsFile(options.loadArgsFile),
          order: options.loadArgsRandom
            ? ("random" as const)
            : ("sequential" as const),
        }
      : undefined;
  try {
    return resolveLoadOptions({
      concurrency: options.loadConcurrency,
      connections: options.loadConnections,
      durationSec: options.loadDuration,
      requests: options.loadRequests,
      rate: options.loadRate,
      scenario,
      argRows,
      stages,
      intervalSec: options.loadInterval,
      warmupSec: options.loadWarmup,
      openLoop: options.loadOpenLoop,
      churn: options.loadChurn,
      churnCalls: options.loadChurnCalls,
      subscribe: options.loadSubscribe,
      subscribers: options.loadSubscribers,
      subscribeWaitSec: options.loadSubscribeWait,
      workers: options.loadWorkers,
      // Progress is on by default and `--quiet` turns it off (#2838).
      ...(options.quiet !== true && {
        progressSec: options.loadProgress ?? DEFAULT_LOAD_PROGRESS_SEC,
      }),
    });
  } catch (err) {
    throw loadFlagConflict((err as Error).message);
  }
}

/**
 * The spawner for `--load-workers` (#2914): this same command, re-run as a
 * child process without `--load-workers`. Normally that is this process's
 * own entry and arguments — the CLI bin, or the launcher with its `--cli`
 * — so a worker starts exactly as its parent did. `invocationArgs` (what
 * `runCli` was handed) are used only with {@link LOAD_WORKER_ENTRY_ENV},
 * which in-process tests set because their process's entry is the runner.
 */
function forkSelfAsLoadWorker(
  invocationArgs: string[],
  count: number,
): (index: number) => LoadWorkerHandle {
  const override = process.env[LOAD_WORKER_ENTRY_ENV];
  const entry = override ?? process.argv[1]!;
  const args = workerArgv(override ? invocationArgs : process.argv.slice(2));
  return (index) => forkLoadWorker(entry, args, index, count);
}

/**
 * A `--load-workers` worker process (#2914): its share of the run, stopped
 * by its parent or by its own Ctrl+C, with its summary and raw stats sent
 * to the parent instead of printed.
 */
async function runLoadShard(
  inspectorClient: InspectorClient,
  args: MethodArgs,
  load: LoadOptions,
  shard: { index: number; count: number },
): Promise<void> {
  const options = shardLoadOptions(load, shard.index, shard.count);
  await withLoadInterrupt(
    (interrupt) =>
      runAsLoadWorker(processWorkerPort(), (worker) =>
        runLoadOrFanout(inspectorClient, args, options, {
          signal: AbortSignal.any([interrupt, worker.signal]),
          parseToolArgValue,
          ...(options.progressMs !== undefined && {
            progress: { everyMs: options.progressMs, emit: worker.progress },
          }),
          observe: worker.observe,
        }),
      ),
    { quiet: true },
  );
}

/**
 * Print a `--load` summary (#2838 item 7): the readable text summary for
 * `--format text`, or when no `--format` was given and stdout is a terminal;
 * the `{ "result": … }` envelope for `--format json`; and, when no `--format`
 * was given and stdout is not a terminal — a pipe, a file, a script — the
 * pretty-printed JSON it has always been, so scripts that read it keep
 * working.
 */
async function writeLoadSummary(
  summary: LoadSummary,
  format: OutputFormat | undefined,
): Promise<void> {
  if (format === "json") return writeFormattedResult(summary, "json");
  if (format === "text" || process.stdout.isTTY === true) {
    const style = styleFromOpts({ format: "text" });
    // The summary carries server-controlled text (tool-error text, thrown
    // messages, a scenario's names). Sanitized before styling, as mcpdo does,
    // so none of it reaches the terminal as an escape sequence.
    const safe = sanitizeDeep(summary);
    await awaitableLog(`${formatLoadSummaryHuman(safe, style)}\n`);
    return;
  }
  await writeFormattedResult(summary, "text");
}

/**
 * One `--load` progress line on stderr (#2838). Written directly rather
 * than through the awaited writer: a progress report is advisory, and the
 * run must not wait on stderr between calls.
 */
function writeLoadProgress(progress: LoadProgress): void {
  // Advisory: while a slow reader has stderr backed up, skip the line
  // rather than queue it, so a long run cannot grow the buffer unbounded.
  if (process.stderr.writableNeedDrain) return;
  process.stderr.write(`${formatLoadProgress(progress)}\n`);
}

/**
 * Stands in for `console.warn` during a `--quiet` run (see `parseArgs`), and
 * for the refusal-warning sink of the stored-auth refresh (#2846).
 */
function discardWarning(): void {}

export async function runCli(argv?: string[]): Promise<void> {
  // Restored in `finally`, so a `--quiet` run cannot leave `console.warn`
  // muted for whatever else shares the process — the launcher imports
  // `runCli` as a module, and so does the in-process test runner.
  const warn = console.warn;
  try {
    await runParsedCli(argv);
  } finally {
    if (console.warn === discardWarning) console.warn = warn;
  }
}

async function runParsedCli(argv?: string[]): Promise<void> {
  const parsed = await parseArgs(argv ?? process.argv);
  // `--list-stored-auth` / `--print-handoff` already wrote their output.
  if (parsed.shortCircuit) return;
  const {
    serverConfig,
    serverSettings,
    methodArgs,
    clientConfigPath,
    clientId,
    clientSecret,
    clientMetadataUrl,
    callbackUrl,
    storedAuthOnly,
    relogin,
    revoke,
    oauthDebug,
    load,
    loadThresholds,
    loadBaseline,
  } = parsed;
  const clientConfig = await loadRunnerClientConfig({ clientConfigPath });
  // A bad --callback-url / MCP_OAUTH_CALLBACK_URL is a *usage* error, but its
  // messages contain "OAuth", which the exit-code heuristic (error-handler.ts)
  // would otherwise classify as AUTH_REQUIRED (exit 3) — telling an automated
  // caller to kick the auth flow instead of fixing the flag. So pin the
  // class here, with the `usage` code every bad flag value carries (#3138).
  let callbackUrlConfig: RunnerOAuthCallbackConfig;
  try {
    callbackUrlConfig = parseRunnerOAuthCallbackUrl(callbackUrl);
  } catch (err) {
    throw new UsageError(err instanceof Error ? err.message : String(err));
  }
  await callMethod(
    serverConfig,
    serverSettings,
    methodArgs,
    clientConfig,
    {
      clientId,
      clientSecret,
      clientMetadataUrl,
    },
    callbackUrlConfig,
    // A `--load-workers` worker (#2914) never starts a login: its parent
    // connected first, and N workers must not open N browsers.
    storedAuthOnly === true || readLoadShard() !== undefined,
    relogin === true,
    revoke !== false,
    oauthDebug === true,
    load,
    loadThresholds,
    loadBaseline,
    (argv ?? process.argv).slice(2),
  );
}
