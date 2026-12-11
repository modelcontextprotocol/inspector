/**
 * Pure helpers backing the per-MIME dispatch in {@link ContentViewer}. Kept
 * free of component dependencies so they can be unit-tested in isolation and
 * reused by the blob renderers (PDF / CSV / HTML) without dragging in React.
 * The predicates imported below are the exception that proves it: plain
 * functions over a string, shared so the viewer and the JSON editors cannot
 * disagree about which payloads survive a round trip.
 */
import { isSerializableJson } from "@inspector/core/json/jsonUtils.js";
import {
  findDuplicateObjectKey,
  findUnsendableNumberLiteral,
} from "../../../utils/jsonObjectDraft";

/**
 * The renderer family a MIME type maps to. `ContentViewer` switches on this to
 * pick a branch; `binary` is the catch-all "preview not supported" fallback.
 */
export type MimeKind =
  | "image"
  | "audio"
  | "pdf"
  | "markdown"
  | "json"
  | "xml"
  | "css"
  | "csv"
  | "html"
  | "text"
  | "binary";

/** Strip any `; charset=…` parameters and normalise case for comparison. */
function baseMime(mimeType: string): string {
  return mimeType.split(";")[0].trim().toLowerCase();
}

/**
 * Classify a MIME type into the renderer family `ContentViewer` should use.
 * Structured-suffix types (`application/foo+json`, `image/svg+xml`) fold into
 * their base family. Unknown `application/*` types fall through to `binary`.
 */
export function getMimeKind(mimeType: string): MimeKind {
  const base = baseMime(mimeType);
  if (base.startsWith("image/")) return "image";
  if (base.startsWith("audio/")) return "audio";
  if (base === "application/pdf") return "pdf";
  if (base === "text/markdown" || base === "text/x-markdown") return "markdown";
  if (base === "application/json" || base.endsWith("+json")) return "json";
  if (base === "text/csv") return "csv";
  if (base === "text/html") return "html";
  if (base === "text/css") return "css";
  if (
    base === "text/xml" ||
    base === "application/xml" ||
    base.endsWith("+xml")
  )
    return "xml";
  if (
    base === "application/javascript" ||
    base === "application/ecmascript" ||
    base === "application/x-javascript"
  )
    return "text";
  if (base.startsWith("text/")) return "text";
  return "binary";
}

/** Renderer families that operate on decoded text rather than raw bytes. */
const TEXTUAL_KINDS: ReadonlySet<MimeKind> = new Set<MimeKind>([
  "markdown",
  "json",
  "xml",
  "css",
  "csv",
  "html",
  "text",
]);

/** Whether a MIME kind is rendered from decoded UTF-8 text. */
export function isTextualKind(kind: MimeKind): boolean {
  return TEXTUAL_KINDS.has(kind);
}

/**
 * Decode a base64 string to UTF-8 text. Used when a server delivers inherently
 * textual content (CSV, XML, HTML, …) as a `BlobResourceContents` blob instead
 * of as `text`.
 */
export function decodeBase64ToUtf8(base64: string): string {
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return new TextDecoder("utf-8").decode(bytes);
}

/**
 * Decode a base64 string to raw bytes. Used to build a `Blob` URL for binary
 * previews (e.g. PDF) without round-tripping through a `data:` URI.
 */
