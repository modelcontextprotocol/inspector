/**
 * The shared OAuthClientProvider (`BaseOAuthClientProvider`) the SDK's `auth()`
 * drives, plus the pluggable redirect-URL and navigation seams each client
 * fills in (browser redirect, console print, callback). Environment-neutral;
 * the browser- and Node-specific pieces live in core/auth/browser and
 * core/auth/node.
 */

import type {
  DpopSession,
  OAuthClientProvider,
  OAuthClientInformationContext,
  StoredOAuthClientInformation,
  StoredOAuthTokens,
} from "@modelcontextprotocol/client";
import type {
  OAuthClientInformation,
  OAuthClientMetadata,
  OAuthTokens,
  OAuthMetadata,
  OAuthDiscoveryState,
} from "@modelcontextprotocol/client";
import type { OAuthStorage, SaveClientInformationOptions } from "./storage.js";
import { generateOAuthState, parseOAuthState } from "./utils.js";
import type { PkceFlowStore } from "./pkce-flow-store.js";
import { applyAuthorizationParams } from "./authorizationParams.js";
import { scopeForDeclinedRefreshGrant } from "./scopes.js";
import {
  createStoredDpopKey,
  dpopSessionFromStoredKey,
  type CompleteDpopKey,
} from "./dpop.js";

/**
 * Redirect URL provider. Returns the redirect URL for OAuth flows.
 * Caller populates the URL before authenticate() (e.g. from callback server).
 */
export interface RedirectUrlProvider {
  getRedirectUrl(): string;
}

/**
 * Mutable redirect URL provider for TUI/CLI. Caller sets redirectUrl
 * before authenticate().
 */
export class MutableRedirectUrlProvider implements RedirectUrlProvider {
  redirectUrl = "";

  getRedirectUrl(): string {
    return this.redirectUrl;
  }
}

/**
 * Navigation handler interface
 * Handles navigation to authorization URLs
 */
export interface OAuthNavigation {
  /**
   * Navigate to the authorization URL
   * @param authorizationUrl - The OAuth authorization URL
   */
  navigateToAuthorization(authorizationUrl: URL): void;
}

export type OAuthNavigationCallback = (
  authorizationUrl: URL,
) => void | Promise<void>;

/**
 * Callback navigation handler
 * Invokes the provided callback when navigation is requested.
 * The caller always handles navigation.
 */
export class CallbackNavigation implements OAuthNavigation {
  private authorizationUrl: URL | null = null;
  private callback: OAuthNavigationCallback;

  constructor(callback: OAuthNavigationCallback) {
    this.callback = callback;
  }

  navigateToAuthorization(authorizationUrl: URL): void {
    this.authorizationUrl = authorizationUrl;
    const result = this.callback(authorizationUrl);
    if (result instanceof Promise) {
      void result;
    }
  }

  getAuthorizationUrl(): URL | null {
    return this.authorizationUrl;
  }
}

/**
 * Console navigation handler
 * Prints the authorization URL to console, optionally invokes an extra callback.
 */
export class ConsoleNavigation extends CallbackNavigation {
  constructor(callback?: OAuthNavigationCallback) {
    super((url) => {
      console.log(`Please navigate to: ${url.href}`);
      return callback?.(url);
    });
  }
}

/**
 * Config passed to BaseOAuthClientProvider. Provider assigns to members and
 * accesses as needed.
 */
