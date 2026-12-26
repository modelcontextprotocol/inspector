/**
 * Local shim of the TypeScript SDK's experimental Server Card API (SEP-2127):
 * the schemas from `@modelcontextprotocol/core/ext/server-card` and the client
 * helpers from `@modelcontextprotocol/client/ext/server-card`.
 *
 * **Why a shim.** Those subpaths are still an open PR (typescript-sdk#2527) and
 * the Inspector is on an SDK release without them, but #3367–#3369 need them
 * now. This file is a port of that PR's sources at the commit recorded in
 * `constants.ts` (`TYPESCRIPT_SDK_SERVER_CARD_COMMIT`), with **the SDK's
 * exported names and signatures unchanged**, so adopting the SDK is a delete of
 * this file plus an import swap and nothing else.
 * TODO(#3374): replace every import of this module with the released SDK's
 * `ext/server-card` subpaths and delete it.
 *
 * Everything the Inspector adds on top — its fetch options, the card cache,
 * the saved card source, the import mapping, the hosting checks — lives in the
 * sibling modules, which stay after adoption. Keep it that way: an Inspector
 * policy added here would be silently lost when this file is deleted.
 *
 * Deliberate differences from the SDK, all invisible to a caller:
 * - One file instead of the SDK's eight, so removal is one delete.
 * - `mediaTypeEssence` is restated (it is SDK-internal, `core-internal`).
 * - Internal helpers (`guardedFetch`, `readBodyWithCap`, `assertAllowedUrl`,
 *   `parseCardDocument`) are module-private here; the SDK does not export them
 *   from its public subpath either.
 * - `readJsonDocument` checks the media type from the headers *before* reading
 *   the body, and cancels the body when it refuses (#3388). The SDK reads the
 *   whole body first, so a non-document answer that streams forever (an SSE
 *   stream from an MCP endpoint) never reaches its media-type check. The
 *   errors are the same; only a body that is both the wrong type and too
 *   large now reports `invalid-media-type` instead of `response-too-large`.
 *   Raise it upstream on #2527 and drop this note if the SDK adopts it.
 * - Of the SDK's public surface, only what an Inspector module imports is
 *   exported (the `verify:unused-code` rule). The sub-schemas for headers,
 *   repositories and catalog hosts and their types stay module-private until a
 *   consumer needs one; add the `export` back under the SDK's name then.
 *
 * Card contents are advisory and unverified. Never use them for a security or
 * access-control decision, except a remote's `extensionsInfo` read through
 * {@link trustedExtensionsInfo}.
 *
 * Browser-safe: plain `fetch`, `URL` and Zod; no Node built-ins.
 */

import type { Implementation } from "@modelcontextprotocol/client";
import { IconSchema } from "@modelcontextprotocol/core";
import { z } from "zod/v4";
import {
  AI_CATALOG_MEDIA_TYPE,
  AI_CATALOG_WELL_KNOWN_PATH,
  SERVER_CARD_MEDIA_TYPE,
  SERVER_CARD_SCHEMA_URL,
} from "./constants.js";

// ---------------------------------------------------------------------------
// Schemas (SDK: packages/core/src/ext/serverCard/schema.ts, catalog.ts)
// ---------------------------------------------------------------------------

/**
 * Version ranges are rejected at the validator level (spec prose, not
 * expressible in the generated JSON Schema): `^1.2.3`, `~1.2.3`, `>=1.2.3`,
 * `<=1`, `>1`, `<1`, `1.x`, `1.*`. Exact versions and plain non-semver strings
 * pass.
 */
function isVersionRange(version: string): boolean {
  if (/^(?:[\^~]|[<>]=?)/.test(version)) {
    return true;
  }
  return /^\d+(?:\.(?:\d+|[x*]))*$/i.test(version) && /[x*]/i.test(version);
}

/** A user-supplied or pre-set input value: a URL variable or a header value. */
export const ServerCardInputSchema = z.looseObject({
  description: z.string().optional(),
  isRequired: z.boolean().optional(),
  isSecret: z.boolean().optional(),
  format: z.enum(["string", "number", "boolean", "filepath"]).optional(),
  default: z.string().optional(),
  placeholder: z.string().optional(),
  /** Pre-set, not user-configurable; `{var}`s fill from `variables`. */
  value: z.string().optional(),
  choices: z.array(z.string()).optional(),
});

/** A named input (an HTTP header) whose `value` may reference variables. */
const ServerCardKeyValueInputSchema = ServerCardInputSchema.extend({
  name: z.string(),
  variables: z.record(z.string(), ServerCardInputSchema).optional(),
});

/** Connection metadata for one remote (HTTP-based) endpoint. */
export const ServerCardRemoteSchema = z.looseObject({
  type: z.enum(["streamable-http", "sse"]),
  /** Starts with `http://`, `https://` or a `{template_variable}`. */
  url: z
    .string()
    .regex(/^(https?:\/\/[^\s]+|\{[a-zA-Z_][a-zA-Z0-9_]*\}[^\s]*)$/),
  headers: z.array(ServerCardKeyValueInputSchema).optional(),
  variables: z.record(z.string(), ServerCardInputSchema).optional(),
  supportedProtocolVersions: z.array(z.string()).optional(),
  /**
   * Server-level extension information keyed by extension id. Not a
   * declaration of support. Usable for a security decision only through
   * {@link trustedExtensionsInfo}.
   */
  extensionsInfo: z.record(z.string(), z.looseObject({})).optional(),
});

