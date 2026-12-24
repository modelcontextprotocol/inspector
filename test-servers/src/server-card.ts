/**
 * Server Card (SEP-2127, `io.modelcontextprotocol/server-card`) fixture for the
 * composable HTTP test server: a card at the reserved
 * `<streamable-http-url>/server-card` location, an AI Catalog at
 * `/.well-known/ai-catalog.json`, and one deliberately broken variant per
 * hosting check the Inspector grades, so every Server Card surface (#3366) can
 * be exercised and demoed without an external host.
 *
 * TODO(#3374): the first half of this file is a local stand-in for the TS
 * SDK's server-side `ext/server-card` helpers (typescript-sdk#2527, written
 * against `e7295e5db`), under the SDK's own names — `buildServerCard`,
 * `getServerCardUrl`, `serverCardResponse`, `aiCatalogResponse`,
 * `serverCardCatalogEntry`, `buildAICatalog` — and with the same responder
 * shape: a web-standard `(request) => Promise<Response> | undefined` that
 * matches synchronously and falls through with `undefined`. When the SDK
 * release lands, #3374 deletes this half and imports those from
 * `@modelcontextprotocol/server`. The schema is ported only as deep as building
 * a card needs: it validates what the fixture serves, it is not the client-side
 * validator (that is `core/extension/server-card/`, #3376, which this package
 * cannot import — it compiles standalone, with no `@inspector/core` alias).
 *
 * The second half is the fixture proper. The broken variants cannot use the
 * SDK helpers as they stand — those are correct by construction — so they share
 * the stand-in's `documentResponse` with a set of {@link DocumentFaults} that
 * each switch one behaviour off.
 *
 * Every card describes the origin it was fetched from (the request's `Host`),
 * so a card read from `127.0.0.1:<port>` and one read from `localhost:<port>`
 * each match their own remote. That origin is plain HTTP, which the spec's
 * trust rule never treats as trusted for `extensionsInfo` (HTTPS only), so no
 * fixture card is ever *trusted*. The catalog's second-origin entry, and the
 * cross-origin redirect, swap the host between `localhost` and `127.0.0.1` on
 * the same port, which is a different origin, to show the other untrusted
 * reasons.
 */

import * as z from "zod/v4";
import { SUPPORTED_PROTOCOL_VERSIONS } from "@modelcontextprotocol/server";

// ---------------------------------------------------------------------------
// SDK stand-in (TODO(#3374)): constants, schemas, builders, responders.
// ---------------------------------------------------------------------------

/** The `$schema` URL every v1 Server Card must carry. */
export const SERVER_CARD_SCHEMA_URL =
  "https://static.modelcontextprotocol.io/schemas/v1/server-card.schema.json";
/** Media type of a Server Card document. */
export const SERVER_CARD_MEDIA_TYPE = "application/mcp-server-card+json";
/** Reserved suffix appended to the streamable-HTTP endpoint path. */
export const SERVER_CARD_PATH_SUFFIX = "/server-card";
/** Media type of an AI Catalog document. */
export const AI_CATALOG_MEDIA_TYPE = "application/ai-catalog+json";
/** Where a host publishes its AI Catalog for domain-level discovery. */
export const AI_CATALOG_WELL_KNOWN_PATH = "/.well-known/ai-catalog.json";

/** `^1.2.3`, `~1.2.3`, `>=1.2.3`, `1.x`, `1.*` are ranges; the spec rejects them. */
function isVersionRange(version: string): boolean {
  if (/^(?:[\^~]|[<>]=?)/.test(version)) return true;
  return /^\d+(?:\.(?:\d+|[x*]))*$/i.test(version) && /[x*]/i.test(version);
}

const ServerCardInputSchema = z.looseObject({
  description: z.string().optional(),
  isRequired: z.boolean().optional(),
  isSecret: z.boolean().optional(),
  format: z.enum(["string", "number", "boolean", "filepath"]).optional(),
  default: z.string().optional(),
  placeholder: z.string().optional(),
  value: z.string().optional(),
  choices: z.array(z.string()).optional(),
});

