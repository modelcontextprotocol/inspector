/**
 * How the Inspector fetches Server Cards and AI Catalogs: the fetch options it
 * passes to the SDK helpers (`sdkShim.ts`) and the one in-memory cache every
 * surface shares.
 *
 * **Options.** The SDK fetchers default to HTTPS-only and refuse private,
 * loopback and link-local hosts. The Inspector exists to test servers on a
 * laptop or a LAN, so {@link inspectorDiscoveryOptions} turns both relaxations
 * on (`allowHttp`, `allowPrivateHosts`) and hands the SDK the client's own
 * fetch, which keeps the Inspector's guard in the path:
 *
 * | Client           | `fetch` to pass                                                       |
 * | ---------------- | --------------------------------------------------------------------- |
 * | Web              | `createRemoteFetch(...)`: the backend's `/api/fetch` relay, guarded there |
 * | CLI, mcpdo, TUI  | `createGuardedFetch()` (`core/mcp/node/fetchGuard.ts`)                |
 *
 * Both guards still refuse link-local and cloud-metadata destinations (#2749),
 * and `onRefusal` reports such a refusal the way OAuth discovery does. Relaxed
 * is not silent: plain HTTP is never a trusted origin for `extensionsInfo` (the
 * SDK grants `trustedOrigin` to HTTPS only), and the hosting checks warn on it.
 *
 * **Cache.** One per process ({@link serverCardCache}), keyed by URL, in memory
 * only. A fresh entry — within the response's `max-age` — is reused; a stale
 * one is revalidated with `If-None-Match` when it has an `ETag`; `refresh`
 * always revalidates. A miss ("no card offered") is cached too, for
 * {@link MISS_TTL_MS}, so reopening a surface for a server without a card does
 * not re-probe it. Transport and validation errors are not cached, and a
 * `no-store` response is never retained. A 304 renews an entry only when this
 * request sent its `ETag` and it came from the resource the entry was fetched
 * from (a redirect that now lands elsewhere is fetched again in full); a 304
 * reached through another origin renews it untrusted. Every found load
 * reports its `originChain`, the origins its request passed through, so a
 * surface can say "same origin" or "redirected via …" even for plain HTTP,
 * where `trustedOrigin` is never set (#3383). Only the newest load
 * started for a URL writes its entry, so a slow older load cannot overwrite a
 * Refresh. Signal-free loads of one URL share a request; a load with its own
 * abort signal, and a Refresh, runs alone. Nothing here polls: a load happens when a surface
 * opens or the user asks.
 *
 * **Deadline.** Every fetch a load makes, its body read included, must settle
 * within {@link DISCOVERY_REQUEST_TIMEOUT_MS}, or the load rejects with a
 * `network-error` `ServerCardError` (#3388). The deadline is raced against
 * the fetch rather than trusted to the fetch's own signal handling, so it
 * holds even for a fetch that ignores its signal. A timed-out load is never
 * cached, and a shared load that times out rejects every waiter with that same
 * error: they asked for the same request.
 *
 * Browser-safe: no Node built-ins. The Node guard is passed in, never
 * imported.
 */

import {
  withFetchRefusalReporting,
  type FetchRefusal,
} from "../../auth/fetchRefusal.js";
import {
  fetchAICatalog,
  fetchServerCard,
  ServerCardError,
  type AICatalog,
  type DiscoveryFetchOptions,
  type ServerCard,
} from "./sdkShim.js";

/**
 * Statuses that mean "no card offered here" rather than a broken host, as
 * conformance#605 grades a card endpoint: absent (404, 410), or a route that
 * answers only MCP's own methods (400, 405, 406).
 */
export const NO_CARD_STATUSES: ReadonlySet<number> = new Set([
  400, 404, 405, 406, 410,
]);

/** Statuses that mean "this domain publishes no AI Catalog". */
const NO_CATALOG_STATUSES: ReadonlySet<number> = new Set([404, 410]);

/** How long a miss is reused before the next load probes again. */
export const MISS_TTL_MS = 5 * 60 * 1000;

