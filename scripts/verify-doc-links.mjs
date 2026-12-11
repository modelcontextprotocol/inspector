#!/usr/bin/env node
// Guard: every relative link in the repo's Markdown resolves — the file it
// names exists, and the `#anchor` it names is a heading in that file (#3153,
// closing out the #3140 housekeeping tracker).
//
// The #3152 docs sweep found both halves broken by hand: four links to
// `#…-metauidomain` were dead because GitHub keeps `_` in a slug (the anchor is
// `#…-_metauidomain`), and a file cited in prose had never existed. A heading
// slug is written by hand and a file move updates imports, which the compiler
// checks, but never the prose, which nothing checked. External links (`https:`,
// `mailto:` …) are out of scope: checking them needs the network, and this
// guard runs offline inside `validate:guards`.
//
// Anchors follow GitHub's slugger: lowercase, drop everything but letters,
// digits, spaces, `-` and `_`, turn each space into `-`, and suffix repeats
// `-1`, `-2` … An explicit `<a id="…">` / `<a name="…">` counts too. Code
// spans and fenced blocks are skipped on both sides, so an example link inside
// a code sample is not read as a real one.

import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const repoRoot = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "..",
);

const FENCE = /^ {0,3}(`{3,}|~{3,})(.*)$/;
const EXTERNAL = /^(?:[a-z][a-z0-9+.-]*:|\/\/)/i;

/** GitHub's heading slug for `text` (markup already removed). */
export function githubSlug(text) {
  return text
    .trim()
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s_-]/gu, "")
    .replace(/\s/g, "-");
}

/** Lines outside fenced code blocks, with their 0-based index. */
function proseLines(text) {
  const out = [];
  // The open fence's marker: only a run of the same character, at least as
  // long and with nothing after it, closes it (CommonMark), so a four-backtick
  // example may hold triple-backtick lines.
  let open = null;
  text.split("\n").forEach((line, i) => {
    const fence = FENCE.exec(line);
    if (open === null) {
      if (fence) open = fence[1];
      else out.push([line, i]);
    } else if (
      fence &&
      fence[1][0] === open[0] &&
      fence[1].length >= open.length &&
      fence[2].trim() === ""
    )
      open = null;
  });
  return out;
}

/**
 * Remove HTML tags, repeating until nothing changes so a tag split by another
 * (`<<b>script>`) cannot survive, then drop any stray angle bracket. A slug
 * keeps neither; this is slugging, not sanitizing for output.
 */
function stripTags(text) {
  let previous;
  let current = text;
  do {
    previous = current;
    current = current.replace(/<[^<>]*>/g, "");
  } while (current !== previous);
  return current.replace(/[<>]/g, "");
}

/**
 * A heading's rendered text: tags, link syntax and emphasis markers removed.
 * Code spans keep their contents verbatim (a `_` inside one is literal), and
 * `_` emphasis is removed only where it is emphasis — flanking a run, not
 * inside a word like `snake_case`.
 */
export function headingText(markdown) {
  // Links first, across code-span boundaries: a label may itself be code.
  return (
    markdown
      // The two label alternatives are disjoint (a backtick only opens a code
      // span), so the match cannot backtrack exponentially.
      .replace(/!?\[((?:`[^`]*`|[^\]`])*)\]\([^)]*\)/g, "$1")
      .split(/(`[^`]*`)/)
      .map((part, i) =>
        i % 2 === 1
          ? part.slice(1, -1)
          : stripTags(part)
              .replace(/\*/g, "")
              .replace(
                /(^|[^\w])(_{1,2})(?=\S)(.+?)(?<=\S)\2(?![\w])/g,
                "$1$3",
              ),
      )
      .join("")
  );
}

