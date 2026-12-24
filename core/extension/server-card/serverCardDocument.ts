/**
 * The connected server's Server Card, as a state store a surface reads
 * (#3368): which card was looked up, whether one was found, and — when it was —
 * how it compares with the live connection and what its `extensionsInfo` says.
 *
 * **Where the card is looked up.** From the source saved on the server's
 * settings at import (`InspectorServerSettings.serverCard`, #3367) when there
 * is one: a card URL, or a catalog URL plus entry identifier for a card
 * embedded in a catalog. Otherwise from the reserved location
 * `<connected-url>/server-card`. The state names which, so the surface can say
 * so.
 *
 * **When.** Only on {@link ServerCardDocument.load}, which a surface calls when
 * it opens and again (with `refresh`) from its Refresh action. Nothing polls.
 * Loads go through the process-wide card cache (`fetchCard.ts`), so reopening
 * a surface reuses a fresh card and revalidates a stale one with its ETag.
 *
 * **Not found is neutral.** A 400/404/405/406/410 is "no card offered", the
 * state most servers will be in, and is reported as `none`, never as an error.
 *
 * Only `streamable-http` and `sse` connections have a card; for any other
 * transport the store stays `idle` and `load` does nothing.
 */

import type {
  DiscoverResult,
  Implementation,
} from "@modelcontextprotocol/client";
import { redactUrlsInText } from "../../mcp/fetchTracking.js";
import { TypedEventTarget } from "../../mcp/typedEventTarget.js";
import type {
  InspectorServerSettings,
  MCPServerConfig,
} from "../../mcp/types.js";
import { SERVER_CARD_MEDIA_TYPE, SERVER_CARD_SCHEMA_URL } from "./constants.js";
import {
  listExtensionsInfo,
  type ExtensionsInfoEntry,
  type ServerCardProvenance,
} from "./extensionsInfo.js";
import {
  serverCardCache,
  type OriginChain,
  type ServerCardCache,
  type ServerCardLoad,
} from "./fetchCard.js";
import {
  reconcileWithConnection,
  type ServerCardReconciliation,
} from "./reconcile.js";
import {
  ServerCardError,
  ServerCardSchema,
  type ServerCard,
} from "./sdkShim.js";
import { reservedServerCardUrl } from "./source.js";

/** The slice of `InspectorClient` the store reads. */
export interface ServerCardDocumentClient {
  getTransportConfig(): MCPServerConfig;
  getServerSettings(): InspectorServerSettings | undefined;
  getServerInfo(): Implementation | undefined;
  getProtocolVersion(): string | undefined;
  getDiscoverResult(): DiscoverResult | undefined;
  getServerCardFetch(): typeof fetch;
}

/** Where the card was looked up. */
export type ServerCardLookup =
  /** The card URL saved at import. */
  | { kind: "saved-url"; url: string }
  /** A card embedded in the catalog saved at import, by entry identifier. */
  | { kind: "saved-inline"; url: string; identifier: string }
  /** The reserved location, `<connected-url>/server-card`. */
  | { kind: "reserved"; url: string };

/** A card that was found, and everything derived from it. */
export interface FoundServerCard {
  status: "found";
  lookup: ServerCardLookup;
  card: ServerCard;
  /** The card's own URL after redirects; undefined for an inline card. */
  cardUrl?: string;
  provenance: ServerCardProvenance;
  /**
   * Whether the fetch stayed on its first origin, read from the hops the
   * cache recorded, over HTTP as well as HTTPS (#3383).
   */
  originPath: ServerCardOriginPath;
  /**
   * The origins the card fetch passed through, in order (see the cache's
   * `OriginChain`); empty for an inline card. Display only: trust comes from
   * `provenance.trustedOrigin`.
   */
  originChain: OriginChain;
  etag?: string;
  /** When the card (or its catalog) was last fetched or revalidated. */
  fetchedAt: number;
  reconciliation: ServerCardReconciliation;
  /** Every `extensionsInfo` entry, for display. Never act on these. */
  extensionsInfo: ExtensionsInfoEntry[];
  /**
   * The URL of the connection the card was reconciled with: the origin the
   * use path (`usableExtensionsInfo`) checks a matched remote against (#3370).
   */
  connectedUrl?: string;
}