/**
 * How long one discovery request may take, redirects and body included,
 * before it fails (#3388). The body cap bounds size, not time, so without it a
 * host answering 200 with a body that never ends (an MCP endpoint answering
 * the `/server-card` probe with an SSE stream) held a load pending forever.
 * The hosting checks use the same bound per request.
 */
export const DISCOVERY_REQUEST_TIMEOUT_MS = 10_000;

/** What a card or catalog load needs from its client. */
export interface ServerCardFetchSetup {
  /** The client's fetch; see the module header for which one. */
  fetch: typeof fetch;
  /** Told about a destination the guard refused, before the load rejects. */
  onRefusal?: (refusal: FetchRefusal) => void;
  /** Cancels the load. */
  signal?: AbortSignal;
}

/** The SDK fetch options the Inspector uses for every discovery request. */
export function inspectorDiscoveryOptions(
  setup: ServerCardFetchSetup,
): DiscoveryFetchOptions & Required<Pick<DiscoveryFetchOptions, "fetch">> {
  return {
    fetch:
      setup.onRefusal === undefined
        ? setup.fetch
        : withFetchRefusalReporting(setup.fetch, setup.onRefusal),
    signal: setup.signal,
    allowHttp: true,
    allowPrivateHosts: true,
  };
}

/** Cache metadata common to both load results. */
interface LoadMeta {
  /** The URL that was asked for: the cache key. */
  requestUrl: string;
  /** When the cached document was last fetched or revalidated (epoch ms). */
  fetchedAt: number;
  /** Whether this result was served without a full download. */
  fromCache: boolean;
}

/** A card load: the card, or the absence of one. */
export type ServerCardLoad =
  | (LoadMeta & {
      status: "found";
      card: ServerCard;
      /** Final URL after same-origin redirects. */
      url: string;
      /** As `fetchServerCard` returns it: set only for a trustworthy fetch. */
      trustedOrigin?: string;
      /** See {@link OriginChain}. */
      originChain: OriginChain;
      etag?: string;
      cacheControl?: string;
    })
  | (LoadMeta & { status: "none"; httpStatus: number });

/**
 * The origins a load's request passed through, in order, with consecutive
 * repeats collapsed: `["https://a"]` stayed put, `["https://a", "https://b"]`
 * was redirected to another origin, and `["http://a", "http://b", "http://a"]`
 * left and came back. For a 304 it is the revalidating request's chain.
 * Provenance for display only: trust still comes from `trustedOrigin`.
 */
export type OriginChain = readonly string[];

/** A catalog load: the catalog, or the absence of one. */
export type AICatalogLoad =
  | (LoadMeta & {
      status: "found";
      catalog: AICatalog;
      url: string;
      /** See {@link OriginChain}. */
      originChain: OriginChain;
      etag?: string;
      cacheControl?: string;
    })
  | (LoadMeta & { status: "none"; httpStatus: number });

/** Options for a cached load. */
export interface LoadOptions {
  /** Revalidate even a fresh entry, as the Refresh button does. */
  refresh?: boolean;
}

/**
 * The `max-age` a `Cache-Control` value grants, in ms; `0` for `no-store` or
 * `no-cache`, and undefined when none is stated (revalidate on every load).
 */
export function maxAgeMs(cacheControl: string | undefined): number | undefined {
  if (cacheControl === undefined) return undefined;
  if (/(?:^|,)\s*no-(?:store|cache)\s*(?:,|$)/i.test(cacheControl)) return 0;
  const match = /(?:^|,)\s*max-age\s*=\s*"?(\d+)"?\s*(?:,|$)/i.exec(
    cacheControl,
  );
  return match?.[1] === undefined ? undefined : Number(match[1]) * 1000;
}

/** Whether a `Cache-Control` value forbids storing the response. */
function isNoStore(cacheControl: string | undefined): boolean {
  return (
    cacheControl !== undefined &&
    /(?:^|,)\s*no-store\s*(?:,|$)/i.test(cacheControl)
  );
}

/** The parts of a found result the cache revalidates. */
interface Validators {
  etag?: string;
  cacheControl?: string;
}

/** A found result as the fetcher reports it, or the 304 that confirms one. */
type Fetched<T> =
  | ({ notModified: false; url: string } & Validators & T)
  | ({ notModified: true } & Validators);

