/**
 * `OAuthStorageBase`, the one concrete OAuthStorage: in-memory state plus a
 * pluggable persist backend (file, remote HTTP, sessionStorage). Also restores
 * the SEP-2352 `issuer` stamp the SDK schemas strip on parse, which is what
 * lets the SDK reject reusing credentials across authorization servers. See the
 * comment on `OAuthStorageCoordination` below for why instances share a latch.
 */

import type {
  OAuthClientInformation,
  StoredOAuthClientInformation as SdkStoredOAuthClientInformation,
  OAuthTokens,
  OAuthMetadata,
  OAuthDiscoveryState,
} from "@modelcontextprotocol/client";
import {
  OAuthClientInformationSchema,
  OAuthTokensSchema,
} from "@modelcontextprotocol/core";
import type { OAuthStorage, RevocationSnapshot } from "./storage.js";
import {
  hasIssuerTokens,
  issuerTokensAreOrdinary,
  type OAuthMemoryStore,
  type ServerOAuthState,
  type IssuerBoundOAuthState,
} from "./store.js";
import type {
  OAuthPersistBackend,
  OAuthPersistSections,
} from "./oauth-persist.js";
import type {
  IdpSessionState,
  OAuthClientRegistrationKind,
  SaveClientInformationOptions,
  GetTokensOptions,
  SaveTokensOptions,
} from "./storage.js";
import { getOwnEntry, setOwnEntry } from "../storage/own-entry.js";
import { isCompleteDpopKey, type CompleteDpopKey } from "./dpop.js";

/**
 * Re-attach the `issuer` stamp (SEP-2352) that `OAuthTokensSchema` /
 * `OAuthClientInformationSchema` strip on parse. The stamp is the `byIssuer` key,
 * so it is recovered from the key rather than the parsed value — this is what lets
 * the SDK's `discardIfIssuerMismatch` reject cross-AS credential reuse.
 */
function withIssuer<T extends object>(value: T, issuer: string | undefined): T {
  return issuer === undefined ? value : { ...value, issuer };
}

/**
 * The `issuer` stamp a preregistered client was saved with. A static client
 * has no `byIssuer` key to recover its stamp from, so it carries the stamp on
 * the stored value itself (#2751).
 */
function storedIssuerStamp(value: object): string | undefined {
  return "issuer" in value && typeof value.issuer === "string"
    ? value.issuer
    : undefined;
}

/**
 * Load/persist coordination for one logical store: the load-once latch and
 * the write-serializing persist queue. Instances that share an
 * {@link OAuthMemoryStore} (Node caches one per state-file path) must share
 * this object too — with a per-instance latch, a second instance's first
 * `load()` would `replace()` the shared memory with older disk state, and a
 * mutation another instance made in the meantime would silently vanish while
 * its mutator had already resolved as success.
 */
export class OAuthStorageCoordination {
  loaded = false;
  loadPromise: Promise<void> | undefined;
  /** Serializes persist writes so concurrent mutators cannot reorder POSTs. */
  persistQueue: Promise<void> = Promise.resolve();
}

/**
 * Concrete OAuthStorage implementation backed by in-memory state and an explicit
 * persist backend (file, remote HTTP, sessionStorage, …).
 */
export class OAuthStorageBase implements OAuthStorage {
  private readonly coordination: OAuthStorageCoordination;
  private readonly memory: OAuthMemoryStore;
  private readonly backend: OAuthPersistBackend;

  constructor(
    memory: OAuthMemoryStore,
    backend: OAuthPersistBackend,
    coordination: OAuthStorageCoordination = new OAuthStorageCoordination(),
  ) {
    this.memory = memory;
    this.backend = backend;
    this.coordination = coordination;
  }

  load(): Promise<void> {
    const coordination = this.coordination;
    if (!coordination.loadPromise) {
      // A failed load must not stick: caching the rejection would brick the
      // storage until restart. Clearing it lets the next call retry once the
      // outage passes — and until a load *succeeds*, every mutation rejects
      // in ensureLoaded, so an unreadable store can never look empty and
      // feed deletions (see joinSnapshot's strict read).
      coordination.loadPromise = this.doLoad().catch((error: unknown) => {
        coordination.loadPromise = undefined;
        throw error;
      });
    }
    return coordination.loadPromise;
  }

  private async doLoad(): Promise<void> {
    if (this.coordination.loaded) {
      return;
    }
    const snapshot = await this.backend.read();
    if (snapshot) {
      this.memory.replace(snapshot);
    }
    this.coordination.loaded = true;
  }

