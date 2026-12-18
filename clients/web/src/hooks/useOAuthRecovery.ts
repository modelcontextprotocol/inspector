/**
 * OAuth recovery for the web client: the re-auth banner, the redirect to the
 * authorization server and the `/oauth/callback` resume, plus the
 * command-scoped step-up recovery other hooks route through. See the comment
 * on `useOAuthRecovery` below.
 */

import type { Dispatch, SetStateAction } from "react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { RefObject } from "react";
import { notifications } from "@mantine/notifications";
import type { InspectorClient } from "@inspector/core/mcp/index.js";
import type { TypedEvent } from "@inspector/core/mcp/inspectorClientEventTarget.js";
import type {
  ConnectionStatus,
  InspectorServerSettings,
  MCPServerConfig,
  ServerEntry,
} from "@inspector/core/mcp/types.js";
import { DEFAULT_PROTOCOL_ERA } from "@inspector/core/mcp/types.js";
import type { FetchRequestLogState } from "@inspector/core/mcp/state/fetchRequestLogState.js";
import {
  formatOAuthFailureDetail,
  generateOAuthErrorDescription,
  parseOAuthCallbackParams,
  parseOAuthState,
} from "@inspector/core/auth/index.js";
import type { InspectorClientStorage } from "@inspector/core/mcp/sessionStorage.js";
import { AuthRecoveryRequiredError } from "@inspector/core/auth/challenge.js";
import type { TokenRevocationOutcome } from "@inspector/core/auth/revocation.js";
import type {
  AuthChallenge,
  AuthChallengeReason,
} from "@inspector/core/auth/challenge.js";
import { findIssuerBindingFailure } from "@inspector/core/auth/issuerBinding.js";
import {
  emaStepUpFailureMessage,
  emaStepUpInProgressMessage,
  emaStepUpSuccessMessage,
} from "@inspector/core/auth/oauthUx.js";
import { isEmaClientNotConfiguredError } from "@inspector/core/auth/ema/clientConfigError.js";
import { reportTerminalInsecureTokenEndpoint as reportTerminalInsecureTokenEndpointNotice } from "../lib/insecureTokenEndpointNotice";
import type { OAuthDetails } from "../components/groups/ConnectionInfoContent/ConnectionInfoContent";
import { oauthDetailsFromConnectionState } from "../components/groups/ConnectionInfoContent/oauthDetailsFromConnectionState";
import { getWebRemoteOAuthStorage } from "../lib/remoteOAuthStorage";
import { getWebProxiedFetch } from "../lib/webProxiedFetch";
import { clearServerOAuthState } from "../lib/clearServerOAuthState";
import { resolveOAuthClearIdentity } from "../utils/oauthClearKey";
import { getAuthToken } from "../lib/authToken";
import { BrowserSessionFetchLogStorage } from "../lib/fetchLogSessionStorage";
import {
  isBrowserTabVisible,
  onBrowserTabVisible,
} from "../lib/browserTabVisibility";
import {
  applyOAuthResumeUi,
  buildTabUiSnapshot,
  clearOAuthResumeSnapshot,
  clearOwnOAuthResumeSnapshot,
  consumeOAuthResumeSnapshot,
  oauthResumeInsufficientScopeMessage,
  oauthResumeToastMessage,
  writeOAuthResumeSnapshot,
  type OAuthResumeAuthKind,
} from "../lib/oauthResume";
import { isOAuthCallbackPathname } from "../lib/oauthCallbackPath";
import { INSPECTOR_SERVERS_TAB } from "../utils/inspectorTabs";
import type { PendingReauth } from "../utils/pendingReauth";
import { useValueChange } from "./useValueChange";
import {
  authRecoveryRestoredMessage,
  authRecoveryAbandonedMessage,
  authRecoveryRetryFailedMessage,
  isReAuthBannerReason,
  issuerBindingFailureCopy,
  lostAuthorizationStateActionLabel,
  oauthPreRedirectToastCopy,
  oauthResumeAbandonedMessage,
  reAuthBannerMessage,
  type OAuthPreRedirectContext,
  type OAuthRecoverySource,
} from "../utils/oauthUx";
import {
  isEmaStepUp,
  isStepUpConfirmation,
  type PendingStepUp,
  type StepUpSource,
} from "../utils/stepUp";
import type { SessionRef } from "./useSessionRef";
import type { TabUiState, TabUiStateSetters } from "./useTabUiState";
import { errorMessage } from "../utils/errorFormat";
import { connectErrorOf, type ConnectError } from "../utils/connectError";
import { isProtocolVersionRefusal } from "../utils/protocolEraMismatch";
import { redactUrlsInText } from "@inspector/core/mcp/fetchTracking.js";
import {
  TOAST_AUTOCLOSE_LONG_MS,
  TOAST_AUTOCLOSE_MEDIUM_MS,
  TOAST_AUTOCLOSE_SHORT_MS,
} from "../utils/toasts/toastDurations";

/** The banner raised when a session needs the user to authorize again. */
export interface ReAuthBannerState {
  serverId: string;
  message: string;
  /**
   * `lost_authorization_state` marks the SEP-2352 recovery case (#1808): the
   * callback arrived with no recorded discovery state, so the banner offers
   * "Authorize again", which drops the stale/partial OAuth state before
   * starting a fresh authorization.
   */
  kind?: "lost_authorization_state";
  /**
   * Resolved at the point the banner is raised so `issuerBindingFailureCopy`
   * stays the single source of the `kind → copy` mapping; both fall back to
   * `ReAuthBanner`'s own defaults when absent.
   */
  title?: string;
  actionLabel?: string;
}

/** Everything `prepareOAuthRedirect` needs to hand the browser to the AS. */
export interface PrepareOAuthRedirectArgs {
  serverId: string;
  authKind: OAuthResumeAuthKind;
  authorizationUrl: URL;
  authChallenge?: AuthChallenge;
  recoverySource?: OAuthRecoverySource;
  preRedirectContext?: OAuthPreRedirectContext;
  client?: InspectorClient;
}

/**
 * The only part of the Network log this hook touches: reading the entries to
 * flush before a redirect. Naming that rather than the whole
 * `FetchRequestLogState` states the real dependency, and lets a test supply a
 * plain object instead of casting a partial one through `unknown` — the same
 * shape `useProgressToasts` uses for its slice of `InspectorClient`.
 */
export type FetchRequestSource = Pick<FetchRequestLogState, "getFetchRequests">;

/** The one thing the `/oauth/callback` rebuild needs from the connect path. */
export type SetupClientForServer = (
  server: ServerEntry,
  sessionId?: string,
) => InspectorClient;

/** The subset of a server entry the OAuth clear path reads. */
export interface ClearableServer {
  id: string;
  name: string;
  config: MCPServerConfig;
  /**
   * Read for `oauthRevokeOnClear` (#2144). Optional so a caller that only has
   * the identity fields still type-checks; an absent value means the default,
   * on.
   */
  settings?: InspectorServerSettings;
}

/**
 * The sentence appended to the "OAuth state cleared" toast describing what the
 * RFC 7009 leg did (#2144).
 *
 * Only the two outcomes a user can act on are surfaced. A success is worth
 * saying because the whole point of the feature is invisible otherwise — the
 * local clear looks identical either way. A failure is worth saying because the
 * grant is still live at the authorization server and the user may want to
 * revoke it by hand. The remaining skips ("this server advertises no revocation
 * endpoint", "there were no tokens") describe the status quo and would turn a
 * confirmation into a notice about something that did not need to happen.
 */
export function revocationSuffix(
  outcome: TokenRevocationOutcome | undefined,
): string {
  if (outcome?.status === "revoked") {
    return " The grant was also revoked at the authorization server.";
  }
  if (outcome?.status === "failed") {
    // The detail is a caught revocation/network error's text (#2490).
    return ` Revoking the grant at the authorization server failed (${redactUrlsInText(outcome.detail)}), so it may still be valid there.`;
  }
  return "";
}