/** Source repository metadata. */
const ServerCardRepositorySchema = z.looseObject({
  url: z.url(),
  source: z.string(),
  subfolder: z.string().optional(),
  id: z.string().optional(),
});

/**
 * A Server Card document. Strict about the spec's constraints: a missing or
 * wrong `$schema` is rejected here. Lenient ingestion (defaulting a missing
 * `$schema`) lives in the fetch helpers.
 */
export const ServerCardSchema = z.looseObject({
  $schema: z.literal(SERVER_CARD_SCHEMA_URL),
  name: z
    .string()
    .min(3)
    .max(200)
    .regex(/^[a-zA-Z0-9.-]+\/[a-zA-Z0-9._-]+$/),
  version: z
    .string()
    .max(255)
    .refine((version) => !isVersionRange(version), {
      message:
        "version must be an exact version, not a range (e.g. ^1.2.3, ~1.2.3, >=1.2.3, 1.x, 1.*)",
    }),
  description: z.string().min(1).max(100),
  title: z.string().min(1).max(100).optional(),
  websiteUrl: z.url().optional(),
  repository: ServerCardRepositorySchema.optional(),
  icons: z.array(IconSchema).optional(),
  remotes: z.array(ServerCardRemoteSchema).optional(),
  _meta: z.record(z.string(), z.unknown()).optional(),
});

/**
 * One AI Catalog entry. Carries the card by `url` or inline as `data`, exactly
 * one of the two. `identifier`, `publisher` and `trustManifest` are
 * self-asserted and unverified.
 */
export const AICatalogEntrySchema = z
  .looseObject({
    identifier: z.string(),
    type: z.string(),
    url: z.string().optional(),
    data: z.unknown().optional(),
    displayName: z.string().optional(),
    description: z.string().optional(),
    version: z.string().optional(),
    updatedAt: z.string().optional(),
    tags: z.array(z.string()).optional(),
    publisher: z
      .looseObject({
        identifier: z.string().optional(),
        displayName: z.string().optional(),
      })
      .optional(),
    trustManifest: z.record(z.string(), z.unknown()).optional(),
    metadata: z.record(z.string(), z.unknown()).optional(),
  })
  .refine((entry) => (entry.url !== undefined) !== (entry.data !== undefined), {
    message: "an AI Catalog entry must carry exactly one of `url` or `data`",
  });

/** The host publishing an AI Catalog. */
const AICatalogHostSchema = z.looseObject({
  displayName: z.string(),
  identifier: z.string().optional(),
  documentationUrl: z.string().optional(),
  logoUrl: z.string().optional(),
  trustManifest: z.record(z.string(), z.unknown()).optional(),
});

/** An AI Catalog document, typically at `/.well-known/ai-catalog.json`. */
export const AICatalogSchema = z.looseObject({
  specVersion: z.string(),
  entries: z.array(AICatalogEntrySchema),
  host: AICatalogHostSchema.optional(),
  metadata: z.record(z.string(), z.unknown()).optional(),
});

/** A validated Server Card. Advisory data. */
export type ServerCard = z.infer<typeof ServerCardSchema>;
/** An input declared by a card remote. */
export type ServerCardInput = z.infer<typeof ServerCardInputSchema>;
/** Connection metadata for one remote endpoint declared by a card. */
export type ServerCardRemote = z.infer<typeof ServerCardRemoteSchema>;
/** A validated AI Catalog document. */
export type AICatalog = z.infer<typeof AICatalogSchema>;
/** One validated AI Catalog entry. Self-asserted, unverified data. */
export type AICatalogEntry = z.infer<typeof AICatalogEntrySchema>;

// ---------------------------------------------------------------------------
// Errors (SDK: packages/client/src/ext/serverCard/errors.ts)
// ---------------------------------------------------------------------------

/** Failure classes of the discovery and resolution helpers. */
export type ServerCardErrorCode =
  | "invalid-url"
  | "blocked-host"
  | "network-error"
  | "http-error"
  | "invalid-media-type"
  | "response-too-large"
  | "too-many-redirects"
  | "invalid-server-card"
  | "invalid-ai-catalog"
  | "missing-input"
  | "invalid-input";

/**
 * Thrown by the discovery and resolution helpers. `code` is the failure class;
 * `url`, `status`, `mediaType` and `missing` carry the detail for that class.
 */
export class ServerCardError extends Error {
  readonly code: ServerCardErrorCode;
  /** The offending URL (final hop), when the failure has one. */
  readonly url?: string;
  /** The HTTP status, for `'http-error'`. */
  readonly status?: number;
  /** The offending media type essence, for `'invalid-media-type'`. */
  readonly mediaType?: string;
  /** Every unmet required input, for `'missing-input'`, so one prompt asks for all. */
  readonly missing?: ReadonlyArray<{ key: string; input: ServerCardInput }>;