  private async ensureLoaded(): Promise<void> {
    await this.load();
  }

  /**
   * Flush memory to the backend, naming the sections the calling mutation
   * touched so shared-store backends can merge just those entries over a
   * fresh read (the clobber fix — see {@link OAuthPersistSections}). The
   * snapshot is taken *inside* the queued closure, so a write that waited in
   * the queue carries the state as of when it actually runs, coalescing with
   * any mutations that landed in memory while it waited.
   */
  private async persist(sections: OAuthPersistSections): Promise<void> {
    const prior = this.coordination.persistQueue;
    const tracked = prior
      .catch(() => {})
      .then(() => this.backend.write(this.memory.snapshot(), sections));
    this.coordination.persistQueue = tracked;
    await tracked;
  }

  /**
   * Resolve the AS-`issuer` key whose credentials answer a read. An explicit
   * `issuer` (from the SDK's `ctx.issuer`) wins; otherwise the most-recently-saved
   * `activeIssuer` answers the transport's ctx-less per-request bearer read.
   */
  private resolveReadIssuer(
    state: ServerOAuthState,
    issuer?: string,
  ): string | undefined {
    return issuer ?? state.activeIssuer;
  }

  /** Read the issuer-bound slot for a read, if one exists. */
  private issuerSlot(
    state: ServerOAuthState,
    issuer?: string,
  ): IssuerBoundOAuthState | undefined {
    const key = this.resolveReadIssuer(state, issuer);
    // Own-property read: a missing `__proto__` issuer must answer
    // `undefined`, not the inherited `Object.prototype`.
    return key ? getOwnEntry(state.byIssuer, key) : undefined;
  }

  /**
   * Read-modify-write the `byIssuer[issuer]` slot, set `activeIssuer`, and clear
   * the given legacy top-level fallback fields (lazy migration — the fallback is
   * promoted into the keyed slot on first issuer-stamped save).
   */
  private updateIssuerSlot(
    serverUrl: string,
    issuer: string,
    updates: Partial<IssuerBoundOAuthState>,
    clearLegacy: Partial<ServerOAuthState>,
    // Saves promote the issuer to `activeIssuer` (it answers ctx-less reads);
    // clears must not — clearing one AS's credentials shouldn't make it the
    // active one.
    setActive = true,
  ): void {
    const state = this.memory.getState().getServerState(serverUrl);
    const byIssuer = {
      ...state.byIssuer,
      // The computed key defines an own property; the merge-base read needs
      // the own guard so an absent `__proto__` slot reads as undefined.
      [issuer]: { ...getOwnEntry(state.byIssuer, issuer), ...updates },
    };
    this.memory.getState().setServerState(serverUrl, {
      byIssuer,
      ...(setActive && { activeIssuer: issuer }),
      ...clearLegacy,
    });
  }

  /** Apply `fn` to every issuer slot (used by issuer-agnostic clears). */
  private mapIssuerSlots(
    state: ServerOAuthState,
    fn: (slot: IssuerBoundOAuthState) => Partial<IssuerBoundOAuthState>,
  ): Record<string, IssuerBoundOAuthState> {
    const byIssuer: Record<string, IssuerBoundOAuthState> = {};
    for (const [key, slot] of Object.entries(state.byIssuer ?? {})) {
      // Own-property write: a persisted `__proto__` issuer key would hit the
      // prototype setter here, silently dropping that issuer's slot from the
      // rebuilt map — an issuer-agnostic clear of one field would then erase
      // the slot's *other* credentials too.
      setOwnEntry(byIssuer, key, { ...slot, ...fn(slot) });
    }
    return byIssuer;
  }

  async getClientInformation(
    serverUrl: string,
    isPreregistered?: boolean,
    issuer?: string,
  ): Promise<OAuthClientInformation | undefined> {
    await this.ensureLoaded();
    const state = this.memory.getState().getServerState(serverUrl);

    if (isPreregistered) {
      const prereg = state.preregisteredClientInformation;
      return prereg
        ? withIssuer(
            await OAuthClientInformationSchema.parseAsync(prereg),
            storedIssuerStamp(prereg),
          )
        : undefined;
    }

    // Per-issuer registration (SEP-2352), falling back to the legacy unkeyed slot.
    const slot = this.issuerSlot(state, issuer);
    const fromSlot = slot?.clientInformation;
    const clientInfo = fromSlot ?? state.clientInformation;
    if (!clientInfo) {
      return undefined;
    }
    const parsed = await OAuthClientInformationSchema.parseAsync(clientInfo);
    // Stamp only when the value actually came from the issuer-keyed slot. Gating
    // on `fromSlot` (not merely on the slot existing) keeps a legacy unkeyed
    // credential — potentially minted by a *different* AS — from being stamped
    // with this issuer, which would defeat the SDK's discardIfIssuerMismatch.
    return withIssuer(
      parsed,
      fromSlot ? this.resolveReadIssuer(state, issuer) : undefined,
    );
  }

