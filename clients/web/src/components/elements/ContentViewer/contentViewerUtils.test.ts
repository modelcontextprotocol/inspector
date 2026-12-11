import { describe, it, expect } from "vitest";
import {
  decodeBase64ToBytes,
  decodeBase64ToUtf8,
  formatJson,
  formatXml,
  getMimeKind,
  isOneLinePair,
  measureJsonReformat,
  MAX_JSON_FORMAT_DEPTH,
  MAX_JSON_FORMAT_GROWTH_ALLOWANCE,
  MAX_JSON_FORMAT_GROWTH_FACTOR,
  MAX_XML_FORMAT_LENGTH,
  MAX_XML_INDENT_DEPTH,
  isSafeHref,
  isTextualKind,
  formatJsonDocument,
  looksLikeJson,
  PREVIEW_HTML_CSP,
  tryDecodeBase64ToBytes,
  tryDecodeBase64ToUtf8,
  wrapHtmlWithCsp,
} from "./contentViewerUtils";

const toBase64 = (text: string): string =>
  Buffer.from(text, "utf-8").toString("base64");

describe("getMimeKind", () => {
  it.each([
    ["image/png", "image"],
    ["image/svg+xml", "image"],
    ["audio/mp3", "audio"],
    ["application/pdf", "pdf"],
    ["text/markdown", "markdown"],
    ["text/x-markdown", "markdown"],
    ["application/json", "json"],
    ["application/vnd.api+json", "json"],
    ["text/csv", "csv"],
    ["text/html", "html"],
    ["text/css", "css"],
    ["text/xml", "xml"],
    ["application/xml", "xml"],
    ["application/atom+xml", "xml"],
    ["application/javascript", "text"],
    ["application/ecmascript", "text"],
    ["application/x-javascript", "text"],
    ["text/plain", "text"],
    ["application/octet-stream", "binary"],
    ["application/zip", "binary"],
  ])("classifies %s as %s", (mime, expected) => {
    expect(getMimeKind(mime)).toBe(expected);
  });

  it("ignores charset parameters and casing", () => {
    expect(getMimeKind("TEXT/CSV; charset=utf-8")).toBe("csv");
  });
});

describe("isTextualKind", () => {
  it("is true for text families, false for binary media", () => {
    expect(isTextualKind("json")).toBe(true);
    expect(isTextualKind("csv")).toBe(true);
    expect(isTextualKind("text")).toBe(true);
    expect(isTextualKind("image")).toBe(false);
    expect(isTextualKind("pdf")).toBe(false);
    expect(isTextualKind("binary")).toBe(false);
  });
});

describe("decodeBase64ToUtf8", () => {
  it("round-trips UTF-8 text including multibyte characters", () => {
    expect(decodeBase64ToUtf8(toBase64("héllo, 世界"))).toBe("héllo, 世界");
  });
});

describe("decodeBase64ToBytes", () => {
  it("decodes to the original byte sequence", () => {
    const bytes = decodeBase64ToBytes(toBase64("AB"));
    expect(Array.from(bytes)).toEqual([65, 66]);
  });
});

describe("tryDecodeBase64ToUtf8", () => {
  it("decodes valid base64 like the throwing variant", () => {
    expect(tryDecodeBase64ToUtf8(toBase64("héllo"))).toBe("héllo");
  });

  it("returns null instead of throwing on malformed base64", () => {
    expect(tryDecodeBase64ToUtf8("not%%base64")).toBeNull();
  });
});

describe("tryDecodeBase64ToBytes", () => {
  it("decodes valid base64 to bytes", () => {
    expect(Array.from(tryDecodeBase64ToBytes(toBase64("AB"))!)).toEqual([
      65, 66,
    ]);
  });

  it("returns null instead of throwing on malformed base64", () => {
    expect(tryDecodeBase64ToBytes("not%%base64")).toBeNull();
  });
});