export type OAuthProviderConfig = {
  storage: OAuthStorage;
  redirectUrlProvider: RedirectUrlProvider;
  navigation: OAuthNavigation;
  clientMetadataUrl?: string;
  /**
   * Per-server custom authorization-request parameters (#2018), merged into the
   * finished authorize URL in {@link BaseOAuthClientProvider.redirectToAuthorization}.
   * Reserved (protocol-critical) keys are dropped with a warning — see
   * `authorizationParams.ts`. Authorization request only; the token request is
   * unaffected.
   */
  authorizationParams?: Record<string, string>;
  /**
   * Whether to declare the `refresh_token` grant in the registered client
   * metadata (#2068). Defaults to `true`; set `false` to register (and
   * authorize) as an authorization-code-only client.
   *
   * This is not merely cosmetic. The SDK's `determineScope()` appends
   * `offline_access` to the effective scope whenever the authorization server
   * advertises it **and** the client metadata declares `refresh_token`, and
   * `startAuthorization()` then appends `prompt=consent` whenever
   * `offline_access` is in scope. Against Microsoft Entra ID, that forced
   * consent prompt routes a non-admin user into the admin-consent workflow and
   * fails with `AADSTS90094` even after a tenant admin has consented.
   *
   * It removes that *automatic* augmentation only. `startAuthorization()` reads
   * the scope, never `grant_types`, so an `offline_access` the caller passed in
   * `scope` — or one the resource advertises when `scope` is unset, which
   * `determineScope` falls back to — still produces the prompt. This is not on
   * its own a guarantee that `prompt=consent` is absent.
   */
  requestRefreshToken?: boolean;
  /**
   * The scope configured for this server (mcp.json / Server Settings), as
   * distinct from the scope carried in OAuth storage after a previous grant.
   *
   * Used only to decide whether an `offline_access` in the effective scope was
   * *asked for* or merely inherited — see {@link scopeForDeclinedRefreshGrant}.
   * An explicitly configured one is honored; an inherited one is dropped from
   * the request when {@link requestRefreshToken} is false. (#2068)
   */
  configuredScope?: string;
  /**
   * Whether to send a `scope` on the refresh-token request (#2805). Defaults to
   * `false`, which leaves the SDK's refresh request exactly as it was: no
   * `scope`, which asks for the scope already granted (RFC 6749 §6).
   *
   * Some authorization servers reject that request. Microsoft Entra ID answers
   * `AADSTS90009` when the client and the resource are the same app
   * registration, so every refresh fails and the user has to sign in again.
   * Opt-in per server, because a `scope` on refresh can narrow or alter the
   * grant on other authorization servers — which is why the SDK keeps its own
   * default unchanged too. See {@link BaseOAuthClientProvider.scopeForRefresh}.
   */
  scopeOnRefresh?: boolean;
  /**
   * The per-server, security-weakening opt-out of the RFC 8414 §3.3 issuer
   * check on authorization-server metadata (#2983). Defaults to `false`. The
   * provider does not skip anything itself — the option is passed to SDK
   * `auth()` — but it has to know the setting to keep it revocable: see
   * {@link BaseOAuthClientProvider.discoveryState}.
   */
  skipIssuerMetadataValidation?: boolean;
  /**
   * Where the in-flight PKCE verifier lives (#2726). When set, the verifier is
   * keyed by the OAuth `state` of the flow that created it instead of sharing
   * the server-URL-keyed slot in {@link storage}, so overlapping flows for the
   * same server cannot overwrite each other's. See `pkce-flow-store.ts`.
   */
  flowStore?: PkceFlowStore;
  /**
   * Per-server opt-in to DPoP (RFC 9449 / SEP-1932, #2981). Defaults to
   * `false`. When on, {@link BaseOAuthClientProvider.dpop} hands the SDK a
   * session over this server's persisted proof key, so the token request is
   * proof-signed and a `token_type: DPoP` token is presented with the `DPoP`
   * scheme. See `specification/dpop.md`.
   */
  dpop?: boolean;
};

/**
 * The SDK's RFC 8414 §3.3 comparison, exactly as
 * `discoverAuthorizationServerMetadata` applies it: string equality, with the
 * one allowance that a URL ending in `/` matches an issuer without it. Kept
 * identical on purpose — anything looser would accept a document the SDK
 * rejects, and anything stricter would withhold metadata the SDK itself
 * validated and cached.
 */
function issuerMatchesAuthorizationServerUrl(
  issuer: string,
  authorizationServerUrl: string,
): boolean {
  return (
    issuer === authorizationServerUrl ||
    (authorizationServerUrl.endsWith("/") &&
      issuer === authorizationServerUrl.slice(0, -1))
  );
}

/**
 * DPoP key creations in flight, per storage and server (#2981), so providers
 * sharing a storage that holds no key yet all end up with the same one rather
 * than each minting and caching its own.
 */
const dpopKeyCreations = new WeakMap<
  OAuthStorage,
  Map<string, Promise<CompleteDpopKey>>
>();

/**
 * Mint and store a DPoP key for a server whose storage holds none, joining a
 * creation already under way for the same storage and server. Re-reads the
 * storage after writing, so a key some other holder stored concurrently wins
 * over this one.
 */
