/**
 * Browser-safe client.json parse/validate (no Node file I/O).
 */

import { z } from "zod";
import type { ClientConfig } from "./types.js";

/**
 * True when `value` (trimmed) is an absolute `http:`/`https:` URL with a real
 * host. An OAuth IdP issuer is always http(s), so other parseable schemes
 * (`mailto:`, `foo:bar`, `javascript:`) are rejected rather than deferred to a
 * later connect failure. Beyond "parses + http(s)", the host must actually look
 * like a host — a dotted domain or IP, or `localhost` — so bare or degenerate
 * values the URL parser still accepts (`https://foo`, `https://.`, `https://..`,
 * `https://example`) are rejected too.
 */
export function isAbsoluteHttpUrl(value: string): boolean {
  let url: URL;
  try {
    url = new URL(value.trim());
  } catch {
    return false;
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") return false;
  return isRealHost(url.hostname);
}

/**
 * A hostname the URL parser produced that we accept as an actual host:
 * - `localhost` (common in dev),
 * - an IPv6 literal (arrives bracketed, e.g. `[::1]`),
 * - otherwise a dotted name / IPv4 with at least two non-empty labels — which
 *   rejects single-label (`foo`), bare-dot (`.`, `..`) and empty-label
 *   (`a..b`, `.a`, `a.`) hosts. An empty hostname splits to `[""]` and is
 *   rejected here too (http(s) URLs can't reach this with an empty host).
 */
function isRealHost(hostname: string): boolean {
  if (hostname === "localhost") return true;
  if (hostname.startsWith("[")) return hostname.endsWith("]");
  const labels = hostname.split(".");
  return labels.length >= 2 && labels.every((label) => label !== "");
}

const HttpUrlStringSchema = z
  .string()
  .min(1)
  .superRefine((val, ctx) => {
    const trimmed = val.trim();
    if (!isAbsoluteHttpUrl(trimmed)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: `Invalid URL: "${trimmed}" — must be an http(s) URL (e.g. https://idp.example.com)`,
      });
    }
  });

/** Field-level error when a CIMD metadata URL is not a parseable http(s) URL. */
export const CIMD_METADATA_URL_INVALID_ERROR =
  "Must be a valid URL, like https://example.com/oauth/client.json";

/**
 * Field-level error when a CIMD metadata URL is neither HTTPS nor served from
 * one of the exempt loopback literals. The message names the exemption rather
 * than saying only "must use HTTPS", so a developer pointing the field at a
 * local fixture is told which spellings work instead of concluding that nothing
 * local can (the same phrasing lesson as the token-endpoint notice in
 * `core/auth/oauthUx.ts`).
 */
export const CIMD_METADATA_URL_HTTPS_ERROR =
  "CIMD client metadata URL must use HTTPS, except on localhost, 127.0.0.1 or [::1]";

/**
 * Hosts for which a plain `http:` CIMD metadata URL is accepted.
 *
 * SEP-991 expects HTTPS in production for a real reason: a CIMD `client_id` is
 * a URL the authorization server dereferences, and over plain HTTP the document
 * it gets back is attacker-modifiable in transit. Loopback is the documented
 * exception to exactly that reasoning — there is no network segment to sit on —
 * which is why the SDK exempts these same three literals from its token-endpoint
 * TLS assertion, and why `core/auth/cimd.ts` already notes that an
 * already-stored `client_id` may be an `http://` URL "used by local dev/test
 * metadata servers". Without this, the runtime tolerated a value the config
 * validation would not let anyone enter, and CIMD could not be driven against
 * any fixture in this repo (#2305).
 *
 * ⚠️ This is the SDK's own list, matched member for member — not the broader
 * `isLoopbackHost` in `core/node/hostUrl.ts`, which imports `node:net` and so
 * cannot be reached from this browser-safe module. The SDK's
 * `assertSecureTokenEndpoint` tests `url.hostname` against exactly
 * `localhost` / `127.0.0.1` / `[::1]` (plus a `::1` arm `URL.hostname` never
 * produces, since it brackets IPv6 literals). Keeping the two identical is what
 * stops them disagreeing about one URL.
 *
 * ⚠️ **The comparison is against the WHATWG-canonicalized `URL.hostname`, so it
 * covers alternate spellings of these three *addresses*, not three input
 * strings.** `http://127.1/…`, `http://2130706433/…`, `http://0x7f.0.0.1/…` and
 * `http://[0:0:0:0:0:0:0:1]/…` all canonicalize into the set and are accepted;
 * so is a root-anchored `http://127.0.0.1./…`, which WHATWG strips the dot from
 * for IP literals but *not* for `localhost.`. That is deliberate on both counts:
 * the security argument is about the address the request actually reaches, and
 * every one of these is the loopback interface. It is also exactly what the SDK
 * does — it canonicalizes through `new URL` the same way — so an alias accepted
 * here is an alias the SDK accepts too.
 */
