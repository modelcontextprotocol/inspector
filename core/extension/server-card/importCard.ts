/**
 * Importing a server from a Server Card (#3367): deciding what the user typed,
 * finding the card (directly, at the reserved `<url>/server-card` location, or
 * through a domain's AI Catalog), and turning the chosen remote into the config
 * and settings the import saves.
 *
 * Every request goes through the shared card cache (`fetchCard.ts`), so the
 * card view (#3368) re-reading the same card is served from it. The consent
 * rules are the spec's: nothing here connects, and catalog rows are
 * de-duplicated on remote URL, never on name.
 *
 * Inputs and their mapping onto a form live in `remoteInputs.ts`, which the
 * registry `server.json` import shares.
 *
 * Browser-safe: the client's fetch is passed in.
 */

import { deriveServerId } from "../../mcp/import/serverJson.js";
import { storedFieldsToInspectorSettings } from "../../mcp/serverList.js";
import type { InspectorServerSettings } from "../../mcp/types.js";
import {
  AI_CATALOG_WELL_KNOWN_PATH,
  SERVER_CARD_MEDIA_TYPE,
  SERVER_CARD_PATH_SUFFIX,
  SERVER_CARD_SCHEMA_URL,
} from "./constants.js";
import {
  serverCardCache,
  type LoadOptions,
  type ServerCardCache,
  type ServerCardFetchSetup,
} from "./fetchCard.js";
import {
  getAICatalogUrl,
  resolveRemote,
  ServerCardError,
  ServerCardSchema,
  type ServerCardRemote,
  type AICatalogEntry,
  type ServerCard,
} from "./sdkShim.js";
import { reservedServerCardUrl, type ServerCardSource } from "./source.js";

/** What the user typed into step 1, decided. */
export type CardTarget =
  | { kind: "card"; url: string }
  | {
      kind: "catalog";
      catalogUrl: string;
      /** The domain shown in the step 2 header. */
      domain: string;
    }
  | { kind: "invalid"; message: string };

const SCHEME = /^[a-z][a-z0-9+.-]*:\/\//i;

/**
 * Decides what `input` names:
 * - a URL whose path is the well-known AI Catalog path is a catalog, so a
 *   catalog on `http://localhost:3000` can be reached by its full URL;
 * - any other `http(s)` URL is a card (or an MCP endpoint, which the lookup
 *   probes at `<url>/server-card`);
 * - a bare host name (`example.com`, `example.com:8443`) is a domain, looked up
 *   at `https://<host>/.well-known/ai-catalog.json`;
 * - a host with a path and no scheme is a card URL over HTTPS.
 */
export function classifyCardTarget(input: string): CardTarget {
  const trimmed = input.trim();
  if (trimmed === "") {
    return { kind: "invalid", message: "Enter a URL or a domain." };
  }
  if (!SCHEME.test(trimmed) && !trimmed.includes("/")) {
    try {
      const catalogUrl = getAICatalogUrl(trimmed);
      return {
        kind: "catalog",
        catalogUrl: catalogUrl.href,
        domain: catalogUrl.host,
      };
    } catch {
      return { kind: "invalid", message: `Not a domain: ${trimmed}` };
    }
  }
  let url: URL;
  try {
    url = new URL(SCHEME.test(trimmed) ? trimmed : `https://${trimmed}`);
  } catch {
    return { kind: "invalid", message: `Not a URL: ${trimmed}` };
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") {
    return {
      kind: "invalid",
      message: `Only http and https URLs can be fetched, not ${url.protocol}`,
    };
  }
  if (url.pathname === AI_CATALOG_WELL_KNOWN_PATH) {
    return { kind: "catalog", catalogUrl: url.href, domain: url.host };
  }
  return { kind: "card", url: url.href };
}

/** One URL the card lookup tried, and why it gave no card. */
export interface CardAttempt {
  url: string;
  /** `HTTP 404`, or the reason the document was not a card. */
  outcome: string;
}

/** A card found by URL. */
export interface FoundCard {
  card: ServerCard;
  /** Final URL the card was read from, after same-origin redirects. */
  cardUrl: string;
  /** Whether the card came from the reserved `<url>/server-card` probe. */
  viaReserved: boolean;
  trustedOrigin?: string;
  /** What the import saves, so the card view can find the card again. */
  source: ServerCardSource;
}