/** Every anchor a Markdown document defines. */
export function anchorsOf(text) {
  const anchors = new Set();
  const seen = new Map();
  const lines = proseLines(text);
  lines.forEach(([line], k) => {
    // ATX (`## Title`, up to three spaces of indent) or Setext (a text line
    // underlined by `===` / `---` on the very next line).
    const atx = /^ {0,3}#{1,6}\s+(.*?)(?:\s+#+)?\s*$/.exec(line);
    const next = lines[k + 1];
    const setext =
      !atx &&
      /\S/.test(line) &&
      next &&
      next[1] === lines[k][1] + 1 &&
      /^ {0,3}(?:=+|-+)\s*$/.test(next[0]) &&
      !/^ {0,3}(?:[-*+>]|\d+[.)])\s/.test(line)
        ? line.trim()
        : null;
    const heading = atx ? atx[1] : setext;
    if (heading !== null) {
      const plain = headingText(heading);
      // GitHub suffixes a repeat with the first free `-N`, checked against
      // every anchor already issued, so `A`, `A`, `A-1` is `a`, `a-1`, `a-1-1`.
      const base = githubSlug(plain);
      let n = seen.get(base) ?? 0;
      let slug = n === 0 ? base : `${base}-${n}`;
      while (anchors.has(slug)) slug = `${base}-${++n}`;
      seen.set(base, n + 1);
      anchors.add(slug);
    }
    // An explicit anchor inside a code span is an example, not a target.
    const prose = line.replace(/`[^`]*`/g, "");
    for (const m of prose.matchAll(/<a\s+(?:id|name)\s*=\s*"([^"]+)"/g))
      anchors.add(m[1]);
  });
  return anchors;
}

/**
 * Relative link targets in a Markdown document, as `[target, line]`: inline
 * links and reference definitions.
 */
export function linksOf(text) {
  const links = [];
  for (const [line, i] of proseLines(text)) {
    const prose = line.replace(/`[^`]*`/g, "");
    for (const m of prose.matchAll(
      /\]\(\s*<?([^)\s>]+)>?(?:\s+"[^"]*")?\s*\)/g,
    ))
      if (!EXTERNAL.test(m[1])) links.push([m[1], i + 1]);
    // A reference definition (`[label]: target`) is where a reference-style
    // link's target lives, so checking every definition covers those links.
    const def = /^\s{0,3}\[[^\]]+\]:\s*<?([^\s>]+)>?/.exec(line);
    if (def && !EXTERNAL.test(def[1])) links.push([def[1], i + 1]);
  }
  return links;
}

/**
 * An explicit `<a id>` is matched exactly; a generated heading slug is
 * lowercase, so a fragment written with capitals still reaches it.
 */
function hasAnchor(anchors, fragment) {
  return anchors.has(fragment) || anchors.has(fragment.toLowerCase());
}

/**
 * Broken links across `files` (repo-relative `.md` paths). `read` returns a
 * file's text and `exists` whether a repo-relative path exists.
 */
export function check(files, read, exists) {
  const anchorCache = new Map();
  const anchors = (file) => {
    if (!anchorCache.has(file)) anchorCache.set(file, anchorsOf(read(file)));
    return anchorCache.get(file);
  };
  const problems = [];
  for (const file of files) {
    for (const [target, line] of linksOf(read(file))) {
      const hash = target.indexOf("#");
      const rawPath = hash < 0 ? target : target.slice(0, hash);
      const anchor = hash < 0 ? undefined : target.slice(hash + 1);
      let resolved = file;
      if (rawPath !== "") {
        let decoded;
        try {
          decoded = decodeURIComponent(rawPath.split("?")[0]);
        } catch {
          decoded = rawPath;
        }
        resolved = path.posix.normalize(
          path.posix.join(path.posix.dirname(file), decoded),
        );
        if (!exists(resolved.replace(/\/$/, ""))) {
          problems.push(`${file}:${line}: ${target} — no such file`);
          continue;
        }
      }
      if (
        anchor !== undefined &&
        anchor !== "" &&
        resolved.endsWith(".md") &&
        !hasAnchor(anchors(resolved), decodeURIComponent(anchor))
      )
        problems.push(`${file}:${line}: ${target} — no such heading`);
    }
  }
  return problems;
}

export function main(root = repoRoot) {
  const files = execFileSync("git", ["ls-files", "-z", "*.md"], {
    cwd: root,
    encoding: "utf8",
  })
    .split("\0")
    .filter(Boolean);
  const problems = check(
    files,
    (f) => readFileSync(path.join(root, f), "utf8"),
    (f) => existsSync(path.join(root, f)),
  );
  if (problems.length > 0) {
    console.error(
      `verify:doc-links — ${problems.length} broken relative link(s):\n` +
        problems.map((p) => `  ${p}`).join("\n") +
        "\n\nPoint each at a file that exists and a heading it has. GitHub keeps `_` in a heading's" +
        "\nslug and drops other punctuation; copy the anchor from the rendered page when unsure.",
    );
    return 1;
  }
  console.log(
    `verify:doc-links — OK (${files.length} Markdown files, every relative link resolves)`,
  );
  return 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href)
  process.exit(main());