  constructor(
    code: ServerCardErrorCode,
    message: string,
    options?: {
      url?: string;
      status?: number;
      mediaType?: string;
      missing?: ReadonlyArray<{ key: string; input: ServerCardInput }>;
      cause?: unknown;
    },
  ) {
    super(
      message,
      options?.cause === undefined ? undefined : { cause: options.cause },
    );
    this.name = "ServerCardError";
    this.code = code;
    this.url = options?.url;
    this.status = options?.status;
    this.mediaType = options?.mediaType;
    this.missing = options?.missing;
  }
}

// ---------------------------------------------------------------------------
// Guarded fetching (SDK: packages/client/src/ext/serverCard/guard.ts)
// ---------------------------------------------------------------------------

/** The fetch shape the helpers call; the SDK's `FetchLike`. */
type FetchLike = (url: string | URL, init?: RequestInit) => Promise<Response>;

/**
 * Options shared by every discovery fetcher. The defaults are the hardened
 * ones: HTTPS only, private and link-local address classes rejected, the body
 * capped, redirects bounded and re-checked on every hop, no credentials.
 *
 * The URL checks are hostname-level and cannot see where DNS resolves; inject
 * a DNS-pinning `fetch` for that.
 */
export interface DiscoveryFetchOptions {
  /** Fetch used for every request; the URL checks still apply around it. */
  fetch?: FetchLike;
  /** Abort signal threaded through every request. */
  signal?: AbortSignal;
  /** Body cap in bytes, counted while streaming. Default 1 MiB. */
  maxResponseBytes?: number;
  /** Maximum redirect hops, each re-checked. Default 3. */
  maxRedirects?: number;
  /** Allow plain `http:` beyond `localhost`, `127.0.0.1` and `[::1]`. */
  allowHttp?: boolean;
  /** Allow private, loopback, link-local and single-label hosts. */
  allowPrivateHosts?: boolean;
}

const DEFAULT_MAX_RESPONSE_BYTES = 1_048_576;
const DEFAULT_MAX_REDIRECTS = 3;
const DEFAULT_MAX_CATALOG_ENTRIES = 100;

const LOCAL_DEV_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]"]);

type Ipv4 = [number, number, number, number];

function parseIpv4(host: string): Ipv4 | undefined {
  const match = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
  if (!match) {
    return undefined;
  }
  // Single cast: the regex captured exactly four groups.
  const octets = match.slice(1).map(Number) as Ipv4;
  return octets.every((octet) => octet <= 255) ? octets : undefined;
}

function isPrivateIpv4(octets: Ipv4): boolean {
  const [a, b, c] = octets;
  return (
    a === 0 || // 0.0.0.0/8
    a === 10 || // 10.0.0.0/8
    (a === 100 && b >= 64 && b <= 127) || // 100.64.0.0/10 CGNAT
    a === 127 || // loopback
    (a === 169 && b === 254) || // link-local, incl. 169.254.169.254
    (a === 172 && b >= 16 && b <= 31) || // 172.16.0.0/12
    (a === 192 && b === 0 && c === 0) || // 192.0.0.0/24
    (a === 192 && b === 168) || // 192.168.0.0/16
    (a === 198 && (b === 18 || b === 19)) || // 198.18.0.0/15
    a >= 224 // multicast and reserved
  );
}

/** An IPv6 literal's hex groups as numbers, or undefined when malformed. */
function hexWords(half: string): number[] | undefined {
  if (half === "") {
    return [];
  }
  const words: number[] = [];
  for (const group of half.split(":")) {
    if (!/^[0-9a-f]{1,4}$/.test(group)) {
      return undefined;
    }
    words.push(Number.parseInt(group, 16));
  }
  return words;
}

/** Expands an IPv6 literal (brackets stripped) to its eight 16-bit words. */
function ipv6Words(ipv6: string): number[] | undefined {
  let groupsText = ipv6;
  if (groupsText.includes(".")) {
    const tailStart = groupsText.lastIndexOf(":");
    const tail = parseIpv4(groupsText.slice(tailStart + 1));
    if (tail === undefined) {
      return undefined;
    }
    const [a, b, c, d] = tail;
    groupsText = `${groupsText.slice(0, tailStart + 1)}${((a << 8) | b).toString(16)}:${((c << 8) | d).toString(16)}`;
  }
  const halves = groupsText.split("::");
  if (halves.length > 2) {
    return undefined;
  }
  const [first = "", second = ""] = halves;
  const head = hexWords(first);
  const tail = halves.length === 2 ? hexWords(second) : [];
  if (head === undefined || tail === undefined) {
    return undefined;
  }
  if (halves.length === 1) {
    return head.length === 8 ? head : undefined;
  }
  if (head.length + tail.length > 7) {
    return undefined;
  }
  return [
    ...head,
    ...Array.from({ length: 8 - head.length - tail.length }, () => 0),
    ...tail,
  ];
}

function embeddedIpv4Of(words: number[], index: number): Ipv4 {
  // `?? 0`: callers pass an index inside the eight words `ipv6Words` returns.
  const high = words[index] ?? 0;
  const low = words[index + 1] ?? 0;
  return [high >> 8, high & 0xff, low >> 8, low & 0xff];
}

const NAT64_PREFIX = [0x64, 0xff_9b, 0, 0, 0, 0]; // 64:ff9b::/96