  async getClientRegistrationKind(
    serverUrl: string,
    issuer?: string,
  ): Promise<OAuthClientRegistrationKind | undefined> {
    await this.ensureLoaded();
    const state = this.memory.getState().getServerState(serverUrl);
    return (
      this.issuerSlot(state, issuer)?.clientRegistrationKind ??
      state.clientRegistrationKind
    );
  }

  async saveClientInformation(
    serverUrl: string,
    clientInformation: OAuthClientInformation,
    options: SaveClientInformationOptions,
  ): Promise<void> {
    await this.ensureLoaded();
    if (options.issuer !== undefined) {
      this.updateIssuerSlot(
        serverUrl,
        options.issuer,
        {
          clientInformation,
          clientRegistrationKind: options.registrationKind,
        },
        { clientInformation: undefined, clientRegistrationKind: undefined },
      );
    } else {
      // No issuer yet (our own DCR/CIMD pre-registration callers): write the
      // unkeyed slot; the SDK promotes it per-issuer on the next stamped save.
      this.memory.getState().setServerState(serverUrl, {
        clientInformation,
        clientRegistrationKind: options.registrationKind,
      });
    }
    await this.persist({ servers: [serverUrl] });
  }

  async savePreregisteredClientInformation(
    serverUrl: string,
    clientInformation: SdkStoredOAuthClientInformation,
  ): Promise<void> {
    await this.ensureLoaded();
    this.memory.getState().setServerState(serverUrl, {
      preregisteredClientInformation: clientInformation,
      clientRegistrationKind: "static",
    });
    await this.persist({ servers: [serverUrl] });
  }

  async clearClientInformation(
    serverUrl: string,
    isPreregistered?: boolean,
    issuer?: string,
  ): Promise<void> {
    await this.ensureLoaded();

    if (isPreregistered) {
      this.memory.getState().setServerState(serverUrl, {
        preregisteredClientInformation: undefined,
      });
      await this.persist({ servers: [serverUrl] });
      return;
    }

    if (issuer !== undefined) {
      this.updateIssuerSlot(
        serverUrl,
        issuer,
        { clientInformation: undefined, clientRegistrationKind: undefined },
        {},
        false,
      );
    } else {
      // Clear every issuer's registration plus the legacy unkeyed entry.
      const state = this.memory.getState().getServerState(serverUrl);
      const byIssuer = this.mapIssuerSlots(state, () => ({
        clientInformation: undefined,
        clientRegistrationKind: undefined,
      }));
      this.memory.getState().setServerState(serverUrl, {
        byIssuer,
        clientInformation: undefined,
        clientRegistrationKind: undefined,
      });
    }
    await this.persist({ servers: [serverUrl] });
  }

  async getTokens(
    serverUrl: string,
    issuer?: string,
    options?: GetTokensOptions,
  ): Promise<OAuthTokens | undefined> {
    await this.ensureLoaded();
    const state = this.memory.getState().getServerState(serverUrl);
    const wanted = options?.enterpriseManaged;
    // `saveTokens` keeps EMA tokens unkeyed and flagged, so the issuer slots
    // hold only ordinary grants.
    const unkeyedIsEma = state.enterpriseManaged === true;
    const fromSlot =
      wanted === true ? undefined : this.issuerSlot(state, issuer)?.tokens;
    const unkeyed =
      wanted === undefined || wanted === unkeyedIsEma
        ? state.tokens
        : undefined;
    const tokens = fromSlot ?? unkeyed;
    if (!tokens) {
      return undefined;
    }
    // Serve only a full, servable token set. A partial payload — say a
    // refresh-only entry inherited from a legacy plaintext file (see
    // `splitTokens` in oauth-secrets.ts) — is kept in the secret store and
    // rejoined for the CLI's stored-token refresh, but *serving* it here
    // would hand the SDK a token set with no access token; and a throw
    // would brick every flow that touches this server instead of prompting
    // re-authorization. "No usable tokens" is the answer that re-authorizes.
    const result = await OAuthTokensSchema.safeParseAsync(tokens);
    if (!result.success) {
      return undefined;
    }
    // Stamp only when the value came from the issuer-keyed slot (see
    // getClientInformation) — never stamp a legacy unkeyed token with this issuer.
    return withIssuer(
      result.data,
      fromSlot ? this.resolveReadIssuer(state, issuer) : undefined,
    );
  }