const CIMD_HTTP_EXEMPT_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]"]);

/**
 * True when a plain-`http:` CIMD metadata URL on this host is acceptable. Takes
 * the already-canonicalized `URL.hostname`, never a raw authority or a
 * `host:port` — passing an unparsed string would compare the wrong thing and
 * silently reject every alias above. Not exported: the only caller is the
 * validator below, and the exemption is exercised through it rather than
 * through a second public surface that could drift from it.
 */
function isCimdHttpExemptHost(hostname: string): boolean {
  return CIMD_HTTP_EXEMPT_HOSTS.has(hostname);
}

/** Field-level error when a CIMD metadata URL has no path segment. */
export const CIMD_METADATA_URL_PATH_ERROR =
  "Must include a path (not the site root), like https://example.com/oauth/client.json";

/**
 * Inline / form validation for a non-empty CIMD client metadata URL.
 * Returns undefined when the value is valid; empty strings are not flagged here
 * (required-field gating lives in {@link canPersistClientSettingsDraft}).
 */
export function getCimdClientMetadataUrlError(
  value: string,
): string | undefined {
  const trimmed = value.trim();
  if (trimmed === "") return undefined;
  if (!isAbsoluteHttpUrl(trimmed)) {
    return CIMD_METADATA_URL_INVALID_ERROR;
  }
  try {
    const url = new URL(trimmed);
    if (url.protocol !== "https:" && !isCimdHttpExemptHost(url.hostname)) {
      return CIMD_METADATA_URL_HTTPS_ERROR;
    }
    if (url.pathname === "/" || url.pathname === "") {
      return CIMD_METADATA_URL_PATH_ERROR;
    }
  } catch {
    return CIMD_METADATA_URL_INVALID_ERROR;
  }
  return undefined;
}

function refineCimdMetadataUrl(
  val: string,
  ctx: z.RefinementCtx,
  required: boolean,
): void {
  const trimmed = val.trim();
  if (trimmed === "") {
    if (required) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: "CIMD client metadata URL is required when CIMD is enabled",
      });
    }
    return;
  }
  const error = getCimdClientMetadataUrlError(trimmed);
  if (error) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      message: error,
    });
  }
}

/** Default path of the web client's OAuth redirect URI. */
export const DEFAULT_OAUTH_CALLBACK_PATH = "/oauth/callback";

/** Field-level error when a callback path is not an absolute path. */
export const OAUTH_CALLBACK_PATH_ABSOLUTE_ERROR =
  "Must be a path on this origin starting with /, like /callback";
/** Field-level error when a callback path is the app root. */
export const OAUTH_CALLBACK_PATH_ROOT_ERROR =
  "Must not be / — the app itself loads there";
/** Field-level error when a callback path is not already in canonical form. */
export const OAUTH_CALLBACK_PATH_CANONICAL_ERROR =
  "Must be a plain path: no query, fragment, spaces, or . / .. segments";
/** Field-level error when a callback path looks like a static file. */
export const OAUTH_CALLBACK_PATH_FILE_ERROR =
  "Must not end in a file name with an extension — the server serves static files at those paths";

/** Field-level error when a callback path is one the backend answers itself. */
export const OAUTH_CALLBACK_PATH_RESERVED_ERROR =
  "Must not start with /api or be /healthz — the backend answers those, not the app";

/** Paths the web backend answers before its SPA fallback (see `health.ts`). */
const RESERVED_CALLBACK_PATHS = new Set(["/healthz"]);

/**
 * Validation for the web client's OAuth callback path (#3024). Returns
 * undefined for a valid path; an empty value is not flagged here, since empty
 * means "use the default".
 *
 * The redirect URI is `${origin}${path}`, and the authorization server sends
 * the browser back to exactly that string, so the path has to be one the app
 * will actually be served at *and* recognize when it lands. That rules out:
 * anything not starting with `/` (and a protocol-relative `//host`, which would
 * leave the origin); `/` itself, where every ordinary load would be taken for
 * a callback; a value `URL` would rewrite (`/a/../b`, `/a b`, `?x`, `#y`),
 * since the landing pathname would then never equal the stored string (or
 * that `URL` refuses outright, like `/\\[`); and any path the backend answers
 * itself instead of serving the SPA — a final segment with an extension,
 * which production may answer with a static file, and anything starting with `/api` — the dev
 * middleware claims the whole prefix, not only `/api` and `/api/`, so the
 * stricter of the two servers' rules is the one that holds — and `/healthz`.
 */