function createSharedDpopKey(
  storage: OAuthStorage,
  serverUrl: string,
): Promise<CompleteDpopKey> {
  let creations = dpopKeyCreations.get(storage);
  if (!creations) {
    creations = new Map();
    dpopKeyCreations.set(storage, creations);
  }
  const inFlight = creations.get(serverUrl);
  if (inFlight) return inFlight;
  const created = (async () => {
    const existing = await storage.getDpopKey(serverUrl);
    if (existing) return existing;
    const key = await createStoredDpopKey();
    await storage.saveDpopKey(serverUrl, key);
    return (await storage.getDpopKey(serverUrl)) ?? key;
  })().finally(() => {
    creations.delete(serverUrl);
  });
  creations.set(serverUrl, created);
  return created;
}

/**
 * Base OAuth client provider
 * Implements common OAuth provider functionality.
 * Use with injected storage, redirect URL provider, and navigation.
 */
export class BaseOAuthClientProvider implements OAuthClientProvider {
  private capturedAuthUrl: URL | null = null;
  private eventTarget: EventTarget | null = null;
  private suppressAuthorizationNavigation = false;
  /** Cached after {@link prepareForAuth} for sync SDK `clientMetadata.scope`. */
  private cachedScope: string | undefined;

  protected serverUrl: string;
  protected storage: OAuthStorage;
  protected redirectUrlProvider: RedirectUrlProvider;
  protected navigation: OAuthNavigation;
  public clientMetadataUrl?: string;
  /** Custom authorization-request parameters (#2018). Authorize URL only. */
  protected authorizationParams?: Record<string, string>;
  /** Declare the `refresh_token` grant in {@link clientMetadata} (#2068). */
  protected requestRefreshToken: boolean;
  /** Server-configured scope, for the #2068 `offline_access` distinction. */
  protected configuredScope?: string;
  /** Send `scope` on the refresh-token request (#2805). */
  protected scopeOnRefresh: boolean;
  /** Accept cached metadata whose issuer does not match its URL (#2983). */
  protected skipIssuerMetadataValidation: boolean;
  /** Per-flow verifier store (#2726); absent → the shared storage slot. */
  protected flowStore?: PkceFlowStore;
  /** Whether DPoP is on for this server (#2981). */
  protected dpopEnabled: boolean;
  /**
   * The key and session {@link dpop} last resolved. The session is reused
   * while the stored key is unchanged — it carries the per-origin nonces RFC
   * 9449 §8 has it remember between requests — and rebuilt when another
   * provider has stored a different one.
   */
  private dpopState: { key: CompleteDpopKey; session: DpopSession } | undefined;
  /**
   * The authId of the flow this provider is driving: set by {@link state} on the
   * redirect leg and by {@link resumeAuthorizationFlow} on the callback leg.
   */
  private flowId: string | undefined;

  constructor(serverUrl: string, oauthConfig: OAuthProviderConfig) {
    this.serverUrl = serverUrl;
    this.storage = oauthConfig.storage;
    this.redirectUrlProvider = oauthConfig.redirectUrlProvider;
    this.navigation = oauthConfig.navigation;
    this.clientMetadataUrl = oauthConfig.clientMetadataUrl;
    this.authorizationParams = oauthConfig.authorizationParams;
    this.requestRefreshToken = oauthConfig.requestRefreshToken ?? true;
    this.configuredScope = oauthConfig.configuredScope;
    this.scopeOnRefresh = oauthConfig.scopeOnRefresh ?? false;
    this.skipIssuerMetadataValidation =
      oauthConfig.skipIssuerMetadataValidation === true;
    this.flowStore = oauthConfig.flowStore;
    this.dpopEnabled = oauthConfig.dpop === true;
  }

  /**
   * The SDK's DPoP hook (#2981). `undefined` — the answer whenever the
   * server's switch is off — leaves every request exactly as it was. When on,
   * it signs with the key **currently stored** for the server, read on every
   * call: the stored key is the one the stored tokens are bound to (they are
   * saved together, see {@link saveTokens}), so a provider that cached its
   * own key would present tokens another provider re-authorized with a key
   * they are not bound to. With none stored, one is minted and stored, once
   * per storage and server however many providers ask at the same time.
   */
  async dpop(): Promise<DpopSession | undefined> {
    if (!this.dpopEnabled) return undefined;
    return (await this.currentDpopState()).session;
  }

  private async currentDpopState(): Promise<{
    key: CompleteDpopKey;
    session: DpopSession;
  }> {
    const key =
      (await this.storage.getDpopKey(this.serverUrl)) ??
      (await createSharedDpopKey(this.storage, this.serverUrl));
    if (this.dpopState?.key.thumbprint === key.thumbprint) {
      return this.dpopState;
    }
    const state = { key, session: await dpopSessionFromStoredKey(key) };
    this.dpopState = state;
    return state;
  }