  async saveTokens(
    serverUrl: string,
    tokens: OAuthTokens,
    options?: SaveTokensOptions,
  ): Promise<void> {
    await this.ensureLoaded();
    const enterpriseManaged = options?.enterpriseManaged === true;
    const ordinaryIssuerTokens = issuerTokensAreOrdinary(
      this.memory.getState().getServerState(serverUrl),
    );
    if (options?.issuer !== undefined && !enterpriseManaged) {
      this.updateIssuerSlot(
        serverUrl,
        options.issuer,
        { tokens },
        {
          tokens: undefined,
          // The EMA tokens go with this save, so their flag does too (#3315),
          // unless it still warns about what an earlier version left here.
          ...(ordinaryIssuerTokens && {
            enterpriseManaged: undefined,
            issuerTokensOrdinary: undefined,
          }),
        },
      );
    } else {
      this.memory.getState().setServerState(serverUrl, {
        tokens,
        // Set either way: the flag says what the unkeyed tokens are, which
        // `getTokens` relies on.
        enterpriseManaged: enterpriseManaged || undefined,
        issuerTokensOrdinary:
          (enterpriseManaged && ordinaryIssuerTokens) || undefined,
      });
    }
    await this.persist({ servers: [serverUrl] });
  }

  async clearTokens(serverUrl: string, issuer?: string): Promise<void> {
    await this.ensureLoaded();
    if (issuer !== undefined) {
      this.updateIssuerSlot(
        serverUrl,
        issuer,
        { tokens: undefined },
        {},
        false,
      );
    } else {
      const state = this.memory.getState().getServerState(serverUrl);
      const byIssuer = this.mapIssuerSlots(state, () => ({
        tokens: undefined,
      }));
      this.memory
        .getState()
        .setServerState(serverUrl, { byIssuer, tokens: undefined });
    }
    // #2981: the DPoP key goes with the last token. One issuer's clear leaves
    // it while another issuer still holds tokens that may be bound to it.
    if (!this.hasAnyTokens(this.memory.getState().getServerState(serverUrl))) {
      this.memory.getState().setServerState(serverUrl, { dpopKey: undefined });
    }
    await this.persist({ servers: [serverUrl] });
  }

  /** Whether any token slot of this server — keyed or legacy — is filled. */
  private hasAnyTokens(state: ServerOAuthState): boolean {
    return state.tokens !== undefined || hasIssuerTokens(state);
  }

  async getDpopKey(serverUrl: string): Promise<CompleteDpopKey | undefined> {
    await this.ensureLoaded();
    const { dpopKey } = this.memory.getState().getServerState(serverUrl);
    // A residue without its private half (a secret store that lost the
    // value, say) cannot sign; answering "none" makes the provider mint a
    // fresh key, and the tokens bound to the lost one re-authorize.
    return isCompleteDpopKey(dpopKey) ? dpopKey : undefined;
  }

  async saveDpopKey(serverUrl: string, key: CompleteDpopKey): Promise<void> {
    await this.ensureLoaded();
    this.memory.getState().setServerState(serverUrl, { dpopKey: key });
    await this.persist({ servers: [serverUrl] });
  }

  async getCodeVerifier(serverUrl: string): Promise<string | undefined> {
    await this.ensureLoaded();
    const state = this.memory.getState().getServerState(serverUrl);
    return state.codeVerifier;
  }

  async saveCodeVerifier(
    serverUrl: string,
    codeVerifier: string,
  ): Promise<void> {
    await this.ensureLoaded();
    this.memory.getState().setServerState(serverUrl, { codeVerifier });
    await this.persist({ servers: [serverUrl] });
  }

  async clearCodeVerifier(serverUrl: string): Promise<void> {
    await this.ensureLoaded();
    this.memory
      .getState()
      .setServerState(serverUrl, { codeVerifier: undefined });
    await this.persist({ servers: [serverUrl] });
  }

  async getScope(serverUrl: string): Promise<string | undefined> {
    await this.ensureLoaded();
    const state = this.memory.getState().getServerState(serverUrl);
    return state.scope;
  }

  async saveScope(serverUrl: string, scope: string | undefined): Promise<void> {
    await this.ensureLoaded();
    this.memory.getState().setServerState(serverUrl, { scope });
    await this.persist({ servers: [serverUrl] });
  }

