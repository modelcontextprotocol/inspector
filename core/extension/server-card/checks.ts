/**
 * The Server Card hosting checks (#3369): a per-check report on how a server
 * hosts its card or its domain's AI Catalog, shared by the web modal and the
 * CLI's `server-card/check` method.
 *
 * Like `core/extension/skills/conformance.ts`, it produces a structured finding
 * list rather than a verdict. A server author wants to know which header is
 * missing, not that the card is "invalid".
 *
 * **Where the grades come from.** Two sources, kept apart on every finding
 * (`source`):
 * - `discovery`: ext-server-card `docs/discovery.md`, the normative text (the
 *   commit is in `constants.ts`).
 * - `conformance-605`: the grading choices the conformance scenario
 *   `sep-2127-server-card` makes, as of modelcontextprotocol/conformance#605
 *   at commit `057e2a560` (still open). Those are: 400/404/405/406/410 mean
 *   "no card offered" and skip every other check; the preflight requests
 *   `content-type, if-none-match`; `Access-Control-Expose-Headers: *` is
 *   accepted; and a `Cache-Control` other than `public, max-age=3600` is a
 *   warning, not a failure.
 *   TODO(#3375): when #605 merges, diff it against `057e2a560` and re-sync
 *   every `conformance-605` grade below.
 *
 * **Why raw requests rather than the SDK fetchers.** The checks grade the
 * response headers (CORS, `Cache-Control`, `ETag`) and the redirect chain, which
 * `fetchServerCard` deliberately hides. So this module sends its own GETs and
 * the `OPTIONS` preflight through the client's fetch, never through the card
 * cache: a cached card would grade a response the host did not just send. Only
 * the schemas come from the shim.
 *
 * **The browser probe.** A backend request can read every header but is not
 * subject to CORS, so it can only say what a browser *would* do. The web client
 * passes a {@link BrowserCorsProbe} that fetches the card from the page itself,
 * which is the ground truth; the CLI has none and its report omits that group.
 *
 * Browser-safe: plain `fetch` and `URL`, no Node built-ins.
 */

import {
  withFetchRefusalReporting,
  type FetchRefusal,
} from "../../auth/fetchRefusal.js";
import {
  AI_CATALOG_MEDIA_TYPE,
  AI_CATALOG_WELL_KNOWN_PATH,
  SERVER_CARD_MEDIA_TYPE,
  SERVER_CARD_SCHEMA_URL,
} from "./constants.js";
import { DISCOVERY_REQUEST_TIMEOUT_MS, NO_CARD_STATUSES } from "./fetchCard.js";
import {
  AICatalogSchema,
  ServerCardSchema,
  type AICatalogEntry,
  type ServerCard,
} from "./sdkShim.js";

/** A finding's grade. */
export type HostingCheckStatus = "pass" | "warn" | "fail" | "skip";

/** The report's groups, in display order. */
export type HostingCheckGroup =
  | "document"
  | "corsPreflight"
  | "corsGet"
  | "corsBrowser"
  | "caching"
  | "consistency";

/** Which text a grade follows; see the module header. */
export type HostingCheckSource = "discovery" | "conformance-605";

/** One graded check. */
export interface HostingCheck {
  group: HostingCheckGroup;
  /** Stable within a group, for tests and machine readers. */
  id: string;
  label: string;
  status: HostingCheckStatus;
  /** What was seen, or what is missing. */
  detail: string;
  source: HostingCheckSource;
}

/** One request a run made, for the report's Requests list. */
export interface HostingCheckRequest {
  /** Why it was sent: "Plain GET", "CORS preflight", … */
  purpose: string;
  method: "GET" | "OPTIONS";
  url: string;
  /** The HTTP status, when the request got an answer. */
  status?: number;
  /** Why it got none. */
  error?: string;
}

/** Counts per grade. */
export interface HostingCheckSummary {
  pass: number;
  warn: number;
  fail: number;
  skip: number;
}

/** A catalog entry's own report. */
export interface HostingCheckEntry {
  identifier: string;
  displayName?: string;
  /** `url`: the card was fetched and fully checked. `inline`: schema only. */
  carriage: "url" | "inline";
  report: HostingCheckReport;
}

/** The report for one card or catalog. */
export interface HostingCheckReport {
  kind: "card" | "catalog";
  /** The URL the checks ran against. */
  url: string;
  checks: HostingCheck[];
  requests: HostingCheckRequest[];
  /** A catalog's entries, each checked as a card. */
  entries?: HostingCheckEntry[];
  /** Counts over `checks` and every entry's, recursively. */
  summary: HostingCheckSummary;
}

/** What the web client's in-page probe reports. */
export type BrowserCorsProbeResult =
  | { readable: true; etagVisible: boolean }
  | { readable: false; error: string };

/**
 * Fetches `url` from the page itself, as a browser client would. `signal`
 * carries the run's cancellation and the request deadline: a probe rejects
 * once it aborts, rather than reporting an unreadable document.
 */
export type BrowserCorsProbe = (
  url: string,
  accept: string,
  signal?: AbortSignal,
) => Promise<BrowserCorsProbeResult>;

