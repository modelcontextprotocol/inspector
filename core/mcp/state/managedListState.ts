/**
 * ManagedListState: shared base for the per-primitive list state managers
 * (tools, prompts, resources, resource templates). Each keeps a full list in
 * sync with the server — loaded on connect, cleared on disconnect, paginated on
 * refresh — and (for the three with a sidebar indicator) tracks a "list changed
 * since last refresh" flag.
 *
 * Subclasses are thin: they supply a config (which list method to page, which
 * capability gates it, which `*Change` / `*ListChanged` events to use) and a
 * typed getter alias (`getTools()` etc.). All behavior lives here so the four
 * managers can't drift (#1444).
 */

import type { InspectorClientProtocol } from "../inspectorClientProtocol.js";
import type {
  InspectorClientEventMap,
  TypedEvent,
} from "../inspectorClientEventTarget.js";
import type {
  CacheMode,
  ServerCapabilities,
} from "@modelcontextprotocol/client";
import { isRecord } from "../../json/isRecord.js";
import { isClientDecodeRejection } from "../listSalvage.js";
import { isTerminalStatus } from "../types.js";
import type { RequestMetadata } from "../types.js";
import { TypedEventTarget } from "../typedEventTarget.js";

/**
 * Default delay (ms) for debouncing `list_changed` notifications. Servers
 * (e.g. the everything server) can emit a rapid burst; debouncing collapses the
 * burst into a single action once it settles (one indicator light when
 * auto-refresh is off, or one fetch when on) instead of one per notification
 * (#1444).
 */
export const DEFAULT_LIST_CHANGED_DEBOUNCE_MS = 250;

/**
 * Every managed-list event map carries the list-changed indicator event and the
 * last-fetch error (#1953).
 */
export interface ManagedListEventMap {
  /**
   * Fires when the "list changed since last refresh" flag flips. True when
   * this list's `list_changed` notification arrives (auto-refresh off), false
   * once the user refreshes or the connection drops. Drives the sidebar
   * list-changed indicator (#1402).
   */
  listChangedChange: boolean;
  /** The last fetch's failure, or `null` once a fetch succeeds. */
  errorChange: Error | null;
}

export interface ManagedListConfig<T, M extends ManagedListEventMap> {
  /**
   * The JSON-RPC method this list pages (e.g. "tools/list"). Used to attribute
   * a failed load back to its Protocol entry — see
   * `InspectorClientProtocol.markResponseRejected` (#1953).
   */
  listMethod: string;
  /** The `*Change` event this manager dispatches (e.g. "toolsChange"). */
  changeEvent: keyof M;
  /** The client notification that signals the list changed. */
  listChangedEvent: keyof InspectorClientEventMap;
  /**
   * What gates the list call (empty list when it fails). A top-level server
   * capability key for the core primitives; a predicate for a list whose gate
   * is not one — the Events extension, declared under
   * `capabilities.extensions` and valid only on a modern era (#3028).
   */
  supported:
    | keyof ServerCapabilities
    | ((client: InspectorClientProtocol) => boolean);
  /**
   * Fetch the complete (all-page) list from the client. Delegates page walking
   * to the SDK's cache-aware high-level verb (via the client's `listAll*`
   * methods), which also lets `cacheMode` select the cache disposition.
   */
  fetchAll: (
    client: InspectorClientProtocol,
    cacheMode: CacheMode | undefined,
    metadata: RequestMetadata | undefined,
  ) => Promise<T[]>;
  /**
   * Whether this list drives a list-changed indicator. When true, a
   * `list_changed` in non-auto-refresh mode lights the indicator blindly (no
   * list call); when false (resource templates, which have no indicator of
   * their own), a `list_changed` in non-auto mode does nothing — the list is
   * pulled via the screen's Refresh instead.
   */
  supportsIndicator: boolean;
  /**
   * Whether this list has a paged (paginated) counterpart that drives the
   * display when `paginatedLists` is on. Only such lists defer their
   * connect-time / `list_changed` aggregate walk in paginated mode (tools,
   * prompts, resources). Lists with no paged counterpart (resource templates)
   * set this `false` so they still aggregate on connect regardless of the
   * setting — otherwise they'd never load in paginated mode (#1721).
   */
  deferWhenPaginated: boolean;
  /** Debounce delay (ms) for `list_changed` bursts. */
  debounceMs: number;
}

/** A fetched list, and whether fetching it walked past page one (#3364). */
interface FetchOutcome<T> {
  items: T[];
  multiPage: boolean;
}