export function getOAuthCallbackPathError(value: string): string | undefined {
  const trimmed = value.trim();
  if (trimmed === "") return undefined;
  if (!trimmed.startsWith("/") || trimmed.startsWith("//")) {
    return OAUTH_CALLBACK_PATH_ABSOLUTE_ERROR;
  }
  if (trimmed === "/") return OAUTH_CALLBACK_PATH_ROOT_ERROR;
  let parsed: URL;
  try {
    parsed = new URL(trimmed, "http://localhost");
  } catch {
    return OAUTH_CALLBACK_PATH_CANONICAL_ERROR;
  }
  if (parsed.pathname !== trimmed || parsed.search || parsed.hash) {
    return OAUTH_CALLBACK_PATH_CANONICAL_ERROR;
  }
  if (trimmed.startsWith("/api") || RESERVED_CALLBACK_PATHS.has(trimmed)) {
    return OAUTH_CALLBACK_PATH_RESERVED_ERROR;
  }
  // The production server tries a static file before its SPA fallback, so a
  // path naming a built asset (`/icons.svg`, `/index.html`) would render that
  // file instead of the app. A final segment with an extension is the shape
  // of every such asset, and rejecting the shape needs no list of what a
  // given build happens to contain.
  const lastSegment = trimmed.slice(trimmed.lastIndexOf("/") + 1);
  if (lastSegment.includes(".")) {
    return OAUTH_CALLBACK_PATH_FILE_ERROR;
  }
  return undefined;
}

/**
 * The callback path a client config resolves to: its `oauthCallbackPath` when
 * set to a valid path, otherwise {@link DEFAULT_OAUTH_CALLBACK_PATH}. An
 * invalid stored value falls back rather than throwing, so a config that
 * reached memory without passing the schema still yields a path the app can
 * serve.
 */
export function resolveOAuthCallbackPath(config: ClientConfig): string {
  const path = config.oauthCallbackPath?.trim();
  if (!path || getOAuthCallbackPathError(path)) {
    return DEFAULT_OAUTH_CALLBACK_PATH;
  }
  return path;
}

const OAuthCallbackPathSchema = z.string().superRefine((val, ctx) => {
  const error = getOAuthCallbackPathError(val);
  if (error) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, message: error });
  }
});

const CimdConfigSchema = z
  .object({
    enabled: z.boolean(),
    clientMetadataUrl: z.string(),
  })
  .superRefine((data, ctx) => {
    refineCimdMetadataUrl(data.clientMetadataUrl, ctx, data.enabled === true);
  });

const EnterpriseManagedAuthIdpConfigSchema = z.object({
  issuer: HttpUrlStringSchema,
  clientId: z.string().min(1),
  clientSecret: z.string().optional(),
});

const ClientConfigSchema = z.object({
  enterpriseManagedAuth: z
    .object({
      enabled: z.boolean().optional(),
      idp: EnterpriseManagedAuthIdpConfigSchema,
    })
    .optional(),
  cimd: CimdConfigSchema.optional(),
  oauthCallbackPath: OAuthCallbackPathSchema.optional(),
});

/**
 * Parse and validate unknown JSON into {@link ClientConfig}.
 * @throws {z.ZodError} when shape is invalid
 */
export function parseClientConfig(raw: unknown): ClientConfig {
  return ClientConfigSchema.parse(raw);
}

/** Canonical JSON serialization for client.json (matches backend store-io format). */
export function serializeClientConfig(config: ClientConfig): string {
  return JSON.stringify(config, null, 2);
}

/** Human-readable message for a failed client.json load (parse or transport). */
export function formatClientConfigLoadError(error: unknown): string {
  if (error instanceof z.ZodError) {
    const issue = error.issues[0];
    if (issue) {
      const field =
        issue.path.length > 0 ? issue.path.map(String).join(".") : "config";
      return `${field}: ${issue.message}`;
    }
    return "Invalid client.json shape";
  }
  if (error instanceof Error) {
    return error.message;
  }
  return String(error);
}