const ServerCardKeyValueInputSchema = ServerCardInputSchema.extend({
  name: z.string(),
  variables: z.record(z.string(), ServerCardInputSchema).optional(),
});

const ServerCardRemoteSchema = z.looseObject({
  type: z.enum(["streamable-http", "sse"]),
  url: z
    .string()
    .regex(/^(https?:\/\/[^\s]+|\{[a-zA-Z_][a-zA-Z0-9_]*\}[^\s]*)$/),
  headers: z.array(ServerCardKeyValueInputSchema).optional(),
  variables: z.record(z.string(), ServerCardInputSchema).optional(),
  supportedProtocolVersions: z.array(z.string()).optional(),
  extensionsInfo: z.record(z.string(), z.looseObject({})).optional(),
});

const ServerCardSchema = z.looseObject({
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
      message: "version must be an exact version, not a range",
    }),
  description: z.string().min(1).max(100),
  title: z.string().min(1).max(100).optional(),
  websiteUrl: z.url().optional(),
  remotes: z.array(ServerCardRemoteSchema).optional(),
  _meta: z.record(z.string(), z.unknown()).optional(),
});

const AICatalogEntrySchema = z
  .looseObject({
    identifier: z.string(),
    type: z.string(),
    url: z.string().optional(),
    data: z.unknown().optional(),
    displayName: z.string().optional(),
    description: z.string().optional(),
  })
  .refine((entry) => (entry.url !== undefined) !== (entry.data !== undefined), {
    message: "an AI Catalog entry must carry exactly one of `url` or `data`",
  });

const AICatalogSchema = z.looseObject({
  specVersion: z.string(),
  entries: z.array(AICatalogEntrySchema),
  host: z
    .looseObject({
      displayName: z.string(),
      identifier: z.string().optional(),
    })
    .optional(),
});

export type ServerCard = z.infer<typeof ServerCardSchema>;
export type ServerCardRemote = z.infer<typeof ServerCardRemoteSchema>;
export type AICatalog = z.infer<typeof AICatalogSchema>;
export type AICatalogEntry = z.infer<typeof AICatalogEntrySchema>;

/** Options for {@link buildServerCard} (the SDK's, minus icons and repository). */
export interface BuildServerCardOptions {
  name: string;
  description: string;
  serverInfo?: { version: string; title?: string; websiteUrl?: string };
  version?: string;
  title?: string;
  websiteUrl?: string;
  remotes?: ServerCardRemote[];
  _meta?: Record<string, unknown>;
}

/** Build and validate a card; throws `ZodError` on a constraint violation. */
export function buildServerCard(options: BuildServerCardOptions): ServerCard {
  const card: Record<string, unknown> = {
    $schema: SERVER_CARD_SCHEMA_URL,
    name: options.name,
    version: options.version ?? options.serverInfo?.version,
    description: options.description,
    title: options.title ?? options.serverInfo?.title,
    websiteUrl: options.websiteUrl ?? options.serverInfo?.websiteUrl,
    remotes: options.remotes,
    _meta: options._meta,
  };
  for (const key of Object.keys(card)) {
    if (card[key] === undefined) delete card[key];
  }
  return ServerCardSchema.parse(card);
}

function stripTrailingSlash(path: string): string {
  return path.length > 1 && path.endsWith("/") ? path.slice(0, -1) : path;
}

/** `https://host/mcp` → `https://host/mcp/server-card` (query and fragment dropped). */
export function getServerCardUrl(mcpUrl: URL | string): string {
  const url = new URL(mcpUrl);
  const path = stripTrailingSlash(url.pathname);
  url.pathname = `${path === "/" ? "" : path}${SERVER_CARD_PATH_SUFFIX}`;
  url.search = "";
  url.hash = "";
  return url.href;
}

