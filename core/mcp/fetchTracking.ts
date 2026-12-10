/**
 * HTTP fetch tracking for the Network log: wraps fetch to record each request
 * and response, redacts credentials from headers, URLs and bodies, and bounds
 * how much of any body is buffered. Redaction happens here, at recording time,
 * so nothing downstream (UI, session storage, the browser) ever holds a secret
 * the server or client sent.
 */

import type { FetchRequestEntryBase, FetchStreamState } from "./types.js";
import { redactWebhookSecrets } from "../extension/events/webhookSecret.js";
import {
  SENSITIVE_FIELD_NAMES,
  isSensitiveFieldName,
  isSensitiveHeaderName,
} from "./sensitiveNames.js";

/** Placeholder substituted for sensitive header values in recorded entries. */
export const REDACTED_HEADER_VALUE = "[REDACTED]";

/**
 * Placeholder substituted for sensitive body / URL values in recorded entries.
 * Deliberately kept separate from {@link REDACTED_HEADER_VALUE} (even though both
 * are `"[REDACTED]"` today) so the header and body/URL redaction paths can evolve
 * their sentinels independently.
 */
export const REDACTED_VALUE = "[REDACTED]";

/** Whether `name` (any casing) is a known-sensitive field / query-param name. */
const isSensitiveField = isSensitiveFieldName;

/**
 * Returns a copy of `headers` with every credential header's value (by
 * {@link isSensitiveHeaderName}) replaced by {@link REDACTED_HEADER_VALUE}. Comparison is case-insensitive
 * (HTTP header names are case-insensitive); the original casing of every key is
 * preserved so the recorded entry still shows what the client actually sent.
 */
export function redactSensitiveHeaders(
  headers: Record<string, string>,
): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(headers)) {
    out[key] = isSensitiveHeaderName(key) ? REDACTED_HEADER_VALUE : value;
  }
  return out;
}

/**
 * Returns `url` with every {@link SENSITIVE_FIELD_NAMES} query-parameter value
 * replaced by {@link REDACTED_VALUE}. The path and non-sensitive params stay
 * readable. Best-effort: if the URL (or its query string) can't be parsed the
 * original string is returned unchanged. Only the recorded copy is redacted —
 * the live request still uses the original `input`/`init`.
 */
export function redactUrlQuery(url: string): string {
  const queryStart = url.indexOf("?");
  if (queryStart === -1) return url;

  const base = url.slice(0, queryStart);
  const afterQuery = url.slice(queryStart + 1);
  // Preserve a trailing fragment (#…) untouched — it never carries query params.
  const hashStart = afterQuery.indexOf("#");
  const query = hashStart === -1 ? afterQuery : afterQuery.slice(0, hashStart);
  const fragment = hashStart === -1 ? "" : afterQuery.slice(hashStart);

  try {
    const params = new URLSearchParams(query);
    let changed = false;
    for (const key of new Set(params.keys())) {
      if (isSensitiveField(key)) {
        changed = true;
        // Collapse repeated occurrences to a single redacted value.
        params.set(key, REDACTED_VALUE);
      }
    }
    if (!changed) return url;
    return `${base}?${params.toString()}${fragment}`;
  } catch {
    return url;
  }
}

/**
 * An `http(s)://` URL embedded in free text. Stops at whitespace, at the
 * double-quote/angle-bracket characters that commonly delimit a URL inside a
 * message, and where a second `http(s)://` begins — so two URLs joined by a
 * comma are redacted separately rather than the second one's query being read
 * as part of the first one's last value (Copilot). An apostrophe is kept in the
 * match because it is legal inside a query value; a *trailing* one is peeled
 * off as punctuation below, which still handles a `'…'`-quoted URL.
 * Case-insensitive because URI schemes are: `HTTPS://…?code=…` is the same
 * URL and must not slip past the redaction (Copilot).
 *
 * Stopping at a second scheme is undone in one case, by
 * {@link opensSensitiveValue}: see {@link mapUrlsInText}.
 */