function isPrivateIpv6(host: string): boolean {
  const words = ipv6Words(host.slice(1, -1).toLowerCase());
  if (words === undefined) {
    return true; // unparseable: fail closed
  }
  // `?? 0`: `ipv6Words` returns exactly eight words.
  const lead = words[0] ?? 0;
  if ((lead & 0xff_c0) === 0xfe_80) {
    return true; // fe80::/10 link-local
  }
  if ((lead & 0xfe_00) === 0xfc_00) {
    return true; // fc00::/7 unique-local
  }
  if (lead === 0x20_02) {
    return isPrivateIpv4(embeddedIpv4Of(words, 1)); // 6to4
  }
  if (NAT64_PREFIX.every((word, index) => words[index] === word)) {
    return isPrivateIpv4(embeddedIpv4Of(words, 6));
  }
  if (
    words.slice(0, 5).every((word) => word === 0) &&
    (words[5] === 0 || words[5] === 0xff_ff)
  ) {
    // IPv4-mapped and IPv4-compatible forms, `::` and `::1` included.
    return isPrivateIpv4(embeddedIpv4Of(words, 6));
  }
  return false;
}

function blocked(message: string, url: URL): ServerCardError {
  return new ServerCardError("blocked-host", message, { url: url.href });
}

/** The discovery URL checks for one hop; throws `'blocked-host'`. */
function assertAllowedUrl(url: URL, options: DiscoveryFetchOptions): void {
  const host = url.hostname;
  if (url.username !== "" || url.password !== "") {
    throw blocked("Discovery URLs must not carry userinfo credentials", url);
  }
  if (url.protocol !== "https:") {
    if (url.protocol !== "http:") {
      throw blocked(`Discovery URLs must be http(s), got ${url.protocol}`, url);
    }
    if (!options.allowHttp && !LOCAL_DEV_HOSTS.has(host)) {
      throw blocked(
        "Discovery over plain HTTP is limited to localhost; use HTTPS",
        url,
      );
    }
  }
  if (LOCAL_DEV_HOSTS.has(host) || options.allowPrivateHosts) {
    return;
  }
  if (host.startsWith("[")) {
    if (isPrivateIpv6(host)) {
      throw blocked(
        `IPv6 host ${host} is in a private or local address range`,
        url,
      );
    }
    return;
  }
  const ipv4 = parseIpv4(host);
  if (ipv4 !== undefined) {
    if (isPrivateIpv4(ipv4)) {
      throw blocked(
        `IPv4 host ${host} is in a private or local address range`,
        url,
      );
    }
    return;
  }
  if (!host.includes(".")) {
    throw blocked(
      `Single-label hostname ${host} is not allowed for discovery`,
      url,
    );
  }
}

const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);

/**
 * A credential-free GET that follows redirects by hand, so every hop passes
 * the URL checks again. Reports whether every hop stayed on the first origin.
 */
async function guardedFetch(
  url: URL,
  accept: string,
  options: DiscoveryFetchOptions,
  etag?: string,
): Promise<{ response: Response; url: string; sameOrigin: boolean }> {
  const fetchFn: FetchLike = options.fetch ?? fetch;
  const maxRedirects = options.maxRedirects ?? DEFAULT_MAX_REDIRECTS;
  let current = url;
  let sameOrigin = true;
  for (let hop = 0; ; hop++) {
    sameOrigin &&= current.origin === url.origin;
    assertAllowedUrl(current, options);
    const headers: Record<string, string> = { Accept: accept };
    if (etag !== undefined) {
      headers["If-None-Match"] = etag;
    }
    const response = await fetchFn(current.href, {
      method: "GET",
      redirect: "manual",
      credentials: "omit",
      signal: options.signal,
      headers,
    });
    if (!REDIRECT_STATUSES.has(response.status)) {
      return { response, url: current.href, sameOrigin };
    }
    const location = response.headers.get("location");
    if (location === null) {
      throw new ServerCardError(
        "http-error",
        `Redirect status ${response.status} without a Location header`,
        { url: current.href, status: response.status },
      );
    }
    if (hop >= maxRedirects) {
      throw new ServerCardError(
        "too-many-redirects",
        `More than ${maxRedirects} redirects while fetching ${url.href}`,
        { url: current.href },
      );
    }
    current = new URL(location, current);
  }
}

/** Reads a body as text with a streamed byte cap (`'response-too-large'`). */
async function readBodyWithCap(
  response: Response,
  url: string,
  maxBytes: number,
): Promise<string> {
  const tooLarge = () =>
    new ServerCardError(
      "response-too-large",
      `Response from ${url} exceeds ${maxBytes} bytes`,
      { url },
    );
  if (response.body === null) {
    const text = await response.text();
    if (new TextEncoder().encode(text).byteLength > maxBytes) {
      throw tooLarge();
    }
    return text;
  }
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) {
      break;
    }
    total += value.byteLength;
    if (total > maxBytes) {
      // void: the cap has already failed the read, and `cancel()` adopts the
      // source's own promise, which may never settle. The SDK awaits it here;
      // not awaiting keeps a stalled source from holding the rejection.
      void reader.cancel().catch(() => {});
      throw tooLarge();
    }
    chunks.push(value);
  }
  const merged = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return new TextDecoder().decode(merged);
}