/** Options for {@link serverCardResponse}. */
export interface ServerCardResponseOptions {
  card: ServerCard;
  mcpUrl: URL | string;
  cacheControl?: string | false;
  etag?: boolean;
}

/** Serve a card at the reserved location for `mcpUrl`; `undefined` off that path. */
export function serverCardResponse(
  request: Request,
  options: ServerCardResponseOptions,
): Promise<Response> | undefined {
  const target = stripTrailingSlash(
    new URL(getServerCardUrl(options.mcpUrl)).pathname,
  );
  if (stripTrailingSlash(new URL(request.url).pathname) !== target) {
    return undefined;
  }
  return documentResponse(request, options.card, SERVER_CARD_MEDIA_TYPE, {
    cacheControl: options.cacheControl,
    etag: options.etag,
  });
}

/** Options for {@link aiCatalogResponse}. */
export interface AICatalogResponseOptions {
  catalog: AICatalog;
  path?: string;
  cacheControl?: string | false;
  etag?: boolean;
}

/** Serve an AI Catalog at `/.well-known/ai-catalog.json` (or `path`). */
export function aiCatalogResponse(
  request: Request,
  options: AICatalogResponseOptions,
): Promise<Response> | undefined {
  const target = stripTrailingSlash(options.path ?? AI_CATALOG_WELL_KNOWN_PATH);
  if (stripTrailingSlash(new URL(request.url).pathname) !== target) {
    return undefined;
  }
  return documentResponse(request, options.catalog, AI_CATALOG_MEDIA_TYPE, {
    cacheControl: options.cacheControl,
    etag: options.etag,
  });
}

/**
 * A catalog entry for `card`, hosted (`{ url }`) or inline (`{ inline: true }`),
 * identified by the URN `urn:air:{publisher}:mcp:{server}` derived from the
 * card's reverse-DNS name (`com.example/weather` → `urn:air:example.com:mcp:weather`).
 */
export function serverCardCatalogEntry(
  card: ServerCard,
  location: { url: URL | string } | { inline: true },
): AICatalogEntry {
  const name = ServerCardSchema.shape.name.parse(card.name);
  const slash = name.indexOf("/");
  const publisher = [...name.slice(0, slash).split(".")].reverse().join(".");
  return AICatalogEntrySchema.parse({
    identifier: `urn:air:${publisher}:mcp:${name.slice(slash + 1)}`,
    type: SERVER_CARD_MEDIA_TYPE,
    ...("url" in location
      ? { url: new URL(location.url).href }
      : { data: card }),
  });
}

/** Build and validate an AI Catalog (`specVersion: "1.0"`). */
export function buildAICatalog(init: {
  entries: AICatalogEntry[];
  host?: { displayName: string; identifier?: string };
}): AICatalog {
  return AICatalogSchema.parse({
    specVersion: "1.0",
    entries: init.entries,
    ...(init.host === undefined ? {} : { host: init.host }),
  });
}

const ALLOWED_METHODS = "GET, HEAD, OPTIONS";
const DEFAULT_CACHE_CONTROL = "public, max-age=3600";

/**
 * Fixture-only switches, each turning off one behaviour the SDK responder
 * always has. Absent = the SDK's behaviour. The SDK-named responders above
 * never pass any of these.
 */
interface DocumentFaults {
  /** Send no CORS headers at all, on the preflight or the GET. */
  noCors?: boolean;
  /** Send `ETag` without `Access-Control-Expose-Headers: ETag`. */
  noExposeEtag?: boolean;
  /** Answer `If-None-Match` with a full 200 even when it matches. */
  ignoreIfNoneMatch?: boolean;
  /** Serve the body under this `Content-Type` instead. */
  mediaType?: string;
}

interface DocumentResponseOptions extends DocumentFaults {
  cacheControl?: string | false;
  etag?: boolean;
}