export function decodeBase64ToBytes(base64: string): Uint8Array<ArrayBuffer> {
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

/**
 * Decode base64 to UTF-8 text, returning `null` instead of throwing when the
 * input isn't valid base64. `atob` raises `InvalidCharacterError` on malformed
 * input; since the `blob` comes from an external MCP server and is decoded
 * during render, a throw would take down the whole preview panel rather than
 * degrading to the binary-content fallback. Callers treat `null` as "not
 * decodable — show the fallback".
 */
export function tryDecodeBase64ToUtf8(base64: string): string | null {
  try {
    return decodeBase64ToUtf8(base64);
  } catch {
    return null;
  }
}

/** Like {@link decodeBase64ToBytes} but returns `null` on malformed base64. */
export function tryDecodeBase64ToBytes(
  base64: string,
): Uint8Array<ArrayBuffer> | null {
  try {
    return decodeBase64ToBytes(base64);
  } catch {
    return null;
  }
}

/** Pretty-print JSON text; returns the input unchanged when it doesn't parse. */
export function formatJson(content: string): string {
  try {
    const parsed: unknown = JSON.parse(content);
    return reformatsFaithfully(content, parsed)
      ? JSON.stringify(parsed, null, 2)
      : content;
  } catch {
    return content;
  }
}

/**
 * Deepest array/object nesting {@link formatJson} and
 * {@link formatJsonDocument} will reindent. Deeper payloads are shown as they
 * arrived.
 *
 * `JSON.stringify(…, null, 2)` indents every line by two spaces per level of
 * nesting, so without a bound the output grows superlinearly with depth.
 * Unlike the XML formatter's indent, `JSON.stringify`'s cannot be capped, so
 * the payload falls back to its original text instead, as it already does when
 * reindenting would misstate a value. 64 levels is well past real-world JSON
 * (deeply nested schemas stay in the low tens). The depth bound also keeps the
 * recursive serialization and checks within reach of the engine's stack; the
 * output size itself is bounded by {@link MAX_JSON_FORMAT_GROWTH_FACTOR}.
 */
export const MAX_JSON_FORMAT_DEPTH = 64;

/**
 * How many characters per input character reindenting may add, before
 * {@link MAX_JSON_FORMAT_GROWTH_ALLOWANCE}. Above it the payload is shown as
 * it arrived.
 *
 * A depth bound alone keeps the output linear, but with a large constant: each
 * value gets its own line indented by up to `2 * MAX_JSON_FORMAT_DEPTH`
 * columns. So the indentation reindenting would add is predicted from the text
 * (see {@link measureJsonReformat}) and capped relative to the input. Ordinary
 * minified JSON a few levels deep grows by about two to four times when
 * pretty-printed; 8 leaves room for documents deeper than that, and keeps the
 * formatted text linear in the input (about 14 times at worst; see
 * {@link JsonReformatMeasure.growth} for what the estimate leaves out).
 */
export const MAX_JSON_FORMAT_GROWTH_FACTOR = 8;

/**
 * Characters of reindentation always allowed regardless of input size, so a
 * small document formats whatever its shape. 64 KiB of indentation is trivial
 * to render.
 */
export const MAX_JSON_FORMAT_GROWTH_ALLOWANCE = 64 * 1024;

/** What reindenting a JSON text would cost: see {@link measureJsonReformat}. */
export interface JsonReformatMeasure {
  /** Deepest array/object nesting. */
  maxDepth: number;
  /**
   * Upper estimate of the structural characters `JSON.stringify(…, null, 2)`
   * adds: a newline plus two spaces per level before every element, member and
   * closing bracket, and a space after every colon. Empty containers are
   * overcounted, and whitespace already in the input is not subtracted, so for
   * structure this errs high. Two re-spellings are not counted: a lone
   * surrogate in a string is escaped (one character becomes six), and a number
   * literal in exponent form may be printed in full (`1e20` becomes 21
   * digits). Each is bounded per character of input, so with them the
   * formatted text stays within about 14 times the input plus
   * {@link MAX_JSON_FORMAT_GROWTH_ALLOWANCE}: still linear.
   */
  growth: number;
}

/**
 * Measure a JSON text for {@link reformatsFaithfully}'s size bounds in a
 * single linear scan. Brackets and punctuation inside string literals (and
 * escaped quotes within them) are skipped. Used on text that has already
 * parsed, so it need not validate anything.
 */
export function measureJsonReformat(text: string): JsonReformatMeasure {
  let depth = 0;
  let maxDepth = 0;
  let growth = 0;
  let inString = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (inString) {
      if (ch === "\\") i++;
      else if (ch === '"') inString = false;
    } else if (ch === '"') {
      inString = true;
    } else if (ch === "[" || ch === "{") {
      depth++;
      if (depth > maxDepth) maxDepth = depth;
      growth += 1 + 2 * depth;
    } else if (ch === ",") {
      growth += 1 + 2 * depth;
    } else if (ch === "]" || ch === "}") {
      depth--;
      growth += 1 + 2 * depth;
    } else if (ch === ":") {
      growth += 1;
    }
  }
  return { maxDepth, growth };
}