/** The media type essence: type/subtype, lower-cased, parameters dropped. */
function mediaTypeEssence(contentType: string | null): string | undefined {
  const essence = contentType?.split(";")[0]?.trim().toLowerCase();
  return essence === "" ? undefined : essence;
}

// ---------------------------------------------------------------------------
// Fetchers (SDK: packages/client/src/ext/serverCard/fetch.ts)
// ---------------------------------------------------------------------------

/** Options for {@link fetchServerCard}. */
export interface FetchServerCardOptions extends DiscoveryFetchOptions {
  /** A stored `ETag`, sent as `If-None-Match`. */
  etag?: string;
}

/**
 * The parsed card with its cache validators, or `notModified` on a 304. The
 * caller owns the cache.
 */
export type ServerCardFetchResult =
  | {
      notModified: false;
      card: ServerCard;
      url: string;
      /**
       * Origin of `url` when the card came over HTTPS with no redirect to
       * another origin; otherwise undefined. Pass to `trustedExtensionsInfo`.
       */
      trustedOrigin?: string;
      etag?: string;
      cacheControl?: string;
    }
  | { notModified: true; etag?: string; cacheControl?: string };

/**
 * Fetches and validates a Server Card. A 200 body must be
 * `application/mcp-server-card+json` or bare `application/json`; a missing
 * `$schema` is defaulted to v1, a wrong one fails. A 304 is `notModified`.
 *
 * @throws ServerCardError
 */
export async function fetchServerCard(
  url: string | URL,
  options: FetchServerCardOptions = {},
): Promise<ServerCardFetchResult> {
  const {
    response,
    url: finalUrl,
    sameOrigin,
  } = await guardedFetch(
    toUrl(url),
    SERVER_CARD_MEDIA_TYPE,
    options,
    options.etag,
  );
  const preamble = handleCommonStatuses(response, finalUrl);
  if (preamble !== undefined) {
    return preamble;
  }
  const json = await readJsonDocument(
    response,
    finalUrl,
    SERVER_CARD_MEDIA_TYPE,
    options,
    "invalid-server-card",
  );
  const final = new URL(finalUrl);
  return {
    notModified: false,
    card: parseCardDocument(json, finalUrl),
    url: finalUrl,
    ...(sameOrigin && final.protocol === "https:"
      ? { trustedOrigin: final.origin }
      : {}),
    ...cacheFields(response),
  };
}

/** Options for {@link fetchAICatalog}. */
export interface FetchAICatalogOptions extends DiscoveryFetchOptions {
  /** A stored `ETag`, sent as `If-None-Match`. */
  etag?: string;
  /** Entries kept from the catalog; the rest are truncated. Default 100. */
  maxEntries?: number;
}

/** Result of {@link fetchAICatalog}; same cache contract as a card fetch. */
export type AICatalogFetchResult =
  | {
      notModified: false;
      catalog: AICatalog;
      url: string;
      etag?: string;
      cacheControl?: string;
    }
  | { notModified: true; etag?: string; cacheControl?: string };

/**
 * Fetches and validates an AI Catalog through the same pipeline as
 * {@link fetchServerCard}. Nested catalogs are not followed.
 *
 * @throws ServerCardError
 */
export async function fetchAICatalog(
  url: string | URL,
  options: FetchAICatalogOptions = {},
): Promise<AICatalogFetchResult> {
  const { response, url: finalUrl } = await guardedFetch(
    toUrl(url),
    AI_CATALOG_MEDIA_TYPE,
    options,
    options.etag,
  );
  const preamble = handleCommonStatuses(response, finalUrl);
  if (preamble !== undefined) {
    return preamble;
  }
  const json = await readJsonDocument(
    response,
    finalUrl,
    AI_CATALOG_MEDIA_TYPE,
    options,
    "invalid-ai-catalog",
  );
  const parsed = AICatalogSchema.safeParse(json);
  if (!parsed.success) {
    throw new ServerCardError(
      "invalid-ai-catalog",
      `AI Catalog document from ${finalUrl} failed validation`,
      { url: finalUrl, cause: parsed.error },
    );
  }
  const maxEntries = options.maxEntries ?? DEFAULT_MAX_CATALOG_ENTRIES;
  const catalog =
    parsed.data.entries.length > maxEntries
      ? { ...parsed.data, entries: parsed.data.entries.slice(0, maxEntries) }
      : parsed.data;
  return {
    notModified: false,
    catalog,
    url: finalUrl,
    ...cacheFields(response),
  };
}

/**
 * The well-known AI Catalog URL for a domain or URL: `example.com` and
 * `https://example.com/anything` both give
 * `https://example.com/.well-known/ai-catalog.json`.
 */
export function getAICatalogUrl(domainOrUrl: string | URL): URL {
  return new URL(AI_CATALOG_WELL_KNOWN_PATH, toUrl(domainOrUrl));
}

/** Lenient card ingestion: default a missing `$schema`, then validate. */
function parseCardDocument(json: unknown, url: string): ServerCard {
  const withSchema =
    json !== null &&
    typeof json === "object" &&
    !Array.isArray(json) &&
    !("$schema" in json)
      ? { $schema: SERVER_CARD_SCHEMA_URL, ...json }
      : json;
  const parsed = ServerCardSchema.safeParse(withSchema);
  if (!parsed.success) {
    throw new ServerCardError(
      "invalid-server-card",
      `Server Card document from ${url} failed validation`,
      { url, cause: parsed.error },
    );
  }
  return parsed.data;
}