async function documentResponse(
  request: Request,
  document: unknown,
  mediaType: string,
  options: DocumentResponseOptions,
): Promise<Response> {
  const cors: Record<string, string> = options.noCors
    ? {}
    : { "Access-Control-Allow-Origin": "*" };
  if (request.method === "OPTIONS") {
    const requested = request.headers.get("access-control-request-headers");
    return new Response(null, {
      status: 204,
      headers: options.noCors
        ? {}
        : {
            ...cors,
            "Access-Control-Allow-Methods": ALLOWED_METHODS,
            ...(requested === null
              ? {}
              : {
                  "Access-Control-Allow-Headers": requested,
                  Vary: "Access-Control-Request-Headers",
                }),
          },
    });
  }
  if (request.method !== "GET" && request.method !== "HEAD") {
    return Response.json(
      { error: "method_not_allowed" },
      { status: 405, headers: { Allow: ALLOWED_METHODS, ...cors } },
    );
  }

  const body = JSON.stringify(document);
  const headers: Record<string, string> = { ...cors };
  if (!options.noCors && !options.noExposeEtag) {
    headers["Access-Control-Expose-Headers"] = "ETag";
  }
  const cacheControl = options.cacheControl ?? DEFAULT_CACHE_CONTROL;
  if (cacheControl !== false) headers["Cache-Control"] = cacheControl;

  if (options.etag !== false) {
    const etag = await strongEtagOf(body);
    headers["ETag"] = etag;
    if (
      !options.ignoreIfNoneMatch &&
      ifNoneMatchSatisfied(request.headers.get("if-none-match"), etag)
    ) {
      return new Response(null, { status: 304, headers });
    }
  }

  headers["Content-Type"] = options.mediaType ?? mediaType;
  return new Response(request.method === "HEAD" ? null : body, {
    status: 200,
    headers,
  });
}

/** Strong ETag: quoted hex SHA-256 of the body bytes. */
async function strongEtagOf(body: string): Promise<string> {
  const digest = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(body),
  );
  const hex = Array.from(new Uint8Array(digest), (byte) =>
    byte.toString(16).padStart(2, "0"),
  ).join("");
  return `"${hex}"`;
}