export abstract class ManagedListState<
  T,
  M extends ManagedListEventMap,
> extends TypedEventTarget<M> {
  protected items: T[] = [];
  protected client: InspectorClientProtocol | null = null;
  private unsubscribe: (() => void) | null = null;
  private _metadata: RequestMetadata | undefined = undefined;
  private listChanged = false;
  // The last fetch's failure, kept as observable state so a load that fails
  // (a transport error, or a result the SDK codec rejects as invalid) is
  // rendered by the list panel instead of vanishing into an unhandled
  // rejection — which read as "this server has no tools" (#1953).
  private error: Error | null = null;
  // Whether a fetch has committed a list this session. Until it has, the empty
  // `items` mean "not loaded yet", not "the server has none" — a distinction a
  // count of the list cannot make from `items` alone (#2607). Set and cleared
  // just before the `*Change` dispatch, so a reader keyed on that event sees it.
  private loaded = false;
  // Whether the last fetch that reached the wire walked past page one — what
  // decides whether the sidebar offers the Paginated switch (#3364). The SDK
  // walks the pages inside its aggregate verb, so the count is read off the
  // requests the walk sends, not off a result. Committed with the list, like
  // `loaded`, so it never flips mid-walk.
  private multiPage = false;
  private readonly config: ManagedListConfig<T, M>;
  // Debounce a burst of `list_changed` notifications into a single
  // refresh (or one indicator light) once it settles.
  private listChangedTimer: ReturnType<typeof setTimeout> | null = null;
  // Second line of defense beyond the debounce, for the auto-refresh path:
  // while a refresh is fetching, a new (post-debounce) notification queues a
  // single re-run instead
  // of firing another concurrent paginated fetch.
  private running = false;
  private runQueued = false;
  // Counts sign-ins the session outlived (#3322). A fetch begun before one
  // lists what the old scopes showed, so it must not land on the reload.
  private grant = 0;

  constructor(
    client: InspectorClientProtocol,
    config: ManagedListConfig<T, M>,
  ) {
    super();
    this.client = client;
    this.config = config;
    const load = (cacheMode?: CacheMode): void => {
      // In paginated mode the aggregate list is not the display source (the
      // paged state drives the sidebar), so skip the connect-time all-page
      // walk — the whole point of the setting is to avoid pulling every page
      // for servers with very large lists (#1721). Switching back to
      // all-pages mode triggers a refresh from the UI. Only lists with a paged
      // counterpart defer here; resource templates (none) still aggregate.
      if (
        this.config.deferWhenPaginated &&
        this.client?.getServerSettings()?.paginatedLists
      ) {
        return;
      }
      // This load has no caller to await it, so its rejection is
      // caught here rather than left to become an unhandled rejection. This is
      // not a swallow: `refresh` has already recorded the failure via
      // `setError`, and the list panel renders it (#1953).
      void this.refresh(undefined, cacheMode).catch(() => {});
    };
    const onConnect = (): void => load();
    // Not a `list_changed`, which by default only lights an indicator: the user
    // has just signed in for what the new list may hold (#3322).
    const onReauthorized = (): void => {
      this.grant += 1;
      load("refresh");
    };
    const onListChanged = (): void => {
      // Debounce: collapse a burst of notifications into one settled action
      // (indicator light when off, fetch when on) instead of one per
      // notification (#1444).
      if (this.listChangedTimer !== null) clearTimeout(this.listChangedTimer);
      this.listChangedTimer = setTimeout(() => {
        this.listChangedTimer = null;
        this.runListChanged();
      }, config.debounceMs);
    };
    const onStatusChange = (): void => {
      if (isTerminalStatus(this.client?.getStatus())) {
        if (this.listChangedTimer !== null) {
          clearTimeout(this.listChangedTimer);
          this.listChangedTimer = null;
        }
        this.items = [];
        this.loaded = false;
        this.multiPage = false;
        this.dispatchChange();
        this.setListChanged(false);
        // A disconnect ends the session the error belonged to — a stale
        // "couldn't load tools" must not outlive it into the next connect.
        this.setError(null);
      }
    };
    this.client.addEventListener("connect", onConnect);
    this.client.addEventListener("sessionReauthorized", onReauthorized);
    this.client.addEventListener(config.listChangedEvent, onListChanged);
    this.client.addEventListener("statusChange", onStatusChange);
    this.unsubscribe = () => {
      if (this.listChangedTimer !== null) {
        clearTimeout(this.listChangedTimer);
        this.listChangedTimer = null;
      }
      if (this.client) {
        this.client.removeEventListener("connect", onConnect);
        this.client.removeEventListener("sessionReauthorized", onReauthorized);
        this.client.removeEventListener(config.listChangedEvent, onListChanged);
        this.client.removeEventListener("statusChange", onStatusChange);
      }
      this.client = null;
    };
  }

  /**
   * The debounced list-changed action. With auto-refresh on, pull the new list
   * (guarded against overlap so a slow older fetch can't clobber a newer list
   * via last-write-wins `applyItems`). With auto-refresh off, lights the
   * indicator without any network — the user pulls the new list via Refresh
   * (#1402, #1444). Lists without an indicator (resource templates) do nothing
   * in the off case.
   */
  private runListChanged(): void {
    if (this.running) {
      this.runQueued = true;
      return;
    }
    // void: a notification handler cannot await; runListChangedOnce owns its failures.
    void this.runListChangedOnce();
  }

  private async runListChangedOnce(): Promise<void> {
    this.running = true;
    try {
      do {
        this.runQueued = false;
        // Read the settings at fire time so a `setServerSettings` toggle that
        // lands mid-burst is honored on the settled action.
        const settings = this.client?.getServerSettings();
        // In paginated mode the aggregate list is not the display source for
        // lists with a paged counterpart, so never auto-aggregate on
        // `list_changed` there — only light the indicator so the user can pull
        // page 1 fresh via Refresh (#1721). This wins over
        // `autoRefreshOnListChanged`, which would otherwise pull every page.
        // Lists with no paged counterpart (resource templates) still aggregate.
        const skipAggregate =
          this.config.deferWhenPaginated && settings?.paginatedLists;
        if (!skipAggregate && settings?.autoRefreshOnListChanged) {
          // A `list_changed` means the prior list is stale, so bypass any
          // cached entry (`cacheMode: "refresh"`) and re-store the fresh
          // aggregate. Like the connect-time load this has no caller to await
          // it, so a failure is caught here — already recorded by `setError`
          // and rendered by the panel (#1953).
          await this.refresh(undefined, "refresh").catch(() => {});
        } else if (this.config.supportsIndicator) {
          this.setListChanged(true);
        }
      } while (this.runQueued);
    } finally {
      this.running = false;
    }
  }

  /** Defensive copy of the current list. */
  protected getItems(): T[] {
    return [...this.items];
  }

  /**
   * Whether a fetch has committed a list since the last connect. False while
   * the connect-time load is in flight, when it was deferred (paginated mode),
   * and after a disconnect. Changes only alongside the `*Change` event (#2607).
   */
  isLoaded(): boolean {
    return this.loaded;
  }

  /**
   * Whether the list spans more than one page: the last fetch that reached the
   * wire asked for a page by cursor. A fetch the SDK served from its cache
   * sends nothing and leaves the previous answer in place. Changes only
   * alongside the `*Change` event (#3364).
   */
  isMultiPage(): boolean {
    return this.multiPage;
  }

  /** Whether a `list_changed` arrived since the last refresh (indicator on). */
  getListChanged(): boolean {
    return this.listChanged;
  }

  /**
   * Clear the list-changed flag — called when the user refreshes the list. The
   * blind light on the notification leaves the indicator set until the user
   * acknowledges by pulling.
   */
  clearListChanged(): void {
    this.setListChanged(false);
  }

  /**
   * Dispatch a configured event by name. `dispatchTypedEvent`'s
   * `EventMap[K] extends void ? [] : [detail]` overload can't resolve when the
   * key is a generic `keyof M`, so we narrow the method signature here. The
   * concrete subclass event maps keep the call sites type-safe.
   */
  private emit(type: keyof M, detail: unknown): void {
    (this.dispatchTypedEvent as unknown as (t: keyof M, d: unknown) => void)(
      type,
      detail,
    );
  }

  private setListChanged(value: boolean): void {
    if (this.listChanged === value) return;
    this.listChanged = value;
    this.emit("listChangedChange", value);
  }

  /** The last fetch's failure, or `null` when the last fetch succeeded. */
  getError(): Error | null {
    return this.error;
  }

  // Compared by identity rather than message: two distinct failures with the
  // same text are still two events, and a re-render on a repeat failure is
  // cheap next to silently coalescing them.
  private setError(value: Error | null): void {
    if (this.error === value) return;
    this.error = value;
    this.emit("errorChange", value);
  }

  setMetadata(metadata?: RequestMetadata): void {
    this._metadata = metadata;
  }

  /**
   * Refresh the full list. `cacheMode` selects the SDK cache disposition for
   * this fetch: `undefined` (the connect-time load) uses the default `'use'`;
   * a user-initiated or auto refresh passes `'refresh'` to force a
   * cache-bypassing round trip and re-store the fresh aggregate.
   *
   * A failure is recorded as observable state (`getError`) AND re-thrown: the
   * state drives the panel's error rendering, while the rejection is what the
   * caller's auth-recovery wrapper keys off to detect a 401 and start a
   * re-authorization. Callers with nobody to await them (the connect-time load,
   * the `list_changed` auto-refresh) catch it explicitly (#1953).
   */
  async refresh(
    metadata?: RequestMetadata,
    cacheMode?: CacheMode,
  ): Promise<T[]> {
    let next: FetchOutcome<T> | null;
    const grant = this.grant;
    try {
      next = await this.fetchItems(metadata, cacheMode);
    } catch (err) {
      if (grant !== this.grant) throw err;
      const error = err instanceof Error ? err : new Error(String(err));
      this.setError(error);
      // Attribute the failure to the response it came from, so the Protocol
      // entry stops rendering a rejected result as a clean success (#1953).
      // Must happen in this catch, while the correlation window the client
      // documents is still valid — and ONLY for a decode rejection, see
      // `isClientDecodeRejection`.
      if (isClientDecodeRejection(err)) {
        this.client?.markResponseRejected?.(
          this.config.listMethod,
          error.message,
        );
      }
      throw err;
    }
    // Asked for again rather than dropped: the SDK has cached this result, and
    // would serve the old scopes' list to the next refresh.
    if (grant !== this.grant) return this.refresh(metadata, "refresh");
    this.setError(null);
    // `null` means not connected — leave the current list untouched.
    if (next === null) return this.getItems();
    this.applyItems(next.items, next.multiPage);
    return this.getItems();
  }

  /**
   * Fetch the complete list (all pages, via the SDK's cache-aware verb), then
   * `applyItems` commits it (see `refresh`). Returns `null` when not connected,
   * or `[]` when the `supported` gate fails (calling
   * the list method there returns -32601 "Method not found", which would spam
   * the console; empty list is the right semantics).
   */
  private async fetchItems(
    metadata: RequestMetadata | undefined,
    cacheMode: CacheMode | undefined,
  ): Promise<FetchOutcome<T> | null> {
    const client = this.client;
    if (!client || client.getStatus() !== "connected") return null;
    const { supported } = this.config;
    const isSupported =
      typeof supported === "function"
        ? supported(client)
        : Boolean(client.getCapabilities()?.[supported]);
    if (!isSupported) return { items: [], multiPage: false };
    const effectiveMetadata = metadata ?? this._metadata;
    // Watch the walk's own requests: one asking for a page by cursor means the
    // server returned a `nextCursor`. No request at all means the SDK answered
    // from its cache, which says nothing new about the page count.
    const { listMethod } = this.config;
    let sentRequest = false;
    let sentCursor = false;
    const onMessage = (event: TypedEvent<"message">): void => {
      const { direction, origin, message } = event.detail;
      if (direction !== "request" || origin === "server") return;
      if (!("method" in message) || message.method !== listMethod) return;
      sentRequest = true;
      if (isRecord(message.params) && message.params.cursor !== undefined) {
        sentCursor = true;
      }
    };
    client.addEventListener("message", onMessage);
    try {
      const items = await this.config.fetchAll(
        client,
        cacheMode,
        effectiveMetadata,
      );
      return { items, multiPage: sentRequest ? sentCursor : this.multiPage };
    } finally {
      client.removeEventListener("message", onMessage);
    }
  }

  /** Commit a fetched list as the current one and notify subscribers. */
  private applyItems(items: T[], multiPage: boolean): void {
    this.items = items;
    this.loaded = true;
    this.multiPage = multiPage;
    this.dispatchChange();
  }

  private dispatchChange(): void {
    this.emit(this.config.changeEvent, this.getItems());
  }

  /** Unsubscribe from the client and drop the list; idempotent. */
  destroy(): void {
    this.unsubscribe?.();
    this.unsubscribe = null;
    this.items = [];
    this.loaded = false;
    this.multiPage = false;
  }
}