  /**
   * The stored DPoP key this provider signs with, for a holder that presents
   * the tokens somewhere else — the web backend's transport, which receives
   * it with the tokens (see `RemoteAuthState.dpopKey`). `undefined` when DPoP
   * is off. Key material: never log the value.
   */
  async dpopKeyForRemote(): Promise<CompleteDpopKey | undefined> {
    if (!this.dpopEnabled) return undefined;
    return (await this.currentDpopState()).key;
  }

  /**
   * Load persisted scope into {@link cachedScope} before SDK `auth()` (which
   * reads {@link clientMetadata.scope} synchronously).
   */
  async prepareForAuth(): Promise<void> {
    this.cachedScope = await this.storage.getScope(this.serverUrl);
  }

  /**
   * Set the event target for dispatching oauthAuthorizationRequired events
   */
  setEventTarget(eventTarget: EventTarget): void {
    this.eventTarget = eventTarget;
  }

  /**
   * Get the captured authorization URL (for return value)
   */
  getCapturedAuthUrl(): URL | null {
    return this.capturedAuthUrl;
  }

  /**
   * Clear the captured authorization URL
   */
  clearCapturedAuthUrl(): void {
    this.capturedAuthUrl = null;
  }

  /** Capture authorize URL without navigating (step-up confirmation modal). */
  setSuppressAuthorizationNavigation(suppress: boolean): void {
    this.suppressAuthorizationNavigation = suppress;
  }

  get scope(): string | undefined {
    // #2068: filter at the point of *request*, not in storage. Covers the two
    // readers that go through this getter — `clientMetadata.scope` below, and
    // the `scope:` argument `OAuthManager.authenticate` hands to the SDK.
    //
    // It is NOT the only request path: mid-session `insufficient_scope` step-up
    // builds its union from raw storage and passes it to `mcpAuth` directly,
    // never reading this getter. `OAuthManager.handleAuthChallenge` applies the
    // same filter there. Both call `scopeForDeclinedRefreshGrant`, so the rule
    // lives in one place even though it has to be applied twice.
    if (!this.requestRefreshToken) {
      return scopeForDeclinedRefreshGrant(
        this.cachedScope,
        this.configuredScope,
      );
    }
    return this.cachedScope;
  }

  /**
   * The `scope` the SDK's `auth()` sends on a refresh-token request (#2805).
   * `undefined` — the answer whenever {@link scopeOnRefresh} is off — means the
   * request carries no `scope`, the SDK's default.
   *
   * When it is on, the SDK requires the value not to exceed what was granted,
   * so the sources are tried in order of how directly they say that:
   *
   * 1. **The granted scope saved with the tokens** (`tokens.scope`). It is the
   *    authorization server's own statement of the grant, and it already
   *    reflects a step-up: a widened grant comes back with its token response.
   * 2. **The scope of the authorization request**, as persisted in OAuth
   *    storage. A token response may omit `scope` when it equals the requested
   *    one (RFC 6749 §5.1), so this is what was granted in that case. It is the
   *    same value {@link scope} requests with, so it gets the same #2068
   *    `offline_access` filter — see {@link scopeForDeclinedRefreshGrant} —
   *    applied only to remove tokens, never to add one the record lacks.
   * 3. **The configured scope**, for a store that recorded no request scope.
   *
   * A step-up that would *widen* the grant never reaches here: the SDK skips
   * refresh for it (`forceReauthorization`) and runs a new authorization
   * request, so this never asks a refresh for more than was granted.
   */
  async scopeForRefresh(
    tokens: StoredOAuthTokens,
  ): Promise<string | undefined> {
    if (!this.scopeOnRefresh) return undefined;
    const granted = tokens.scope?.trim();
    if (granted) return granted;
    const requested =
      (await this.storage.getScope(this.serverUrl))?.trim() ||
      this.configuredScope?.trim() ||
      undefined;
    if (!requested || this.requestRefreshToken) return requested;
    // The #2068 filter may only *remove* here. It can also add a configured
    // `offline_access` back, which is right for an authorization request but
    // not for a refresh: after a configuration change that token may not be
    // in the recorded grant, and asking for it fails an ordinary refresh with
    // `invalid_scope`. So keep only what both the filter and the record allow.
    const allowed = new Set(
      scopeForDeclinedRefreshGrant(requested, this.configuredScope)?.split(
        /\s+/,
      ),
    );
    const kept = requested.split(/\s+/).filter((token) => allowed.has(token));
    return kept.length > 0 ? kept.join(" ") : undefined;
  }