const EMBEDDED_URL_PATTERN = /\bhttps?:\/\/(?:(?!https?:\/\/)[^\s"<>])+/gi;

/**
 * Where a URL matched so far stands, for deciding whether the next match
 * continues it (#2907). Advanced one match at a time by {@link advanceUrlScan},
 * so a run of joined matches is scanned once in total rather than re-read per
 * join — the text is server-controlled, and a re-read was quadratic (Copilot).
 */
interface UrlScan {
  /** Before the query, in the query proper, or in the fragment. */
  phase: "path" | "query" | "fragment";
  /** The current query parameter's raw name, while its `=` is still to come. */
  name: string;
  /** Whether the current parameter's `=` has been seen. */
  inValue: boolean;
  /** Whether the current parameter's name is one the redactor masks. */
  sensitive: boolean;
  /** Whether the URL so far ends with that parameter's `=`. */
  endsWithEquals: boolean;
}

function newUrlScan(): UrlScan {
  return {
    phase: "path",
    name: "",
    inValue: false,
    sensitive: false,
    endsWithEquals: false,
  };
}

/**
 * Advance `scan` over `piece`. Only the first `?` opens the query and only a
 * `&` after it delimits a parameter, so a key-like run inside another value
 * (`?note=?token=`), in the path (`/a&token=`) or in the fragment
 * (`#?token=`) is never taken for a parameter (Copilot). A name is decoded
 * once, at its `=`, exactly as the redactors' URLSearchParams decode it; the
 * leading `&` keeps a literal `?` in it (`&?token=` is the key `?token`, not
 * `token` — Copilot).
 */
function advanceUrlScan(
  scan: UrlScan,
  piece: string,
  sensitiveNames: ReadonlySet<string>,
): void {
  for (const char of piece) {
    if (scan.phase === "fragment") break;
    if (char === "#") {
      scan.phase = "fragment";
    } else if (scan.phase === "path") {
      if (char === "?") scan.phase = "query";
    } else if (char === "&") {
      scan.name = "";
      scan.inValue = false;
      scan.sensitive = false;
    } else if (!scan.inValue) {
      if (char === "=") {
        scan.inValue = true;
        scan.sensitive = [...new URLSearchParams(`&${scan.name}=`).keys()].some(
          (key) => sensitiveNames.has(key.toLowerCase()),
        );
      } else {
        scan.name += char;
      }
    }
  }
  scan.endsWithEquals =
    scan.phase === "query" && scan.inValue && piece.endsWith("=");
}

/**
 * Whether the next match, which follows with no gap, belongs to the URL
 * {@link UrlScan} describes: true when that URL ends by opening the value of a
 * parameter the redactor masks (`?client_secret=https://…`), so the scheme
 * that follows is part of the secret rather than a new URL.
 */
function opensSensitiveValue(scan: UrlScan): boolean {
  return scan.endsWithEquals && scan.sensitive;
}

/** Sentence punctuation (or a closing quote) a message may put right after a URL. */
const TRAILING_PUNCTUATION = new Set([
  ".",
  ",",
  ";",
  ":",
  "!",
  "?",
  ")",
  "]",
  "'",
]);

/**
 * Length of `match` once its trailing {@link TRAILING_PUNCTUATION} run is
 * removed. A backward scan rather than an unanchored `/[…]+$/`: that regex
 * rescans a punctuation run from every start position when the run does not
 * end the string, which is quadratic, and the text here is server-controlled
 * (an HTTP error body lands in the message), so a long `!!!…x` stalled the
 * CLI's error path (#2540).
 */
function trailingPunctuationStart(match: string): number {
  let end = match.length;
  while (end > 0 && TRAILING_PUNCTUATION.has(match.charAt(end - 1))) end--;
  return end;
}

/**
 * Apply {@link redactUrlQuery} to every URL embedded in `text`. Trailing
 * sentence punctuation is split off first and re-appended, so a URL ending a
 * sentence (`…?code=abc.`) keeps its full stop instead of having it folded into
 * the redacted parameter value.
 *
 * This is the free-text counterpart of {@link redactUrlQuery}: every client
 * routes error text it shows or writes through it — the CLI's stderr envelope
 * (#2423) and the web and TUI clients' on-screen error messages (#2490) — so a
 * server or SDK error quoting `https://…?code=…` never reaches a terminal,
 * toast or screenshot verbatim.
 */
export function redactUrlsInText(text: string): string {
  return mapUrlsInText(text, redactUrlQuery);
}

/**
 * Apply `redact` to every URL embedded in `text`, with the matching and
 * trailing-punctuation handling {@link redactUrlsInText} uses. Exported so a
 * caller with its own per-URL redaction (`--oauth-debug`'s trace, #2844)
 * finds URLs exactly as this does rather than with a second, weaker pattern.
 *
 * A match the pattern cut short at a second scheme is rejoined with the next
 * one when the cut opened a sensitive query value
 * (`?client_secret=https://…`): that scheme belongs to the secret, and
 * splitting there printed the secret's tail verbatim after its redacted head
 * (#2907). `sensitiveNames` must therefore be the lowercase query-parameter
 * names `redact` masks; it defaults to the set {@link redactUrlQuery} masks.
 * Every other cut — a comma-joined URL, a nested URL opening a non-sensitive
 * value — stays a separate URL, redacted on its own.
 */
export function mapUrlsInText(
  text: string,
  redact: (url: string) => string,
  sensitiveNames: ReadonlySet<string> = SENSITIVE_FIELD_NAMES,
): string {
  let out = "";
  let copied = 0;
  let pieces: string[] = [];
  let scan = newUrlScan();
  const flush = () => {
    if (pieces.length === 0) return;
    const joined = pieces.join("");
    const end = trailingPunctuationStart(joined);
    const redacted = redact(joined.slice(0, end));
    // A join is only made at a value the redactor masks, so an unchanged
    // result means it could not redact the joined URL at all (oauthDebug's
    // `redactUrl` returns an unparseable one as is). Fall back to redacting
    // each match on its own, as the matcher did before joins (Copilot).
    out +=
      pieces.length > 1 && redacted === joined.slice(0, end)
        ? pieces.map((piece) => redactMatch(piece, redact)).join("")
        : redacted + joined.slice(end);
  };
  for (const match of text.matchAll(EMBEDDED_URL_PATTERN)) {
    if (match.index !== copied || !opensSensitiveValue(scan)) {
      flush();
      out += text.slice(copied, match.index);
      pieces = [];
      scan = newUrlScan();
    }
    pieces.push(match[0]);
    advanceUrlScan(scan, match[0], sensitiveNames);
    copied = match.index + match[0].length;
  }
  flush();
  return out + text.slice(copied);
}

/** `redact` applied to one match, its trailing punctuation kept outside. */
function redactMatch(match: string, redact: (url: string) => string): string {
  const end = trailingPunctuationStart(match);
  return redact(match.slice(0, end)) + match.slice(end);
}

/** Recursively redact sensitive keys in a parsed JSON value (in place). */
function redactJsonValue(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map(redactJsonValue);
  }
  if (value !== null && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [key, val] of Object.entries(value)) {
      // Only STRING values of a sensitive-named field are masked. The secrets
      // this targets (OAuth `code`, `access_token`, `client_secret`, …) are
      // always strings; a non-string is never one of them. This is important
      // for JSON-RPC bodies, whose numeric `error.code` (e.g. -32020) collides
      // with the OAuth authorization-`code` name — masking it would destroy the
      // very field the Network tab classifies the modern spec errors on.
      //
      // Assumes a sensitive value is a scalar or an object (recursed, so an inner
      // sensitive string key is still masked). A sensitive key whose value is an
      // *array of scalars* (e.g. `{ password: ["a", "b"] }`) would recurse
      // element-by-element with no key context and slip through — no OAuth/token
      // payload has that shape, so it is not handled.
      out[key] =
        isSensitiveField(key) && typeof val === "string"
          ? REDACTED_VALUE
          : redactJsonValue(val);
    }
    return out;
  }
  return value;
}