function toUrl(value: string | URL): URL {
  if (value instanceof URL) {
    return new URL(value.href);
  }
  const withScheme = /^[a-z][a-z0-9+.-]*:\/\//i.test(value)
    ? value
    : `https://${value}`;
  try {
    return new URL(withScheme);
  } catch (error) {
    throw new ServerCardError(
      "invalid-url",
      `Invalid discovery URL: ${value}`,
      {
        url: value,
        cause: error,
      },
    );
  }
}

function handleCommonStatuses(
  response: Response,
  url: string,
): { notModified: true; etag?: string; cacheControl?: string } | undefined {
  if (response.status === 304) {
    return { notModified: true, ...cacheFields(response) };
  }
  if (response.status < 200 || response.status >= 300) {
    throw new ServerCardError(
      "http-error",
      `Request to ${url} failed with status ${response.status}`,
      { url, status: response.status },
    );
  }
  return undefined;
}

async function readJsonDocument(
  response: Response,
  url: string,
  canonicalMediaType: string,
  options: DiscoveryFetchOptions,
  invalidCode: "invalid-server-card" | "invalid-ai-catalog",
): Promise<unknown> {
  // The media type is checked from the headers before the body is read (an
  // Inspector deviation, see the file header): a response that is not a
  // document, such as an SSE stream, is refused without waiting for a body
  // that may never end.
  const essence = mediaTypeEssence(response.headers.get("content-type"));
  if (essence !== canonicalMediaType && essence !== "application/json") {
    // void: the read is abandoned, and `cancel()` adopts the source's own
    // promise, which may never settle (the same reason as in readBodyWithCap).
    void response.body?.cancel().catch(() => {});
    throw new ServerCardError(
      "invalid-media-type",
      `Expected ${canonicalMediaType} from ${url}, got ${essence ?? "no media type"}`,
      { url, mediaType: essence },
    );
  }
  const body = await readBodyWithCap(
    response,
    url,
    options.maxResponseBytes ?? DEFAULT_MAX_RESPONSE_BYTES,
  );
  try {
    return JSON.parse(body) as unknown;
  } catch (error) {
    throw new ServerCardError(
      invalidCode,
      `Response from ${url} is not valid JSON`,
      {
        url,
        cause: error,
      },
    );
  }
}

function cacheFields(response: Response): {
  etag?: string;
  cacheControl?: string;
} {
  const etag = response.headers.get("etag");
  const cacheControl = response.headers.get("cache-control");
  return {
    ...(etag === null ? {} : { etag }),
    ...(cacheControl === null ? {} : { cacheControl }),
  };
}

// ---------------------------------------------------------------------------
// Domain discovery (SDK: packages/client/src/ext/serverCard/discover.ts)
// ---------------------------------------------------------------------------

/** Options for {@link discoverServerCards}. */
export interface DiscoverServerCardsOptions extends DiscoveryFetchOptions {
  /** Card entries processed, counted after the type filter. Default 100. */
  maxEntries?: number;
  /** Called for each failing entry, which is then skipped. */
  onEntryError?: (error: ServerCardError, entry: AICatalogEntry) => void;
}

/**
 * One discovered card with its listing chain: `listingDomain` is where the
 * claim came from, `hostingDomain` where traffic would go. Never auto-connect,
 * and de-duplicate on `card.remotes[].url`, never on names.
 */
export interface DiscoveredServerCard {
  card: ServerCard;
  entry: AICatalogEntry;
  /** Final URL the catalog was fetched from. */
  catalogUrl: string;
  /** Host of `catalogUrl`. */
  listingDomain: string;
  /** Final URL the card was fetched from. Undefined for inline entries. */
  cardUrl?: string;
  /** Host of `cardUrl`. Undefined for inline entries. */
  hostingDomain?: string;
  /** As on the `fetchServerCard` result. Undefined for inline entries. */
  trustedOrigin?: string;
}

/**
 * Probes `https://{domain}/.well-known/ai-catalog.json`, keeps the Server Card
 * entries, fetches `url` entries and parses inline `data` ones. A catalog 404
 * or 410 is `[]`; any other catalog failure throws. A failing entry is
 * reported to `onEntryError` and skipped.
 */