  get redirectUrl(): string {
    return this.redirectUrlProvider.getRedirectUrl();
  }

  get redirect_uris(): string[] {
    return [this.redirectUrl];
  }

  get clientMetadata(): OAuthClientMetadata {
    const metadata: OAuthClientMetadata = {
      redirect_uris: this.redirect_uris,
      token_endpoint_auth_method: "none",
      // #2068: `refresh_token` is declared by default, and dropped when the
      // server's "Request refresh token" setting is off — which stops the SDK
      // *adding* `offline_access` (and so the `prompt=consent` it forces). It
      // does not remove an `offline_access` that reaches the scope another way.
      // See `OAuthProviderConfig.requestRefreshToken`.
      grant_types: this.requestRefreshToken
        ? ["authorization_code", "refresh_token"]
        : ["authorization_code"],
      response_types: ["code"],
      client_name: "MCP Inspector",
      client_uri: "https://github.com/modelcontextprotocol/inspector",
      scope: this.scope ?? "",
      // SEP-837: the Inspector is a locally-hosted app reached over localhost, so
      // it registers as a native client. OIDC-flavored ASes default an omitted
      // `application_type` to `"web"`, which forbids loopback redirect URIs and
      // rejects DCR. (The SDK also infers `"native"` from loopback `redirect_uris`;
      // declaring it explicitly keeps the value visible and correct even when the
      // redirect host is not itself a loopback literal.)
      application_type: "native",
    };

    // Note: clientMetadataUrl for CIMD mode is passed to registerClient() directly,
    // not as part of clientMetadata. The SDK handles CIMD separately.

    return metadata;
  }

  state(): string | Promise<string> {
    const state = generateOAuthState();
    // The SDK calls `state()` immediately before `saveCodeVerifier()`, so this
    // is the flow the verifier about to be saved belongs to (#2726).
    this.flowId = state;
    return state;
  }

  /**
   * Bind this provider to the flow a callback's `state` names, so
   * {@link codeVerifier} reads that flow's verifier and no other (#2726). A
   * `state` that is not one of ours binds nothing — and, with a flow store, a
   * flow-less read then fails rather than reaching for the shared slot.
   */
  resumeAuthorizationFlow(state: string): void {
    this.flowId = parseOAuthState(state)?.authId;
  }

  /** Drop the bound flow's verifier once its exchange has completed. */
  async clearAuthorizationFlow(): Promise<void> {
    if (this.flowStore && this.flowId) {
      await this.flowStore.clearCodeVerifier(this.flowId);
    }
  }

  async clientInformation(
    ctx?: OAuthClientInformationContext,
  ): Promise<OAuthClientInformation | undefined> {
    // Try preregistered (static, issuer-independent) first, then the per-issuer
    // dynamic registration (SEP-2352 — keyed by `ctx.issuer`).
    const preregistered: StoredOAuthClientInformation | undefined =
      await this.storage.getClientInformation(this.serverUrl, true);
    if (preregistered) {
      // The static client keeps the stamp the SDK gave it (#2751), but it is
      // configured per server, not per AS — a stamp naming another issuer must
      // not make the SDK discard it. Handed back unstamped, the SDK uses it and
      // re-binds it to `ctx.issuer`, as it did before the stamp persisted. The
      // comparison is exact: a false mismatch costs one warning and a re-stamp.
      if (
        ctx?.issuer !== undefined &&
        preregistered.issuer !== undefined &&
        preregistered.issuer !== ctx.issuer
      ) {
        return { ...preregistered, issuer: undefined };
      }
      return preregistered;
    }
    return await this.storage.getClientInformation(
      this.serverUrl,
      false,
      ctx?.issuer,
    );
  }