export interface UseOAuthRecoveryOptions {
  /** The stable session mirror from `useSessionRef` (#2129). */
  sessionRef: SessionRef;
  servers: ServerEntry[];
  activeServerId: string | undefined;
  inspectorClient: InspectorClient | null;
  connectionStatus: ConnectionStatus;
  /** Captured into the resume snapshot so the callback restores the shell. */
  activeTab: string;
  ui: TabUiState;
  setUi: TabUiStateSetters;
  setActiveTab: (next: string) => void;
  /** The live Network log, flushed to session storage before a redirect. */
  fetchLogRef: RefObject<FetchRequestSource | null>;
  /** Handshake telemetry, cleared/started around the callback's reconnect. */
  connectStartRef: RefObject<number | undefined>;
  /**
   * Resolves once `/api/config` has settled. The callback rebuild waits on it
   * for the same reason the connect path does: whether the client may
   * advertise app-rendered elicitation is fixed at construction.
   */
  initialConfigSettledRef: RefObject<{ promise: Promise<void> } | null>;
  /**
   * Rebuilds the client for the server that started the flow. Injected through
   * a ref rather than as a value because it is declared *after* this hook runs
   * (it reads `onBeforeOAuthRedirect` and `sessionStorageAdapter` from the
   * return below), and it is only ever read from an effect.
   */
  setupClientForServerRef: RefObject<SetupClientForServer | null>;
  setActiveServerId: (id: string | undefined) => void;
  /** Red-borders a server in the list (#1621). */
  setFailedServerId: (id: string | undefined) => void;
  /** Puts the reason for a failed connect on that server's card (#3305). */
  setConnectError: (error: ConnectError | undefined) => void;
  /** Drops the in-flight result panels when the resume snapshot is applied. */
  clearResultPanels: () => void;
  /**
   * Routes a step-up failure/cancellation to the panel that issued the
   * command. A no-op for the sources with no panel (`app`, `ambient`).
   */
  setSourceScopedError: (source: StepUpSource, message: string) => void;
}

export interface OAuthRecovery {
  /** Shared OAuth runtime store (`oauth.json` via `/api/storage/oauth`). */
  webOAuthStorage: ReturnType<typeof getWebRemoteOAuthStorage>;
  /** Backend session storage carrying the Network log across the redirect. */
  sessionStorageAdapter: InspectorClientStorage;
  onBeforeOAuthRedirect: (authorizationUrl: URL) => void;
  prepareOAuthRedirect: (args: PrepareOAuthRedirectArgs) => void;
  reAuthBanner: ReAuthBannerState | null;
  /**
   * The raw state setter, functional form included. Consumers need the updater
   * to clear a banner **only when it belongs to the server they are reporting
   * on** — these paths are asynchronous, so a late continuation for server A
   * must not erase a banner server B raised in the meantime.
   */
  setReAuthBanner: Dispatch<SetStateAction<ReAuthBannerState | null>>;
  /**
   * Drops the banner and both pending-OAuth slots. Called from the session
   * reset, which runs on every disconnect: an unanswered step-up prompt or a
   * deferred recovery belongs to the session that raised it.
   */
  resetOAuthRecoveryState: () => void;
  pendingStepUp: PendingStepUp | null;
  handleStepUpAuthorize: () => Promise<void>;
  handleStepUpCancel: () => void;
  handleCommandScopedAuthRecovery: (
    error: AuthRecoveryRequiredError,
    options: {
      serverId: string;
      source: StepUpSource;
      retryOperation?: () => Promise<unknown>;
    },
  ) => Promise<boolean>;
  runWithCommandAuthRecovery: <T>(
    operation: () => Promise<T>,
    source: StepUpSource,
  ) => Promise<T | undefined>;
  runCommandInBackground: (
    operation: () => Promise<unknown>,
    source: StepUpSource,
    errorTitle?: string,
  ) => void;
  /** OAuth details for the Connection Info modal, live only while connected. */
  connectionInfoOAuth: OAuthDetails | undefined;
  clearServerOAuthAndDisconnect: (server: ClearableServer) => Promise<void>;
  /** Snapshot cleanup plus shell reset when the user explicitly ends a session. */
  finalizeExplicitDisconnect: () => void;
}

/**
 * Everything the web client does to notice that a session's authorization has
 * lapsed and to get it back — the largest single cluster lifted out of
 * `App.tsx` by the phase-2 decomposition (#2153, under #2129/#2126).
 *
 * The cluster is one hook rather than several because its parts share mutable
 * state that has no meaning apart from them: the step-up slot and its retry
 * operation, the deferred-recovery slot, the re-auth banner, and five
 * once-only latches. Splitting it would mean handing those refs across hook
 * boundaries, which is the coupling the extraction exists to remove.
 *
 * **The latches guard real re-entrancy and are not simplifiable.**
 * `oauthCallbackHandledRef` keeps the single-use authorization code to one
 * exchange across the renders the effect needs to wait for `servers` to
 * hydrate; `staleOAuthCheckedRef` keeps the abandoned-redirect check to one
 * run per load; `oauthResumeUiAppliedRef` keeps the restored shell from being
 * re-applied over the user's own navigation; `reauthResumeInProgressRef` and
 * `stepUpAuthorizeInProgressRef` keep two concurrent triggers (a tab-visible
 * event and a reconnect, a double-click) from starting the same authorization
 * twice. Several of them are also what makes StrictMode's effect replay a
 * no-op rather than a second token exchange.
 *
 * Direction is one-way: this hook reads the session through `sessionRef` and
 * calls back into `App.tsx` only through the callbacks it is handed. It never
 * drives a connect — the connect path consumes `prepareOAuthRedirect`,
 * `onBeforeOAuthRedirect` and `sessionStorageAdapter` from here, not the
 * reverse.
 */