/** Whether reindenting this JSON text stays within the size bounds. */
function reformatIsBounded(text: string): boolean {
  const { maxDepth, growth } = measureJsonReformat(text);
  return (
    maxDepth <= MAX_JSON_FORMAT_DEPTH &&
    growth <=
      MAX_JSON_FORMAT_GROWTH_FACTOR * text.length +
        MAX_JSON_FORMAT_GROWTH_ALLOWANCE
  );
}

/**
 * Whether pretty-printing this payload would show the reader the same values
 * the sender put on the wire.
 *
 * Pretty-printing here is `JSON.parse` then `JSON.stringify`, which is a
 * *round trip through JavaScript's number type* — and that is not lossless.
 * A server sending `{"id":9007199254740993}` would be shown `…992`, and one
 * sending `{"limit":1e400}` would be shown `null`, because `JSON.parse` yields
 * `Infinity` and `JSON.stringify` writes that as null. Neither is a formatting
 * difference; both are the viewer telling the reader something untrue about
 * the payload it received, which for an inspector is the worst kind of bug.
 *
 * So when the round trip would alter a value, the payload is displayed exactly
 * as it arrived — unindented, but honest. The copy button already copied the
 * original text either way; this makes what is on screen agree with it.
 *
 * The same checks the draft parsers use, which is why they live in
 * `utils/jsonObjectDraft` rather than beside either caller.
 */
function reformatsFaithfully(text: string, parsed: unknown): boolean {
  return (
    // Checked first: it is a cheap scan of the text, and a payload too large
    // to reindent is shown as it arrived without walking it further. Not a
    // fidelity check like the rest, but it falls back the same way.
    reformatIsBounded(text) &&
    isSerializableJson(parsed) &&
    findUnsendableNumberLiteral(text) === null &&
    // A duplicate member name is the same class and the starkest instance:
    // `{"role":"user","role":"admin"}` would be *shown* as only the second,
    // which is the viewer hiding what the server sent.
    findDuplicateObjectKey(text) === null
  );
}

/** Heuristic: does this plain text (no MIME) look like a JSON document? */
export function looksLikeJson(text: string): boolean {
  const trimmed = text.trimStart();
  return trimmed.startsWith("{") || trimmed.startsWith("[");
}

/**
 * Pretty-print untyped text if it really is a JSON document, or report that it
 * is not.
 *
 * {@link looksLikeJson} only tests the first character, which is enough to
 * decide whether to *try* pretty-printing — a failed parse falls back to the
 * original text and nothing is lost. It is not enough to decide to hand the
 * text to the JSON editor: a note beginning `{` would then be presented as a
 * JSON document, in a JSON gutter, with the server's plain text framed as
 * malformed. A declared `application/json` is different — there the server said
 * what it sent, so its own broken payload is shown as JSON on purpose.
 *
 * Returns the formatted text rather than a boolean so the caller does not parse
 * a second time to render what this already parsed to decide. Protocol and
 * Network entries hand their serialized bodies over as untyped text and are not
 * virtualized, so a long history pays for every parse on every render.
 */
export function formatJsonDocument(text: string): string | null {
  if (!looksLikeJson(text)) return null;
  try {
    const parsed: unknown = JSON.parse(text);
    // Still a JSON document either way — it just does not get reindented when
    // reindenting would change what it says. See `reformatsFaithfully`.
    return reformatsFaithfully(text, parsed)
      ? JSON.stringify(parsed, null, 2)
      : text;
  } catch {
    return null;
  }
}