describe("formatJson", () => {
  it("pretty-prints valid JSON", () => {
    expect(formatJson('{"a":1}')).toBe('{\n  "a": 1\n}');
  });

  it("returns the input unchanged when invalid", () => {
    expect(formatJson("{ broken")).toBe("{ broken");
  });

  // Pretty-printing is a round trip through JS's number type, which is not
  // lossless. Reformatting these would show the reader something other than
  // what the sender put on the wire — the worst kind of bug in an inspector.
  it("leaves a payload alone when reindenting would change a value", () => {
    // Would render as …992.
    expect(formatJson('{"id":9007199254740993}')).toBe(
      '{"id":9007199254740993}',
    );
    // `JSON.parse` yields Infinity, which `JSON.stringify` writes as null.
    expect(formatJson('{"limit":1e400}')).toBe('{"limit":1e400}');
  });

  // The starkest instance of the same class: only the *second* `role` survives
  // `JSON.parse`, so reindenting would show the reader less than the server
  // sent.
  it("leaves a payload alone when it names the same member twice", () => {
    expect(formatJson('{"role":"user","role":"admin"}')).toBe(
      '{"role":"user","role":"admin"}',
    );
  });

  // The spelling of a number changes on a round trip and its *value* does not,
  // so these still get indented: `0.10000000000000001` and `0.1` are the same
  // double, and `1e2` and `100` are the same number.
  it("still formats a payload whose numbers only change spelling", () => {
    expect(formatJson('{"n":0.10000000000000001}')).toBe('{\n  "n": 0.1\n}');
    expect(formatJson('{"n":1e2}')).toBe('{\n  "n": 100\n}');
  });
});

describe("looksLikeJson", () => {
  it("detects objects and arrays after leading whitespace", () => {
    expect(looksLikeJson('  {"a":1}')).toBe(true);
    expect(looksLikeJson("\n[1,2]")).toBe(true);
    expect(looksLikeJson("plain")).toBe(false);
  });
});

describe("formatJsonDocument", () => {
  it("pretty-prints text that really parses as JSON", () => {
    expect(formatJsonDocument('  {"a":1}')).toBe('{\n  "a": 1\n}');
    expect(formatJsonDocument("[1,2]")).toBe("[\n  1,\n  2\n]");
  });

  // The stricter half of the heuristic (#2151). Text that merely *starts* like
  // JSON must not be handed to the JSON editor: a note beginning `{` would then
  // be presented as a document, in a JSON gutter, framed as malformed.
  // Still a JSON document — it just does not get reindented when reindenting
  // would change what it says.
  it("returns the source unindented when reindenting would change a value", () => {
    expect(formatJsonDocument('{"id":9007199254740993}')).toBe(
      '{"id":9007199254740993}',
    );
    expect(formatJsonDocument('{"limit":1e400}')).toBe('{"limit":1e400}');
  });

  it("reports text that only looks like JSON as not JSON", () => {
    expect(formatJsonDocument("{ broken")).toBeNull();
    expect(formatJsonDocument("[unclosed")).toBeNull();
    expect(formatJsonDocument("plain")).toBeNull();
  });

  // A bare scalar is valid JSON but never looked like a document, so it stays
  // on the plain renderer — otherwise ordinary prose that happens to be a
  // number would open an editor.
  it("rejects a scalar that never looked like a document", () => {
    expect(formatJsonDocument("42")).toBeNull();
  });
});