type FoundLoad<T> = LoadMeta & {
  status: "found";
  url: string;
  originChain: OriginChain;
} & Validators &
  T;
type MissLoad = LoadMeta & { status: "none"; httpStatus: number };

/** One fetch and the URL of every hop it made, in order. */
interface Attempt<T> {
  fetched: Fetched<T>;
  hops: string[];
}

/** The {@link OriginChain} of a fetch's hops. */
function originChainOf(hops: readonly string[]): string[] {
  const chain: string[] = [];
  for (const hop of hops) {
    const origin = new URL(hop).origin;
    if (chain.at(-1) !== origin) chain.push(origin);
  }
  return chain;
}

/**
 * One keyed store for one document kind. Card and catalog loads share this
 * logic and differ only in the fetcher, the miss statuses and the payload.
 */
class DocumentCache<T extends object> {
  private readonly entries = new Map<string, FoundLoad<T> | MissLoad>();
  private readonly inFlight = new Map<
    string,
    Promise<FoundLoad<T> | MissLoad>
  >();
  /** The newest load started per URL; only it may write the entry. */
  private readonly generations = new Map<string, number>();

  private readonly now: () => number;
  private readonly timeoutMs: number;
  private readonly missStatuses: ReadonlySet<number>;
  private readonly fetchDocument: (
    url: string,
    options: DiscoveryFetchOptions & { etag?: string },
  ) => Promise<Fetched<T>>;
  private readonly payloadOf: (
    fetched: Fetched<T> & { notModified: false },
  ) => T;

  // Fields assigned by hand: `erasableSyntaxOnly` rules out parameter
  // properties.
  constructor(
    now: () => number,
    timeoutMs: number,
    missStatuses: ReadonlySet<number>,
    fetchDocument: (
      url: string,
      options: DiscoveryFetchOptions & { etag?: string },
    ) => Promise<Fetched<T>>,
    payloadOf: (fetched: Fetched<T> & { notModified: false }) => T,
  ) {
    this.now = now;
    this.timeoutMs = timeoutMs;
    this.missStatuses = missStatuses;
    this.fetchDocument = fetchDocument;
    this.payloadOf = payloadOf;
  }

  clear(): void {
    this.entries.clear();
  }

  load(
    url: string,
    setup: ServerCardFetchSetup,
    options: LoadOptions,
  ): Promise<FoundLoad<T> | MissLoad> {
    const cached = this.entries.get(url);
    if (cached !== undefined && !options.refresh && this.isFresh(cached)) {
      return Promise.resolve({ ...cached, fromCache: true });
    }
    // A load with its own abort signal is never shared: sharing would let one
    // caller's abort cancel the other's load, and leave the other's abort
    // cancelling nothing.
    // It also supersedes any shared request already in flight, which later
    // loads must no longer join: that one started earlier, and its result
    // may be older than this load's.
    if (setup.signal !== undefined) {
      this.inFlight.delete(url);
      return this.revalidate(url, setup, cached);
    }
    // Signal-free loads of one URL share a request: two surfaces opening
    // together must not probe the host twice.
    // A Refresh never joins a request already in flight: that one may have
    // started before whatever made the user ask for fresh data.
    const pending = options.refresh ? undefined : this.inFlight.get(url);
    if (pending !== undefined) return pending;
    const request: Promise<FoundLoad<T> | MissLoad> = this.revalidate(
      url,
      setup,
      cached,
    ).finally(() => {
      // Only its own entry: a Refresh started meanwhile has replaced it, and
      // later loads must still find that one.
      if (this.inFlight.get(url) === request) this.inFlight.delete(url);
    });
    this.inFlight.set(url, request);
    return request;
  }

  private isFresh(entry: FoundLoad<T> | MissLoad): boolean {
    const ttl =
      entry.status === "none" ? MISS_TTL_MS : maxAgeMs(entry.cacheControl);
    return ttl !== undefined && this.now() - entry.fetchedAt < ttl;
  }