export async function discoverServerCards(
  domainOrUrl: string | URL,
  options: DiscoverServerCardsOptions = {},
): Promise<DiscoveredServerCard[]> {
  const catalogUrl = getAICatalogUrl(domainOrUrl);
  let fetched: AICatalogFetchResult;
  try {
    // `maxEntries` caps card entries, so it applies after the type filter.
    fetched = await fetchAICatalog(catalogUrl, {
      ...options,
      maxEntries: Number.POSITIVE_INFINITY,
    });
  } catch (error) {
    if (
      error instanceof ServerCardError &&
      error.code === "http-error" &&
      (error.status === 404 || error.status === 410)
    ) {
      return [];
    }
    throw error;
  }
  /* v8 ignore next 4 -- unreachable: discovery never sends an ETag, so no 304 can arrive; the guard keeps the SDK's type narrowing */
  if (fetched.notModified) {
    return [];
  }
  const maxEntries = options.maxEntries ?? DEFAULT_MAX_CATALOG_ENTRIES;
  const cardEntries = fetched.catalog.entries
    .filter((entry) => entry.type === SERVER_CARD_MEDIA_TYPE)
    .slice(0, maxEntries);
  const listingDomain = new URL(fetched.url).host;

  const discovered: DiscoveredServerCard[] = [];
  for (const entry of cardEntries) {
    try {
      if (entry.url === undefined) {
        const card = parseCardDocument(entry.data, fetched.url);
        discovered.push({
          card,
          entry,
          catalogUrl: fetched.url,
          listingDomain,
        });
      } else {
        const result = await fetchServerCard(entry.url, options);
        /* v8 ignore next 3 -- unreachable: no ETag is sent per entry, so no 304; kept for the SDK's type narrowing */
        if (result.notModified) {
          continue;
        }
        discovered.push({
          card: result.card,
          entry,
          catalogUrl: fetched.url,
          listingDomain,
          cardUrl: result.url,
          hostingDomain: new URL(result.url).host,
          ...(result.trustedOrigin === undefined
            ? {}
            : { trustedOrigin: result.trustedOrigin }),
        });
      }
    } catch (error) {
      const entryError =
        error instanceof ServerCardError
          ? error
          : new ServerCardError(
              "network-error",
              `Catalog entry ${entry.identifier} could not be fetched`,
              { cause: error },
            );
      options.onEntryError?.(entryError, entry);
    }
  }
  return discovered;
}

// ---------------------------------------------------------------------------
// Remote resolution (SDK: packages/client/src/ext/serverCard/resolve.ts)
// ---------------------------------------------------------------------------

// The spec's template grammar, `{var}` with var `[a-zA-Z_][a-zA-Z0-9_]*`. Not
// RFC 6570, so `core/mcp/uriTemplate.ts` is deliberately not reused.
const TEMPLATE_VAR = /\{([a-zA-Z_][a-zA-Z0-9_]*)\}/g;

/** One input a configuration UI may prompt for. */
export interface RemoteInputRequirement {
  /** The key in {@link resolveRemote}'s `inputs` map. */
  key: string;
  /** Where it sits, e.g. `variables.tenant` or `headers.Authorization.variables.token`. */
  path: string;
  input: ServerCardInput;
  /** Whether the input is declared `isRequired`. */
  required: boolean;
}

/**
 * Every promptable input of a remote, optional ones included: its
 * `variables`, header inputs with no fixed `value`, and the nested `variables`
 * of headers that have one. Keys share one flat namespace.
 */
export function requiredRemoteInputs(
  remote: ServerCardRemote,
): RemoteInputRequirement[] {
  const requirements: RemoteInputRequirement[] = [];
  for (const [name, input] of Object.entries(remote.variables ?? {})) {
    requirements.push({
      key: name,
      path: `variables.${name}`,
      input,
      required: input.isRequired === true,
    });
  }
  for (const header of remote.headers ?? []) {
    if (header.value === undefined) {
      requirements.push({
        key: header.name,
        path: `headers.${header.name}`,
        input: header,
        required: header.isRequired === true,
      });
      continue;
    }
    for (const [name, input] of Object.entries(header.variables ?? {})) {
      requirements.push({
        key: name,
        path: `headers.${header.name}.variables.${name}`,
        input,
        required: input.isRequired === true,
      });
    }
  }
  return requirements;
}

/** A card remote resolved to a connectable endpoint. */
export interface ResolvedRemote {
  type: "streamable-http" | "sse";
  /** Fully substituted endpoint URL. */
  url: URL;
  /** Fully substituted header values. */
  headers: Record<string, string>;
  supportedProtocolVersions?: string[];
}

/**
 * Resolves a remote's `{var}` templates. A URL variable resolves from
 * `inputs[key]`, then its `value`, then its `default`; a header with a fixed
 * `value` resolves its nested variables the same way, and one without takes
 * `inputs[headerName]` then its `default`. Every unmet required input is
 * reported in one `'missing-input'` error; a value outside `choices`, an
 * unresolved URL variable or a non-http(s) result is `'invalid-input'`.
 */