describe("formatXml", () => {
  it("indents nested elements", () => {
    const out = formatXml("<a><b>x</b></a>");
    expect(out).toBe("<a>\n  <b>x</b>\n</a>");
  });

  it("keeps self-closing tags at the same depth", () => {
    const out = formatXml("<root><item/><item/></root>");
    expect(out).toBe("<root>\n  <item/>\n  <item/>\n</root>");
  });

  it("collapses existing whitespace between tags", () => {
    const out = formatXml("<a>\n   <b>x</b>\n</a>");
    expect(out).toBe("<a>\n  <b>x</b>\n</a>");
  });

  it("never indents below zero on stray closing tags", () => {
    const out = formatXml("</a></b>");
    expect(out).toBe("</a>\n</b>");
  });

  it("formats an ordinary document exactly as before", () => {
    const xml =
      '<?xml version="1.0"?><!-- c --><feed xmlns="urn:x"><entry id="1">' +
      '<title>A</title><link href="/a"/><author><name>N</name></author>' +
      "</entry><entry-list></entry-list></feed>";
    expect(formatXml(xml)).toBe(
      [
        '<?xml version="1.0"?>',
        "<!-- c -->",
        '<feed xmlns="urn:x">',
        '  <entry id="1">',
        "    <title>A</title>",
        '    <link href="/a"/>',
        "    <author>",
        "      <name>N</name>",
        "    </author>",
        "  </entry>",
        "  <entry-list>",
        "  </entry-list>",
        "</feed>",
      ].join("\n"),
    );
  });

  it("indents balanced nesting up to the cap and unwinds it symmetrically", () => {
    const depth = MAX_XML_INDENT_DEPTH + 5;
    const xml = "<a>".repeat(depth) + "</a>".repeat(depth);
    const lines = formatXml(xml).split("\n");
    const indents = lines.map((l) => l.length - l.trimStart().length);
    expect(lines).toHaveLength(depth * 2);
    expect(Math.max(...indents)).toBe(MAX_XML_INDENT_DEPTH * 2);
    // Opening and closing tags at the same level line up, below and above the
    // cap alike, so the closing half is the opening half reversed.
    expect(indents.slice(depth)).toEqual(indents.slice(0, depth).reverse());
    expect(indents.slice(0, 3)).toEqual([0, 2, 4]);
  });

  it("keeps output linear in the number of unclosed tags", () => {
    const n = 20_000;
    const xml = "<a>".repeat(n);
    const out = formatXml(xml);
    // Each 3-character tag gains a newline and at most the capped indent.
    expect(out.length).toBeLessThanOrEqual(
      n * (3 + 1 + 2 * MAX_XML_INDENT_DEPTH),
    );
    expect(out.length).toBeLessThan(xml.length * 25);
  });

  it("returns text over the size threshold unchanged", () => {
    const xml = "<a>" + "<b>x</b>".repeat(MAX_XML_FORMAT_LENGTH / 8) + "</a>";
    expect(xml.length).toBeGreaterThan(MAX_XML_FORMAT_LENGTH);
    expect(formatXml(xml)).toBe(xml);
  });

  it("still formats text exactly at the size threshold", () => {
    const xml = "<a>".padEnd(MAX_XML_FORMAT_LENGTH - 4, "x") + "</a>";
    expect(xml.length).toBe(MAX_XML_FORMAT_LENGTH);
    expect(formatXml(xml)).toBe(xml);
    const nested = "<r>" + "<b/>".padEnd(MAX_XML_FORMAT_LENGTH - 7) + "</r>";
    expect(formatXml(nested)).toBe("<r>\n  <b/>\n</r>");
  });
});

describe("isOneLinePair", () => {
  // Matches what the regex it replaced matched, except for the line
  // terminators pinned below; these are the cases that pin it.
  const regex = /^<([A-Za-z][\w-]*)\b[^>]*>.*<\/\1>$/;
  const cases = [
    "<a>x</a>",
    "<a-b c='1'>y</a-b>",
    "<a></a>",
    "<a->x</a->",
    "<a- x>y</a->",
    "<a-x>y</a->",
    "<ab>x</a>",
    "<a>x</ab>",
    "<a>",
    "</a>",
    "<a/>",
    "a>x</a>",
    "<a>x</a",
    "<1>x</1>",
    "<a>x</>",
    "<a b>",
    "<a></b></a>",
  ];

  it.each(cases)("agrees with the original pattern on %s", (line) => {
    expect(isOneLinePair(line)).toBe(regex.test(line));
  });

  it.each(["<a>x\ry</a>", "<a>x\u2028y</a>", "<a>x\u2029y</a>"])(
    "accepts a line terminator between the tags, unlike the pattern (%j)",
    (line) => {
      expect(regex.test(line)).toBe(false);
      expect(isOneLinePair(line)).toBe(true);
    },
  );

  it("decides a long line that passes every check", () => {
    // Long enough that the replaced pattern would take minutes; the test
    // timeout is the bound.
    const name = "a-".repeat(100_000) + "a";
    expect(isOneLinePair(`<${name}>x</${name}>`)).toBe(true);
  });
});