/**
 * Fold a sensitive value's raw-`&` continuations back into that value.
 *
 * A conforming form body percent-encodes `&` inside a value, but a
 * non-conforming token endpoint may not, and `URLSearchParams` would then split
 * `access_token=abc&def` into `access_token=abc` plus a key `def` — leaving the
 * secret's tail in the recorded body as an ordinary key (#2532). This applies
 * the rule the web display masker settled in #2422: once a sensitive key has a
 * non-empty value, a following segment with no `=` belongs to that value, so it
 * is re-joined as `%26` and redacted with it. Empty segments (`&&`) are kept.
 */
function joinSensitiveContinuations(body: string): string {
  const out: string[] = [];
  // Index in `out` of the sensitive pair whose value is still open, or -1.
  // An index rather than "the last entry", because an empty segment kept in
  // between (`access_token=abc&&def`) must not become the fold target.
  let sensitiveAt = -1;
  for (const pair of body.split("&")) {
    const eq = pair.indexOf("=");
    if (eq === -1) {
      if (sensitiveAt !== -1 && pair.length > 0) {
        out[sensitiveAt] += `%26${pair}`;
      } else {
        out.push(pair);
      }
      continue;
    }
    const [key] = new URLSearchParams(pair).keys();
    sensitiveAt =
      isSensitiveField(key) && eq < pair.length - 1 ? out.length : -1;
    out.push(pair);
  }
  return out.join("&");
}

/**
 * Returns `body` with every {@link SENSITIVE_FIELD_NAMES} value masked, for
 * `application/x-www-form-urlencoded` and JSON payloads. The surrounding shape
 * (field order, non-sensitive fields, JSON structure) is preserved — only the
 * values change. Best-effort and never throws: an empty, non-string, or
 * unparseable body is returned unchanged. Only the recorded copy is redacted;
 * the live request body is never touched.
 *
 * Scope is deliberately limited to `application/x-www-form-urlencoded` and JSON:
 * these cover the OAuth token flows this redaction targets. `multipart/form-data`
 * (and other binary/opaque bodies) are passed through verbatim — OAuth never uses
 * multipart, so the risk is low; revisit if a multipart secret path appears.
 */
export function redactBody(
  body: string,
  contentType: string | null | undefined,
): string;
export function redactBody(
  body: string | undefined,
  contentType: string | null | undefined,
): string | undefined;
export function redactBody(
  body: string | undefined,
  contentType: string | null | undefined,
): string | undefined {
  if (!body) return body;

  const type = (contentType ?? "").toLowerCase();

  // Form-encoded bodies (the OAuth token endpoint's request format).
  if (type.includes("application/x-www-form-urlencoded")) {
    try {
      const params = new URLSearchParams(joinSensitiveContinuations(body));
      let changed = false;
      for (const key of new Set(params.keys())) {
        if (isSensitiveField(key)) {
          changed = true;
          params.set(key, REDACTED_VALUE);
        }
      }
      return changed ? params.toString() : body;
    } catch {
      return body;
    }
  }

  // JSON bodies — either explicitly typed, or (when the content-type is
  // missing/other) any string that parses as a JSON object/array. A bare
  // JSON scalar has no field names, so it can't carry a sensitive key.
  //
  // A webhook signing secret (`events/subscribe`'s `delivery.secret`, #3031)
  // is masked by its `whsec_` shape rather than by a field name: the name
  // `secret` is too generic to add to the set above without masking unrelated
  // response data, and the prefix is what makes the value a credential.
  try {
    const parsed: unknown = JSON.parse(body);
    if (parsed !== null && typeof parsed === "object") {
      return redactWebhookSecrets(JSON.stringify(redactJsonValue(parsed)));
    }
  } catch {
    // Not JSON — fall through, masking only a webhook secret.
  }

  return redactWebhookSecrets(body);
}

/**
 * Case-insensitive lookup of a header value from a plain header record.
 * Exported because a recorded entry's header casing is host-dependent (Node
 * lowercases, happy-dom preserves the wire casing), so any consumer reading
 * one back — the Network UI, the connection diagnostics — needs the same
 * tolerance the tracker itself has.
 */
export function findHeader(
  headers: Record<string, string> | undefined,
  name: string,
): string | undefined {
  if (!headers) return undefined;
  const target = name.toLowerCase();
  for (const [key, value] of Object.entries(headers)) {
    if (key.toLowerCase() === target) return value;
  }
  return undefined;
}

/**
 * Whether a response represents an unbounded (long-lived) HTTP stream
 * whose body cannot be cloned + read to completion. The streamable HTTP
 * spec uses `GET` + `text/event-stream` for the long-lived server-push
 * channel; a `POST` SSE reply is bounded *by protocol* (the server closes
 * after the JSON-RPC response), so its payload is recorded — but a server is
 * free to ignore that, which is why the tracker reads every recorded body
 * through {@link TRACKED_BODY_MAX_BYTES} rather than trusting this split.
 * Shared between the fetch tracker (where it decides whether to read the
 * body) and the Network UI (where it decides which placeholder to show).
 */