/** The outcome of looking a card up by URL. */
export type CardLookup =
  | ({ status: "found" } & FoundCard)
  | { status: "not-found"; attempts: CardAttempt[] };

/** Failures that mean "this URL is not a card", so the reserved probe runs. */
const NOT_A_CARD_CODES = new Set(["invalid-media-type", "invalid-server-card"]);

function isNotACard(error: unknown): error is ServerCardError {
  return error instanceof ServerCardError && NOT_A_CARD_CODES.has(error.code);
}

/** Why a failed card is not a card, with the schema issues when there are any. */
export function describeCardError(error: ServerCardError): string {
  const issues = schemaIssues(error);
  return issues.length === 0
    ? error.message
    : `${error.message}: ${issues.join("; ")}`;
}

function schemaIssues(error: ServerCardError): string[] {
  const cause: unknown = error.cause;
  if (
    cause === null ||
    typeof cause !== "object" ||
    !("issues" in cause) ||
    !Array.isArray(cause.issues)
  ) {
    return [];
  }
  return cause.issues.map((issue: { path?: unknown; message?: unknown }) => {
    const path = Array.isArray(issue.path) ? issue.path.join(".") : "";
    const message = String(issue.message);
    return path === "" ? message : `${path}: ${message}`;
  });
}

/** Options for a lookup. */
export interface LookupOptions extends LoadOptions {
  /** The cache to read through; the process-wide one by default. */
  cache?: ServerCardCache;
}

/**
 * The card at `url`. When `url` gives no card (a "no card" status, or a
 * document that is not a card) and its path does not already end in
 * `/server-card`, the reserved location `<url>/server-card` is tried once.
 *
 * @throws ServerCardError for a failure that is not "no card here": a network
 *   error, a refused destination, a server error, a cross-origin redirect
 */
export async function lookUpServerCard(
  url: string,
  setup: ServerCardFetchSetup,
  options: LookupOptions = {},
): Promise<CardLookup> {
  const attempts: CardAttempt[] = [];
  const isReserved = new URL(url).pathname.endsWith(SERVER_CARD_PATH_SUFFIX);
  const first = await tryCard(
    url,
    setup,
    options,
    attempts,
    false,
    !isReserved,
  );
  if (first !== undefined) return first;
  if (isReserved) return { status: "not-found", attempts };
  const reserved = await tryCard(
    reservedServerCardUrl(url),
    setup,
    options,
    attempts,
    true,
  );
  return reserved ?? { status: "not-found", attempts };
}

/**
 * Where a remote leads, for de-duplicating catalog rows: the URL resolved with
 * its fixed values and defaults, so two cards sharing a template but fixing
 * different values stay distinct. Headers are left out: a required header is
 * input the user gives later and says nothing about where the remote leads. A
 * remote whose URL cannot resolve without input keys on its template.
 */
function destinationOf(remote: ServerCardRemote): string {
  try {
    return resolveRemote({ ...remote, headers: [] }, {}).url.href;
  } catch {
    return remote.url;
  }
}

/**
 * Statuses an MCP endpoint answers a plain GET with when it requires auth.
 * On the first probe of a URL that may be the endpoint rather than a card,
 * they mean "not a card here", not "stop": the reserved location can still
 * serve a public card.
 */
const AUTH_STATUSES: ReadonlySet<number> = new Set([401, 403]);

function isAuthWall(error: unknown): error is ServerCardError {
  return (
    error instanceof ServerCardError &&
    error.code === "http-error" &&
    error.status !== undefined &&
    AUTH_STATUSES.has(error.status)
  );
}