  async saveClientInformation(
    clientInformation: StoredOAuthClientInformation,
    // SDK v2's `OAuthClientProvider.saveClientInformation` passes an
    // `OAuthClientInformationContext` ({ issuer }); our own DCR/CIMD callers
    // pass `SaveClientInformationOptions` ({ registrationKind }). Accept either
    // and read whichever keys are present. The SDK supplies `issuer` (SEP-2352
    // per-AS keying) and never a kind, so `resolveSdkRegistrationKind` recovers
    // one. Our own callers always supply the kind, and supply the `issuer` too
    // when they know it — `ensureCimdClientRegistration` does, having just
    // discovered it; the unkeyed slot is only for the case where AS metadata
    // carried no `issuer` at all.
    options?: SaveClientInformationOptions | OAuthClientInformationContext,
  ): Promise<void> {
    const issuer = options && "issuer" in options ? options.issuer : undefined;
    if (
      issuer !== undefined &&
      !(options && "registrationKind" in options) &&
      (await this.backStampPreregistered(clientInformation, issuer))
    ) {
      return;
    }
    const registrationKind =
      options && "registrationKind" in options
        ? options.registrationKind
        : await this.resolveSdkRegistrationKind(clientInformation, issuer);
    await this.storage.saveClientInformation(
      this.serverUrl,
      clientInformation,
      {
        registrationKind,
        issuer,
      },
    );
  }

  /**
   * Write the SDK's issuer back-stamp of the static client onto the
   * preregistered slot, where {@link clientInformation} reads it (#2751).
   * `clientInformation()` answers from that slot first, so when the SDK
   * stamps the `client_id` it was just handed, it is stamping the static
   * client. Routed through `resolveSdkRegistrationKind` instead, the stamp
   * landed in a per-issuer dynamic slot the preregistered read never looks at,
   * so it was lost and the SDK warned again on every run. Returns whether the
   * save was a back-stamp of the static client.
   */
  private async backStampPreregistered(
    clientInformation: OAuthClientInformation,
    issuer: string,
  ): Promise<boolean> {
    const preregistered = await this.storage.getClientInformation(
      this.serverUrl,
      true,
    );
    if (preregistered?.client_id !== clientInformation.client_id) return false;
    await this.storage.savePreregisteredClientInformation(this.serverUrl, {
      ...preregistered,
      issuer,
    });
    return true;
  }

  /**
   * Resolve the registration kind for a save that carries no explicit one — that
   * is, one the SDK made. SDK v2's `saveClientInformation` contract passes only
   * `{ issuer }`, so the mechanism cannot be handed to us; treating every such
   * save as DCR is what relabeled a CIMD registration `Dynamic (DCR)` in
   * Connection Info the moment the SDK bound it to an issuer (#2242).
   *
   * Two cases reach here, and they are told apart by whether a registration
   * already exists for this issuer:
   *
   * - **A back-stamp.** A registration is already stored for this issuer under
   *   this `client_id`, and the SDK is only adding the `issuer` to it. Its
   *   recorded kind is the answer — kind and credential are written and cleared
   *   together, so a stored registration always has one.
   * - **A new registration.** Nothing is stored for this issuer, so this save
   *   creates it. SDK v2 `auth()` reaches its URL-based-client-ID branch — rather
   *   than `registerClient` — exactly when the AS advertises
   *   `client_id_metadata_document_supported` and a `clientMetadataUrl` is
   *   configured, and it persists the AS metadata via `saveDiscoveryState`
   *   *before* it reads or writes client information. So the branch it took is
   *   not inferred here, it is read back from the state it just wrote.
   *
   * This is why the check is not "the `client_id` looks like our metadata URL".
   * RFC 7591 §3.2 makes a dynamically issued `client_id` opaque, so an AS may
   * mint that very URL from `POST /register`; the URL comparison only decides
   * whether CIMD is *in play* for this connection, and the two cases above decide
   * what actually happened (#2242, Copilot).
   *
   * Consequences worth stating, since each was a defect on the way here:
   *
   * - An existing DCR whose `client_id` happens to be the metadata URL stays
   *   `dcr` — it takes the back-stamp path and its recorded kind says so.
   * - `invalidateCredentials("client")`, which SDK `auth()` calls on
   *   `invalid_client` before retrying, clears the registration and its kind. The
   *   retry therefore takes the new-registration path and is answered from
   *   discovery state, which that clear does not touch.
   * - A second AS behind one resource gets its own answer, since discovery state
   *   describes the issuer the SDK actually resolved. One that does not advertise
   *   CIMD is `dcr` even when it mints the metadata URL as its `client_id`.
   * - A transient failure in our own CIMD preflight costs nothing: the SDK's own
   *   discovery is what this reads.
   */
  private async resolveSdkRegistrationKind(
    clientInformation: OAuthClientInformation,
    issuer: string | undefined,
  ): Promise<SaveClientInformationOptions["registrationKind"]> {
    const clientMetadataUrl = this.clientMetadataUrl?.trim();
    if (
      !clientMetadataUrl ||
      clientInformation.client_id !== clientMetadataUrl
    ) {
      return "dcr";
    }

    // Issuer-keyed, with `getClientInformation`'s own fallback to the unkeyed
    // slot covering a registration written before an issuer was known.
    const stored = await this.storage.getClientInformation(
      this.serverUrl,
      false,
      issuer,
    );
    if (stored?.client_id === clientMetadataUrl) {
      const storedKind = await this.storage.getClientRegistrationKind(
        this.serverUrl,
        issuer,
      );
      // `"static"` lives in the preregistered slot, never this one.
      return storedKind === "cimd" ? "cimd" : "dcr";
    }

    // A new registration: read back the branch the SDK took.
    const discovery = await this.storage.getDiscoveryState(this.serverUrl);
    const metadata = discovery?.authorizationServerMetadata;
    // Require the metadata to describe *this* issuer, so a state left over from
    // a previously resolved AS cannot answer for a different one.
    if (issuer !== undefined && metadata?.issuer !== issuer) return "dcr";
    return metadata?.client_id_metadata_document_supported === true
      ? "cimd"
      : "dcr";
  }