/** A difference between the card and the live connection. */
export interface HostingConsistencyFinding {
  label: string;
  detail: string;
}

/** Options for {@link runHostingChecks}. */
export interface HostingCheckOptions {
  /**
   * The client's fetch: the guarded fetch in Node, the `/api/fetch` relay in
   * the browser. Never `globalThis.fetch` in the browser, where CORS would
   * hide the very headers being graded.
   */
  fetch: typeof fetch;
  /** Told about a destination the guard refused. */
  onRefusal?: (refusal: FetchRefusal) => void;
  signal?: AbortSignal;
  /** The `Origin` the backend probes claim. */
  origin?: string;
  /** Web only; see the module header. */
  browserProbe?: BrowserCorsProbe;
  /**
   * Compares a valid card with the live connection. Absent when nothing is
   * connected, which skips the Consistency group.
   */
  compare?: (card: ServerCard) => HostingConsistencyFinding[];
  /** The most catalog entries checked; the rest are reported as skipped. */
  maxCatalogEntries?: number;
  /**
   * How long one request may take, body included, before it is reported as
   * failed. Defaults to {@link DEFAULT_REQUEST_TIMEOUT_MS}.
   */
  requestTimeoutMs?: number;
}

/** The `Origin` header the backend probes send by default. */
const HOSTING_CHECK_ORIGIN = "https://inspector.invalid";

/** Group headings, in display order, shared by the web modal and the CLI. */
export const HOSTING_CHECK_GROUP_TITLES: Readonly<
  Record<HostingCheckGroup, string>
> = {
  document: "Document",
  corsPreflight: "CORS preflight",
  corsGet: "CORS on GET",
  corsBrowser: "CORS (this browser)",
  caching: "Caching",
  consistency: "Consistency",
};

const MAX_REDIRECTS = 3;
const MAX_BODY_BYTES = 1_048_576;
const DEFAULT_MAX_CATALOG_ENTRIES = 20;
/**
 * Per request, body included: a host that streams a body slowly, below the
 * size cap, would otherwise hold the report (and every later catalog entry)
 * forever, and the CLI has no other way to stop it. The card cache's loads
 * share the bound.
 */
const DEFAULT_REQUEST_TIMEOUT_MS = DISCOVERY_REQUEST_TIMEOUT_MS;
const MAX_SCHEMA_ERRORS = 5;
/** The headers the preflight asks for, as conformance#605 sends them. */
const PREFLIGHT_REQUEST_HEADERS = ["content-type", "if-none-match"];
const EXPECTED_CACHE_CONTROL = "public, max-age=3600";
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);

/** Where a target points. */
export interface HostingCheckTarget {
  kind: "card" | "catalog";
  url: string;
}

/**
 * Reads what the user typed. A URL ending in `/.well-known/ai-catalog.json` is
 * a catalog, so a catalog on `http://localhost:3000` can be checked by its
 * full URL; any other URL is a card. A bare host (`example.com`,
 * `example.com:8443`) is a domain, whose catalog is looked up over HTTPS.
 *
 * @throws Error when the input is neither an http(s) URL nor a host
 */