/**
 * Deepest nesting level {@link formatXml} indents to. Deeper elements are
 * still printed one per line, just at this indent rather than further right.
 *
 * The indent grows with nesting depth, so without a cap the output grows
 * superlinearly with the input. With the cap, each line gains at most
 * `2 * MAX_XML_INDENT_DEPTH` characters, so output is linear in the input. 32
 * levels is far deeper than any document a person reads indented — a hand-
 * written or generated XML document rarely passes ten or so — and at 64
 * columns of indent the line is already past usefully readable.
 */
export const MAX_XML_INDENT_DEPTH = 32;

/**
 * Longest XML text {@link formatXml} pretty-prints; anything longer is shown
 * exactly as it arrived. 256 KiB is far above any document worth reading by
 * eye, and it bounds the worst case of the capped indent too: the shortest
 * line the splitter can produce is two characters, which gains a newline and
 * up to 64 columns, roughly 33.5x, so the formatted text tops out near 9 MB
 * rather than growing with whatever a server chooses to send.
 */
export const MAX_XML_FORMAT_LENGTH = 256 * 1024;

/** Whether a character is a regex word character (`\w`). */
function isWordChar(ch: string | undefined): boolean {
  return ch !== undefined && /\w/.test(ch);
}

/**
 * Whether a line is a complete one-line element, `<name …>text</name>`.
 *
 * Matches what `/^<([A-Za-z][\w-]*)\b[^>]*>.*<\/\1>$/` matched, which this
 * replaced because its backtracking made a single long line cost time
 * quadratic in its length. One deliberate difference: the regex's `.*` stops
 * at the line terminators `\r`, U+2028 and U+2029, while this accepts them
 * between the tags. A line here has already been split on `\n`, and treating
 * `<a>x\ry</a>` as a one-line pair only keeps it at its own indent.
 *
 * Here the name is read off the closing tag at the end — a tag name holds no
 * `<`, so the closing tag starts at the last `</` — and every remaining
 * condition is one bounded scan.
 */
export function isOneLinePair(line: string): boolean {
  if (!line.endsWith(">")) return false;
  const close = line.lastIndexOf("</");
  if (close < 0) return false;
  const name = line.slice(close + 2, -1);
  if (!/^[A-Za-z][\w-]*$/.test(name)) return false;
  if (!line.startsWith(name, 1) || line[0] !== "<") return false;
  // The `\b` after the opening name.
  if (isWordChar(name[name.length - 1]) === isWordChar(line[name.length + 1]))
    return false;
  // `[^>]*>`: the opening tag ends before the closing tag begins.
  const openEnd = line.indexOf(">", name.length + 1);
  return openEnd < close;
}

/**
 * Indent a single-line or minified XML/HTML-ish document for readability before
 * syntax highlighting. Hand-rolled: split on `>\s*<` boundaries, then track a
 * nesting depth, decrementing on closing tags and incrementing after opening
 * tags that aren't self-closing or a one-line `<a>text</a>` pair.
 *
 * The output stays linear in the input: the indent is capped at
 * {@link MAX_XML_INDENT_DEPTH} levels, and text longer than
 * {@link MAX_XML_FORMAT_LENGTH} is returned unchanged.
 */
export function formatXml(xml: string): string {
  if (xml.length > MAX_XML_FORMAT_LENGTH) return xml;
  const withBreaks = xml.replace(/>\s*</g, ">\n<").trim();
  // Depth keeps counting past the cap so that closing tags still unwind to the
  // right level; only the indent written for it is capped.
  let depth = 0;
  const out: string[] = [];
  for (const raw of withBreaks.split("\n")) {
    const line = raw.trim();
    if (!line) continue;
    const isClosing = /^<\//.test(line);
    if (isClosing) depth = Math.max(depth - 1, 0);
    out.push("  ".repeat(Math.min(depth, MAX_XML_INDENT_DEPTH)) + line);
    const isOpening =
      /^<[A-Za-z]/.test(line) && // a tag, not a comment / declaration
      !/\/>$/.test(line) && // not self-closing
      !isClosing && // not a closing tag
      !isOneLinePair(line); // not a one-line `<a>text</a>` pair
    if (isOpening) depth++;
  }
  return out.join("\n");
}