  private async revalidate(
    url: string,
    setup: ServerCardFetchSetup,
    cached: FoundLoad<T> | MissLoad | undefined,
  ): Promise<FoundLoad<T> | MissLoad> {
    // Loads that are not shared can finish out of order; only the newest one
    // started for a URL may write its entry.
    const generation = (this.generations.get(url) ?? 0) + 1;
    this.generations.set(url, generation);
    const keep = (entry: FoundLoad<T> | MissLoad) =>
      this.store(url, entry, generation);

    let etag = cached?.status === "found" ? cached.etag : undefined;
    let attempt: Attempt<T>;
    try {
      attempt = await this.attempt(url, setup, etag);
      // A validator speaks only for the resource that issued it. When the
      // redirect now lands somewhere else, that resource's 304 says nothing
      // about the cached body, so the document is fetched again in full.
      if (
        attempt.fetched.notModified &&
        cached?.status === "found" &&
        attempt.hops.at(-1) !== cached.url
      ) {
        etag = undefined;
        attempt = await this.attempt(url, setup, etag);
      }
    } catch (error) {
      if (
        error instanceof ServerCardError &&
        error.code === "http-error" &&
        error.status !== undefined &&
        this.missStatuses.has(error.status)
      ) {
        return keep({
          status: "none",
          httpStatus: error.status,
          requestUrl: url,
          fetchedAt: this.now(),
          fromCache: false,
        });
      }
      throw error;
    }
    const { fetched, hops } = attempt;
    const originChain = originChainOf(hops);
    if (fetched.notModified) {
      if (etag === undefined || cached?.status !== "found") {
        // A 304 to a request that sent no validator is a host bug; it confirms
        // nothing, so it is reported rather than cached.
        throw new ServerCardError(
          "http-error",
          `${url} answered 304 Not Modified to a request with no If-None-Match`,
          { url, status: 304 },
        );
      }
      const renewed = { ...cached };
      // Revalidated through another origin (off and back included): the 304
      // no longer proves the card came from its own origin, so the renewed
      // entry is untrusted.
      if (originChain.length > 1) {
        Reflect.deleteProperty(renewed, "trustedOrigin");
      }
      return keep({
        ...renewed,
        originChain,
        ...(fetched.etag === undefined ? {} : { etag: fetched.etag }),
        ...(fetched.cacheControl === undefined
          ? {}
          : { cacheControl: fetched.cacheControl }),
        fetchedAt: this.now(),
        fromCache: true,
      });
    }
    return keep({
      ...this.payloadOf(fetched),
      status: "found",
      url: fetched.url,
      originChain,
      ...(fetched.etag === undefined ? {} : { etag: fetched.etag }),
      ...(fetched.cacheControl === undefined
        ? {}
        : { cacheControl: fetched.cacheControl }),
      requestUrl: url,
      fetchedAt: this.now(),
      fromCache: false,
    });
  }

  /**
   * One fetch of `url`, recording every hop it makes. A 304 carries no
   * provenance of its own (the fetchers drop it), so the hops are what tell
   * which resource answered and whether it stayed on one origin.
   *
   * Bounded by {@link DISCOVERY_REQUEST_TIMEOUT_MS} (see the module header).
   * The fetch gets its own signal, aborted on the deadline or on the caller's
   * abort, so a real request is torn down either way; the race is what
   * guarantees the load settles.
   */
  private async attempt(
    url: string,
    setup: ServerCardFetchSetup,
    etag: string | undefined,
  ): Promise<Attempt<T>> {
    const options = inspectorDiscoveryOptions(setup);
    const hops: string[] = [];
    const tracked: typeof options.fetch = (input, init) => {
      hops.push(new URL(input).href);
      return options.fetch(input, init);
    };
    const request = new AbortController();
    let fail: (reason: unknown) => void = () => {};
    const stopped = new Promise<never>((_, reject) => {
      fail = reject;
    });
    const stop = (reason: unknown) => {
      request.abort(reason);
      fail(reason);
    };
    const caller = setup.signal;
    const onCallerAbort = () => stop(caller?.reason);
    if (caller?.aborted) onCallerAbort();
    else caller?.addEventListener("abort", onCallerAbort, { once: true });
    const timer = setTimeout(
      () =>
        stop(
          new ServerCardError(
            "network-error",
            `${url} did not finish answering within ${this.timeoutMs / 1000} s`,
            { url },
          ),
        ),
      this.timeoutMs,
    );
    try {
      const fetched = await Promise.race([
        this.fetchDocument(url, {
          ...options,
          fetch: tracked,
          signal: request.signal,
          ...(etag === undefined ? {} : { etag }),
        }),
        stopped,
      ]);
      return { fetched, hops };
    } catch (error) {
      // A rejected attempt may leave its response unread: a media type
      // refused from the headers, a cap, a parse failure. Aborting the request
      // tears down every reader of it, the fetch tracker's cloned body branch
      // included, before the deadline that would otherwise have done so goes.
      request.abort(error);
      throw error;
    } finally {
      clearTimeout(timer);
      caller?.removeEventListener("abort", onCallerAbort);
    }
  }