/** RFC 9110 §13.1.2: `*` matches anything; otherwise a weak comparison. */
function ifNoneMatchSatisfied(header: string | null, etag: string): boolean {
  if (header === null) return false;
  if (header.trim() === "*") return true;
  const opaque = etag.replace(/^W\//, "");
  return Array.from(
    header.matchAll(/(?:W\/)?("[^"]*")/g),
    (match) => match[1],
  ).includes(opaque);
}

// ---------------------------------------------------------------------------
// The fixture: what a `serverCard` config serves, and where.
// ---------------------------------------------------------------------------

/**
 * Every card variant, one per hosting check it exercises. `valid` is the
 * well-behaved card; each other name breaks exactly one thing:
 *
 * | Variant | What is wrong |
 * | --- | --- |
 * | `invalid-schema` | bad `name`, a version range, no `description` |
 * | `wrong-media-type` | served as `application/json` |
 * | `no-cors` | no CORS headers on the preflight or the GET |
 * | `no-expose-etag` | `ETag` sent, but not exposed to a browser |
 * | `no-etag` | no `ETag` (so no 304 either) |
 * | `no-304` | `ETag` sent, `If-None-Match` ignored |
 * | `wrong-cache-control` | `Cache-Control: no-store` |
 * | `version-mismatch` | card `version` and `title` disagree with `serverInfo` |
 * | `cross-origin-redirect` | 302 to the same card on another origin |
 * | `second-origin` | a valid card describing a remote on the *other* origin |
 * | `not-found` | 404: "no card offered" |
 * | `method-not-allowed` | 405: "no card offered" |
 */
export const SERVER_CARD_VARIANTS = [
  "valid",
  "invalid-schema",
  "wrong-media-type",
  "no-cors",
  "no-expose-etag",
  "no-etag",
  "no-304",
  "wrong-cache-control",
  "version-mismatch",
  "cross-origin-redirect",
  "second-origin",
  "not-found",
  "method-not-allowed",
] as const;

export type ServerCardVariant = (typeof SERVER_CARD_VARIANTS)[number];

/** The `serverCard` config key; `true` takes every default. */
export interface ServerCardConfig {
  /** What the reserved `<mcp-url>/server-card` location serves. Default `valid`. */
  variant?: ServerCardVariant;
  /** Serve the AI Catalog at `/.well-known/ai-catalog.json`. Default `true`. */
  catalog?: boolean;
  /**
   * Also serve every variant at `/server-card-variants/<variant>/server-card`,
   * so one running server covers every hosting check. Default `true`.
   */
  variants?: boolean;
}

/** Path prefix for the per-variant cards; see {@link ServerCardConfig.variants}. */
export const SERVER_CARD_VARIANTS_PATH = "/server-card-variants";

/** The path a variant is served at when {@link ServerCardConfig.variants} is on. */
export function serverCardVariantPath(variant: ServerCardVariant): string {
  return `${SERVER_CARD_VARIANTS_PATH}/${variant}${SERVER_CARD_PATH_SUFFIX}`;
}

/** A catalog entry whose card URL answers 404 (the "missing card" row). */
const MISSING_CARD_PATH = `${SERVER_CARD_VARIANTS_PATH}/missing${SERVER_CARD_PATH_SUFFIX}`;

/** The `extensionsInfo` entry the valid card carries (the SDK fixture's Events shape). */
const EVENTS_EXTENSIONS_INFO = {
  "io.modelcontextprotocol/events": {
    webhooks: {
      signingKeys: {
        keys: [
          {
            kty: "OKP",
            crv: "Ed25519",
            kid: "fixture-2026-12",
            x: "11qYAYKxCrfVS_7TyWQHOg7hcvPapiMlrwIaaPcHURo",
          },
        ],
      },
      egressIpRanges: ["203.0.113.0/24", "2001:db8::/32"],
    },
  },
};

/** What the fixture needs to know about the server it describes. */
export interface ServerCardHost {
  serverInfo: { name: string; version: string };
  /** The server's own era posture: `undefined` = legacy only. */
  modern?: { legacy?: "stateless" | "reject" };
  /**
   * The origin the card describes, e.g. `http://localhost:<port>`. The handler
   * replaces it with the request's own `Host`, so this is only the fallback.
   */
  baseUrl: string;
}

/** The protocol versions the server actually answers, for `supportedProtocolVersions`. */
function supportedVersions(host: ServerCardHost): string[] {
  const legacy = [...SUPPORTED_PROTOCOL_VERSIONS];
  if (!host.modern) return legacy;
  return host.modern.legacy === "reject"
    ? ["2026-07-28"]
    : ["2026-07-28", ...legacy];
}

/**
 * The valid card: a templated URL with `choices`, a required secret header, a
 * fixed `value` header, `supportedProtocolVersions` and an `extensionsInfo`
 * entry. Its `name` and `version` are the server's own `serverInfo`, so
 * reconciling it against the live connection finds no difference. That makes
 * the server's `serverInfo.name` a card name, which has to be reverse-DNS with
 * exactly one slash: {@link buildServerCard} throws at startup otherwise.
 */
export function buildFixtureCard(
  host: ServerCardHost,
  overrides: { version?: string; title?: string } = {},
): ServerCard {
  return buildServerCard({
    name: host.serverInfo.name,
    version: overrides.version ?? host.serverInfo.version,
    title: overrides.title,
    description: "Inspector Server Card fixture (#3371).",
    remotes: [
      {
        type: "streamable-http",
        // The query is ignored by the server, so every choice connects.
        url: `${host.baseUrl}/mcp?region={region}`,
        variables: {
          region: {
            description: "Region to route to (the fixture ignores it).",
            isRequired: true,
            choices: ["us", "eu"],
            default: "us",
          },
        },
        headers: [
          {
            name: "X-Fixture-Api-Key",
            description: "Any value; the fixture does not check it.",
            isRequired: true,
            isSecret: true,
            placeholder: "fixture-key",
          },
          {
            name: "X-Fixture-Client",
            description: "Fixed by the card; not user-configurable.",
            value: "inspector",
          },
        ],
        supportedProtocolVersions: supportedVersions(host),
        extensionsInfo: EVENTS_EXTENSIONS_INFO,
      },
    ],
  });
}

/** A schema-invalid card body, served as-is (it cannot go through the builder). */
const INVALID_CARD = {
  $schema: SERVER_CARD_SCHEMA_URL,
  name: "not-reverse-dns",
  version: "^1.0.0",
};

/** The other origin for the same port: `localhost` ↔ `127.0.0.1`. */
function otherOrigin(baseUrl: string): string {
  const url = new URL(baseUrl);
  url.hostname = url.hostname === "localhost" ? "127.0.0.1" : "localhost";
  return url.origin;
}

/**
 * The catalog: the reserved card by URL, the same card inline, a card served
 * from a second origin describing this origin's remote, and an entry whose URL
 * answers 404. Each entry
 * gets its own identifier, since the URN is derived from the card name and
 * the four would otherwise collide.
 */
export function buildFixtureCatalog(
  host: ServerCardHost,
  card: ServerCard,
): AICatalog {
  const base = serverCardCatalogEntry(card, { inline: true }).identifier;
  const mcpUrl = `${host.baseUrl}/mcp`;
  const entry = (suffix: string, rest: Partial<AICatalogEntry>) =>
    AICatalogEntrySchema.parse({
      identifier: suffix ? `${base}-${suffix}` : base,
      type: SERVER_CARD_MEDIA_TYPE,
      ...rest,
    });
  return buildAICatalog({
    host: { displayName: "Inspector test server" },
    entries: [
      entry("", {
        url: getServerCardUrl(mcpUrl),
        displayName: "By URL (reserved location)",
      }),
      entry("inline", { data: card, displayName: "Inline card" }),
      // Served from the other host, describing this one's remote.
      entry("second-origin", {
        url: `${otherOrigin(host.baseUrl)}${serverCardVariantPath("second-origin")}`,
        displayName: "Card on a second origin",
      }),
      entry("missing", {
        url: `${host.baseUrl}${MISSING_CARD_PATH}`,
        displayName: "Missing card (404)",
      }),
    ],
  });
}

/** Normalize the config key: `true` → every default; anything else as given. */
export function normalizeServerCardConfig(
  value: boolean | ServerCardConfig | undefined,
): Required<ServerCardConfig> | undefined {
  if (!value) return undefined;
  const config = value === true ? {} : value;
  const variant = config.variant ?? "valid";
  if (!(SERVER_CARD_VARIANTS as readonly string[]).includes(variant)) {
    throw new Error(
      `serverCard.variant "${variant}" is not one of: ${SERVER_CARD_VARIANTS.join(", ")}`,
    );
  }
  return {
    variant,
    catalog: config.catalog ?? true,
    variants: config.variants ?? true,
  };
}

/** Serve one variant's card for `request` (the path has already matched). */
function variantResponse(
  request: Request,
  variant: ServerCardVariant,
  host: ServerCardHost,
  cardPath: string,
): Promise<Response> {
  const card = () => buildFixtureCard(host);
  const serve = (document: unknown, options: DocumentResponseOptions = {}) =>
    documentResponse(request, document, SERVER_CARD_MEDIA_TYPE, options);
  switch (variant) {
    case "valid":
      return serve(card());
    case "invalid-schema":
      return serve(INVALID_CARD);
    case "wrong-media-type":
      return serve(card(), { mediaType: "application/json" });
    case "no-cors":
      return serve(card(), { noCors: true });
    case "no-expose-etag":
      return serve(card(), { noExposeEtag: true });
    case "no-etag":
      return serve(card(), { etag: false });
    case "no-304":
      return serve(card(), { ignoreIfNoneMatch: true });
    case "wrong-cache-control":
      return serve(card(), { cacheControl: "no-store" });
    case "version-mismatch":
      return serve(
        buildFixtureCard(host, {
          version: "0.0.0-stale-card",
          title: "Stale Card Title",
        }),
      );
    case "second-origin":
      return serve(
        buildFixtureCard({ ...host, baseUrl: otherOrigin(host.baseUrl) }),
      );
    case "cross-origin-redirect":
      return Promise.resolve(
        new Response(null, {
          status: 302,
          headers: {
            Location: `${otherOrigin(host.baseUrl)}${cardPath}`,
            "Access-Control-Allow-Origin": "*",
          },
        }),
      );
    case "not-found":
      return Promise.resolve(
        Response.json(
          { error: "not_found" },
          { status: 404, headers: { "Access-Control-Allow-Origin": "*" } },
        ),
      );
    case "method-not-allowed":
      return Promise.resolve(
        Response.json(
          { error: "method_not_allowed" },
          {
            status: 405,
            headers: {
              Allow: "POST",
              "Access-Control-Allow-Origin": "*",
            },
          },
        ),
      );
  }
}

/**
 * The fixture's web-standard handler: answers the reserved card location, the
 * catalog and the variant paths, and returns `undefined` for everything else so
 * the MCP routes behind it are untouched. `getHost` is read per request because
 * the port is only known once the server is listening.
 */
export function createServerCardHandler(
  config: Required<ServerCardConfig>,
  getHost: () => ServerCardHost,
): (request: Request) => Promise<Response> | undefined {
  return (request) => {
    const path = stripTrailingSlash(new URL(request.url).pathname);
    const host = { ...getHost() };
    // Describe the server at the origin the client used. The composable server
    // announces `127.0.0.1` while the harness's own URL is `localhost`, and a
    // card fetched from one describing the other would be a second-origin card
    // by accident; the deliberate one is the catalog's `second-origin` entry.
    const requestHost = request.headers.get("host");
    if (requestHost) host.baseUrl = `http://${requestHost}`;
    const mcpUrl = `${host.baseUrl}/mcp`;
    // Every branch matches its path before building anything: building can
    // throw (an invalid `serverInfo.name`), and that must stay confined to the
    // fixture's own routes rather than 500 every MCP and OAuth request.
    if (path === new URL(getServerCardUrl(mcpUrl)).pathname) {
      if (config.variant === "valid") {
        // The well-behaved card goes through the SDK-shaped responder itself.
        return serverCardResponse(request, {
          card: buildFixtureCard(host),
          mcpUrl,
        });
      }
      // The cross-origin redirect sends the client to the *valid* card on the
      // other origin, so following it ends somewhere real.
      const target =
        config.variant === "cross-origin-redirect"
          ? serverCardVariantPath("valid")
          : path;
      return variantResponse(request, config.variant, host, target);
    }
    if (config.catalog && path === AI_CATALOG_WELL_KNOWN_PATH) {
      return aiCatalogResponse(request, {
        catalog: buildFixtureCatalog(host, buildFixtureCard(host)),
      });
    }
    // With `variants` off, a few variant paths are still answered: the valid
    // card a cross-origin redirect points at, and the catalog's second-origin
    // and missing entries.
    const servesVariants =
      config.variants ||
      path === serverCardVariantPath("valid") ||
      (config.catalog &&
        (path === serverCardVariantPath("second-origin") ||
          path === MISSING_CARD_PATH));
    if (servesVariants && path.startsWith(`${SERVER_CARD_VARIANTS_PATH}/`)) {
      const variant = SERVER_CARD_VARIANTS.find(
        (name) => serverCardVariantPath(name) === path,
      );
      if (variant === undefined) {
        // Includes the catalog's deliberately missing entry.
        return variantResponse(request, "not-found", host, path);
      }
      const target =
        variant === "cross-origin-redirect"
          ? serverCardVariantPath("valid")
          : path;
      return variantResponse(request, variant, host, target);
    }
    return undefined;
  };
}
