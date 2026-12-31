/**
 * Masks sensitive OAuth values inside a captured HTTP body for display in the
 * Network tab. OAuth token-exchange / registration responses carry credentials
 * (`access_token`, `refresh_token`, …) and the token *request* (a
 * `application/x-www-form-urlencoded` body) carries `code` / `code_verifier` /
 * `client_secret`. We show the body so it's inspectable, but mask those values
 * by default so they aren't exposed at a glance during a screen-share. The raw
 * body is preserved by the caller and shown only when the user reveals it.
 *
 * Content-type selects the parser: `*json*` → JSON masking, form-urlencoded →
 * form masking, any other known type → JSON masking only if it parses. When the
 * content-type is absent/unknown the body is sniffed (parse as JSON first, else
 * treat as form). See `maskSecretsInBody`. Header values get the same treatment
 * through `maskSecretsInHeaders` (#3023).
 */

import { REDACTED_VALUE } from "@inspector/core/mcp/fetchTracking.js";
import {
  isSensitiveFieldName,
  isSensitiveHeaderName,
} from "@inspector/core/mcp/sensitiveNames.js";
import { formatJsonValue } from "./jsonFormat";

// Which names are secrets is decided once, in core (#3023): the same list the
// fetch log's sink redaction uses, so what the Network tab masks and what an
// export or log line redacts cannot drift apart.
//
// What a masked value is replaced with. A fixed-width dotted string keeps the
// shape recognizable as "a value was here" without hinting at its length.
export const MASK_PLACEHOLDER = "••••••••";

// Shown in place of a JSON body nested too deeply to walk. Such a body was not
// checked for secrets, so it is reported as having them: it stays hidden until
// the user reveals it, rather than being shown raw as though it were clean.
export const UNMASKABLE_BODY_NOTICE =
  "This body is nested too deeply to check for secrets.";

// Whether a value under a sensitive key should be masked. A non-empty string
// is, unless it is already `[REDACTED]`: that value was removed before it
// reached this log, so there is nothing to reveal and it must not earn a
// Reveal button. An object or array is masked wholesale, so a token wrapped as
// `{ value: "…" }` cannot leak through a recursion that no longer knows its
// key. A number, boolean or null is not a credential and is left alone — which
// is what keeps a JSON-RPC error's numeric `code` readable now that the shared
// list names the OAuth authorization `code` for JSON too.
function isMaskableValue(value: unknown): boolean {
  if (typeof value === "string") {
    return value.length > 0 && value !== REDACTED_VALUE;
  }
  return value !== null && typeof value === "object";
}

interface MaskedNode {
  node: unknown;
  masked: boolean;
}

// Recursively mask sensitive values in a parsed JSON node, tracking whether
// anything was masked (so the caller never has to infer it by comparing
// serializations — reformatting alone can't trip the flag, and it's robust if
// this function ever grows non-identity transforms).
function maskNode(node: unknown): MaskedNode {
  if (Array.isArray(node)) {
    let masked = false;
    const out = node.map((item) => {
      const r = maskNode(item);
      masked = masked || r.masked;
      return r.node;
    });
    return { node: out, masked };
  }
  if (node !== null && typeof node === "object") {
    let masked = false;
    const out: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(
      node as Record<string, unknown>,
    )) {
      if (isSensitiveFieldName(key) && isMaskableValue(value)) {
        out[key] = MASK_PLACEHOLDER;
        masked = true;
      } else {
        const r = maskNode(value);
        out[key] = r.node;
        masked = masked || r.masked;
      }
    }
    return { node: out, masked };
  }
  return { node, masked: false };
}

export interface MaskResult {
  /**
   * The body as it should be displayed masked: sensitive values replaced
   * (pretty-printed for JSON, otherwise the original shape with values
   * substituted). With no secrets it is the body itself — except a JSON body
   * that names a sensitive key, which is shown parsed, so a duplicate key's
   * hidden value cannot ride along in the raw text. A body nested too deeply to
   * check is replaced by {@link UNMASKABLE_BODY_NOTICE}.
   */
  masked: string;
  /**
   * True when at least one sensitive value was masked, or the body could not be
   * checked: either way `masked` hides something the user may reveal.
   */
  hasSecrets: boolean;
}

function maskJsonBody(body: string): MaskResult {
  let parsed: unknown;
  try {
    parsed = JSON.parse(body);
  } catch {
    return { masked: body, hasSecrets: false };
  }
  try {
    const { node, masked } = maskNode(parsed);
    // Nothing to mask — but if a sensitive key is named at all, show the parsed
    // form rather than the raw text. `JSON.parse` keeps the *last* of duplicate
    // keys, so `{"access_token":"s","access_token":""}` parses to an empty,
    // unmaskable value while the raw text still holds `s` (#3077).
    if (!masked && !namesSensitiveKey(parsed)) {
      return { masked: body, hasSecrets: false };
    }
    const normalized = formatJsonValue(node);
    if (normalized !== null) return { masked: normalized, hasSecrets: masked };
  } catch {
    // The walks above recurse, so a deep enough body overflows the stack.
  }
  return { masked: UNMASKABLE_BODY_NOTICE, hasSecrets: true };
}