export function isLongLivedStreamResponse(
  method: string,
  contentType: string | null | undefined,
): boolean {
  if (method.toUpperCase() !== "GET") return false;
  if (!contentType) return false;
  // Media types are case-insensitive (RFC 9110 §8.3.1); a server may send
  // `Text/Event-Stream` and still be sending an event stream.
  const type = contentType.toLowerCase();
  return (
    type.includes("text/event-stream") || type.includes("application/x-ndjson")
  );
}

/** Most of a 401/403 body the tracker will buffer before it stops reading. */
export const CHALLENGE_BODY_MAX_BYTES = 64 * 1024;
/** How long the tracker waits for a 401/403 body before giving up on the rest. */
export const CHALLENGE_BODY_READ_MS = 2_000;
/**
 * Most of any other recorded response body the tracker will buffer before it
 * stops reading and records the body as truncated.
 *
 * Without a bound, a server that answers a `POST` with an event stream that
 * never ends — or a bounded body of arbitrary size — grows the clone's buffer
 * until the host process runs out of memory, taking every session on a shared
 * web backend with it. 1 MiB is ten times the largest body the Network tab
 * previews inline (100,000 characters), so every body a user can actually read
 * there is recorded whole, while one entry can never hold more than this — the
 * log keeps up to `DEFAULT_MAX_FETCH_REQUESTS` of them, and each one is
 * re-published to the browser and to session storage. It is also well under
 * the backend's `MAX_PROXIED_RESPONSE_BYTES` (4 MiB) for `/api/fetch`.
 */
export const TRACKED_BODY_MAX_BYTES = 1024 * 1024;
/** Appended to a recorded body the tracker stopped reading early. */
export const TRUNCATED_BODY_SUFFIX = "\n[truncated]";
/**
 * Recorded in place of a body that was cut off and looks like JSON.
 * {@link redactBody} can only mask fields in JSON that parses, so a cut-off
 * prefix such as `{"access_token":"…",` would otherwise reach the log verbatim.
 */
export const WITHHELD_TRUNCATED_JSON_BODY =
  "[truncated JSON body withheld: an incomplete body cannot be redacted]";

/**
 * Recorded in place of a JSON body too deeply nested to scan for a webhook
 * secret. The live request or response is untouched.
 */
export const WITHHELD_UNMASKABLE_BODY =
  "[body withheld: too deeply nested to scan for secrets]";

interface CappedBodyRead {
  text: string;
  truncated: boolean;
}

/**
 * The recorded form of a body: kept whole for the live log (#3023), marked
 * when cut off, and never a cut-off JSON prefix. A truncated JSON body is
 * withheld rather than recorded because neither the Network tab's display mask
 * nor {@link redactFetchRequestEntry} can find fields in JSON that does not
 * parse, so `{"access_token":"…",` would otherwise be shown and exported
 * verbatim. A truncated form body is kept: each surviving `key=value` pair is
 * still parsed, and so masked, on its own. A webhook signing secret is masked
 * here regardless (#3031): it is recognised by its value, not by a field name,
 * so no display mask would find it.
 */