export function useOAuthRecovery({
  sessionRef,
  servers,
  activeServerId,
  inspectorClient,
  connectionStatus,
  activeTab,
  ui,
  setUi,
  setActiveTab,
  fetchLogRef,
  connectStartRef,
  initialConfigSettledRef,
  setupClientForServerRef,
  setActiveServerId,
  setFailedServerId,
  setConnectError,
  clearResultPanels,
  setSourceScopedError,
}: UseOAuthRecoveryOptions): OAuthRecovery {
  const [pendingStepUp, setPendingStepUp] = useState<PendingStepUp | null>(
    null,
  );
  const pendingStepUpRetryRef = useRef<(() => Promise<unknown>) | null>(null);
  const [reAuthBanner, setReAuthBanner] = useState<ReAuthBannerState | null>(
    null,
  );
  const [pendingReauth, setPendingReauth] = useState<PendingReauth | null>(
    null,
  );
  const reauthResumeInProgressRef = useRef(false);
  const stepUpAuthorizeInProgressRef = useRef(false);
  // One-shot guard for the `/oauth/callback` handler below. The effect waits
  // for the async `servers` list to hydrate, so it can run on more than one
  // render; this ref ensures the token exchange fires exactly once per load.
  const oauthCallbackHandledRef = useRef(false);
  const staleOAuthCheckedRef = useRef(false);
  /** Guards against applying the same OAuth resume snapshot more than once per load. */
  const oauthResumeUiAppliedRef = useRef(false);

  // This hook owns the two pending-OAuth slots, so it is also what mirrors
  // them into the session ref (#2153) — `useSessionRef` deliberately does not
  // take them. Declared first so every effect below reads the current pair,
  // which is the order that held when App.tsx wrote them.
  useEffect(() => {
    sessionRef.current.pendingStepUp = pendingStepUp;
    sessionRef.current.pendingReauth = pendingReauth;
  });

  // Both slots are server-scoped, so switching servers has to clear whichever
  // one belongs to the server we just left. Adjusted **during render** rather
  // than in an effect: an effect only runs after the commit, so the frame that
  // shows the new server would still paint the previous server's re-auth
  // banner or step-up prompt — a modal-grade authorization affordance attached
  // to the wrong server (#2223). `activeServerId` is a primitive, so it is
  // referentially stable across renders that mean "no change", which is what
  // `useValueChange`'s `Object.is` comparison requires. The previous value is
  // read from the updater argument rather than from `sessionRef.current`,
  // keeping the callback pure — a render can be replayed or abandoned, so it
  // must not depend on external mutable state.
  useValueChange(activeServerId, () => {
    setPendingReauth((current) =>
      current && current.serverId !== activeServerId ? null : current,
    );
    setPendingStepUp((current) =>
      current && current.serverId !== activeServerId ? null : current,
    );
  });

  /**
   * Opens the step-up prompt, or refuses when one is already up.
   *
   * The retry is installed here rather than by the caller because it belongs
   * to the prompt and must be written in the same synchronous step that opens
   * it (#2237). Two things follow, and both are load-bearing:
   *
   * - A **refused** prompt installs nothing, so a command that was just told
   *   it cannot start does not replace the open prompt's operation (#2165).
   * - An **ambient** prompt passes `null` and so *overwrites* whatever the
   *   previous prompt left in the ref. Nothing else has to clear it: the paths
   *   that drop the slot as a consequence of something else — the
   *   server-switch reset, `resetOAuthRecoveryState` on disconnect — can leave
   *   a stale closure behind, because the only thing that reads it is
   *   `handleStepUpAuthorize`, which needs a prompt, and every prompt comes
   *   through here. Clearing it from an effect instead would race: an async
   *   continuation can open a prompt and install its retry before a previous
   *   commit's passive effect flushes, and that effect's stale
   *   `pendingStepUp === null` snapshot would then delete the new prompt's
   *   retry (Copilot on #2237).
   */
  const trySetPendingStepUp = useCallback(
    (
      next: PendingStepUp,
      retryOperation: (() => Promise<unknown>) | null,
    ): boolean => {
      if (sessionRef.current.pendingStepUp !== null) {
        notifications.show({
          title: "Step-up authorization in progress",
          message:
            "Complete or cancel the current step-up prompt before starting another.",
          color: "yellow",
          autoClose: TOAST_AUTOCLOSE_MEDIUM_MS,
        });
        return false;
      }
      setPendingStepUp(next);
      pendingStepUpRetryRef.current = retryOperation;
      return true;
    },
    [sessionRef],
  );

  /**
   * Report a terminal token-endpoint refusal (#2280) and clear any re-auth banner.
   *
   * Every arm goes through this rather than calling the notice helper directly.
   * The banner clear is not incidental: a banner left from an *earlier* failure
   * carries a Re-authenticate button that is just as dead as the one this
   * change removes, and the user cannot tell which failure it belongs to. Round
   * 4 fixed that for one arm by hand; wrapping it is what stops the next arm
   * from omitting it.
   *
   * Returns whether the error was claimed, so callers keep their fall-through.
   */
  const reportTerminalInsecureTokenEndpoint = useCallback(
    (
      err: unknown,
      serverId: string | undefined,
      serverName?: string,
    ): boolean =>
      reportTerminalInsecureTokenEndpointNotice({
        err,
        serverId,
        serverName,
        setReAuthBanner,
      }),
    [setReAuthBanner],
  );

  const showReAuthBanner = useCallback(
    (
      serverId: string,
      detail?: unknown,
      options?: { reason?: AuthChallengeReason },
    ) => {
      const server = sessionRef.current.servers.find((s) => s.id === serverId);
      // The terminal token-endpoint refusal (#2280). The SDK rethrows `InsecureTokenEndpointError` instead
      // of retrying, so the banner's "Re-authenticate" could only fail the same
      // way. Claimed here, at the single funnel every re-auth banner goes
      // through, rather than at each of its call sites — a new caller then gets
      // the right behavior by default instead of by remembering.
      if (reportTerminalInsecureTokenEndpoint(detail, serverId, server?.name)) {
        return;
      }
      const message = reAuthBannerMessage({
        serverName: server?.name,
        detail:
          detail !== undefined
            ? redactUrlsInText(formatOAuthFailureDetail(detail))
            : undefined,
      });
      const reason = options?.reason;
      if (reason !== undefined && !isReAuthBannerReason(reason)) {
        notifications.show({
          title: "Authorization required",
          message,
          color: "yellow",
          autoClose: false,
        });
        return;
      }
      setReAuthBanner({
        serverId,
        message,
      });
    },
    [sessionRef, reportTerminalInsecureTokenEndpoint],
  );

  /** Clears pending OAuth resume state — explicit user disconnect only. */
  const clearOAuthResumeOnExplicitDisconnect = useCallback(() => {
    clearOAuthResumeSnapshot();
    oauthResumeUiAppliedRef.current = false;
  }, []);

  /** Snapshot cleanup plus shell reset when the user explicitly ends a session. */
  const finalizeExplicitDisconnect = useCallback(() => {
    clearOAuthResumeOnExplicitDisconnect();
    setActiveTab(INSPECTOR_SERVERS_TAB);
  }, [clearOAuthResumeOnExplicitDisconnect, setActiveTab]);

  // Keyed by the client the read was made through, so a new session never
  // shows the previous one's details while its own first read is still in
  // flight: until it settles the answer is "unknown", which reads as
  // undefined. That matters beyond the panel — the header offers Clear OAuth
  // on this value, and a stale access token would offer it for a server with
  // nothing stored (#3065, Copilot).
  const [
    connectionInfoOAuthWhenConnected,
    setConnectionInfoOAuthWhenConnected,
  ] = useState<
    { client: InspectorClient; details: OAuthDetails | undefined } | undefined
  >(undefined);

  const connectionInfoOAuth =
    connectionStatus === "connected" &&
    inspectorClient &&
    connectionInfoOAuthWhenConnected?.client === inspectorClient
      ? connectionInfoOAuthWhenConnected.details
      : undefined;

  useEffect(() => {
    if (connectionStatus !== "connected" || !inspectorClient) {
      return;
    }
    let cancelled = false;

    // Reads are concurrent — an `oauthComplete` can start a second one while
    // the first is still in flight — and nothing makes them settle in order.
    // Only the newest read may write, so a slow earlier one cannot overwrite
    // (or, on rejection, clear) a newer result.
    let latest = 0;

    const refresh = (): void => {
      const seq = ++latest;
      // void: a synchronous useEffect body cannot await. The chain is
      // terminated below, so the rejection is handled rather than discarded.
      void inspectorClient
        .getOAuthState()
        .then((state) => {
          if (cancelled || seq !== latest) return;
          setConnectionInfoOAuthWhenConnected({
            client: inspectorClient,
            details: state ? oauthDetailsFromConnectionState(state) : undefined,
          });
        })
        .catch(() => {
          // The read failed (backend down, 401 on the API token, malformed
          // stored state). Clear rather than keep the last successful read —
          // a stale answer is indistinguishable from a fresh one in the panel.
          if (cancelled || seq !== latest) return;
          setConnectionInfoOAuthWhenConnected({
            client: inspectorClient,
            details: undefined,
          });
        });
    };

    const onAmbientAuthChallenge = (): void => {
      const name = sessionRef.current.activeServerName;
      notifications.show({
        title: name
          ? `Refreshing authorization for "${name}"`
          : "Refreshing authorization",
        message: "Refreshing authorization…",
        color: "blue",
        autoClose: TOAST_AUTOCLOSE_SHORT_MS,
      });
    };

    refresh();
    inspectorClient.addEventListener("oauthComplete", refresh);
    inspectorClient.addEventListener(
      "authChallengeAmbient",
      onAmbientAuthChallenge,
    );
    return () => {
      cancelled = true;
      inspectorClient.removeEventListener("oauthComplete", refresh);
      inspectorClient.removeEventListener(
        "authChallengeAmbient",
        onAmbientAuthChallenge,
      );
    };
  }, [sessionRef, connectionStatus, inspectorClient]);

  // Shared OAuth runtime store (oauth.json via /api/storage/oauth). Memoized so
  // connect, EMA IdP session, and per-server clear share one in-memory view.
  const webOAuthStorage = useMemo(
    () => getWebRemoteOAuthStorage(getAuthToken()),
    [],
  );

  // Tab-scoped `sessionStorage` used to carry the fetch (Network) log across
  // the OAuth full-page redirect — never the backend's disk (#3023; the
  // reasoning is on `BrowserSessionFetchLogStorage`). The auth handshake's first half —
  // protected-resource + auth-server discovery and Dynamic Client
  // Registration — happens on the pre-redirect page; without persisting it
  // those `auth` entries would vanish when the browser navigates to the
  // authorization server. `FetchRequestLogState` saves to this on the
  // client's `saveSession` event (fired in `onBeforeOAuthRedirect`) keyed by
  // the OAuth authId, and restores from it when rebuilt on `/oauth/callback`.
  // Created once.
  const sessionStorageAdapter = useMemo(
    () => new BrowserSessionFetchLogStorage(),
    [],
  );

  // Flush the pre-redirect Network log to the tab's `sessionStorage`, keyed by
  // the OAuth authId carried in the authorization URL's `state`. Runs
  // synchronously from `BrowserNavigation` right before `window.location.href`,
  // and the write is synchronous, so it completes before the page unloads. The
  // `/oauth/callback` rebuild restores these entries via
  // `FetchRequestLogState`'s `sessionId`, which then deletes them.
  // Stable identity: it reads mutable refs, so it never needs to be rebuilt.
  const onBeforeOAuthRedirect = useCallback(
    (authorizationUrl: URL) => {
      const stateParam = authorizationUrl.searchParams.get("state");
      const authId = stateParam
        ? (parseOAuthState(stateParam)?.authId ?? undefined)
        : undefined;
      if (!authId) return;
      const fetchRequests = fetchLogRef.current?.getFetchRequests() ?? [];
      if (fetchRequests.length === 0) return;
      const now = Date.now();
      // Fire-and-forget: `saveSession` writes `sessionStorage` synchronously,
      // so the log is stored before navigation commits.
      void sessionStorageAdapter
        .saveSession(authId, {
          fetchRequests,
          createdAt: now,
          updatedAt: now,
        })
        .catch(() => {
          // Best-effort; losing the pre-redirect log is non-fatal.
        });
    },
    [sessionStorageAdapter, fetchLogRef],
  );

  const prepareOAuthRedirect = useCallback(
    ({
      serverId,
      authKind,
      authorizationUrl,
      authChallenge,
      recoverySource,
      preRedirectContext,
      client,
    }: PrepareOAuthRedirectArgs) => {
      setReAuthBanner(null);
      const server = sessionRef.current.servers.find((s) => s.id === serverId);
      const preRedirectToast = oauthPreRedirectToastCopy(authKind, {
        serverName: server?.name,
        enterpriseManaged: server?.settings?.enterpriseManaged,
        context: preRedirectContext,
      });
      if (preRedirectToast) {
        notifications.show({
          title: preRedirectToast.title,
          message: preRedirectToast.message,
          color: "blue",
          autoClose: TOAST_AUTOCLOSE_SHORT_MS,
        });
      }
      const oauthClient = client ?? inspectorClient;
      const remoteSessionId = oauthClient?.getRemoteBackendSessionId();
      onBeforeOAuthRedirect(authorizationUrl);
      // Write immediately before navigation so implicit client teardown (during
      // connect setup) cannot clear the snapshot after we persist it.
      const snapshotToken = writeOAuthResumeSnapshot({
        version: 1,
        serverId,
        activeTab,
        authKind,
        tabUi: buildTabUiSnapshot(ui),
        ...(remoteSessionId && { remoteSessionId }),
        ...(authKind === "step_up" && authChallenge && { authChallenge }),
        ...(recoverySource && { recoverySource }),
      });
      // The navigation is what this whole callback exists to reach, and
      // `beginInteractiveAuthorization` resolves it *last* — every await it
      // can reject on runs before the browser is handed over — so a rejection
      // here means the flow failed before it started (#2165). Two
      // things then have to happen, and neither is optional: the snapshot
      // written a moment ago has to go — the next page load would otherwise
      // read it as an *abandoned* redirect and offer that diagnosis, which is
      // wrong — and the failure has to be reported the way every sibling arm
      // reports one, with the red border (#1621) and the re-auth banner.
      //
      // Scoped to the snapshot *this* attempt wrote: nothing single-flights
      // `prepareOAuthRedirect`, so a later attempt may already have replaced
      // it, and deleting that one would strand the redirect that is actually
      // in flight.
      oauthClient
        ?.beginInteractiveAuthorization(authorizationUrl)
        .catch(async (err: unknown) => {
          clearOwnOAuthResumeSnapshot(snapshotToken);
          // A connect-scoped redirect is the tail of a `connect()` that
          // rejected with an `AuthRecoveryRequiredError`, which deliberately
          // holds the status at `"connecting"` rather than moving it to
          // `"error"`. The redirect was the thing that would have ended that
          // attempt, so with it gone nothing else does: the toggle spins and
          // the active-server lock is held. Tear it down first, exactly as the
          // sibling arm in `useConnectionLifecycle` does for the same reason.
          if (preRedirectContext === "connect") {
            await oauthClient?.disconnect().catch(() => {});
          }
          setFailedServerId(serverId);
          showReAuthBanner(serverId, err);
        });
    },
    [
      sessionRef,
      inspectorClient,
      activeTab,
      ui,
      onBeforeOAuthRedirect,
      setFailedServerId,
      showReAuthBanner,
    ],
  );

  const tryApplyStoredAuthRecovery = useCallback(
    async (
      client: InspectorClient,
      challenge: AuthChallenge,
      recoverySource?: OAuthRecoverySource,
    ): Promise<boolean> => {
      if (!(await client.checkAuthChallengeSatisfied(challenge))) {
        return false;
      }
      await client.pushRemoteAuthState();
      notifications.show({
        title: "Authorization restored",
        message: authRecoveryRestoredMessage({ recoverySource }),
        color: "green",
        autoClose: TOAST_AUTOCLOSE_SHORT_MS,
      });
      return true;
    },
    [],
  );

  const runVisibleInteractiveAuth = useCallback(
    ({
      serverId,
      challenge,
      authorizationUrl,
      source = "ambient",
    }: {
      serverId: string;
      challenge: AuthChallenge;
      authorizationUrl: URL;
      source?: StepUpSource;
    }) => {
      const server = sessionRef.current.servers.find((s) => s.id === serverId);
      if (isStepUpConfirmation(challenge, server)) {
        // Ambient: nothing to retry, and passing `null` is what evicts a
        // previous prompt's closure.
        trySetPendingStepUp(
          {
            challenge,
            authorizationUrl,
            serverId,
            source,
            enterpriseManaged: isEmaStepUp(challenge, server),
          },
          null,
        );
        return;
      }
      prepareOAuthRedirect({
        serverId,
        authKind: "reauth",
        authorizationUrl,
        recoverySource: source,
      });
    },
    [sessionRef, prepareOAuthRedirect, trySetPendingStepUp],
  );

  const deferAmbientReauth = useCallback(
    (pending: PendingReauth) => {
      if (sessionRef.current.pendingReauth) {
        notifications.show({
          title: "Authorization update pending",
          message:
            "A new authorization request replaced the previous deferred recovery.",
          color: "yellow",
          autoClose: TOAST_AUTOCLOSE_MEDIUM_MS,
        });
      } else {
        notifications.show({
          title: "Authorization pending",
          message: "Return to this tab to continue authorization.",
          color: "blue",
          autoClose: TOAST_AUTOCLOSE_MEDIUM_MS,
        });
      }
      setPendingReauth(pending);
    },
    [sessionRef],
  );

  const handleCommandScopedAuthRecovery = useCallback(
    async (
      error: AuthRecoveryRequiredError,
      options: {
        serverId: string;
        source: StepUpSource;
        retryOperation?: () => Promise<unknown>;
      },
    ): Promise<boolean> => {
      if (!inspectorClient) {
        return false;
      }
      const server = sessionRef.current.servers.find(
        (s) => s.id === options.serverId,
      );
      const stepUp =
        error.emaStepUpConfirm ||
        isStepUpConfirmation(error.authChallenge, server);

      if (stepUp) {
        if (
          await tryApplyStoredAuthRecovery(
            inspectorClient,
            error.authChallenge,
            options.source,
          )
        ) {
          return true;
        }
        trySetPendingStepUp(
          {
            challenge: error.authChallenge,
            authorizationUrl: error.authorizationUrl,
            serverId: options.serverId,
            source: options.source,
            enterpriseManaged: isEmaStepUp(error.authChallenge, server),
          },
          options.retryOperation ?? null,
        );
        return false;
      }

      if (
        await tryApplyStoredAuthRecovery(
          inspectorClient,
          error.authChallenge,
          options.source,
        )
      ) {
        return true;
      }

      prepareOAuthRedirect({
        serverId: options.serverId,
        authKind: "reauth",
        authorizationUrl: error.authorizationUrl,
        recoverySource: options.source,
      });
      return false;
    },
    [
      sessionRef,
      inspectorClient,
      prepareOAuthRedirect,
      tryApplyStoredAuthRecovery,
      trySetPendingStepUp,
    ],
  );

  const runWithCommandAuthRecovery = useCallback(
    async <T>(
      operation: () => Promise<T>,
      source: StepUpSource,
    ): Promise<T | undefined> => {
      if (!inspectorClient || !activeServerId) {
        return operation();
      }
      try {
        return await operation();
      } catch (err) {
        if (err instanceof AuthRecoveryRequiredError) {
          const satisfied = await handleCommandScopedAuthRecovery(err, {
            serverId: activeServerId,
            source,
            retryOperation: operation,
          });
          if (satisfied) {
            return operation();
          }
          return undefined;
        }
        // The terminal token-endpoint refusal (#2280), on the command path. A mid-session silent refresh
        // against an unusable token endpoint rejects here rather than as an
        // `AuthRecoveryRequiredError`, so without this it is rethrown and lands
        // in `runCommandInBackground` — which either shows the raw SDK text
        // under a generic title or, at a call site whose panel owns reporting,
        // swallows it and leaves the command looking like it did nothing.
        //
        // Claimed rather than rethrown, taking the same `undefined` exit the
        // unsatisfied-recovery branch above already uses: the failure is
        // terminal and now fully reported, so an awaited caller should stop
        // rather than render it a second time.
        const server = sessionRef.current.servers.find(
          (s) => s.id === activeServerId,
        );
        if (
          reportTerminalInsecureTokenEndpoint(err, activeServerId, server?.name)
        ) {
          return undefined;
        }
        throw err;
      }
    },
    [
      inspectorClient,
      activeServerId,
      handleCommandScopedAuthRecovery,
      sessionRef,
      reportTerminalInsecureTokenEndpoint,
    ],
  );

  /**
   * Fire-and-forget form of {@link runWithCommandAuthRecovery}, for a command
   * whose caller has nothing to await (a click handler, a mode toggle).
   *
   * The wrapper rethrows anything that is not an `AuthRecoveryRequiredError`,
   * so a bare `void runWithCommandAuthRecovery(...)` turns every non-auth
   * failure — a transport error, a rejected `tools/list` — into an unhandled
   * rejection in the browser (#2049). Routing every background command through
   * here is what keeps a new call site from reintroducing that gap by
   * omission: there is no `void` to forget.
   *
   * `errorTitle` picks the reporting, and the choice is per call site:
   *
   * - **Omit it** when the operation's own state already renders the failure —
   *   the list loads, whose managed/paged stores record the error and whose
   *   panel shows it with a Retry. A toast there would only duplicate what the
   *   user is already looking at, so the rejection is swallowed deliberately.
   * - **Pass one** when nothing else records the failure, and the user would
   *   otherwise see the command silently do nothing.
   */
  const runCommandInBackground = useCallback(
    (
      operation: () => Promise<unknown>,
      source: StepUpSource,
      errorTitle?: string,
    ): void => {
      void runWithCommandAuthRecovery(operation, source).catch(
        (err: unknown) => {
          if (!errorTitle) return;
          notifications.show({
            title: errorTitle,
            message: errorMessage(err),
            color: "red",
          });
        },
      );
    },
    [runWithCommandAuthRecovery],
  );

  const resumePendingReauth = useCallback(
    async (pending: PendingReauth) => {
      if (reauthResumeInProgressRef.current) {
        return;
      }
      const client = inspectorClient;
      if (!client) {
        return;
      }
      if (connectionStatus !== "connected") {
        return;
      }
      if (pending.serverId !== sessionRef.current.activeServerId) {
        return;
      }

      reauthResumeInProgressRef.current = true;
      setPendingReauth(null);
      try {
        if (
          await tryApplyStoredAuthRecovery(
            client,
            pending.challenge,
            pending.source,
          )
        ) {
          return;
        }

        if (pending.authKind === "step_up") {
          runVisibleInteractiveAuth({
            serverId: pending.serverId,
            challenge: pending.challenge,
            authorizationUrl: pending.authorizationUrl,
            source: pending.source,
          });
          return;
        }

        const outcome = await client.handleAuthChallenge(pending.challenge);
        if (outcome.kind === "satisfied") {
          await client.pushRemoteAuthState();
          notifications.show({
            title: "Authorization restored",
            message: authRecoveryRestoredMessage({
              recoverySource: pending.source,
            }),
            color: "green",
            autoClose: TOAST_AUTOCLOSE_SHORT_MS,
          });
          return;
        }
        if (outcome.kind === "interactive") {
          runVisibleInteractiveAuth({
            serverId: pending.serverId,
            challenge: outcome.challenge,
            authorizationUrl: outcome.authorizationUrl,
            source: pending.source,
          });
          return;
        }
        if (outcome.kind === "failed") {
          showReAuthBanner(pending.serverId, outcome.error, {
            reason: pending.challenge.reason,
          });
        }
      } catch (err) {
        // The terminal token-endpoint refusal (#2280) first, and specifically BEFORE the restore below.
        // `handleAuthChallenge` runs the same SDK auth flow, so it can raise
        // this terminal error — and the restore's whole premise is that the
        // recovery is still owed and a later trigger should retry it. For a
        // refusal that can only fail the same way, re-arming the slot means
        // every future tab focus and reconnect replays it, under a toast
        // promising a retry that cannot succeed. Report it and let it go.
        const failedServer = sessionRef.current.servers.find(
          (s) => s.id === pending.serverId,
        );
        if (
          reportTerminalInsecureTokenEndpoint(
            err,
            pending.serverId,
            failedServer?.name,
          )
        ) {
          return;
        }
        // The slot was cleared above only to keep a tab-visible event and a
        // reconnect from starting the same authorization twice — not because
        // the recovery was delivered. It still is owed, so restore it and let
        // the next trigger retry rather than losing it silently (#2165).
        //
        // Only into the session this attempt belongs to, and only into an
        // empty slot.
        //
        // The awaits above can outlive the session entirely — a server switch
        // or a disconnect clears the slot on purpose, and restoring into that
        // would resurrect a challenge for a session that has ended. The client
        // identity is part of the check, not just the server id: reconnecting
        // to the SAME server builds a replacement `InspectorClient`, which an
        // id-only check would wave through.
        //
        // And the tab can go hidden mid-flight with a *newer* challenge
        // deferring itself into the slot; that one describes the session as it
        // is now. The restore is a functional update so it sees the queued
        // state rather than the render-time value, and yields to whatever is
        // already there — latest wins.
        const stillThisSession =
          sessionRef.current.activeServerId === pending.serverId &&
          sessionRef.current.inspectorClient === client;
        if (stillThisSession) {
          setPendingReauth((prev) => prev ?? pending);
        }
        const detail = errorMessage(err);
        notifications.show({
          title: "Could not continue authorization",
          // The copy has to match what actually happens. When the session is
          // gone nothing was restored and no retry is coming, so promising one
          // would leave the user waiting on it. When it survives, something is
          // pending either way — this attempt's challenge, or the newer one
          // the functional update yielded to.
          message: stillThisSession
            ? authRecoveryRetryFailedMessage(detail)
            : authRecoveryAbandonedMessage(detail),
          color: "yellow",
          autoClose: TOAST_AUTOCLOSE_LONG_MS,
        });
      } finally {
        reauthResumeInProgressRef.current = false;
      }
    },
    [
      reportTerminalInsecureTokenEndpoint,
      sessionRef,
      inspectorClient,
      connectionStatus,
      tryApplyStoredAuthRecovery,
      runVisibleInteractiveAuth,
      showReAuthBanner,
    ],
  );

  useEffect(() => {
    if (connectionStatus !== "connected" || !inspectorClient) {
      return;
    }

    const onAuthChallengeInteractive = (
      event: TypedEvent<"authChallengeInteractive">,
    ): void => {
      // Read at event time, not inside the async body: this is the server the
      // challenge arrived for, and both the body and the catch below have to
      // mean *that* one. Re-reading it after an await would let a server
      // switch (or a session that cleared it) either report against a server
      // this challenge has nothing to do with, or drop the report entirely.
      const serverId = sessionRef.current.activeServerId;
      if (!serverId) {
        return;
      }
      // `void`: an event listener cannot await, and the `.catch` below is
      // what terminates the chain.
      void (async () => {
        const { challenge, authorizationUrl } = event.detail;
        const server = sessionRef.current.servers.find(
          (s) => s.id === serverId,
        );
        const authKind: OAuthResumeAuthKind = isStepUpConfirmation(
          challenge,
          server,
        )
          ? "step_up"
          : "reauth";

        if (!isBrowserTabVisible()) {
          deferAmbientReauth({
            serverId,
            challenge,
            authorizationUrl,
            authKind,
            source: "ambient",
          });
          return;
        }

        if (await tryApplyStoredAuthRecovery(inspectorClient, challenge)) {
          return;
        }

        runVisibleInteractiveAuth({
          serverId,
          challenge,
          authorizationUrl,
          source: "ambient",
        });
      })().catch((err: unknown) => {
        // An event listener cannot be awaited, so this is the only place the
        // failure can be reported (#2165). Without it the challenge draws no
        // UI response at all — the stored-recovery check or the remote-state
        // push rejected, and the user is left on a session whose
        // authorization has lapsed with nothing on screen saying so.
        setFailedServerId(serverId);
        showReAuthBanner(serverId, err);
      });
    };

    inspectorClient.addEventListener(
      "authChallengeInteractive",
      onAuthChallengeInteractive,
    );
    return () => {
      inspectorClient.removeEventListener(
        "authChallengeInteractive",
        onAuthChallengeInteractive,
      );
    };
  }, [
    sessionRef,
    connectionStatus,
    inspectorClient,
    tryApplyStoredAuthRecovery,
    runVisibleInteractiveAuth,
    deferAmbientReauth,
    setFailedServerId,
    showReAuthBanner,
  ]);

  useEffect(() => {
    return onBrowserTabVisible(() => {
      const pending = sessionRef.current.pendingReauth;
      if (pending) {
        // `void`: a visibility listener cannot be awaited, and
        // `resumePendingReauth` now terminates its own failures (#2165).
        void resumePendingReauth(pending);
      }
    });
  }, [sessionRef, resumePendingReauth]);

  // Resume deferred background-tab recovery once the session reconnects.
  useEffect(() => {
    if (connectionStatus !== "connected" || !inspectorClient) {
      return;
    }
    if (!isBrowserTabVisible()) {
      return;
    }
    const pending = sessionRef.current.pendingReauth;
    if (pending) {
      // `void`: an effect body cannot be awaited, and `resumePendingReauth`
      // now terminates its own failures (#2165).
      void resumePendingReauth(pending);
    }
  }, [sessionRef, connectionStatus, inspectorClient, resumePendingReauth]);

  useEffect(() => {
    if (connectionStatus !== "connected" || !inspectorClient) {
      return;
    }

    const onOAuthError = (event: TypedEvent<"oauthError">): void => {
      const serverId = sessionRef.current.activeServerId;
      if (!serverId) {
        return;
      }
      showReAuthBanner(serverId, event.detail.error);
    };

    inspectorClient.addEventListener("oauthError", onOAuthError);
    return () => {
      inspectorClient.removeEventListener("oauthError", onOAuthError);
    };
  }, [sessionRef, connectionStatus, inspectorClient, showReAuthBanner]);

  // Detect an abandoned full-page OAuth redirect (snapshot left, no callback).
  useEffect(() => {
    if (staleOAuthCheckedRef.current) return;
    if (typeof window === "undefined") return;
    if (isOAuthCallbackPathname(window.location.pathname)) return;
    if (servers.length === 0) return;
    staleOAuthCheckedRef.current = true;

    const snapshot = consumeOAuthResumeSnapshot();
    if (!snapshot) {
      return;
    }
    queueMicrotask(() => {
      if (snapshot.authKind === "reauth") {
        showReAuthBanner(
          snapshot.serverId,
          oauthResumeAbandonedMessage(snapshot.authKind),
        );
        return;
      }
      if (snapshot.authKind === "step_up") {
        showReAuthBanner(
          snapshot.serverId,
          oauthResumeAbandonedMessage(snapshot.authKind, {
            recoverySource: snapshot.recoverySource,
          }),
        );
      }
    });
  }, [servers, showReAuthBanner]);

  // Finish the OAuth authorization-code flow when the auth server redirects
  // back to `/oauth/callback`. This runs on a fresh page load (the redirect in
  // `onToggleConnection` unloaded the previous one), so all React state is
  // reset and we recover the initiating server from sessionStorage. We wait for
  // `servers` to hydrate before acting; the ref guard keeps the exchange to a
  // single run. The persisted PKCE verifier + DCR client info live in shared
  // `RemoteOAuthStorage` (`oauth.json`) and survive the redirect, so
  // `completeOAuthFlow` exchanges the code without needing the original
  // in-memory state machine.
  useEffect(() => {
    if (typeof window === "undefined") return;
    if (!isOAuthCallbackPathname(window.location.pathname)) return;
    if (oauthCallbackHandledRef.current) return;
    // `useServers` returns [] until the first fetch resolves; defer until the
    // list is populated so `find` can resolve the pending server.
    if (servers.length === 0) return;
    // The connect path builds the client, and it is declared after this hook
    // runs. Reading it here rather than latching first means a render that
    // somehow arrives with a hydrated list before the assignment simply tries
    // again on the next one, instead of burning the one-shot latch on a run
    // that could not have exchanged anything.
    const setupClientForServer = setupClientForServerRef.current;
    if (!setupClientForServer) return;
    oauthCallbackHandledRef.current = true;

    const params = parseOAuthCallbackParams(window.location.search);
    // The OAuth `state` round-trips the auth session id; the authId is the
    // session key the pre-redirect page saved the fetch log under, so the
    // rebuilt client can restore those `auth` entries. Read it before the
    // URL is cleared below.
    //
    // Defense-in-depth: a `state` that is present but does not parse to our
    // expected 64-char-hex authId shape did not originate from
    // `generateOAuthState`, so reject the callback instead of silently
    // proceeding with an undefined sessionId. This is a shape check, not full
    // state-matching — the primary CSRF protection remains PKCE
    // (`code_verifier`); this layer catches malformed/forged `state` early.
    //
    // Intentional asymmetry: a present-but-malformed `state` (including the
    // empty string `?state=`) is rejected, but a wholly absent `state`
    // (`stateParam === null`) is *not* — it falls through with
    // `sessionId = undefined` and is matched via the OAuth resume snapshot
    // (`resumeSnapshot.serverId`) instead. Rejecting the null case would turn any provider error redirect
    // that omits `state` into a misleading "rejected" toast, hiding the real
    // OAuth error surfaced by the `!params.successful` branch below.
    const stateParam = new URLSearchParams(window.location.search).get("state");
    const parsedState = stateParam ? parseOAuthState(stateParam) : null;
    const stateRejected = stateParam !== null && parsedState === null;
    const sessionId = parsedState?.authId ?? undefined;
    const resumeSnapshot = consumeOAuthResumeSnapshot();

    // Strip the code/state off the URL immediately so a reload can't replay
    // the (now single-use) authorization code through the exchange again.
    window.history.replaceState({}, "", "/");

    if (stateRejected) {
      notifications.show({
        title: "OAuth callback rejected",
        message:
          "OAuth callback carried an unrecognized state parameter that did not originate from this session. Please try connecting again.",
        color: "red",
      });
      return;
    }

    const applyResumeUiOnce = (
      snapshot: NonNullable<typeof resumeSnapshot>,
    ) => {
      if (oauthResumeUiAppliedRef.current) {
        return;
      }
      applyOAuthResumeUi(snapshot, {
        ...setUi,
        setActiveTab,
        // One callback behind all three: `applyOAuthResumeUi` calls them
        // unconditionally and in sequence, so clearing every in-flight result
        // panel per call is the same end state as clearing one each.
        clearToolCallState: clearResultPanels,
        clearGetPromptState: clearResultPanels,
        clearReadResourceState: clearResultPanels,
      });
      oauthResumeUiAppliedRef.current = true;
    };

    if (resumeSnapshot && params.successful) {
      applyResumeUiOnce(resumeSnapshot);
    }

    if (!params.successful) {
      const pendingId = resumeSnapshot?.serverId;
      if (pendingId) {
        // Red border only (#1621), not a sidebar. This arm returns before a
        // client is rebuilt, so the persisted `auth` entries are never
        // restored and the content-gated column stays shut — correctly: the
        // provider's own `error` param is the whole diagnostic, and the
        // re-auth banner below is already showing it. The flag is still right,
        // because the attempt did fail.
        setFailedServerId(pendingId);
        queueMicrotask(() => {
          showReAuthBanner(pendingId, generateOAuthErrorDescription(params));
        });
      } else {
        notifications.show({
          title: "OAuth authorization failed",
          message: generateOAuthErrorDescription(params),
          color: "red",
        });
      }
      return;
    }

    const pendingId = resumeSnapshot?.serverId;
    const server = pendingId
      ? servers.find((s) => s.id === pendingId)
      : undefined;
    if (!server) {
      notifications.show({
        title: "OAuth callback could not be matched",
        message:
          "Could not determine which server started the OAuth flow. Please try connecting again.",
        color: "red",
      });
      return;
    }

    void (async () => {
      // Same reason as the connect path: whether this client may advertise
      // app-rendered elicitation is fixed at construction.
      await initialConfigSettledRef.current?.promise;
      try {
        await webOAuthStorage.load();
      } catch (err) {
        connectStartRef.current = undefined;
        // Red border only, for the same reason as the provider-error arm above
        // — and here the network log would not help anyway: this is a failure
        // to read local OAuth storage, not a request that went out.
        setFailedServerId(server.id);
        queueMicrotask(() => {
          showReAuthBanner(server.id, err instanceof Error ? err : String(err));
        });
        return;
      }
      const client = setupClientForServer(server, sessionId);
      // Read before the reconnect, as `useConnectionLifecycle` does: a settings
      // edit made meanwhile does not change the era being negotiated.
      const attemptedEra =
        client.getServerSettings()?.protocolEra ?? DEFAULT_PROTOCOL_ERA;
      setActiveServerId(server.id);
      try {
        connectStartRef.current = Date.now();
        await client.resumeAfterOAuth(params.code, {
          remoteSessionId: resumeSnapshot?.remoteSessionId,
          iss: params.iss,
          // #2726: selects this flow's PKCE verifier from the tab's store.
          state: stateParam ?? undefined,
        });
      } catch (err) {
        connectStartRef.current = undefined;
        // `resumeAfterOAuth` carries the reconnect, and that reconnect can
        // reject with an auth-recovery error — which holds the status at
        // `"connecting"` instead of moving it to `"error"`. Nothing downstream
        // of here ends the attempt, so without this the toggle is stuck and the
        // active-server lock is never released. Before the EMA guard, since a
        // stuck session is worth clearing whichever way the error classifies.
        await client.disconnect().catch(() => {});
        // `activeServerId` is deliberately NOT cleared here, even though the
        // disconnect above often cannot announce itself: it emits only on a
        // status *change*, and the commonest failure — a rejected token
        // exchange — throws inside `completeOAuthFlow` before the reconnect
        // runs, so this freshly built client is still at its initial
        // `"disconnected"` and the listener that would clear it never fires.
        //
        // That looks like a leak and is not. The next step after a callback
        // failure is the re-auth banner below, and its "Authorize again" hands
        // `clearServerOAuthState` the live client only when the banner's server
        // *is* the active one. Releasing it here would pass `null` instead, and
        // the stale tokens would never be cleared from the client that holds
        // them — the one thing that recovery exists to do.
        if (isEmaClientNotConfiguredError(err)) {
          notifications.show({
            title: `Cannot connect to "${server.name}"`,
            message: err.message,
            color: "red",
            autoClose: false,
          });
          return;
        }
        // Above `setFailedServerId` for the same reason the EMA arm is: this is
        // a configuration error, not a failed attempt, so it should not flag
        // the card red or pull the monitoring sidebar open.
        if (reportTerminalInsecureTokenEndpoint(err, server.id, server.name)) {
          return;
        }
        // The token exchange (or the re-handshake behind it) failed. Flag the
        // server (#1621) so the monitoring sidebar opens onto the OAuth
        // requests that explain it (#2108) — the rebuilt client restored the
        // pre-redirect `auth` fetch entries from the session, so discovery,
        // DCR and the token exchange are all there.
        //
        // Below the EMA guard, not above it: an unconfigured enterprise client
        // is a *configuration* error rather than a failed attempt, and both
        // connect-path arms already return on it without flagging. Flagging it
        // only here would make the three disagree about what the red border
        // means. Above every other arm, so the classification fan-out that
        // follows carries it whichever way it goes.
        setFailedServerId(server.id);
        // The authorization worked and the server refused the connection's
        // protocol version, so authorizing again would fail the same way.
        // Report it as the failed connect it is: the card carries the error and
        // the Protocol Era advice, and no re-auth banner is raised (#3305).
        if (isProtocolVersionRefusal(err)) {
          const failure = connectErrorOf(err, attemptedEra);
          setConnectError(failure);
          notifications.show({
            title: `Failed to connect to "${server.name}"`,
            message: failure.message,
            color: "red",
          });
          return;
        }
        // SEP-2352 issuer binding (#1808). Two very different failures share
        // one SDK error class, so classify before falling through to the
        // generic re-auth banner (whose detail line would otherwise be the raw
        // "AuthorizationServerMismatchError" text):
        //  - no discovery state was recorded → recoverable bookkeeping loss,
        //    surface the "Authorize again" affordance;
        //  - a *different* issuer answered the callback → security signal, so
        //    no one-click recovery is offered.
        const issuerBindingFailure = findIssuerBindingFailure(err);
        if (issuerBindingFailure) {
          const copy = issuerBindingFailureCopy(issuerBindingFailure, {
            serverName: server.name,
          });
          if (issuerBindingFailure.kind === "lost_authorization_state") {
            setReAuthBanner({
              serverId: server.id,
              message: copy.message,
              kind: "lost_authorization_state",
              title: copy.title,
              actionLabel: lostAuthorizationStateActionLabel(),
            });
          } else {
            notifications.show({
              title: copy.title,
              message: copy.message,
              color: "red",
              autoClose: false,
            });
          }
          return;
        }
        queueMicrotask(() => {
          showReAuthBanner(server.id, err instanceof Error ? err : String(err));
        });
        return;
      }

      setReAuthBanner(null);

      if (resumeSnapshot) {
        const stepUpChallenge =
          resumeSnapshot.authKind === "step_up"
            ? resumeSnapshot.authChallenge
            : undefined;
        const stepUpScopesGranted =
          !stepUpChallenge ||
          // The callback just completed the grant, so only scope is in question.
          (await client.checkAuthChallengeSatisfied(stepUpChallenge, {
            scopeOnly: true,
          }));

        if (stepUpChallenge && !stepUpScopesGranted) {
          notifications.show({
            title: "Additional permissions not granted",
            message: oauthResumeInsufficientScopeMessage(stepUpChallenge),
            color: "yellow",
            autoClose: false,
          });
          return;
        }

        notifications.show({
          title: "Authorization complete",
          message: oauthResumeToastMessage(resumeSnapshot.authKind, {
            recoverySource: resumeSnapshot.recoverySource,
          }),
          color: "green",
          autoClose: TOAST_AUTOCLOSE_LONG_MS,
        });
      }
    })().catch((err: unknown) => {
      // `void`: an effect body cannot await, and this `.catch` is what
      // terminates the chain — the justification AGENTS.md asks of every
      // surviving `void`.
      //
      // Everything inside has its own arm; this catches what sits *between*
      // them (#2165) — `setupClientForServer` throwing while it builds the
      // client, and the post-resume `checkAuthChallengeSatisfied`. Both land
      // after the callback URL and the one-shot resume snapshot have been
      // consumed, so there is nothing left to retry with and the failure has
      // to be reported here or nowhere.
      connectStartRef.current = undefined;
      setFailedServerId(server.id);
      showReAuthBanner(server.id, err instanceof Error ? err : String(err));
    });
  }, [
    servers,
    setupClientForServerRef,
    setActiveServerId,
    setFailedServerId,
    setConnectError,
    connectStartRef,
    initialConfigSettledRef,
    clearResultPanels,
    showReAuthBanner,
    reportTerminalInsecureTokenEndpoint,
    webOAuthStorage,
    setUi,
    setActiveTab,
  ]);

  const clearServerOAuthAndDisconnect = useCallback(
    async (server: ClearableServer) => {
      // OAuth state is keyed by the server URL, but "is this the active
      // connection" was keyed by catalog entry id — and `serverList` enforces
      // no URL uniqueness, so two entries with different ids and the same URL
      // are a supported (and useful) state: separate names, headers or
      // settings against one server. Clearing the inactive one deletes the
      // *shared* blob and, with #2144 in, revokes the active session's grant —
      // while an id-only check takes the inactive branch and leaves that
      // session connected on credentials that no longer exist, silently
      // (#2217). Comparing the storage keys is what sees it; the id check
      // cannot, by construction.
      //
      // The live client's own config is what the comparison uses, because a
      // card can be edited while connected and the catalog write does not
      // rebuild the client (Copilot). `resolveOAuthClearIdentity` owns the
      // rule; `App`'s in-flight guard reads the same answer from it.
      const { isActive, sharesActiveOAuthKey, affectsActiveSession } =
        resolveOAuthClearIdentity({
          server,
          activeServerId,
          activeClientConfig: inspectorClient?.getTransportConfig(),
          activeEntryConfig: sessionRef.current.servers.find(
            (s) => s.id === activeServerId,
          )?.config,
        });
      const client = affectsActiveSession ? inspectorClient : null;
      // The RFC 7009 leg is a bounded network request (#2144), so this callback
      // can stay suspended for seconds — long enough for the user to close the
      // modal and switch servers. `isActive` and `inspectorClient` were
      // snapshotted before it, so everything below would otherwise apply to
      // whatever session is active *now*: disconnecting a client the user just
      // switched to, and running the session-wide UI cleanup against it.
      //
      // The session ref is the live answer. Only the parts that touch the
      // *session* are gated on it; the store write already happened and the
      // toast still belongs to the server the user asked about.
      // The client identity is part of the check, not just the server id: a
      // disconnect/reconnect to the SAME server builds a replacement
      // `InspectorClient`, so an id-only check passes again and the old clear
      // would run its session-wide cleanup against the new session.
      //
      // The id compared is the *active* one snapshotted alongside `isActive`,
      // not the cleared entry's — for a shared-key clear those differ, and the
      // session being protected is the active one.
      const stillTargetsActiveSession = (): boolean =>
        affectsActiveSession &&
        sessionRef.current.activeServerId === activeServerId &&
        sessionRef.current.inspectorClient === client;

      const { cleared, revocation } = await clearServerOAuthState({
        config: server.config,
        inspectorClient: client,
        isActiveConnection: affectsActiveSession,
        oauthStorage: webOAuthStorage,
        revoke: server.settings?.oauthRevokeOnClear !== false,
        fetchFn: getWebProxiedFetch(getAuthToken()),
      });
      if (!cleared) return;

      if (client && stillTargetsActiveSession()) {
        try {
          await client.disconnect();
        } catch (err) {
          // The clear has already succeeded, so this must not propagate: the
          // caller's catch would report "Could not clear the stored OAuth
          // state", which is false. Reported as what it is, and the
          // cleared-successfully toast below still goes out.
          notifications.show({
            title: "Cleared, but the session did not disconnect cleanly",
            message: errorMessage(err),
            color: "yellow",
          });
        } finally {
          // Revalidate after the second await for the same reason.
          if (stillTargetsActiveSession()) {
            setConnectionInfoOAuthWhenConnected(undefined);
            finalizeExplicitDisconnect();
          }
        }
      } else if (!affectsActiveSession || stillTargetsActiveSession()) {
        // No client to disconnect — either this is a stored-only clear, or the
        // active session has none yet (it is being built or torn down). Either
        // way the resume snapshot is stale and must go; skipping it would leave
        // OAuth recovery state pointing at credentials that no longer exist.
        // Guarded so a clear whose session has moved on still publishes
        // nothing.
        clearOAuthResumeOnExplicitDisconnect();
      }

      notifications.show({
        title: "OAuth state cleared",
        message: isActive
          ? `Stored tokens and client registration were removed. Reconnect to run a fresh authorization flow.${revocationSuffix(revocation)}`
          : sharesActiveOAuthKey
            ? // States the credential impact, which is certain, rather than
              // the disconnect, which is not: the stale-session guard skips it
              // after a switch, and `disconnect()` can reject (that failure
              // gets its own toast above). Either way the shared state is gone,
              // so the session must reconnect (Copilot).
              `Stored OAuth state was removed for "${server.name}". The active session authorizes against the same URL, so its stored tokens went too — reconnect to run a fresh authorization flow.${revocationSuffix(revocation)}`
            : `Stored OAuth state was removed for "${server.name}". Connect to authorize again.${revocationSuffix(revocation)}`,
        color: "blue",
      });
    },
    [
      activeServerId,
      inspectorClient,
      sessionRef,
      webOAuthStorage,
      finalizeExplicitDisconnect,
      clearOAuthResumeOnExplicitDisconnect,
    ],
  );

  const handleStepUpAuthorize = async () => {
    if (!pendingStepUp || stepUpAuthorizeInProgressRef.current) {
      return;
    }
    const stepUp = pendingStepUp;
    const client = inspectorClient;
    if (!client) {
      return;
    }

    if (stepUp.enterpriseManaged) {
      stepUpAuthorizeInProgressRef.current = true;
      setPendingStepUp(null);
      // Take this attempt's retry out of the shared ref BEFORE any await
      // (#2165). Dismissing the prompt above frees the step-up slot, so a
      // newer command can open its own prompt and install its own retry while
      // the authorization below is in flight — and every arm that reads or
      // clears the ref afterwards would then be acting on that newer
      // operation: running it under this authorization and reporting its
      // failure to this attempt's source, or deleting it outright. Owning the
      // value locally is what makes each arm's decision apply to the attempt
      // that made it, and leaves a later prompt's retry untouched.
      const retry = pendingStepUpRetryRef.current;
      pendingStepUpRetryRef.current = null;
      notifications.show({
        title: "Organization permissions",
        message: emaStepUpInProgressMessage(),
        color: "blue",
        autoClose: TOAST_AUTOCLOSE_SHORT_MS,
      });
      try {
        const outcome = await client.handleAuthChallenge(stepUp.challenge, {
          confirmedStepUp: true,
        });
        if (outcome.kind === "satisfied") {
          await client.pushRemoteAuthState();
          notifications.show({
            title: "Permissions updated",
            message: emaStepUpSuccessMessage({
              recoverySource: stepUp.source,
            }),
            color: "green",
            autoClose: TOAST_AUTOCLOSE_MEDIUM_MS,
          });
          if (retry) {
            try {
              await retry();
            } catch (err) {
              // Its own catch, not the outer one: the permissions leg
              // succeeded, so a failure from here belongs to the retried
              // command and is reported as that command's — routed to the
              // panel that issued it rather than dressed up as a step-up
              // failure (#2165).
              const message = errorMessage(err);
              notifications.show({
                title: "Retry failed",
                message,
                color: "red",
                autoClose: TOAST_AUTOCLOSE_LONG_MS,
              });
              setSourceScopedError(stepUp.source, message);
            }
          }
          return;
        }
        if (outcome.kind === "interactive") {
          prepareOAuthRedirect({
            serverId: stepUp.serverId,
            authKind: "step_up",
            authorizationUrl: outcome.authorizationUrl,
            authChallenge: outcome.challenge,
            recoverySource: stepUp.source,
          });
          // Nothing to drop: this attempt's retry left the shared ref
          // before the awaits above, and a full-page redirect could not
          // carry the closure across the navigation anyway.
          return;
        }
        if (outcome.kind === "failed") {
          // Terminal, and this attempt's retry is already out of the shared
          // ref — so it dies with the attempt, and whatever a later prompt
          // has installed is left alone.
          const failureMessage = emaStepUpFailureMessage(
            errorMessage(outcome.error),
          );
          notifications.show({
            title: "Organization permissions",
            message: failureMessage,
            color: "red",
            autoClose: TOAST_AUTOCLOSE_LONG_MS,
          });
          setSourceScopedError(stepUp.source, failureMessage);
        }
      } catch (err) {
        // `StepUpAuthModal` calls this handler as `void onAuthorize()`, so a
        // rejection escaping here reaches nobody: the `finally` resets the
        // latch and the prompt is already dismissed, leaving the panel that
        // asked for the permissions never told (#2165). Reported exactly as
        // the `failed` outcome above is, so the two cannot disagree.
        const failureMessage = emaStepUpFailureMessage(errorMessage(err));
        notifications.show({
          title: "Organization permissions",
          message: failureMessage,
          color: "red",
          autoClose: TOAST_AUTOCLOSE_LONG_MS,
        });
        setSourceScopedError(stepUp.source, failureMessage);
      } finally {
        stepUpAuthorizeInProgressRef.current = false;
      }
      return;
    }

    stepUpAuthorizeInProgressRef.current = true;
    prepareOAuthRedirect({
      serverId: stepUp.serverId,
      authKind: "step_up",
      authorizationUrl: stepUp.authorizationUrl,
      authChallenge: stepUp.challenge,
      recoverySource: stepUp.source,
    });
    setPendingStepUp(null);
    pendingStepUpRetryRef.current = null;
    stepUpAuthorizeInProgressRef.current = false;
  };

  const resetOAuthRecoveryState = useCallback(() => {
    setPendingStepUp(null);
    setPendingReauth(null);
    setReAuthBanner(null);
  }, []);

  const handleStepUpCancel = () => {
    const stepUp = sessionRef.current.pendingStepUp;
    setPendingStepUp(null);
    pendingStepUpRetryRef.current = null;
    if (!stepUp) {
      return;
    }
    const cancelled = "Authorization cancelled.";
    setSourceScopedError(stepUp.source, cancelled);
    if (stepUp.source === "app") {
      notifications.show({
        title: "Authorization cancelled",
        message: cancelled,
        color: "gray",
        autoClose: TOAST_AUTOCLOSE_SHORT_MS,
      });
    }
  };

  return {
    webOAuthStorage,
    sessionStorageAdapter,
    onBeforeOAuthRedirect,
    prepareOAuthRedirect,
    reAuthBanner,
    setReAuthBanner,
    resetOAuthRecoveryState,
    pendingStepUp,
    handleStepUpAuthorize,
    handleStepUpCancel,
    handleCommandScopedAuthRecovery,
    runWithCommandAuthRecovery,
    runCommandInBackground,
    connectionInfoOAuth,
    clearServerOAuthAndDisconnect,
    finalizeExplicitDisconnect,
  };
}
