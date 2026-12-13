// Tests for the Markdown relative-link guard (#3153). The slugger and the
// parsers are driven with inline documents, `check` with an in-memory tree, and
// `main` against a throwaway git repo for discovery and the exit status.
// Run via `npm run test:scripts`.

import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  anchorsOf,
  check,
  githubSlug,
  headingText,
  linksOf,
  main,
} from "./verify-doc-links.mjs";

const md = (...lines) => lines.join("\n");

test("githubSlug keeps letters, digits, `-` and `_`, and drops other punctuation", () => {
  assert.equal(
    githubSlug("Issue-driven Work Style"),
    "issue-driven-work-style",
  );
  assert.equal(githubSlug("The _meta.ui.domain key"), "the-_metauidomain-key");
  assert.equal(
    githubSlug("Per-server settings (#1352, flattened in #1358)"),
    "per-server-settings-1352-flattened-in-1358",
  );
  assert.equal(githubSlug("Café: über"), "café-über");
});

test("anchorsOf numbers repeats, strips markup, honors explicit ids and skips fences", () => {
  const doc = md(
    "# Title",
    "## Setup",
    "## Setup",
    "### `code` and [a link](x.md) **bold**",
    '- <a id="custom-spot"></a>**A bullet**',
    "```",
    "## Not a heading",
    "```",
  );
  assert.deepEqual(
    [...anchorsOf(doc)],
    ["title", "setup", "setup-1", "code-and-a-link-bold", "custom-spot"],
  );
});

test("linksOf returns relative targets only, outside code", () => {
  const doc = md(
    "See [a](docs/a.md#part) and [b](#local) and [c](https://example.com).",
    "Inline `[not](a-link.md)` code and [mail](mailto:x@y.z).",
    "```",
    "[fenced](nope.md)",
    "```",
    '[titled](b.md "Title")',
  );
  assert.deepEqual(linksOf(doc), [
    ["docs/a.md#part", 1],
    ["#local", 1],
    ["b.md", 6],
  ]);
});

test("check reports a missing file and a missing heading, relative to the linking file", () => {
  const files = {
    "README.md": md(
      "# Top",
      "[ok](docs/guide.md#install) [ok2](#top) [dir](docs/)",
      "[gone](docs/missing.md) [bad](docs/guide.md#nope) [self](#nowhere)",
    ),
    "docs/guide.md": md("# Guide", "## Install", "[up](../README.md#top)"),
  };
  const exists = (f) => f in files || f === "docs";
  const problems = check(Object.keys(files), (f) => files[f], exists);
  assert.deepEqual(problems, [
    "README.md:3: docs/missing.md — no such file",
    "README.md:3: docs/guide.md#nope — no such heading",
    "README.md:3: #nowhere — no such heading",
  ]);
});

function gitRepo(files) {
  const root = mkdtempSync(path.join(tmpdir(), "verify-doc-links-"));
  for (const [file, text] of Object.entries(files)) {
    mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
    writeFileSync(path.join(root, file), text);
  }
  execFileSync("git", ["init", "-q"], { cwd: root });
  execFileSync("git", ["add", "."], { cwd: root });
  return root;
}

test("main exits 0 on a clean tree and 1 on a broken link", (t) => {
  t.mock.method(console, "log", () => {});
  const loud = t.mock.method(console, "error", () => {});
  const clean = gitRepo({ "a.md": "# A\n[self](#a)\n" });
  const dirty = gitRepo({ "a.md": "# A\n[gone](b.md)\n" });
  try {
    assert.equal(main(clean), 0);
    assert.equal(main(dirty), 1);
    assert.match(loud.mock.calls[0].arguments[0], /1 broken relative link/);
  } finally {
    rmSync(clean, { recursive: true, force: true });
    rmSync(dirty, { recursive: true, force: true });
  }
});

test("main checks a new document before it is staged (#3262)", (t) => {
  t.mock.method(console, "log", () => {});
  const loud = t.mock.method(console, "error", () => {});
  const root = gitRepo({ "a.md": "# A\n" });
  try {
    writeFileSync(path.join(root, "new.md"), "[x](gone.md)\n");
    assert.equal(main(root), 1);
    assert.match(loud.mock.calls[0].arguments[0], /new\.md:1: gone\.md/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("a repeated heading takes the first free suffix, as GitHub's slugger does", () => {
  const doc = md("## Setup", "## Setup", "## Setup-1");
  assert.deepEqual([...anchorsOf(doc)], ["setup", "setup-1", "setup-1-1"]);
});

test("reference definitions are checked like inline links", () => {
  const files = {
    "a.md": md(
      "See [the guide][guide] and [elsewhere][ext].",
      "",
      "[guide]: missing.md#install",
      "[ext]: https://example.com/x.md",
    ),
  };
  const problems = check(
    ["a.md"],
    (f) => files[f],
    (f) => f in files,
  );
  assert.deepEqual(problems, ["a.md:3: missing.md#install — no such file"]);
});

test("a longer fence holds shorter fence lines without closing", () => {
  const doc = md(
    "````md",
    "```",
    "[example](missing.md)",
    "```",
    "````",
    "[real](missing-too.md)",
  );
  assert.deepEqual(linksOf(doc), [["missing-too.md", 6]]);
});

test("underscore emphasis is dropped from a slug; literal underscores are kept", () => {
  const doc = md(
    "## What the walk-up does _not_ buy you",
    "## The `_meta` key and snake_case __names__",
  );
  assert.deepEqual(
    [...anchorsOf(doc)],
    ["what-the-walk-up-does-not-buy-you", "the-_meta-key-and-snake_case-names"],
  );
});

test("Setext, indented ATX and code-labelled link headings slug as GitHub does", () => {
  const doc = md(
    "Install",
    "=======",
    "",
    "  ## Configure",
    "",
    "## The [`runCli`](https://example.com/api) entry",
  );
  assert.deepEqual(
    [...anchorsOf(doc)],
    ["install", "configure", "the-runcli-entry"],
  );
});

test("an explicit id in a code span is an example; a real one matches exactly", () => {
  const files = {
    "a.md": md(
      'Use `<a id="removed-section"></a>` to add one.',
      '<a id="OAuth"></a>',
      "[gone](#removed-section) [ok](#OAuth)",
    ),
  };
  const problems = check(
    ["a.md"],
    (f) => files[f],
    (f) => f in files,
  );
  assert.deepEqual(problems, ["a.md:3: #removed-section — no such heading"]);
});

test("headingText is linear on a label of repeated backticks, and drops stray angle brackets", () => {
  const started = Date.now();
  headingText("[" + "``".repeat(5000));
  assert.ok(Date.now() - started < 1000);
  assert.equal(headingText("a <<b>> <script c"), "a  script c");
});