  /**
   * Keeps `entry`, unless it was served `no-store`: such a document is
   * returned to its caller and never retained, and any older entry for the
   * URL is dropped, so no later 304 can revive it.
   */
  private store(
    url: string,
    entry: FoundLoad<T> | MissLoad,
    generation: number,
  ): FoundLoad<T> | MissLoad {
    // Superseded by a newer load of the URL: its caller still gets this
    // result, but it must not overwrite the newer one.
    if (generation !== this.generations.get(url)) return entry;
    if (entry.status === "found" && isNoStore(entry.cacheControl)) {
      this.entries.delete(url);
    } else {
      this.entries.set(url, entry);
    }
    return entry;
  }
}

/** What a found card load carries beyond the cache metadata. */
type CardPayload = { card: ServerCard; trustedOrigin?: string };
/** What a found catalog load carries beyond the cache metadata. */
type CatalogPayload = { catalog: AICatalog };

/**
 * The per-process Server Card and AI Catalog cache. Use the
 * {@link serverCardCache} singleton; construct one directly only in tests,
 * where `now` is the clock and `timeoutMs` the per-request deadline.
 */
export class ServerCardCache {
  private readonly cards: DocumentCache<CardPayload>;
  private readonly catalogs: DocumentCache<CatalogPayload>;

  constructor(
    now: () => number = Date.now,
    timeoutMs: number = DISCOVERY_REQUEST_TIMEOUT_MS,
  ) {
    this.cards = new DocumentCache<CardPayload>(
      now,
      timeoutMs,
      NO_CARD_STATUSES,
      fetchServerCard,
      (fetched) => ({
        card: fetched.card,
        ...(fetched.trustedOrigin === undefined
          ? {}
          : { trustedOrigin: fetched.trustedOrigin }),
      }),
    );
    this.catalogs = new DocumentCache<CatalogPayload>(
      now,
      timeoutMs,
      NO_CATALOG_STATUSES,
      // The whole catalog, bounded by the body cap rather than an entry
      // count: the fetcher's default truncates to 100 entries before any type
      // filter, which could drop the entry a saved inline source names.
      (url, options) =>
        fetchAICatalog(url, {
          ...options,
          maxEntries: Number.POSITIVE_INFINITY,
        }),
      (fetched) => ({ catalog: fetched.catalog }),
    );
  }

  /**
   * The card at `url`, from the cache when fresh.
   *
   * @throws ServerCardError for anything but a "no card offered" status
   */
  loadServerCard(
    url: string,
    setup: ServerCardFetchSetup,
    options: LoadOptions = {},
  ): Promise<ServerCardLoad> {
    return this.cards.load(url, setup, options);
  }

  /**
   * The AI Catalog at `url`, from the cache when fresh. A 404 or 410 is
   * `status: "none"`.
   *
   * @throws ServerCardError for any other failure
   */
  loadAICatalog(
    url: string,
    setup: ServerCardFetchSetup,
    options: LoadOptions = {},
  ): Promise<AICatalogLoad> {
    return this.catalogs.load(url, setup, options);
  }

  /** Drops every entry. */
  clear(): void {
    this.cards.clear();
    this.catalogs.clear();
  }
}

/** The process-wide cache every Server Card surface reads through. */
export const serverCardCache = new ServerCardCache();