function recordableBody(
  read: CappedBodyRead,
  contentType: string | null,
): string {
  if (!read.truncated) return maskCapturedWebhookSecrets(read.text);
  const looksLikeJson =
    (contentType ?? "").toLowerCase().includes("json") ||
    /^\s*[{[]/.test(read.text);
  if (looksLikeJson) return WITHHELD_TRUNCATED_JSON_BODY;
  return redactWebhookSecrets(read.text) + TRUNCATED_BODY_SUFFIX;
}

/**
 * `body` with every `whsec_` webhook signing secret masked, and nothing else —
 * the capture-time pass (#3031, #3077). A JSON body is matched on its
 * *decoded* string values: a server may escape `/` as `\/` or any character
 * as `\u…`, and the raw-text matcher stops at the first escape, leaving the
 * rest of the secret in the preview. The body is re-serialized only when a
 * secret was found, so an ordinary body is recorded byte for byte. Anything
 * that is not a JSON object or array is matched as text.
 */
function maskCapturedWebhookSecrets(body: string): string {
  let parsed: unknown;
  try {
    parsed = JSON.parse(body);
  } catch {
    return redactWebhookSecrets(body);
  }
  if (parsed === null || typeof parsed !== "object") {
    return redactWebhookSecrets(body);
  }
  let changed = false;
  const walk = (value: unknown): unknown => {
    if (typeof value === "string") {
      const masked = redactWebhookSecrets(value);
      if (masked !== value) changed = true;
      return masked;
    }
    if (Array.isArray(value)) return value.map(walk);
    if (value !== null && typeof value === "object") {
      return Object.fromEntries(
        Object.entries(value).map(([key, inner]) => [key, walk(inner)]),
      );
    }
    return value;
  };
  // `JSON.parse` accepts nesting deep enough to overflow the recursive walk
  // and `JSON.stringify`. This runs before the request is sent, so a throw
  // here would stop the request itself; and returning the raw body could keep
  // an escaped secret. Withhold the recorded body instead.
  try {
    const masked = walk(parsed);
    return changed ? JSON.stringify(masked) : body;
  } catch {
    return WITHHELD_UNMASKABLE_BODY;
  }
}

/**
 * A copy of `entry` with every credential redacted, for a sink the data
 * leaves memory through: a log line, an export file, a terminal with no
 * reveal control (#3023).
 *
 * The live fetch log deliberately keeps real header and body values, so the
 * Network tab can mask them for display and reveal them on request — redacting
 * at capture is what made its Reveal button reveal `[REDACTED]`. Anything that
 * writes an entry somewhere else calls this first. Header values are matched by
 * {@link isSensitiveHeaderName}, bodies by {@link redactBody}, and the URL by
 * {@link redactUrlQuery} (already applied at capture; idempotent here).
 */
export function redactFetchRequestEntry<T extends FetchRequestEntryBase>(
  entry: T,
): T {
  const requestContentType = findHeader(entry.requestHeaders, "content-type");
  const responseContentType = findHeader(entry.responseHeaders, "content-type");
  return {
    ...entry,
    url: redactUrlQuery(entry.url),
    requestHeaders: redactSensitiveHeaders(entry.requestHeaders),
    requestBody: redactRecordedBody(entry.requestBody, requestContentType),
    ...(entry.responseHeaders !== undefined && {
      responseHeaders: redactSensitiveHeaders(entry.responseHeaders),
    }),
    responseBody: redactRecordedBody(entry.responseBody, responseContentType),
  };
}

/**
 * {@link redactBody} over a recorded body, keeping a truncation marker out of
 * the parse: re-serializing a form body would otherwise percent-encode
 * {@link TRUNCATED_BODY_SUFFIX} into its last value.
 */
function redactRecordedBody(
  body: string | undefined,
  contentType: string | undefined,
): string | undefined {
  if (body?.endsWith(TRUNCATED_BODY_SUFFIX)) {
    const kept = body.slice(0, -TRUNCATED_BODY_SUFFIX.length);
    return redactBody(kept, contentType) + TRUNCATED_BODY_SUFFIX;
  }
  return redactBody(body, contentType);
}

/**
 * Read a response body from a clone, keeping at most `maxBytes` of it and,
 * when `timeoutMs` is set, waiting no longer than that for the rest.
 *
 * Only the clone is ever cancelled. `Response.clone()` tees the body, and
 * cancelling one branch of a tee leaves the other — the one the transport
 * reads — flowing: the source is released only once *both* branches are
 * cancelled. Once the clone is cancelled the tee stops queueing chunks for it,
 * so a stream that runs past the cap costs the tracker nothing further. The
 * cancel is not awaited, for the same reason: on a tee branch it settles only
 * when the other branch is cancelled too, and `cancel()` adopts the source's
 * promise, which a stalled body may never settle.
 *
 * Resolves `undefined` when the clone cannot be made or the stream errors —
 * the entry then keeps no body, as it always has for an unreadable one.
 */
async function readCappedBody(
  response: Response,
  maxBytes: number,
  timeoutMs?: number,
): Promise<CappedBodyRead | undefined> {
  let reader: ReadableStreamDefaultReader<Uint8Array>;
  try {
    const body = response.clone().body;
    /* v8 ignore next -- the caller checked response.body, and a clone of a response with a body has one */
    if (!body) return undefined;
    reader = body.getReader();
  } catch {
    return undefined;
  }

  const decoder = new TextDecoder();
  let text = "";
  let bytes = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline =
    timeoutMs === undefined
      ? undefined
      : new Promise<"timeout">((resolve) => {
          timer = setTimeout(() => resolve("timeout"), timeoutMs);
        });
  try {
    // A body is truncated only once a byte beyond the cap actually arrives,
    // so one that ends exactly at the cap is recorded whole. The trade: a body
    // that delivers exactly the cap and then stalls keeps this reader waiting
    // for one more read. That stays bounded — the 401/403 path gives up at
    // its deadline (CHALLENGE_BODY_READ_MS), and the fire-and-forget path
    // blocks nobody and buffers nothing more while it waits.
    for (;;) {
      const next = await (deadline
        ? Promise.race([reader.read(), deadline])
        : reader.read());
      if (next === "timeout") break;
      if (next.done) return { text: text + decoder.decode(), truncated: false };
      if (next.value.byteLength === 0) continue;
      if (bytes >= maxBytes) break;
      // A stream may hand back one chunk far larger than the budget, so the cap
      // is applied to the bytes, not to the chunk count.
      const chunk = next.value.subarray(0, maxBytes - bytes);
      bytes += chunk.byteLength;
      text += decoder.decode(chunk, { stream: true });
      if (chunk.byteLength < next.value.byteLength) break;
    }
    // Stopped early. Not awaited — see above.
    reader.cancel().catch(() => {});
    return { text: text + decoder.decode(), truncated: true };
  } catch {
    return undefined;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Read a 401/403 response body, bounded by {@link CHALLENGE_BODY_MAX_BYTES}
 * and {@link CHALLENGE_BODY_READ_MS}.
 *
 * Unlike every other status, a challenge body is read *before* the entry is
 * recorded (#2297). An auth-challenge interceptor above the tracker cancels the
 * response and throws as soon as the tracker returns, and on the web backend
 * that ends the connect request — so a body delivered later, as a separate
 * update, arrives after anything could still carry it to the log. The bound is
 * what makes waiting safe: a body that never ends is cut off, and cancelling the
 * clone's reader lets the interceptor's cancel of the original release the
 * connection instead of leaving the clone draining it.
 */
function readChallengeBody(
  response: Response,
): Promise<CappedBodyRead | undefined> {
  return readCappedBody(
    response,
    CHALLENGE_BODY_MAX_BYTES,
    CHALLENGE_BODY_READ_MS,
  );
}

export interface FetchTrackingCallbacks {
  trackRequest?: (entry: FetchRequestEntryBase) => void;
  /**
   * Called after the response body has been read asynchronously. Lets the
   * consumer patch the already-dispatched entry with the body without
   * blocking the transport on body reading. Fires only on success — if the
   * body couldn't be read (long-lived stream, clone failure), this is
   * never invoked and the entry's responseBody stays undefined.
   */
  updateResponseBody?: (id: string, responseBody: string) => void;
  /**
   * Called for a long-lived stream response — the one case `updateResponseBody`
   * never covers — each time an SSE event is delivered on it, and once more
   * when it ends (with `closedAt` set). Lets the consumer show that the stream
   * is open and what it has carried, which is the whole diagnostic when a
   * server serializes requests behind it (#2318).
   */
  updateStream?: (id: string, stream: FetchStreamState) => void;
  /**
   * How often, at most, `updateStream` reports a moving event count, in ms.
   * The first report (open, zero events) and the close are immediate; counts
   * in between are coalesced so a server pushing hundreds of notifications a
   * second costs one update per window rather than one per event — each
   * update re-publishes the whole fetch log and, on the web client, crosses
   * the backend-to-browser event stream. Defaults to
   * `DEFAULT_STREAM_UPDATE_INTERVAL_MS`; `0` reports every event, for tests.
   */
  streamUpdateIntervalMs?: number;
}

/** See `FetchTrackingCallbacks.streamUpdateIntervalMs`. */
export const DEFAULT_STREAM_UPDATE_INTERVAL_MS = 250;

/**
 * The framing a long-lived stream's events arrive in — the two content types
 * `isLongLivedStreamResponse` accepts. SSE dispatches on a blank line;
 * NDJSON dispatches on every line.
 */
export type LongLivedStreamFraming = "sse" | "ndjson";

/** The framing for a long-lived stream's content type. */
export function longLivedStreamFraming(
  contentType: string | null | undefined,
): LongLivedStreamFraming {
  return contentType?.toLowerCase().includes("application/x-ndjson")
    ? "ndjson"
    : "sse";
}

/**
 * How much of one line the long-lived stream watcher keeps, in characters.
 *
 * The watcher only classifies lines — blank, a `data` field, or anything else
 * (and, for NDJSON, blank or not) — and that is decided by a line's first few
 * characters. So it never needs a long line whole, and keeping only a head
 * bounds its memory against a server that streams one endless line: without
 * this the partial line grew without limit, alongside the SDK parser's copy
 * of the same bytes (`sseLineCapFetch.ts` bounds that one). 64 is far more
 * than the five characters `data:` needs.
 */
export const WATCHED_LINE_HEAD_CHARS = 64;

/** A line splitter's surface; see {@link createLineSplitter}. */
export interface LineSplitter {
  /** Feed decoded text; every line it completes is handed to `onLine`. */
  push(text: string): void;
  /** End of stream: complete a held-back CR; drop any partial line. */
  end(): void;
  /** Characters currently held for the partial line. */
  readonly buffered: number;
}

/**
 * Split a text stream into lines the way the SSE grammar (and the SDK's
 * parser) does — LF, CRLF and a bare CR each end a line — while holding at
 * most `maxLineChars` of any one line.
 *
 * A line longer than that is reported by its head: the first `maxLineChars`
 * characters, plus one `x` if anything beyond the head was not whitespace, so
 * a line that is blank only in its head is still reported as non-blank. The
 * rest of it is discarded as it arrives rather than buffered. A CR that is the
 * last character so far is held back, since the LF of a CRLF pair may still
 * be in flight in the next chunk.
 */
export function createLineSplitter(
  onLine: (line: string) => void,
  maxLineChars: number = WATCHED_LINE_HEAD_CHARS,
): LineSplitter {
  let pending = "";
  // Set while the current line has outgrown the head and its tail is being
  // discarded; `tailNonBlank` remembers whether that tail held anything.
  let truncated = false;
  let tailNonBlank = false;

  const firstTerminator = (text: string): number => {
    const cr = text.indexOf("\r");
    const lf = text.indexOf("\n");
    return cr === -1 ? lf : lf === -1 ? cr : Math.min(cr, lf);
  };

  const consumeCompleteLines = (): void => {
    for (;;) {
      const end = firstTerminator(pending);
      if (end === -1) break;
      if (pending[end] === "\r") {
        if (end === pending.length - 1) {
          // The line is complete but its CR may be half a CRLF. Hold it by
          // its head, like a partial line, so the hold stays bounded too.
          if (end > maxLineChars) {
            const cut = pending.slice(maxLineChars, end);
            pending =
              pending.slice(0, maxLineChars) +
              (/\S/.test(cut) ? "x" : "") +
              "\r";
          }
          return;
        }
        const width = pending[end + 1] === "\n" ? 2 : 1;
        onLine(pending.slice(0, end));
        pending = pending.slice(end + width);
      } else {
        onLine(pending.slice(0, end));
        pending = pending.slice(end + 1);
      }
    }
    // No terminator left: whatever remains is one partial line. Past the
    // head, keep only the head and start discarding.
    if (pending.length > maxLineChars) {
      if (/\S/.test(pending.slice(maxLineChars))) tailNonBlank = true;
      pending = pending.slice(0, maxLineChars);
      truncated = true;
    }
  };

  return {
    push(text: string): void {
      if (truncated) {
        const end = firstTerminator(text);
        const tail = end === -1 ? text : text.slice(0, end);
        if (!tailNonBlank && /\S/.test(tail)) tailNonBlank = true;
        if (end === -1) return;
        // The overlong line ends here: rejoin its head (marked non-blank if
        // its tail was) to the terminator and whatever follows it.
        pending += (tailNonBlank ? "x" : "") + text.slice(end);
        truncated = false;
        tailNonBlank = false;
      } else {
        pending += text;
      }
      consumeCompleteLines();
    },
    end(): void {
      // A CR held back as a possible half of a CRLF is, at end-of-stream, a
      // whole line ending — `data: x\r\r` is a complete event. Anything after
      // it is a partial line and is dropped.
      if (pending.endsWith("\r")) onLine(pending.slice(0, -1));
      pending = "";
    },
    get buffered(): number {
      return pending.length;
    },
  };
}

/**
 * Count the events on a long-lived stream without buffering it, and report
 * when it ends.
 *
 * Reads a `clone()` of the response through a reader and discards the bytes,
 * so the transport keeps consuming the original at its own pace (the same
 * tee the bounded-body path relies on). Counting follows the framing the
 * transport's own parser applies. For SSE a blank line dispatches the block
 * before it, and only a block carrying a `data` field is an event —
 * keepalive comments (`: ping`) and bare `event:`/`id:` lines are not; a
 * partial block at end-of-stream is dropped, exactly as the SSE spec and the
 * SDK's `EventSourceParserStream` (which has no flush) drop it. For NDJSON
 * every non-blank line is one event. Lines are split by
 * {@link createLineSplitter}, which keeps only a line's head, so a server
 * streaming one endless unterminated line costs this watcher a bounded amount
 * of memory however long the line runs.
 *
 * Reports once as soon as watching starts (zero events, open), once per event,
 * and once more on every exit from the read loop — a clean end-of-stream, a
 * network error, or the transport aborting the fetch on disconnect (which
 * errors both tee branches) — with `closedAt` set. The reader is never cancelled from here:
 * cancelling one branch of a tee does not release the source, and
 * `ReadableStream.cancel()` adopts the source's promise, which on a teardown
 * path may never settle (the same hazard `core/mcp/remote/node/server.ts`
 * documents at its own `cancel()` call).
 */
function watchLongLivedStream(
  response: Response,
  id: string,
  framing: LongLivedStreamFraming,
  callbacks: FetchTrackingCallbacks,
): void {
  const listener = callbacks.updateStream;
  if (!listener) return;
  // Every report goes through here: the listener is consumer code (a relay
  // sink that may already be closed, a state store), and it runs from three
  // places none of which may throw outward — synchronously inside the fetch
  // wrapper (the open), from a timer (a coalesced count), and off the
  // discarded watcher promise (the close). A throw is the listener's
  // problem; the stream's bookkeeping carries on.
  const report = (state: FetchStreamState): void => {
    try {
      listener(id, state);
    } catch {
      // See above.
    }
  };
  const intervalMs =
    callbacks.streamUpdateIntervalMs ?? DEFAULT_STREAM_UPDATE_INTERVAL_MS;
  let body: ReadableStream<Uint8Array> | null;
  try {
    body = response.clone().body;
  } catch {
    // Clone failed (consumed body, transport quirks) — there is nothing to
    // watch; the entry stays as tracked with no stream state.
    return;
  }
  if (!body) return;
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let eventCount = 0;
  let blockHasData = false;
  // A moving count is reported at most once per interval (see
  // `streamUpdateIntervalMs`); the open and the close go out at once.
  let reportTimer: ReturnType<typeof setTimeout> | null = null;
  const reportCount = (): void => {
    if (intervalMs <= 0) {
      report({ eventCount });
      return;
    }
    if (reportTimer !== null) return;
    reportTimer = setTimeout(() => {
      reportTimer = null;
      report({ eventCount });
    }, intervalMs);
  };
  // Announce the stream as open before a byte arrives. A stream that never
  // delivers anything is the #2187 tell, and it would otherwise be the one
  // stream with no state to show — the count only moves on an event.
  report({ eventCount });

  const consumeLine = (line: string): void => {
    if (framing === "ndjson") {
      if (line.trim() === "") return;
      eventCount += 1;
      reportCount();
      return;
    }
    if (line === "") {
      if (blockHasData) {
        eventCount += 1;
        blockHasData = false;
        reportCount();
      }
      return;
    }
    // A field line is `name[:value]`; `data` with no colon is still a data
    // field per the spec, so match the name rather than the `data:` prefix.
    if (line === "data" || line.startsWith("data:")) blockHasData = true;
  };

  const lines = createLineSplitter(consumeLine);

  const pump = async (): Promise<void> => {
    try {
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        lines.push(decoder.decode(value, { stream: true }));
      }
      lines.end();
    } catch {
      // An errored or aborted stream has still ended — fall through to report
      // the close; the entry's `error` field is for a fetch that never got a
      // response, which this one did.
    }
    if (reportTimer !== null) {
      clearTimeout(reportTimer);
      reportTimer = null;
    }
    report({ eventCount, closedAt: new Date() });
  };
  // Deliberately not awaited: the fetch wrapper has to return the response
  // now, and this watcher lives as long as the stream does. It owns its own
  // failures — the read loop is wrapped in a `try`, and every report goes
  // through the non-throwing `report` above — so the promise cannot reject.
  void pump();
}

/**
 * Creates a fetch wrapper that tracks HTTP requests and responses
 */
export function createFetchTracker(
  baseFetch: typeof fetch,
  callbacks: FetchTrackingCallbacks,
): typeof fetch {
  return async (
    input: RequestInfo | URL,
    init?: RequestInit,
  ): Promise<Response> => {
    const startTime = Date.now();
    const timestamp = new Date();
    const id = `${timestamp.getTime()}-${Math.random().toString(36).slice(2, 11)}`;

    // Extract request information
    const url =
      typeof input === "string"
        ? input
        : input instanceof URL
          ? input.toString()
          : input.url;
    // The method decides the long-lived-stream classification below, so it
    // has to be the one the request actually carries: a `Request` input
    // carries its own, and HTTP methods compare case-insensitively.
    const method = (
      init?.method ?? (input instanceof Request ? input.method : "GET")
    ).toUpperCase();

    // Extract headers. They are recorded as sent (#3023): the live log is
    // masked for display, and every sink that writes an entry elsewhere runs
    // it through `redactFetchRequestEntry` first.
    const requestHeaders: Record<string, string> = {};
    if (input instanceof Request) {
      input.headers.forEach((value, key) => {
        requestHeaders[key] = value;
      });
    }
    if (init?.headers) {
      const headers = new Headers(init.headers);
      headers.forEach((value, key) => {
        requestHeaders[key] = value;
      });
    }

    // Redact sensitive query params in the recorded URL (live `input` is
    // untouched — only this logged copy is masked). Unlike headers and bodies
    // the URL stays redacted at capture: it is shown in every collapsed
    // Network row, where there is no reveal control to put behind it.
    const redactedUrl = redactUrlQuery(url);

    // Extract body (if present and readable)
    let requestBody: string | undefined;
    if (init?.body) {
      if (typeof init.body === "string") {
        requestBody = init.body;
      } else {
        // Try to convert to string, but skip if it fails (e.g., ReadableStream)
        try {
          requestBody = String(init.body);
        } catch {
          requestBody = undefined;
        }
      }
    } else if (input instanceof Request && input.body) {
      // Try to clone and read the request body
      // Clone protects the original body from being consumed
      try {
        const cloned = input.clone();
        requestBody = await cloned.text();
      } catch {
        // Can't read body (might be consumed, not readable, or other issue)
        requestBody = undefined;
      }
    }

    // The recorded request body keeps its fields (#3023) — only a webhook
    // signing secret, which no field-name mask can find, is masked here.
    const redactedRequestBody =
      requestBody === undefined
        ? undefined
        : maskCapturedWebhookSecrets(requestBody);

    // Make the actual fetch request
    let response: Response;
    let error: string | undefined;
    try {
      response = await baseFetch(input, init);
    } catch (err) {
      error = err instanceof Error ? err.message : String(err);
      // Create a minimal error entry
      const entry: FetchRequestEntryBase = {
        id,
        timestamp,
        method,
        url: redactedUrl,
        requestHeaders,
        requestBody: redactedRequestBody,
        error,
        duration: Date.now() - startTime,
      };
      callbacks.trackRequest?.(entry);
      throw err;
    }

    // Extract response information
    const responseStatus = response.status;
    const responseStatusText = response.statusText;

    // Extract response headers, recorded as received like the request's.
    const responseHeaders: Record<string, string> = {};
    response.headers.forEach((value, key) => {
      responseHeaders[key] = value;
    });

    // Skip body reading only for *long-lived* streams. On streamable HTTP,
    // GET /mcp opens an unbounded SSE channel for server-to-client pushes
    // — reading a clone of that would never finish. POST responses with
    // the same content-type are bounded by protocol: the server emits the
    // JSON-RPC reply (sometimes preceded by progress events) and closes the
    // connection, so they are recorded, which gives the user the raw SSE
    // payload. A server that breaks that promise is cut off by the
    // TRACKED_BODY_MAX_BYTES cap below rather than buffered without limit.
    const isLongLivedStream = isLongLivedStreamResponse(
      method,
      response.headers.get("content-type"),
    );

    const duration = Date.now() - startTime;

    // Create entry and track it immediately. The body is read asynchronously
    // below to avoid blocking the transport — for streaming responses (POST
    // + SSE), the server keeps the connection open until it has delivered
    // every progress notification plus the final reply, so awaiting
    // `.text()` here would force the transport to wait for all events
    // before it could process any of them.
    const entry: FetchRequestEntryBase = {
      id,
      timestamp,
      method,
      url: redactedUrl,
      requestHeaders,
      requestBody: redactedRequestBody,
      responseStatus,
      responseStatusText,
      responseHeaders,
      responseBody: undefined,
      duration,
    };

    // Not gated on isLongLivedStream: that exclusion guards an unbounded read,
    // and this one is bounded — so a challenge to an SSE GET is recorded too.
    if (
      (responseStatus === 401 || responseStatus === 403) &&
      response.body &&
      !response.bodyUsed
    ) {
      const read = await readChallengeBody(response);
      entry.responseBody =
        read === undefined
          ? undefined
          : recordableBody(read, response.headers.get("content-type"));
      callbacks.trackRequest?.(entry);
      return response;
    }

    callbacks.trackRequest?.(entry);

    // A long-lived stream is watched instead of read: its body never ends,
    // but its event count and its eventual close are exactly the state a
    // stalled connection is diagnosed from (#2318).
    if (isLongLivedStream && response.body && !response.bodyUsed) {
      watchLongLivedStream(
        response,
        id,
        longLivedStreamFraming(response.headers.get("content-type")),
        callbacks,
      );
    }

    // Kick off a fire-and-forget read of the cloned body. The clone is an
    // independent tee'd stream so the transport keeps consuming the
    // original at its own pace. When the read resolves we patch the entry
    // via `updateResponseBody`. Skipped for long-lived streams (GET +
    // SSE / ndjson), which are watched above instead. The read is capped at
    // TRACKED_BODY_MAX_BYTES: a POST reply is bounded only by the server's
    // good behavior, and one that never ends must not grow this process
    // without limit. Past the cap the clone (never the original) is
    // cancelled and the entry records the prefix, marked truncated.
    if (!isLongLivedStream && response.body && !response.bodyUsed) {
      const responseContentType = response.headers.get("content-type");
      // readCappedBody never rejects (it resolves undefined on a failed
      // clone or an errored stream), and the listener is wrapped below.
      void readCappedBody(response, TRACKED_BODY_MAX_BYTES).then((read) => {
        if (read === undefined) return;
        try {
          callbacks.updateResponseBody?.(
            id,
            recordableBody(read, responseContentType),
          );
        } catch {
          // A throwing listener is the consumer's problem; nothing to undo.
        }
      });
    }

    return response;
  };
}