export function parseHostingCheckTarget(input: string): HostingCheckTarget {
  const trimmed = input.trim();
  if (/^[a-z][a-z0-9+.-]*:/i.test(trimmed) && trimmed.includes("://")) {
    let url: URL;
    try {
      url = new URL(trimmed);
    } catch {
      throw new Error(`Not a valid URL: ${trimmed}`);
    }
    if (url.protocol !== "https:" && url.protocol !== "http:") {
      throw new Error(`Only http and https URLs can be checked: ${trimmed}`);
    }
    return {
      kind: url.pathname.endsWith(AI_CATALOG_WELL_KNOWN_PATH)
        ? "catalog"
        : "card",
      url: url.href,
    };
  }
  if (trimmed === "" || /[\s/?#@]/.test(trimmed)) {
    throw new Error(`Not a URL or a domain: ${input}`);
  }
  let url: URL;
  try {
    url = new URL(AI_CATALOG_WELL_KNOWN_PATH, `https://${trimmed}`);
  } catch {
    throw new Error(`Not a URL or a domain: ${input}`);
  }
  return { kind: "catalog", url: url.href };
}

/** Per-run state: the fetch to use and the request log. */
interface RunContext {
  fetch: typeof fetch;
  /** The caller's: aborting it ends the run rather than failing a check. */
  signal?: AbortSignal;
  origin: string;
  requests: HostingCheckRequest[];
  /** A whole number of milliseconds; `AbortSignal.timeout` rejects fractions. */
  requestTimeoutMs: number;
}

/**
 * One request's signal: the caller's cancellation plus a deadline. It goes to
 * `fetch`, which also aborts the body stream with it, so the deadline covers
 * the body read too. Only the caller's own abort ends the run; an expired
 * deadline surfaces as a failed request.
 */
function requestSignal(ctx: RunContext): AbortSignal {
  const deadline = AbortSignal.timeout(ctx.requestTimeoutMs);
  return ctx.signal === undefined
    ? deadline
    : AbortSignal.any([ctx.signal, deadline]);
}

type Sent = { response: Response } | { error: string };

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** A failure's message, naming the deadline when that is what expired. */
function failureMessage(ctx: RunContext, error: unknown): string {
  return error instanceof Error && error.name === "TimeoutError"
    ? `No complete answer within ${ctx.requestTimeoutMs} ms`
    : errorMessage(error);
}

/** One credential-free request with redirects left to the caller. */
async function send(
  ctx: RunContext,
  purpose: string,
  method: "GET" | "OPTIONS",
  url: string,
  headers: Record<string, string>,
): Promise<Sent> {
  const entry: HostingCheckRequest = { purpose, method, url };
  ctx.requests.push(entry);
  try {
    const response = await ctx.fetch(url, {
      method,
      headers,
      redirect: "manual",
      credentials: "omit",
      signal: requestSignal(ctx),
    });
    entry.status = response.status;
    return { response };
  } catch (error) {
    // A cancelled run is not a finding; let it end the run.
    if (ctx.signal?.aborted) throw error;
    entry.error = failureMessage(ctx, error);
    return { error: entry.error };
  }
}

type Followed =
  | {
      kind: "response";
      response: Response;
      url: string;
      /** The redirect responses before it, in order, for per-hop grading. */
      hops: { url: string; headers: Headers }[];
    }
  | { kind: "crossOrigin"; from: string; to: string }
  | { kind: "error"; error: string };

/** A GET that follows redirects while they stay on the first origin. */
async function getFollowingSameOrigin(
  ctx: RunContext,
  purpose: string,
  url: string,
  headers: Record<string, string>,
): Promise<Followed> {
  let current = url;
  const hops: { url: string; headers: Headers }[] = [];
  for (let hop = 0; ; hop++) {
    const sent = await send(ctx, purpose, "GET", current, headers);
    if ("error" in sent) return { kind: "error", error: sent.error };
    const { response } = sent;
    if (!REDIRECT_STATUSES.has(response.status)) {
      return { kind: "response", response, url: current, hops };
    }
    discardBody(response);
    hops.push({ url: current, headers: response.headers });
    const location = response.headers.get("location");
    if (location === null) {
      return {
        kind: "error",
        error: `${response.status} redirect with no Location header`,
      };
    }
    if (hop >= MAX_REDIRECTS) {
      return { kind: "error", error: `More than ${MAX_REDIRECTS} redirects` };
    }
    let next: URL;
    try {
      next = new URL(location, current);
    } catch {
      return { kind: "error", error: `Unusable Location header: ${location}` };
    }
    if (next.origin !== new URL(url).origin) {
      return { kind: "crossOrigin", from: current, to: next.href };
    }
    current = next.href;
  }
}

/** Release a body nobody will read, so the host's connection is not held. */
function discardBody(response: Response): void {
  // void: the body's content is not needed, and `cancel()` adopts the
  // source's promise, which may never settle; its rejection is caught.
  void response.body?.cancel().catch(() => {});
}

/** The body as text, refusing more than {@link MAX_BODY_BYTES}. */
async function readCapped(response: Response): Promise<string | undefined> {
  if (response.body === null) return response.text();
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > MAX_BODY_BYTES) {
      // void: the cap has already decided the outcome, and `cancel()` adopts
      // the source's promise, which may never settle.
      void reader.cancel().catch(() => {});
      return undefined;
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

/** Comma-separated header tokens, lower-cased. */
function tokens(value: string | null): string[] {
  if (value === null) return [];
  return value
    .split(",")
    .map((token) => token.trim().toLowerCase())
    .filter((token) => token !== "");
}

function mediaTypeEssence(contentType: string | null): string | undefined {
  const essence = contentType?.split(";")[0]?.trim().toLowerCase();
  return essence === "" ? undefined : essence;
}

function check(
  group: HostingCheckGroup,
  id: string,
  label: string,
  status: HostingCheckStatus,
  detail: string,
  source: HostingCheckSource = "discovery",
): HostingCheck {
  return { group, id, label, status, detail, source };
}

/** Every check a document run makes, for marking the rest skipped at once. */
const DOCUMENT_ROWS: ReadonlyArray<
  [HostingCheckGroup, string, string, HostingCheckSource]
> = [
  ["document", "schema", "Schema", "discovery"],
  ["document", "mediaType", "Media type", "discovery"],
  ["document", "https", "HTTPS", "discovery"],
  ["corsPreflight", "status", "Status", "discovery"],
  ["corsPreflight", "allowOrigin", "Allow-Origin", "discovery"],
  ["corsPreflight", "allowMethods", "Allow-Methods", "discovery"],
  ["corsPreflight", "allowHeaders", "Allow-Headers", "conformance-605"],
  ["corsGet", "allowOrigin", "Allow-Origin", "discovery"],
  ["corsGet", "exposeHeaders", "Expose-Headers", "conformance-605"],
  ["caching", "cacheControl", "Cache-Control", "conformance-605"],
  ["caching", "etag", "ETag", "discovery"],
  ["caching", "notModified", "304 on revalidate", "discovery"],
];

function skippedRows(
  reason: string,
  withBrowser: boolean,
  withConsistency: boolean,
): HostingCheck[] {
  const rows = DOCUMENT_ROWS.map(([group, id, label, source]) =>
    check(group, id, label, "skip", reason, source),
  );
  if (withBrowser) {
    rows.push(
      check("corsBrowser", "readable", "Readable", "skip", reason),
      check("corsBrowser", "etagVisible", "ETag visible", "skip", reason),
    );
  }
  if (withConsistency) {
    rows.push(
      check("consistency", "compare", "Live connection", "skip", reason),
    );
  }
  return rows;
}

/** Zod issues as `path: message` lines, capped. */
function schemaErrors(
  issues: ReadonlyArray<{
    path: ReadonlyArray<PropertyKey>;
    message: string;
  }>,
): string {
  const lines = issues.slice(0, MAX_SCHEMA_ERRORS).map((issue) => {
    const path = issue.path.map(String).join(".");
    return path === "" ? issue.message : `${path}: ${issue.message}`;
  });
  const more = issues.length - lines.length;
  return more > 0 ? `${lines.join("; ")}; and ${more} more` : lines.join("; ");
}

type CardParse =
  | { ok: true; card: ServerCard; noSchemaField: boolean }
  | { ok: false; errors: string };

/** Validates a card strictly, noting a missing `$schema` separately. */
function parseCard(json: unknown): CardParse {
  const noSchemaField =
    json !== null &&
    typeof json === "object" &&
    !Array.isArray(json) &&
    !("$schema" in json);
  const parsed = ServerCardSchema.safeParse(
    noSchemaField ? { $schema: SERVER_CARD_SCHEMA_URL, ...json } : json,
  );
  return parsed.success
    ? { ok: true, card: parsed.data, noSchemaField }
    : { ok: false, errors: schemaErrors(parsed.error.issues) };
}

function schemaCheck(parse: CardParse): HostingCheck {
  if (!parse.ok) {
    return check("document", "schema", "Schema", "fail", parse.errors);
  }
  return parse.noSchemaField
    ? check(
        "document",
        "schema",
        "Schema",
        "warn",
        `No $schema; clients assume ${SERVER_CARD_SCHEMA_URL}`,
      )
    : check(
        "document",
        "schema",
        "Schema",
        "pass",
        "Valid against the v1 Server Card schema",
      );
}

/** What the plain GET found, for the later groups. */
interface Fetched {
  response: Response;
  url: string;
  body: unknown;
}

type Validated =
  | { kind: "card"; card?: ServerCard }
  | { kind: "catalog"; entries?: AICatalogEntry[] };

/**
 * The Document group's first row, and the document itself when it was
 * fetched. Returns `undefined` for the document when every other check has to
 * be skipped, with the reason in the row.
 */
async function reach(
  ctx: RunContext,
  url: string,
  accept: string,
  kind: "card" | "catalog",
): Promise<{
  row: HostingCheck;
  fetched?: Fetched;
  skipReason?: string;
}> {
  const followed = await getFollowingSameOrigin(ctx, "Plain GET", url, {
    Accept: accept,
  });
  const label = "Reachable";
  if (followed.kind === "error") {
    return {
      row: check("document", "reachable", label, "fail", followed.error),
      skipReason: "The document could not be fetched",
    };
  }
  if (followed.kind === "crossOrigin") {
    return {
      row: check(
        "document",
        "reachable",
        label,
        "fail",
        `Redirected to another origin (${followed.to}); clients must not follow it`,
      ),
      skipReason: "The document is served from another origin",
    };
  }
  const { response } = followed;
  if (response.status < 200 || response.status > 299) discardBody(response);
  const noDocument =
    kind === "card"
      ? NO_CARD_STATUSES.has(response.status)
      : response.status === 404 || response.status === 410;
  if (noDocument) {
    const what = kind === "card" ? "no card" : "no AI Catalog";
    return {
      row: check(
        "document",
        "reachable",
        label,
        "skip",
        `${response.status}: ${what} offered here`,
        kind === "card" ? "conformance-605" : "discovery",
      ),
      skipReason: `${response.status}: ${what} offered here`,
    };
  }
  if (response.status < 200 || response.status > 299) {
    return {
      row: check(
        "document",
        "reachable",
        label,
        "fail",
        `Answered ${response.status}`,
      ),
      skipReason: `The document answered ${response.status}`,
    };
  }
  let text: string | undefined;
  try {
    text = await readCapped(response);
  } catch (error) {
    // A cancelled run is not a finding; let it end the run.
    if (ctx.signal?.aborted) throw error;
    return {
      row: check(
        "document",
        "reachable",
        label,
        "fail",
        `The body could not be read: ${failureMessage(ctx, error)}`,
      ),
      skipReason: "The document could not be read",
    };
  }
  if (text === undefined) {
    return {
      row: check(
        "document",
        "reachable",
        label,
        "fail",
        `The body exceeds ${MAX_BODY_BYTES} bytes`,
      ),
      skipReason: "The document is too large to check",
    };
  }
  let body: unknown;
  try {
    body = JSON.parse(text);
  } catch {
    body = undefined;
  }
  const redirected =
    followed.url === url ? "" : ` after a redirect to ${followed.url}`;
  return {
    row: check(
      "document",
      "reachable",
      label,
      "pass",
      `${response.status} on a plain GET${redirected}`,
    ),
    fetched: { response, url: followed.url, body },
  };
}

function validate(
  fetched: Fetched,
  kind: "card" | "catalog",
): { row: HostingCheck; validated: Validated } {
  if (fetched.body === undefined) {
    return {
      row: check(
        "document",
        "schema",
        "Schema",
        "fail",
        "The body is not JSON",
      ),
      validated: { kind },
    };
  }
  if (kind === "card") {
    const parse = parseCard(fetched.body);
    return {
      row: schemaCheck(parse),
      validated: { kind, ...(parse.ok && { card: parse.card }) },
    };
  }
  const parsed = AICatalogSchema.safeParse(fetched.body);
  return parsed.success
    ? {
        row: check(
          "document",
          "schema",
          "Schema",
          "pass",
          `Valid AI Catalog with ${parsed.data.entries.length} entr${parsed.data.entries.length === 1 ? "y" : "ies"}`,
        ),
        validated: { kind, entries: parsed.data.entries },
      }
    : {
        row: check(
          "document",
          "schema",
          "Schema",
          "fail",
          schemaErrors(parsed.error.issues),
        ),
        validated: { kind },
      };
}

function mediaTypeRow(fetched: Fetched, expected: string): HostingCheck {
  const actual = mediaTypeEssence(fetched.response.headers.get("content-type"));
  if (actual === expected) {
    return check("document", "mediaType", "Media type", "pass", expected);
  }
  return check(
    "document",
    "mediaType",
    "Media type",
    "warn",
    actual === undefined
      ? `No Content-Type; expected ${expected}`
      : `Content-Type is ${actual}; expected ${expected}`,
  );
}

function httpsRow(url: string): HostingCheck {
  return new URL(url).protocol === "https:"
    ? check("document", "https", "HTTPS", "pass", "Served over HTTPS")
    : check(
        "document",
        "https",
        "HTTPS",
        "warn",
        "Served over plain HTTP: local development only",
      );
}

function allowOriginOk(value: string | null, origin: string): boolean {
  return value !== null && (value.trim() === "*" || value.trim() === origin);
}

async function preflightRows(
  ctx: RunContext,
  url: string,
): Promise<HostingCheck[]> {
  const sent = await send(ctx, "CORS preflight", "OPTIONS", url, {
    Origin: ctx.origin,
    "Access-Control-Request-Method": "GET",
    "Access-Control-Request-Headers": PREFLIGHT_REQUEST_HEADERS.join(", "),
  });
  if ("error" in sent) {
    return DOCUMENT_ROWS.filter(([group]) => group === "corsPreflight").map(
      ([group, id, label, source]) =>
        check(group, id, label, "fail", `No answer: ${sent.error}`, source),
    );
  }
  const { response } = sent;
  const headers = response.headers;
  discardBody(response);
  const rows: HostingCheck[] = [];
  rows.push(
    response.status >= 200 && response.status <= 299
      ? check("corsPreflight", "status", "Status", "pass", `${response.status}`)
      : check(
          "corsPreflight",
          "status",
          "Status",
          "fail",
          `Answered ${response.status}; a preflight needs a 2xx`,
        ),
  );
  const allowOrigin = headers.get("access-control-allow-origin");
  rows.push(
    allowOriginOk(allowOrigin, ctx.origin)
      ? check(
          "corsPreflight",
          "allowOrigin",
          "Allow-Origin",
          "pass",
          allowOrigin ?? "",
        )
      : check(
          "corsPreflight",
          "allowOrigin",
          "Allow-Origin",
          "fail",
          allowOrigin === null
            ? "Missing Access-Control-Allow-Origin"
            : `Access-Control-Allow-Origin is ${allowOrigin}, which does not allow ${ctx.origin}`,
        ),
  );
  const methods = tokens(headers.get("access-control-allow-methods"));
  rows.push(
    methods.includes("get") || methods.includes("*")
      ? check(
          "corsPreflight",
          "allowMethods",
          "Allow-Methods",
          "pass",
          headers.get("access-control-allow-methods") ?? "",
        )
      : check(
          "corsPreflight",
          "allowMethods",
          "Allow-Methods",
          "fail",
          methods.length === 0
            ? "Missing Access-Control-Allow-Methods"
            : `Access-Control-Allow-Methods does not include GET`,
        ),
  );
  const allowed = tokens(headers.get("access-control-allow-headers"));
  const missing = allowed.includes("*")
    ? []
    : PREFLIGHT_REQUEST_HEADERS.filter((name) => !allowed.includes(name));
  rows.push(
    missing.length === 0
      ? check(
          "corsPreflight",
          "allowHeaders",
          "Allow-Headers",
          "pass",
          `${headers.get("access-control-allow-headers") ?? ""} (both requested)`,
          "conformance-605",
        )
      : check(
          "corsPreflight",
          "allowHeaders",
          "Allow-Headers",
          "fail",
          allowed.length === 0
            ? "Missing Access-Control-Allow-Headers"
            : `Access-Control-Allow-Headers is missing ${missing.join(", ")}`,
          "conformance-605",
        ),
  );
  return rows;
}

async function corsGetRows(
  ctx: RunContext,
  url: string,
  accept: string,
): Promise<HostingCheck[]> {
  const followed = await getFollowingSameOrigin(ctx, "GET with Origin", url, {
    Accept: accept,
    Origin: ctx.origin,
  });
  if (followed.kind !== "response") {
    const reason =
      followed.kind === "error"
        ? `No answer: ${followed.error}`
        : `Redirected to another origin (${followed.to})`;
    return [
      check("corsGet", "allowOrigin", "Allow-Origin", "fail", reason),
      check(
        "corsGet",
        "exposeHeaders",
        "Expose-Headers",
        "fail",
        reason,
        "conformance-605",
      ),
    ];
  }
  const { response } = followed;
  const headers = response.headers;
  // Only the headers are graded here.
  discardBody(response);
  if (response.status < 200 || response.status > 299) {
    const reason = `The GET with Origin answered ${response.status}`;
    return [
      check("corsGet", "allowOrigin", "Allow-Origin", "fail", reason),
      check(
        "corsGet",
        "exposeHeaders",
        "Expose-Headers",
        "fail",
        reason,
        "conformance-605",
      ),
    ];
  }
  // Under Fetch every response of a CORS request, each redirect included,
  // needs Allow-Origin; discovery.md (and #605) require the wildcard on the
  // GET, where only the preflight may echo the origin.
  const chain = [...followed.hops, { url: followed.url, headers }];
  const missing = chain.find(
    (hop) => hop.headers.get("access-control-allow-origin")?.trim() !== "*",
  );
  const allowOrigin = missing?.headers.get("access-control-allow-origin");
  const where =
    chain.length > 1 && missing !== undefined
      ? ` on ${missing.url} (every response of the redirect chain needs it)`
      : "";
  const exposed = tokens(headers.get("access-control-expose-headers"));
  return [
    missing === undefined
      ? check("corsGet", "allowOrigin", "Allow-Origin", "pass", "*")
      : check(
          "corsGet",
          "allowOrigin",
          "Allow-Origin",
          "fail",
          allowOrigin === null || allowOrigin === undefined
            ? `Missing Access-Control-Allow-Origin${where}, so browser clients can't read the card`
            : `Access-Control-Allow-Origin is ${allowOrigin}, not *${where}`,
        ),
    exposed.includes("etag") || exposed.includes("*")
      ? check(
          "corsGet",
          "exposeHeaders",
          "Expose-Headers",
          "pass",
          headers.get("access-control-expose-headers") ?? "",
          "conformance-605",
        )
      : check(
          "corsGet",
          "exposeHeaders",
          "Expose-Headers",
          "fail",
          "Missing ETag, so browser clients can't revalidate",
          "conformance-605",
        ),
  ];
}

async function browserRows(
  ctx: RunContext,
  probe: BrowserCorsProbe,
  url: string,
  accept: string,
  etag: string | null,
  origin: string,
): Promise<HostingCheck[]> {
  let result: BrowserCorsProbeResult;
  try {
    result = await probe(url, accept, requestSignal(ctx));
  } catch (error) {
    // A cancelled run is not a finding; let it end the run.
    if (ctx.signal?.aborted) throw error;
    result = { readable: false, error: failureMessage(ctx, error) };
  }
  if (!result.readable) {
    return [
      check("corsBrowser", "readable", "Readable", "fail", result.error),
      check(
        "corsBrowser",
        "etagVisible",
        "ETag visible",
        "skip",
        "The page could not read the document",
      ),
    ];
  }
  return [
    check(
      "corsBrowser",
      "readable",
      "Readable",
      "pass",
      `The document is readable from ${origin}`,
    ),
    etag === null
      ? check(
          "corsBrowser",
          "etagVisible",
          "ETag visible",
          "skip",
          "The server sent no ETag; see Caching",
        )
      : result.etagVisible
        ? check(
            "corsBrowser",
            "etagVisible",
            "ETag visible",
            "pass",
            "This page can read the ETag",
          )
        : check(
            "corsBrowser",
            "etagVisible",
            "ETag visible",
            "fail",
            "The server sent an ETag, but this page can't read it",
          ),
  ];
}

async function cachingRows(
  ctx: RunContext,
  fetched: Fetched,
  accept: string,
): Promise<HostingCheck[]> {
  const headers = fetched.response.headers;
  const cacheControl = headers.get("cache-control");
  const directives = tokens(cacheControl).map((d) => d.replace(/\s+/g, ""));
  const rows: HostingCheck[] = [
    directives.includes("public") && directives.includes("max-age=3600")
      ? check(
          "caching",
          "cacheControl",
          "Cache-Control",
          "pass",
          cacheControl ?? "",
          "conformance-605",
        )
      : check(
          "caching",
          "cacheControl",
          "Cache-Control",
          "warn",
          cacheControl === null
            ? `No Cache-Control; expected ${EXPECTED_CACHE_CONTROL}`
            : `Cache-Control is ${cacheControl}; expected ${EXPECTED_CACHE_CONTROL}`,
          "conformance-605",
        ),
  ];
  const etag = headers.get("etag");
  if (etag === null) {
    rows.push(
      check(
        "caching",
        "etag",
        "ETag",
        "warn",
        "No ETag, so clients can't revalidate",
      ),
      check(
        "caching",
        "notModified",
        "304 on revalidate",
        "skip",
        "No ETag to revalidate with",
      ),
    );
    return rows;
  }
  rows.push(check("caching", "etag", "ETag", "pass", etag));
  const sent = await send(ctx, "Revalidate", "GET", fetched.url, {
    Accept: accept,
    "If-None-Match": etag,
  });
  if ("error" in sent) {
    rows.push(
      check(
        "caching",
        "notModified",
        "304 on revalidate",
        "warn",
        `No answer: ${sent.error}`,
      ),
    );
    return rows;
  }
  discardBody(sent.response);
  rows.push(
    sent.response.status === 304
      ? check(
          "caching",
          "notModified",
          "304 on revalidate",
          "pass",
          `If-None-Match: ${etag} → 304 Not Modified`,
        )
      : check(
          "caching",
          "notModified",
          "304 on revalidate",
          "warn",
          `If-None-Match: ${etag} → ${sent.response.status}; expected 304`,
        ),
  );
  return rows;
}

function consistencyRows(
  card: ServerCard | undefined,
  compare: HostingCheckOptions["compare"],
): HostingCheck[] {
  if (compare === undefined) {
    return [
      check(
        "consistency",
        "compare",
        "Live connection",
        "skip",
        "Connect to compare the card with the live server",
      ),
    ];
  }
  if (card === undefined) {
    return [
      check(
        "consistency",
        "compare",
        "Live connection",
        "skip",
        "The card did not validate",
      ),
    ];
  }
  const findings = compare(card);
  if (findings.length === 0) {
    return [
      check(
        "consistency",
        "compare",
        "Live connection",
        "pass",
        "No differences",
      ),
    ];
  }
  return findings.map((finding, index) =>
    check(
      "consistency",
      `difference-${index}`,
      finding.label,
      "warn",
      finding.detail,
    ),
  );
}

/** Adds up a report's grades, entries included. */
function summarize(
  checks: readonly HostingCheck[],
  entries: readonly HostingCheckEntry[] = [],
): HostingCheckSummary {
  const summary: HostingCheckSummary = { pass: 0, warn: 0, fail: 0, skip: 0 };
  for (const c of checks) summary[c.status] += 1;
  for (const entry of entries) {
    summary.pass += entry.report.summary.pass;
    summary.warn += entry.report.summary.warn;
    summary.fail += entry.report.summary.fail;
    summary.skip += entry.report.summary.skip;
  }
  return summary;
}

/** Runs every hosting group against one document. */
async function checkDocument(
  ctx: RunContext,
  url: string,
  kind: "card" | "catalog",
  options: HostingCheckOptions,
  withConsistency: boolean,
): Promise<{
  checks: HostingCheck[];
  validated: Validated;
  /** Where the document was found, after same-origin redirects. */
  finalUrl: string;
}> {
  const accept =
    kind === "card" ? SERVER_CARD_MEDIA_TYPE : AI_CATALOG_MEDIA_TYPE;
  const withBrowser = options.browserProbe !== undefined;
  const reached = await reach(ctx, url, accept, kind);
  if (reached.fetched === undefined) {
    return {
      checks: [
        reached.row,
        ...skippedRows(
          reached.skipReason ?? "Not checked",
          withBrowser,
          withConsistency,
        ),
      ],
      validated: { kind },
      finalUrl: url,
    };
  }
  const { fetched } = reached;
  const { row: schemaRow, validated } = validate(fetched, kind);
  const checks: HostingCheck[] = [
    reached.row,
    schemaRow,
    mediaTypeRow(fetched, accept),
    httpsRow(fetched.url),
    ...(await preflightRows(ctx, url)),
    ...(await corsGetRows(ctx, url, accept)),
  ];
  if (options.browserProbe !== undefined) {
    checks.push(
      ...(await browserRows(
        ctx,
        options.browserProbe,
        url,
        accept,
        fetched.response.headers.get("etag"),
        browserOrigin(),
      )),
    );
  }
  checks.push(...(await cachingRows(ctx, fetched, accept)));
  if (withConsistency) {
    checks.push(
      ...consistencyRows(
        validated.kind === "card" ? validated.card : undefined,
        options.compare,
      ),
    );
  }
  return { checks, validated, finalUrl: fetched.url };
}

/** The page's own origin, named in the browser rows. */
function browserOrigin(): string {
  // Only the web client passes a probe, so `location` exists whenever this
  // runs; the fallback keeps the function total for a test environment.
  return typeof location === "undefined" ? "this page" : location.origin;
}

async function checkEntries(
  ctx: RunContext,
  catalogUrl: string,
  entries: readonly AICatalogEntry[],
  options: HostingCheckOptions,
): Promise<HostingCheckEntry[]> {
  const max = options.maxCatalogEntries ?? DEFAULT_MAX_CATALOG_ENTRIES;
  const results: HostingCheckEntry[] = [];
  // A catalog may list other kinds of artifact; only Server Cards are graded,
  // and only they count toward the cap, as in `discoverServerCards`.
  const cards = entries.filter(
    (entry) => entry.type === SERVER_CARD_MEDIA_TYPE,
  );
  for (const [index, entry] of cards.entries()) {
    const base = {
      identifier: entry.identifier,
      ...(entry.displayName !== undefined && {
        displayName: entry.displayName,
      }),
    };
    if (index >= max) {
      const skip = check(
        "document",
        "reachable",
        "Reachable",
        "skip",
        `Not checked: only the first ${max} entries are`,
      );
      results.push({
        ...base,
        carriage: entry.url === undefined ? "inline" : "url",
        report: {
          kind: "card",
          url: entry.url ?? `${catalogUrl}#${entry.identifier}`,
          checks: [skip],
          requests: [],
          summary: summarize([skip]),
        },
      });
      continue;
    }
    if (entry.url === undefined) {
      const row = schemaCheck(parseCard(entry.data));
      results.push({
        ...base,
        carriage: "inline",
        report: {
          kind: "card",
          url: `${catalogUrl}#${entry.identifier}`,
          checks: [row],
          requests: [],
          summary: summarize([row]),
        },
      });
      continue;
    }
    let cardUrl: string;
    try {
      cardUrl = new URL(entry.url, catalogUrl).href;
    } catch {
      const row = check(
        "document",
        "reachable",
        "Reachable",
        "fail",
        `The entry's url is not a URL: ${entry.url}`,
      );
      results.push({
        ...base,
        carriage: "url",
        report: {
          kind: "card",
          url: entry.url,
          checks: [row],
          requests: [],
          summary: summarize([row]),
        },
      });
      continue;
    }
    const entryCtx: RunContext = { ...ctx, requests: [] };
    const { checks } = await checkDocument(
      entryCtx,
      cardUrl,
      "card",
      options,
      false,
    );
    results.push({
      ...base,
      carriage: "url",
      report: {
        kind: "card",
        url: cardUrl,
        checks,
        requests: entryCtx.requests,
        summary: summarize(checks),
      },
    });
  }
  return results;
}

/**
 * Runs the hosting checks against a card URL, a catalog URL or a domain (see
 * {@link parseHostingCheckTarget}).
 *
 * A finding never throws; only a bad target or a cancelled run does.
 *
 * @throws Error for an unusable target, and the abort reason when `signal`
 * aborts
 */
export async function runHostingChecks(
  target: string,
  options: HostingCheckOptions,
): Promise<HostingCheckReport> {
  const { kind, url } = parseHostingCheckTarget(target);
  const ctx: RunContext = {
    fetch:
      options.onRefusal === undefined
        ? options.fetch
        : withFetchRefusalReporting(options.fetch, options.onRefusal),
    signal: options.signal,
    origin: options.origin ?? HOSTING_CHECK_ORIGIN,
    requests: [],
    requestTimeoutMs: Math.max(
      1,
      Math.round(options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS),
    ),
  };
  const { checks, validated, finalUrl } = await checkDocument(
    ctx,
    url,
    kind,
    options,
    kind === "card",
  );
  // Relative entry URLs resolve against where the catalog was served.
  const entries =
    validated.kind === "catalog" && validated.entries !== undefined
      ? await checkEntries(ctx, finalUrl, validated.entries, options)
      : undefined;
  return {
    kind,
    url,
    checks,
    requests: ctx.requests,
    ...(entries !== undefined && { entries }),
    summary: summarize(checks, entries),
  };
}

/** Whether any check in the report, entries included, failed. */
export function hostingChecksFailed(report: HostingCheckReport): boolean {
  return report.summary.fail > 0;
}

/** `12 passed · 1 warning · 2 failed · 1 skipped`, zero counts left out. */
export function formatHostingCheckSummary(
  summary: HostingCheckSummary,
): string {
  const parts: string[] = [];
  if (summary.pass > 0) parts.push(`${summary.pass} passed`);
  if (summary.warn > 0) {
    parts.push(`${summary.warn} warning${summary.warn === 1 ? "" : "s"}`);
  }
  if (summary.fail > 0) parts.push(`${summary.fail} failed`);
  if (summary.skip > 0) parts.push(`${summary.skip} skipped`);
  return parts.length === 0 ? "No checks ran" : parts.join(" · ");
}