async function tryCard(
  url: string,
  setup: ServerCardFetchSetup,
  options: LookupOptions,
  attempts: CardAttempt[],
  viaReserved: boolean,
  fallsBack = false,
): Promise<CardLookup | undefined> {
  const cache = options.cache ?? serverCardCache;
  try {
    const load = await cache.loadServerCard(url, setup, options);
    if (load.status === "none") {
      attempts.push({ url, outcome: `HTTP ${load.httpStatus}` });
      return undefined;
    }
    return {
      status: "found",
      card: load.card,
      cardUrl: load.url,
      viaReserved,
      ...(load.trustedOrigin === undefined
        ? {}
        : { trustedOrigin: load.trustedOrigin }),
      source: { kind: "url", cardUrl: load.url },
    };
  } catch (error) {
    if (fallsBack && isAuthWall(error)) {
      attempts.push({ url, outcome: describeCardError(error) });
      return undefined;
    }
    if (!isNotACard(error)) throw error;
    attempts.push({ url, outcome: describeCardError(error) });
    return undefined;
  }
}

/** Why a card with no `remotes` cannot be imported: nothing to connect to. */
export const NO_REMOTE_MESSAGE =
  "The card declares no remote endpoint to connect to.";

/** Whether `found` declares at least one remote, the precondition for import. */
export function hasRemote(found: FoundCard): boolean {
  return (found.card.remotes ?? []).length > 0;
}

/** One Server Card entry of a catalog, as the step 2 picker lists it. */
export interface CatalogRow {
  /** The entry's `identifier`; unique within the catalog. */
  identifier: string;
  /** The card's title or name, or the entry's display name for a failed one. */
  title: string;
  description?: string;
  version?: string;
  /** Host the listing came from: the catalog's. */
  listedBy: string;
  /** Host traffic would go to: the first remote's, else the card's. */
  hostedBy?: string;
  /** Whether `hostedBy` differs from `listedBy`. */
  otherDomain: boolean;
  /** The card, when it fetched and validated and has a remote to import. */
  found?: FoundCard;
  /** Why the row cannot be chosen, when it cannot. */
  error?: string;
}

/** The outcome of looking up a catalog. */
export type CatalogLookup =
  | { status: "none"; catalogUrl: string; httpStatus: number }
  | {
      status: "found";
      /** Final URL the catalog was read from. */
      catalogUrl: string;
      rows: CatalogRow[];
    };

/**
 * Lenient inline-card ingestion, as the SDK's fetchers do it: a missing
 * `$schema` defaults to v1, a wrong one fails.
 */
function parseInlineCard(data: unknown, catalogUrl: string): ServerCard {
  const withSchema =
    data !== null &&
    typeof data === "object" &&
    !Array.isArray(data) &&
    !("$schema" in data)
      ? { $schema: SERVER_CARD_SCHEMA_URL, ...data }
      : data;
  const parsed = ServerCardSchema.safeParse(withSchema);
  if (!parsed.success) {
    throw new ServerCardError(
      "invalid-server-card",
      "Inline Server Card failed validation",
      { url: catalogUrl, cause: parsed.error },
    );
  }
  return parsed.data;
}