  async saveScope(scope: string | undefined): Promise<void> {
    await this.storage.saveScope(this.serverUrl, scope);
    this.cachedScope = scope;
  }

  async savePreregisteredClientInformation(
    clientInformation: OAuthClientInformation,
  ): Promise<void> {
    // Called with the configured client on every startup. Carry the SDK's
    // issuer stamp over while that client is unchanged, so re-seeding does not
    // drop it (#2751); a changed client starts unstamped.
    const existing: StoredOAuthClientInformation | undefined =
      await this.storage.getClientInformation(this.serverUrl, true);
    const stamp =
      existing?.client_id === clientInformation.client_id &&
      existing.client_secret === clientInformation.client_secret
        ? existing.issuer
        : undefined;
    await this.storage.savePreregisteredClientInformation(
      this.serverUrl,
      stamp === undefined
        ? clientInformation
        : { ...clientInformation, issuer: stamp },
    );
  }

  async tokens(
    ctx?: OAuthClientInformationContext,
  ): Promise<OAuthTokens | undefined> {
    return await this.storage.getTokens(this.serverUrl, ctx?.issuer);
  }

  async saveTokens(
    tokens: OAuthTokens,
    ctx?: OAuthClientInformationContext,
  ): Promise<void> {
    await this.storage.saveTokens(this.serverUrl, tokens, {
      issuer: ctx?.issuer,
    });
    // #2981: store the key that signed this token request beside the tokens
    // it bound, so the pair stays consistent even when another provider
    // stored a different key in the meantime — the last tokens saved win, and
    // their key with them.
    if (this.dpopEnabled && this.dpopState) {
      await this.storage.saveDpopKey(this.serverUrl, this.dpopState.key);
    }
  }

  redirectToAuthorization(authorizationUrl: URL): void {
    // #2018: the SDK builds the authorize URL and offers no hook for extra
    // parameters, so the per-server ones are merged here — the one seam that
    // sees the finished URL before navigation. Everything downstream (the
    // captured URL used by the step-up modal, the event, the navigation) uses
    // the merged URL so all three agree on what was actually requested.
    this.performAuthorizationRedirect(
      applyAuthorizationParams(authorizationUrl, this.authorizationParams),
    );
  }

  /**
   * Redirect to an authorize URL belonging to a **different** authorization
   * server than the one this provider was configured for, so the per-server
   * custom parameters (#2018) MUST NOT be applied.
   *
   * The only caller is the enterprise-managed (EMA) transport provider, which
   * discards the resource AS URL and sends the user to the enterprise IdP
   * instead. Parameters a user configured for their MCP server's authorization
   * server — a `kc_idp_hint`, an `audience` — are meaningless and potentially
   * flow-breaking on the IdP's, and appending them there would leak per-server
   * config across an authorization-server boundary.
   */
  redirectToExternalAuthorization(authorizationUrl: URL): void {
    this.performAuthorizationRedirect(authorizationUrl);
  }

  /** Capture, announce, and navigate to a finished authorize URL. */
  private performAuthorizationRedirect(authorizationUrl: URL): void {
    // Capture URL for return value
    this.capturedAuthUrl = authorizationUrl;

    if (!this.suppressAuthorizationNavigation) {
      if (this.eventTarget) {
        this.eventTarget.dispatchEvent(
          new CustomEvent("oauthAuthorizationRequired", {
            detail: { url: authorizationUrl },
          }),
        );
      }
      this.navigation.navigateToAuthorization(authorizationUrl);
    }
  }