  async clearScope(serverUrl: string): Promise<void> {
    await this.ensureLoaded();
    this.memory.getState().setServerState(serverUrl, { scope: undefined });
    await this.persist({ servers: [serverUrl] });
  }

  async getServerMetadata(serverUrl: string): Promise<OAuthMetadata | null> {
    await this.ensureLoaded();
    const state = this.memory.getState().getServerState(serverUrl);
    return state.serverMetadata || null;
  }

  async saveServerMetadata(
    serverUrl: string,
    metadata: OAuthMetadata,
  ): Promise<void> {
    await this.ensureLoaded();
    this.memory
      .getState()
      .setServerState(serverUrl, { serverMetadata: metadata });
    await this.persist({ servers: [serverUrl] });
  }

  async clearServerMetadata(serverUrl: string): Promise<void> {
    await this.ensureLoaded();
    this.memory
      .getState()
      .setServerState(serverUrl, { serverMetadata: undefined });
    await this.persist({ servers: [serverUrl] });
  }

  async getDiscoveryState(
    serverUrl: string,
  ): Promise<OAuthDiscoveryState | undefined> {
    await this.ensureLoaded();
    return this.memory.getState().getServerState(serverUrl).discoveryState;
  }

  async saveDiscoveryState(
    serverUrl: string,
    state: OAuthDiscoveryState,
  ): Promise<void> {
    await this.ensureLoaded();
    this.memory.getState().setServerState(serverUrl, { discoveryState: state });
    await this.persist({ servers: [serverUrl] });
  }

  async clearDiscoveryState(serverUrl: string): Promise<void> {
    await this.ensureLoaded();
    this.memory
      .getState()
      .setServerState(serverUrl, { discoveryState: undefined });
    await this.persist({ servers: [serverUrl] });
  }

  async takeRevocationSnapshot(serverUrl: string): Promise<RevocationSnapshot> {
    await this.ensureLoaded();
    // Everything below is synchronous on purpose: read and clear against one
    // view of the in-memory state, so nothing can land between them. The
    // persist is the only await, and it happens after the mutation.
    const state = this.memory.getState().getServerState(serverUrl);
    const snapshot: RevocationSnapshot = {
      byIssuer: Object.fromEntries(
        Object.entries(state.byIssuer ?? {}).map(([issuer, slot]) => [
          issuer,
          { tokens: slot?.tokens, clientInformation: slot?.clientInformation },
        ]),
      ),
      legacyTokens: state.tokens,
      legacyClientInformation: state.clientInformation,
      preregisteredClientInformation: state.preregisteredClientInformation,
      serverMetadata: state.serverMetadata,
      discoveryMetadata: state.discoveryState?.authorizationServerMetadata,
      discoveryAuthorizationServerUrl:
        state.discoveryState?.authorizationServerUrl,
    };
    this.memory.getState().clearServerState(serverUrl);
    await this.persist({ servers: [serverUrl] });
    return snapshot;
  }

  async clear(serverUrl: string): Promise<void> {
    await this.ensureLoaded();
    this.memory.getState().clearServerState(serverUrl);
    await this.persist({ servers: [serverUrl] });
  }

  async getIdpSession(issuer: string): Promise<IdpSessionState | undefined> {
    await this.ensureLoaded();
    const session = this.memory.getState().getIdpSession(issuer);
    if (
      !session.idToken &&
      !session.refreshToken &&
      session.idTokenExpiresAt === undefined
    ) {
      return undefined;
    }
    return session;
  }

  async saveIdpSession(
    issuer: string,
    session: Partial<IdpSessionState>,
  ): Promise<void> {
    await this.ensureLoaded();
    this.memory.getState().setIdpSession(issuer, session);
    await this.persist({ idpSessions: [issuer] });
  }

  async clearIdpSession(issuer: string): Promise<void> {
    await this.ensureLoaded();
    this.memory.getState().clearIdpSession(issuer);
    await this.persist({ idpSessions: [issuer] });
  }

  async clearEnterpriseManagedResourceServers(): Promise<void> {
    await this.ensureLoaded();
    // Capture the affected URLs *before* the clear — afterwards the
    // enterpriseManaged flags are gone from memory, and the persist needs to
    // name each affected entry so the merge propagates the change.
    const servers = Object.entries(this.memory.getState().servers)
      .filter(([, state]) => state.enterpriseManaged === true)
      .map(([url]) => url);
    this.memory.getState().clearEnterpriseManagedResourceServers();
    await this.persist({ servers });
  }
}