function hostOf(url: string): string | undefined {
  // A templated host (`https://{tenant}.example.com/mcp`) says nothing about
  // where traffic goes until its variables are filled, and `{` is a legal host
  // code point, so the URL parser would accept it as a literal host.
  if (/^[^/]*\/\/[^/]*\{/.test(url)) return undefined;
  try {
    return new URL(url).host;
  } catch {
    // A remote URL that is a template from its start (`{base}/mcp`).
    return undefined;
  }
}

function errorText(error: unknown): string {
  if (error instanceof ServerCardError) return describeCardError(error);
  /* v8 ignore next -- the cache rethrows ServerCardError or a fetch TypeError */
  return error instanceof Error ? error.message : String(error);
}

async function rowFor(
  entry: AICatalogEntry,
  catalogUrl: string,
  listedBy: string,
  setup: ServerCardFetchSetup,
  options: LookupOptions,
): Promise<CatalogRow> {
  const base = {
    identifier: entry.identifier,
    title: entry.displayName ?? entry.identifier,
    ...(entry.description === undefined
      ? {}
      : { description: entry.description }),
    ...(entry.version === undefined ? {} : { version: entry.version }),
    listedBy,
  };
  let found: FoundCard;
  try {
    if (entry.url === undefined) {
      found = {
        card: parseInlineCard(entry.data, catalogUrl),
        cardUrl: catalogUrl,
        viaReserved: false,
        // An inline card has no origin of its own, so it is never trusted.
        source: {
          kind: "inline",
          catalogUrl,
          identifier: entry.identifier,
        },
      };
    } else {
      const cache = options.cache ?? serverCardCache;
      const load = await cache.loadServerCard(entry.url, setup, options);
      if (load.status === "none") {
        const hostedBy = hostOf(entry.url);
        return {
          ...base,
          ...(hostedBy === undefined ? {} : { hostedBy }),
          otherDomain: hostedBy !== undefined && hostedBy !== listedBy,
          error: `Card could not be fetched: HTTP ${load.httpStatus}`,
        };
      }
      found = {
        card: load.card,
        cardUrl: load.url,
        viaReserved: false,
        ...(load.trustedOrigin === undefined
          ? {}
          : { trustedOrigin: load.trustedOrigin }),
        source: { kind: "url", cardUrl: load.url },
      };
    }
  } catch (error) {
    const hostedBy = entry.url === undefined ? undefined : hostOf(entry.url);
    return {
      ...base,
      ...(hostedBy === undefined ? {} : { hostedBy }),
      otherDomain: hostedBy !== undefined && hostedBy !== listedBy,
      error: `Card could not be fetched: ${errorText(error)}`,
    };
  }
  const remote = found.card.remotes?.[0];
  const hostedBy =
    (remote === undefined ? undefined : hostOf(remote.url)) ??
    (entry.url === undefined ? undefined : hostOf(found.cardUrl));
  return {
    ...base,
    title: found.card.title ?? found.card.name,
    description: found.card.description,
    version: found.card.version,
    ...(hostedBy === undefined ? {} : { hostedBy }),
    otherDomain: hostedBy !== undefined && hostedBy !== listedBy,
    ...(remote === undefined ? { error: NO_REMOTE_MESSAGE } : { found }),
  };
}

/**
 * The Server Card entries of the catalog at `catalogUrl`, one row each, in
 * catalog order. An entry whose card fails stays in the list with its reason;
 * an entry whose remote URLs were all listed by an earlier row is dropped.
 *
 * @throws ServerCardError when the catalog itself fails with anything but a
 *   "no catalog" status (404, 410)
 */
export async function lookUpCatalog(
  catalogUrl: string,
  setup: ServerCardFetchSetup,
  options: LookupOptions = {},
): Promise<CatalogLookup> {
  const cache = options.cache ?? serverCardCache;
  const load = await cache.loadAICatalog(catalogUrl, setup, options);
  if (load.status === "none") {
    return { status: "none", catalogUrl, httpStatus: load.httpStatus };
  }
  const listedBy = new URL(load.url).host;
  const entries = load.catalog.entries.filter(
    (entry) => entry.type === SERVER_CARD_MEDIA_TYPE,
  );
  // Sequential on purpose: one catalog's entries usually share a host, and a
  // burst of parallel probes is what the cache's request sharing cannot help.
  const rows: CatalogRow[] = [];
  const seenRemotes = new Set<string>();
  for (const entry of entries) {
    const row = await rowFor(entry, load.url, listedBy, setup, options);
    const remoteUrls = row.found?.card.remotes?.map(destinationOf);
    if (
      remoteUrls !== undefined &&
      remoteUrls.length > 0 &&
      remoteUrls.every((url) => seenRemotes.has(url))
    ) {
      continue;
    }
    for (const url of remoteUrls ?? []) seenRemotes.add(url);
    rows.push(row);
  }
  return { status: "found", catalogUrl: load.url, rows };
}

/** The id an imported card is saved under, before any override. */
export function cardServerId(card: ServerCard): string {
  return deriveServerId(card.name);
}

/**
 * The settings an import saves: the resolved headers, and the card source when
 * there is one. Undefined when there is nothing to save, so a plain
 * `server.json` remote with no headers adds no settings node.
 */
export function importedServerSettings(
  headers: Readonly<Record<string, string>>,
  source?: ServerCardSource,
): InspectorServerSettings | undefined {
  const hasHeaders = Object.keys(headers).length > 0;
  if (!hasHeaders && source === undefined) return undefined;
  return storedFieldsToInspectorSettings({
    ...(hasHeaders ? { headers: { ...headers } } : {}),
    ...(source === undefined ? {} : { serverCard: source }),
  });
}