export function resolveRemote(
  remote: ServerCardRemote,
  inputs: Record<string, string> = {},
): ResolvedRemote {
  const missing = new Map<string, ServerCardInput>();

  const checkChoices = (
    key: string,
    declaration: ServerCardInput | undefined,
  ): void => {
    const supplied = inputs[key];
    if (
      supplied !== undefined &&
      declaration?.choices !== undefined &&
      !declaration.choices.includes(supplied)
    ) {
      throw new ServerCardError(
        "invalid-input",
        `Input ${key} must be one of: ${declaration.choices.join(", ")}`,
      );
    }
  };

  const substitute = (
    template: string,
    variables: Record<string, ServerCardInput> | undefined,
  ): { value: string; unresolved: string[] } => {
    const unresolved: string[] = [];
    const value = template.replaceAll(TEMPLATE_VAR, (whole, key: string) => {
      const declaration = variables?.[key];
      checkChoices(key, declaration);
      const resolved =
        inputs[key] ?? declaration?.value ?? declaration?.default;
      if (resolved === undefined) {
        unresolved.push(key);
        if (declaration?.isRequired === true) {
          missing.set(key, declaration);
        }
        return whole;
      }
      return resolved;
    });
    return { value, unresolved };
  };

  const substitutedUrl = substitute(remote.url, remote.variables);

  const headers: Record<string, string> = {};
  for (const header of remote.headers ?? []) {
    if (header.value !== undefined) {
      const { value, unresolved } = substitute(header.value, header.variables);
      if (unresolved.length === 0) {
        headers[header.name] = value;
      } else if (header.isRequired === true) {
        for (const key of unresolved) {
          if (!missing.has(key)) {
            missing.set(key, header.variables?.[key] ?? {});
          }
        }
      }
      continue;
    }
    checkChoices(header.name, header);
    const value = inputs[header.name] ?? header.default;
    if (value !== undefined) {
      headers[header.name] = value;
    } else if (header.isRequired === true) {
      missing.set(header.name, header);
    }
  }

  if (missing.size > 0) {
    const entries = [...missing.entries()].map(([key, input]) => ({
      key,
      input,
    }));
    throw new ServerCardError(
      "missing-input",
      `Missing required input${entries.length === 1 ? "" : "s"}: ${entries.map((entry) => entry.key).join(", ")}`,
      { missing: entries },
    );
  }

  if (substitutedUrl.unresolved.length > 0) {
    throw new ServerCardError(
      "invalid-input",
      `Unresolved template variables in remote URL: ${substitutedUrl.unresolved.join(", ")}`,
    );
  }
  let url: URL;
  try {
    url = new URL(substitutedUrl.value);
  } catch (error) {
    throw new ServerCardError(
      "invalid-input",
      `Resolved remote URL is not a valid URL: ${substitutedUrl.value}`,
      { cause: error },
    );
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") {
    throw new ServerCardError(
      "invalid-input",
      `Resolved remote URL must be http(s), got ${url.protocol}`,
      { url: url.href },
    );
  }

  return {
    type: remote.type,
    url,
    headers,
    ...(remote.supportedProtocolVersions === undefined
      ? {}
      : { supportedProtocolVersions: remote.supportedProtocolVersions }),
  };
}

/**
 * A remote's `extensionsInfo`, only when the spec lets a client rely on it for
 * a security decision: the card came over HTTPS from the same origin as the
 * resolved remote URL, with no redirect to another origin. Otherwise
 * undefined, inline catalog entries included (they have no `trustedOrigin`).
 * An unparseable `remoteUrl` fails closed.
 */
export function trustedExtensionsInfo(
  remote: ServerCardRemote,
  remoteUrl: string | URL,
  trustedOrigin: string | undefined,
): ServerCardRemote["extensionsInfo"] {
  if (trustedOrigin === undefined || remote.extensionsInfo === undefined) {
    return undefined;
  }
  let origin: string;
  try {
    origin = new URL(remoteUrl).origin;
  } catch {
    return undefined;
  }
  return origin === trustedOrigin ? remote.extensionsInfo : undefined;
}

// ---------------------------------------------------------------------------
// Reconciliation (SDK: packages/client/src/ext/serverCard/reconcile.ts)
// ---------------------------------------------------------------------------

/** One disagreement between a card claim and the live connection. */
export interface ServerCardMismatch {
  field: "name" | "version" | "title" | "websiteUrl" | "protocolVersion";
  cardValue: string | undefined;
  runtimeValue: string | undefined;
}

/**
 * Compares a card with the live `serverInfo`; runtime wins. Returns a diff,
 * never a merged card, and never throws. Optional card fields are compared
 * only when stated; `protocolVersion` only when a negotiated version is given
 * and the remote declares `supportedProtocolVersions`. `name` is compared
 * verbatim.
 */
export function reconcileServerCard(
  card: ServerCard,
  serverInfo: Implementation,
  options?: { remote?: ServerCardRemote; negotiatedProtocolVersion?: string },
): ServerCardMismatch[] {
  const mismatches: ServerCardMismatch[] = [];
  if (card.name !== serverInfo.name) {
    mismatches.push({
      field: "name",
      cardValue: card.name,
      runtimeValue: serverInfo.name,
    });
  }
  if (card.version !== serverInfo.version) {
    mismatches.push({
      field: "version",
      cardValue: card.version,
      runtimeValue: serverInfo.version,
    });
  }
  if (card.title !== undefined && card.title !== serverInfo.title) {
    mismatches.push({
      field: "title",
      cardValue: card.title,
      runtimeValue: serverInfo.title,
    });
  }
  if (
    card.websiteUrl !== undefined &&
    card.websiteUrl !== serverInfo.websiteUrl
  ) {
    mismatches.push({
      field: "websiteUrl",
      cardValue: card.websiteUrl,
      runtimeValue: serverInfo.websiteUrl,
    });
  }
  const supported = options?.remote?.supportedProtocolVersions;
  if (
    options?.negotiatedProtocolVersion !== undefined &&
    supported !== undefined &&
    !supported.includes(options.negotiatedProtocolVersion)
  ) {
    mismatches.push({
      field: "protocolVersion",
      cardValue: supported.join(", "),
      runtimeValue: options.negotiatedProtocolVersion,
    });
  }
  return mismatches;
}