  async saveCodeVerifier(codeVerifier: string): Promise<void> {
    if (this.flowStore && this.flowId) {
      await this.flowStore.saveCodeVerifier(
        this.flowId,
        this.serverUrl,
        codeVerifier,
      );
      return;
    }
    await this.storage.saveCodeVerifier(this.serverUrl, codeVerifier);
  }

  async codeVerifier(): Promise<string> {
    if (this.flowStore) {
      // Never fall back to the shared slot here: whatever it holds belongs to
      // some other flow, and exchanging with it is exactly the PKCE failure
      // this store exists to prevent (#2726).
      const verifier = this.flowId
        ? await this.flowStore.getCodeVerifier(this.flowId, this.serverUrl)
        : undefined;
      if (!verifier) {
        throw new Error(
          "No code verifier saved for this authorization flow. It may have been started in another browser tab or already completed; please re-authenticate.",
        );
      }
      return verifier;
    }
    const verifier = await this.storage.getCodeVerifier(this.serverUrl);
    if (!verifier) {
      throw new Error("No code verifier saved for session");
    }
    return verifier;
  }

  async clear(): Promise<void> {
    await this.storage.clear(this.serverUrl);
  }

  async getServerMetadata(): Promise<OAuthMetadata | null> {
    return this.storage.getServerMetadata(this.serverUrl);
  }

  async saveServerMetadata(metadata: OAuthMetadata): Promise<void> {
    await this.storage.saveServerMetadata(this.serverUrl, metadata);
  }

  /**
   * SEP-2352 discovery-state round-trip. The SDK persists RFC 9728/8414 discovery
   * here (alongside the code verifier) so that on the authorization-code callback
   * leg it can compare the resolved AS `issuer` against the one recorded at
   * redirect time and reject a mismatch (`AuthorizationServerMismatchError`).
   * Without these two methods the SDK only `console.warn`s and the binding check
   * is inactive.
   */
  async saveDiscoveryState(state: OAuthDiscoveryState): Promise<void> {
    await this.storage.saveDiscoveryState(this.serverUrl, state);
  }

  /**
   * ⚠️ The SDK trusts cached authorization-server metadata without re-running
   * the RFC 8414 §3.3 issuer check: `auth()` only discovers — and so only
   * validates — when the cached state carries no metadata. A document accepted
   * while `skipIssuerMetadataValidation` was on would therefore keep being
   * used after the setting is turned off, and turning it off would restore
   * nothing (#2983, Copilot).
   *
   * So with the check on, cached metadata that would not pass it is withheld.
   * Only the metadata: the recorded `authorizationServerUrl` stays, which is
   * what makes the SDK re-discover *that* authorization server — strictly, so
   * the mismatch is reported again — and keeps the callback leg's binding
   * intact. Stored state is left alone, so re-enabling the setting finds it.
   */
  async discoveryState(): Promise<OAuthDiscoveryState | undefined> {
    const state = await this.storage.getDiscoveryState(this.serverUrl);
    const issuer = state?.authorizationServerMetadata?.issuer;
    if (
      !state ||
      issuer === undefined ||
      this.skipIssuerMetadataValidation ||
      issuerMatchesAuthorizationServerUrl(issuer, state.authorizationServerUrl)
    ) {
      return state;
    }
    const withoutMetadata = { ...state };
    delete withoutMetadata.authorizationServerMetadata;
    return withoutMetadata;
  }

  /**
   * SEP-2352 credential invalidation. The SDK calls this to drop credentials the
   * server has rejected; hosts also call `'discovery'` on repeated 401s so a
   * changed `authorization_servers` list is re-fetched.
   */
  async invalidateCredentials(
    scope: "all" | "client" | "tokens" | "verifier" | "discovery",
  ): Promise<void> {
    switch (scope) {
      case "all":
        await this.storage.clear(this.serverUrl);
        return;
      case "client":
        await this.storage.clearClientInformation(this.serverUrl);
        return;
      case "tokens":
        await this.storage.clearTokens(this.serverUrl);
        return;
      case "verifier":
        if (this.flowStore) {
          await this.clearAuthorizationFlow();
          return;
        }
        await this.storage.clearCodeVerifier(this.serverUrl);
        return;
      case "discovery":
        await this.storage.clearDiscoveryState(this.serverUrl);
        return;
    }
  }
}