// Whether any object in a parsed JSON value has a sensitive key.
function namesSensitiveKey(node: unknown): boolean {
  if (Array.isArray(node)) return node.some(namesSensitiveKey);
  if (node !== null && typeof node === "object") {
    return Object.entries(node).some(
      ([key, value]) => isSensitiveFieldName(key) || namesSensitiveKey(value),
    );
  }
  return false;
}

// Mask sensitive params in a form-urlencoded body, preserving the original
// formatting (we only swap the value, so the placeholder isn't percent-encoded
// the way `URLSearchParams.toString()` would mangle it). A non-form string
// (no `key=value` pairs with a sensitive key) falls through untouched.
//
// A conforming body percent-encodes `&` inside a value, but a non-conforming
// server can send a secret containing a raw `&`, which splits the value into a
// masked `key=<prefix>` pair plus `=`-less tail segments. Those tails are the
// rest of the secret, so every `=`-less segment that follows a masked pair is
// folded into its placeholder rather than displayed as a flag-style param
// (#2422). The run ends at the next segment with an `=`. Empty segments carry
// nothing and are kept, so `code=X&` still shows its trailing separator.
function maskFormBody(body: string): MaskResult {
  let hasSecrets = false;
  let inMaskedValue = false;
  const out: string[] = [];
  for (const pair of body.split("&")) {
    const eq = pair.indexOf("=");
    if (eq === -1) {
      if (!inMaskedValue || pair.length === 0) out.push(pair);
      continue;
    }
    const rawKey = pair.slice(0, eq);
    const value = pair.slice(eq + 1);
    let key: string;
    try {
      key = decodeURIComponent(rawKey);
    } catch {
      key = rawKey;
    }
    let decodedValue: string;
    try {
      decodedValue = decodeURIComponent(value.replace(/\+/g, " "));
    } catch {
      decodedValue = value;
    }
    inMaskedValue =
      isSensitiveFieldName(key) &&
      decodedValue.length > 0 &&
      decodedValue !== REDACTED_VALUE;
    if (inMaskedValue) {
      hasSecrets = true;
      out.push(`${rawKey}=${MASK_PLACEHOLDER}`);
    } else {
      out.push(pair);
    }
  }
  return { masked: hasSecrets ? out.join("&") : body, hasSecrets };
}

/**
 * Mask sensitive fields in an HTTP body for display.
 *
 * `contentType` (the body's `content-type` header, if known) picks the parser:
 *   - `*json*`                       → JSON masking (re-serialized pretty)
 *   - `application/x-www-form-urlencoded` → form masking (shape preserved)
 *   - any other known type (HTML, plaintext, XML, …) → JSON masking if it parses, else none
 *   - absent/unknown                 → sniff: parse as JSON, else treat as form
 *
 * Bodies with no sensitive keys return unchanged with `hasSecrets: false` so
 * callers can skip the reveal affordance. The caller keeps the original string
 * for the revealed view.
 *
 * `contentType` is matched by substring (`*json*`, `*x-www-form-urlencoded*`).
 * A form body is only parsed as one when it says so, as core does; a JSON body
 * is found whatever its label, so a token response mislabeled `text/plain` is
 * still masked.
 */
export function maskSecretsInBody(
  body: string,
  contentType?: string,
): MaskResult {
  const ct = (contentType ?? "").toLowerCase();
  if (ct) {
    if (ct.includes("json")) return maskJsonBody(body);
    if (ct.includes("x-www-form-urlencoded")) return maskFormBody(body);
    // Any other declared type is masked only if it parses as JSON — the
    // same rule core's `redactBody` applies, so a mislabeled JSON body is
    // masked here exactly as it is redacted in an export.
    return maskJsonBody(body);
  }
  // No content-type hint: sniff. Valid JSON → JSON masking; otherwise form.
  try {
    JSON.parse(body);
  } catch {
    return maskFormBody(body);
  }
  return maskJsonBody(body);
}

export interface HeaderMaskResult {
  /** The headers with every credential value replaced by {@link MASK_PLACEHOLDER}. */
  masked: Record<string, string>;
  /** True when at least one header value was masked. */
  hasSecrets: boolean;
}

/**
 * Mask credential header values for display, by the same name rule the fetch
 * log's sink redaction uses (`isSensitiveHeaderName`). A value already
 * `[REDACTED]` is left as it is: nothing remains to reveal.
 */
export function maskSecretsInHeaders(
  headers: Record<string, string>,
): HeaderMaskResult {
  let hasSecrets = false;
  const masked: Record<string, string> = {};
  for (const [name, value] of Object.entries(headers)) {
    if (
      isSensitiveHeaderName(name) &&
      value.length > 0 &&
      value !== REDACTED_VALUE
    ) {
      masked[name] = MASK_PLACEHOLDER;
      hasSecrets = true;
    } else {
      masked[name] = value;
    }
  }
  return { masked, hasSecrets };
}