describe("measureJsonReformat", () => {
  it("reports the deepest array and object nesting", () => {
    expect(measureJsonReformat('{"a":[{"b":[]}]}').maxDepth).toBe(4);
    expect(measureJsonReformat("42").maxDepth).toBe(0);
  });

  it("ignores punctuation inside strings, including after escaped quotes", () => {
    expect(measureJsonReformat('["[[{,:", "\\"[[{,:", "\\\\"]')).toEqual(
      measureJsonReformat('["", "", ""]'),
    );
  });

  it.each([
    '{"a":1,"b":[1,2,{"c":"d"}],"e":{"f":[[]],"g":{}}}',
    "[" + '{"id":1,"tags":["x","y"],"meta":{"k":null}},'.repeat(50) + "0]",
    "[".repeat(40) + "0,1,2" + "]".repeat(40),
  ])(
    "never under-predicts the structural characters reindenting adds (%#)",
    (text) => {
      const added =
        JSON.stringify(JSON.parse(text), null, 2).length - text.length;
      expect(measureJsonReformat(text).growth).toBeGreaterThanOrEqual(added);
    },
  );
});

describe("formatJson size bounds", () => {
  it("shows a payload nested past the depth limit as it arrived", () => {
    const n = 5_000;
    const text = "[".repeat(n) + "]".repeat(n);
    expect(formatJson(text)).toBe(text);
    expect(formatJsonDocument(text)).toBe(text);
  });

  it("still reindents a payload at the depth limit", () => {
    const d = MAX_JSON_FORMAT_DEPTH;
    const text = "[".repeat(d) + "]".repeat(d);
    expect(formatJson(text)).not.toBe(text);
    expect(formatJson(text).split("\n")).toHaveLength(2 * d - 1);
  });

  it("shows a payload that would grow past the cap as it arrived", () => {
    const d = MAX_JSON_FORMAT_DEPTH - 1;
    const text = "[".repeat(d) + "0,".repeat(50_000) + "0" + "]".repeat(d);
    expect(measureJsonReformat(text).growth).toBeGreaterThan(
      MAX_JSON_FORMAT_GROWTH_FACTOR * text.length +
        MAX_JSON_FORMAT_GROWTH_ALLOWANCE,
    );
    expect(formatJson(text)).toBe(text);
    expect(formatJsonDocument(text)).toBe(text);
  });

  it("keeps formatted output linear in the input", () => {
    const d = MAX_JSON_FORMAT_DEPTH - 1;
    for (const n of [1_000, 10_000, 100_000]) {
      const text = "[".repeat(d) + "0,".repeat(n) + "0" + "]".repeat(d);
      expect(formatJson(text).length).toBeLessThanOrEqual(
        (MAX_JSON_FORMAT_GROWTH_FACTOR + 1) * text.length +
          MAX_JSON_FORMAT_GROWTH_ALLOWANCE,
      );
    }
  });

  it("still reindents a large ordinary document", () => {
    const text =
      "[" + '{"id":1,"name":"n","tags":["a","b"]},'.repeat(20_000) + "0]";
    expect(text.length).toBeGreaterThan(MAX_JSON_FORMAT_GROWTH_ALLOWANCE);
    expect(formatJson(text)).toBe(JSON.stringify(JSON.parse(text), null, 2));
  });
});