/** How the fetch's redirect path relates to its first origin. */
export type ServerCardOriginPath = "same" | "redirected";

/** The store's state. */
export type ServerCardDocumentState =
  | { status: "idle" }
  | { status: "loading"; lookup: ServerCardLookup }
  /** "No card offered": a neutral state. `httpStatus` is the answer. */
  | { status: "none"; lookup: ServerCardLookup; httpStatus: number }
  | FoundServerCard
  | {
      status: "error";
      lookup: ServerCardLookup;
      message: string;
      code?: string;
    };

interface ServerCardDocumentEvents {
  serverCardDocumentChange: ServerCardDocumentState;
}

/** The stable idle state; module scope so a reader sees one identity. */
export const SERVER_CARD_IDLE: ServerCardDocumentState = { status: "idle" };

/** Lenient inline ingestion, as the SDK parses a fetched card. */
function parseInlineCard(data: unknown): ServerCard | undefined {
  const withSchema =
    data !== null &&
    typeof data === "object" &&
    !Array.isArray(data) &&
    !("$schema" in data)
      ? { $schema: SERVER_CARD_SCHEMA_URL, ...data }
      : data;
  const parsed = ServerCardSchema.safeParse(withSchema);
  return parsed.success ? parsed.data : undefined;
}

function connectedEndpoint(
  config: MCPServerConfig,
): { url: string; transport: "streamable-http" | "sse" } | undefined {
  return config.type === "streamable-http" || config.type === "sse"
    ? { url: config.url, transport: config.type }
    : undefined;
}

function lookupFor(
  settings: InspectorServerSettings | undefined,
  endpointUrl: string,
): ServerCardLookup {
  const saved = settings?.serverCard;
  if (saved?.kind === "url") return { kind: "saved-url", url: saved.cardUrl };
  if (saved?.kind === "inline") {
    return {
      kind: "saved-inline",
      url: saved.catalogUrl,
      identifier: saved.identifier,
    };
  }
  return { kind: "reserved", url: reservedServerCardUrl(endpointUrl) };
}

/**
 * The error as both clients display it. A fetch error quotes the URL it
 * failed on, and a saved card URL can carry a credential in its query, so
 * URLs in the message are redacted before the message is stored.
 */
function errorMessage(error: unknown): { message: string; code?: string } {
  if (error instanceof ServerCardError) {
    return { message: redactUrlsInText(error.message), code: error.code };
  }
  return {
    message: redactUrlsInText(
      error instanceof Error ? error.message : String(error),
    ),
  };
}

/**
 * Whether a fetched card's path to it left the first origin. The chain is
 * every hop's origin, so an A → B → A chain that ends where it began still
 * reads as redirected.
 */
function originPathOf(chain: OriginChain): ServerCardOriginPath {
  return chain.length > 1 ? "redirected" : "same";
}

/**
 * One server's card. Construct one per `InspectorClient`; read it with
 * `useServerCardDocument` (`core/react`).
 */
export class ServerCardDocument extends TypedEventTarget<ServerCardDocumentEvents> {
  private state: ServerCardDocumentState = SERVER_CARD_IDLE;
  private generation = 0;
  private readonly client: ServerCardDocumentClient;
  private readonly cache: ServerCardCache;

  // Fields assigned by hand: `erasableSyntaxOnly` rules out parameter
  // properties.
  constructor(
    client: ServerCardDocumentClient,
    cache: ServerCardCache = serverCardCache,
  ) {
    super();
    this.client = client;
    this.cache = cache;
  }

  /** The current state. The same object until the next change. */
  getState(): ServerCardDocumentState {
    return this.state;
  }

  /**
   * Looks the card up. `refresh` revalidates a cached card, as the Refresh
   * action does. A load started while another is running supersedes it.
   */
  async load(options: { refresh?: boolean } = {}): Promise<void> {
    const endpoint = connectedEndpoint(this.client.getTransportConfig());
    if (endpoint === undefined) return;
    const generation = ++this.generation;
    let lookup: ServerCardLookup;
    try {
      lookup = lookupFor(this.client.getServerSettings(), endpoint.url);
    } catch (error) {
      // Only an unparseable endpoint URL reaches here; there is no card URL
      // to show, so the endpoint stands in for it.
      this.setState({
        status: "error",
        lookup: { kind: "reserved", url: endpoint.url },
        ...errorMessage(error),
      });
      return;
    }
    this.setState({ status: "loading", lookup });
    let next: ServerCardDocumentState;
    try {
      next = await this.fetchFor(lookup, endpoint, options.refresh === true);
    } catch (error) {
      next = { status: "error", lookup, ...errorMessage(error) };
    }
    if (generation === this.generation) this.setState(next);
  }