/**
 * Content-Security-Policy applied to previewed HTML resources. `script-src` is
 * deliberately omitted so it falls through to `default-src 'none'` — that's what
 * keeps the policy load-bearing if the iframe `sandbox` is ever loosened to
 * allow scripts. Styles/fonts/images are permitted so reports render, but no
 * navigation, plugins, or form submission.
 */
export const PREVIEW_HTML_CSP =
  "default-src 'none'; " +
  "style-src 'unsafe-inline' https://fonts.googleapis.com; " +
  "img-src data: blob:; " +
  "font-src data: https://fonts.gstatic.com; " +
  "base-uri 'none'; " +
  "object-src 'none'; " +
  "form-action 'none';";

const CSP_META_TAG = `<meta http-equiv="Content-Security-Policy" content="${PREVIEW_HTML_CSP}">`;

/**
 * A leading simple doctype, the one token allowed ahead of the CSP meta. It
 * must stay first: a doctype that follows any element is ignored by the HTML
 * parser, which would drop a full document into quirks mode. Only the plain
 * `<!DOCTYPE html>` form is matched, with nothing but HTML whitespace inside
 * it and only HTML whitespace (and a BOM) before it. Anything cleverer — a
 * PUBLIC or SYSTEM identifier, a leading comment — would mean re-implementing
 * the tokenizer's rules for those (quoted identifiers, `--!>`, `<!-->`), and a
 * disagreement there is exactly how the meta could be swallowed into a
 * declaration or land behind markup. Leading text the parser does not treat as
 * whitespace (U+00A0, say) opens the body, so a meta after the doctype would
 * land there, unapplied. Any other document gets the meta at the very
 * start, before every declaration, and renders in quirks mode, which is
 * harmless in a sandboxed preview.
 */
const LEADING_DOCTYPE =
  /^\uFEFF?[\t\n\f\r ]*<!doctype[\t\n\f\r ]+html[\t\n\f\r ]*>/i;

/**
 * Inject the preview CSP `<meta>` into an HTML document before it's served to a
 * sandboxed iframe. The meta is written as the document's first token (after a
 * leading simple `<!DOCTYPE html>`, if any), never located by searching the input for `<head>`:
 * a search can be fooled by a `<head>` inside a comment, a `<script>`, or an
 * attribute value, landing the policy where the parser never applies it.
 *
 * As the first token, the parser has no choice about where it goes. It opens
 * the implied `<html>` and `<head>` and inserts the meta there, ahead of any
 * markup in the document, so the policy is in effect before anything loads.
 * The document's own tags still parse normally after it: `<html>` attributes
 * merge onto the root element, a duplicate `<head>` is ignored and its children
 * stay in the head, and a bare fragment lands in an implied `<body>`. That is
 * why the input is not wrapped in a fixed `<body>` the way `wrapSandboxedHtml`
 * wraps app HTML — a full document previewed here must keep its own head.
 */
export function wrapHtmlWithCsp(html: string): string {
  const doctype = LEADING_DOCTYPE.exec(html)?.[0] ?? "";
  return `${doctype}${CSP_META_TAG}${html.slice(doctype.length)}`;
}

/**
 * Safe-scheme allowlist for markdown anchors. Permits absolute http(s), mailto,
 * in-page fragments, and root-relative paths — but rejects protocol-relative
 * `//evil.com` and dangerous schemes (`javascript:`, `data:`, …) so
 * user-supplied markdown can't smuggle a script-bearing link.
 */
const SAFE_HREF = /^(https?:|mailto:|#|\/(?!\/))/i;

/** Whether a markdown anchor `href` is safe to render as a real `<a>`. */
export function isSafeHref(href: string | undefined): boolean {
  return typeof href === "string" && SAFE_HREF.test(href);
}