describe("wrapHtmlWithCsp", () => {
  // String-shape assertions only: happy-dom's parser does not place a leading
  // `<meta>` the way the HTML spec does, so where the policy lands once parsed
  // is asserted in a real browser by the `HtmlCommentedHead` story.
  const meta = `<meta http-equiv="Content-Security-Policy" content="${PREVIEW_HTML_CSP}">`;

  it("writes the CSP meta as the first token of a full document", () => {
    const html = "<html><head><title>t</title></head><body>x</body></html>";
    expect(wrapHtmlWithCsp(html)).toBe(`${meta}${html}`);
  });

  it("keeps a leading doctype (and BOM/whitespace) ahead of the meta", () => {
    expect(
      wrapHtmlWithCsp("  <!DOCTYPE html><html><body>x</body></html>"),
    ).toBe(`  <!DOCTYPE html>${meta}<html><body>x</body></html>`);
    expect(wrapHtmlWithCsp("\uFEFF<!doctype html><p>x</p>")).toBe(
      `\uFEFF<!doctype html>${meta}<p>x</p>`,
    );
  });

  it("puts the meta before a doctype carrying a PUBLIC or SYSTEM identifier", () => {
    // Only the simple form is kept ahead of the meta; where the policy lands
    // once parsed is asserted by the HtmlDoctypeQuoted* stories.
    for (const html of [
      '<!DOCTYPE html SYSTEM "x>"><img src="https://example.com/pixel">',
      '<!DOCTYPE html PUBLIC "a>" "b>"><img src="https://example.com/pixel">',
      '<!DOCTYPE html SYSTEM "about:legacy-compat"><p>x</p>',
    ]) {
      expect(wrapHtmlWithCsp(html)).toBe(`${meta}${html}`);
    }
  });

  it("keeps only HTML whitespace inside or before a kept doctype", () => {
    expect(wrapHtmlWithCsp("<!DOCTYPE\thtml\n><p>x</p>")).toBe(
      `<!DOCTYPE\thtml\n>${meta}<p>x</p>`,
    );
    // U+00A0 is not HTML whitespace: it is text, so it must not precede
    // (asserted in a browser by the HtmlDoctypeAfterNbsp story).
    const nbsp = "\u00A0<!DOCTYPE html><p>x</p>";
    expect(wrapHtmlWithCsp(nbsp)).toBe(`${meta}${nbsp}`);
  });

  it("is not fooled by a <head> inside a comment before the real head", () => {
    const html =
      "<!-- <head> --><html><head><title>t</title></head><body>x</body></html>";
    // The meta precedes the comment rather than being spliced into it.
    expect(wrapHtmlWithCsp(html)).toBe(`${meta}${html}`);
  });

  it("is not fooled by a <head> inside a script or attribute", () => {
    const html = '<script>"<head>"</script><p title="<head>">x</p>';
    expect(wrapHtmlWithCsp(html)).toBe(`${meta}${html}`);
  });

  it("does not treat a doctype after a comment as leading", () => {
    const html = "<!-- c --><!DOCTYPE html><p>x</p>";
    expect(wrapHtmlWithCsp(html)).toBe(`${meta}${html}`);
  });

  it("leaves a bare fragment unwrapped behind the meta", () => {
    expect(wrapHtmlWithCsp("<p>hi</p>")).toBe(`${meta}<p>hi</p>`);
  });

  it("omits script-src so it falls through to default-src none", () => {
    expect(PREVIEW_HTML_CSP).not.toContain("script-src");
    expect(PREVIEW_HTML_CSP).toContain("default-src 'none'");
  });
});

describe("isSafeHref", () => {
  it.each([
    "https://x.com",
    "http://x.com",
    "mailto:a@b.c",
    "#anchor",
    "/path",
  ])("allows %s", (href) => {
    expect(isSafeHref(href)).toBe(true);
  });

  it.each(["javascript:alert(1)", "//evil.com", "data:text/html,x", undefined])(
    "rejects %s",
    (href) => {
      expect(isSafeHref(href)).toBe(false);
    },
  );
});