  private setState(state: ServerCardDocumentState): void {
    this.state = state;
    this.dispatchTypedEvent("serverCardDocumentChange", state);
  }

  private async fetchFor(
    lookup: ServerCardLookup,
    endpoint: { url: string; transport: "streamable-http" | "sse" },
    refresh: boolean,
  ): Promise<ServerCardDocumentState> {
    const setup = { fetch: this.client.getServerCardFetch() };
    if (lookup.kind === "saved-inline") {
      const catalog = await this.cache.loadAICatalog(lookup.url, setup, {
        refresh,
      });
      if (catalog.status === "none") {
        return { status: "none", lookup, httpStatus: catalog.httpStatus };
      }
      const entry = catalog.catalog.entries.find(
        (candidate) =>
          candidate.identifier === lookup.identifier &&
          candidate.type === SERVER_CARD_MEDIA_TYPE,
      );
      if (entry === undefined) {
        return {
          status: "error",
          lookup,
          message: `The catalog at ${catalog.url} has no Server Card entry "${lookup.identifier}"`,
        };
      }
      if (entry.url !== undefined) {
        // The catalog now points at a URL rather than embedding the card.
        return this.fromCardLoad(
          lookup,
          await this.cache.loadServerCard(entry.url, setup, { refresh }),
          endpoint,
        );
      }
      const card = parseInlineCard(entry.data);
      if (card === undefined) {
        return {
          status: "error",
          lookup,
          code: "invalid-server-card",
          message: `Catalog entry "${lookup.identifier}" is not a valid Server Card`,
        };
      }
      return this.found(lookup, card, { kind: "inline" }, endpoint, {
        originPath: "same",
        originChain: [],
        fetchedAt: catalog.fetchedAt,
      });
    }
    return this.fromCardLoad(
      lookup,
      await this.cache.loadServerCard(lookup.url, setup, { refresh }),
      endpoint,
    );
  }

  private fromCardLoad(
    lookup: ServerCardLookup,
    load: ServerCardLoad,
    endpoint: { url: string; transport: "streamable-http" | "sse" },
  ): ServerCardDocumentState {
    if (load.status === "none") {
      return { status: "none", lookup, httpStatus: load.httpStatus };
    }
    return this.found(
      lookup,
      load.card,
      {
        kind: "fetched",
        url: load.url,
        ...(load.trustedOrigin === undefined
          ? {}
          : { trustedOrigin: load.trustedOrigin }),
      },
      endpoint,
      {
        cardUrl: load.url,
        originPath: originPathOf(load.originChain),
        originChain: load.originChain,
        fetchedAt: load.fetchedAt,
        ...(load.etag === undefined ? {} : { etag: load.etag }),
      },
    );
  }

  private found(
    lookup: ServerCardLookup,
    card: ServerCard,
    provenance: ServerCardProvenance,
    endpoint: { url: string; transport: "streamable-http" | "sse" },
    meta: {
      cardUrl?: string;
      originPath: ServerCardOriginPath;
      originChain: OriginChain;
      fetchedAt: number;
      etag?: string;
    },
  ): FoundServerCard {
    const reconciliation = reconcileWithConnection(card, {
      serverInfo: this.client.getServerInfo(),
      url: endpoint.url,
      transport: endpoint.transport,
      protocolVersion: this.client.getProtocolVersion(),
      discoverSupportedVersions:
        this.client.getDiscoverResult()?.supportedVersions,
    });
    return {
      status: "found",
      lookup,
      card,
      provenance,
      reconciliation,
      extensionsInfo: listExtensionsInfo(card.remotes, provenance, {
        matchedRemote: reconciliation.matchedRemote,
        connectedUrl: endpoint.url,
      }),
      connectedUrl: endpoint.url,
      ...meta,
    };
  }
}
