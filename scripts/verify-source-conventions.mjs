#!/usr/bin/env node
// Guard: four AGENTS.md source conventions that a sweep kept finding broken
// because nothing checked them (#3153, closing out the #3140 housekeeping
// tracker). Each one is a rule about the SOURCE TEXT — a comment that must be
// present, a helper that must not be re-declared — so it is read out of the
// source rather than asserted at runtime; AGENTS.md's "assert at runtime" rule
// is about what code does, and none of these is.
//
//   header   Every first-party source file opens with a header comment
//            (AGENTS.md "Project Structure"). #3149 found ~440 files without
//            one; the rule postdated them and no guard read it. Tests, stories
//            and `.d.ts` stubs are out of scope, as they were for that sweep.
//
//   void     A `void` that discards a promise carries a comment, on its line or
//            directly above it, saying why the promise may be dropped (AGENTS.md
//            "NEVER leave a promise floating"). #1959 enabled
//            `no-floating-promises` by prefixing existing calls with `void`, and
//            the "say which case" half stayed prose that no lint rule can see;
//            #3147 found 43 bare sites. This catches the BARE `void` only:
//            whether the comment names the right case — the callee owns its
//            failures, or the caller genuinely cannot await — is a review
//            question no scan can answer, so any comment passes (an
//            `eslint-disable` directive alone does not count). A chain that
//            handles its own rejection (`.catch(…)`, `.then(ok, fail)`, either
//            followed by `.finally(…)`) is exempt, and a non-promise discard
//            (`void name;`) has no call in it and is not matched. Production
//            sources only: tests drive promises by hand in ways the rule was
//            never about.
//
//   disable  Every `eslint-disable` directive carries a `-- reason` (AGENTS.md
//            "Lint has no warning tier"). #3147 found two without one.
//
//   isRecord The "non-null, non-array object" guard lives once, in
//            `core/json/isRecord.ts`. #3145 removed 16 private copies under
//            four names; one more (`core/auth/dpop.ts`) landed while that PR
//            was open. A function declared under one of those names anywhere
//            else fails, except the two look-alikes that accept arrays and so
//            mean something else (named in `core/json/isRecord.ts`'s header).

import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import ts from "typescript";

const repoRoot = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "..",
);

const SOURCE = /\.(?:ts|tsx|mts|cts|js|mjs|cjs)$/;
const DECLARATION = /\.d\.[cm]?ts$/;
// Tests, stories and test infrastructure: out of scope for `header` and `void`.
const TEST_LIKE =
  /(?:^|\/)(?:__tests__|test)\/|\.(?:test|spec|stories)\.[cm]?[jt]sx?$/;

const RECORD_GUARD_NAMES = new Set([
  "isRecord",
  "isObject",
  "isPlainObject",
  "asRecord",
]);
// The shared home, and the two look-alikes `core/json/isRecord.ts` documents.
const RECORD_GUARD_ALLOWED = new Set([
  "core/json/isRecord.ts",
  "core/json/xMcpHeader.ts",
  "clients/web/src/lib/aceFontMetricsObserver.ts",
]);

const COMMENT_LINE = /^\s*(?:\/\/|\/\*|\*)/;
const DIRECTIVE_ONLY = /^\s*(?:\/\/|\/\*)\s*eslint-(?:disable|enable)/;
const DISABLE_DIRECTIVE =
  /^(?:\/\/|\/\*)\s*eslint-disable(?:-next-line|-line)?(?=[\s*]|$)/;

/** First-party source files git tracks (build output is gitignored). */
export function trackedSources(root = repoRoot) {
  return execFileSync("git", ["ls-files", "-z"], {
    cwd: root,
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
  })
    .split("\0")
    .filter((f) => SOURCE.test(f) && !DECLARATION.test(f));
}

/** Whether the file's first non-blank, non-shebang line is a comment. */
export function hasHeader(text) {
  for (const line of text.split("\n")) {
    if (/^\s*$/.test(line) || line.startsWith("#!")) continue;
    return COMMENT_LINE.test(line);
  }
  return true; // an empty file has nothing to describe
}

function scriptKind(file) {
  if (file.endsWith(".tsx")) return ts.ScriptKind.TSX;
  if (/\.[cm]?js$/.test(file)) return ts.ScriptKind.JS;
  return ts.ScriptKind.TS;
}

function parse(file, text) {
  return ts.createSourceFile(
    file,
    text,
    ts.ScriptTarget.Latest,
    true,
    scriptKind(file),
  );
}

/** Every comment in the file, read off the syntax tree (so never a string). */
function comments(source) {
  const text = source.getFullText();
  const seen = new Map();
  const collect = (ranges) => {
    for (const r of ranges ?? []) seen.set(r.pos, r);
  };
  const visit = (node) => {
    collect(ts.getLeadingCommentRanges(text, node.getFullStart()));
    collect(ts.getTrailingCommentRanges(text, node.getEnd()));
    ts.forEachChild(node, visit);
  };
  visit(source);
  collect(
    ts.getLeadingCommentRanges(text, source.endOfFileToken.getFullStart()),
  );
  return [...seen.values()].map((r) => ({
    text: text.slice(r.pos, r.end),
    line: source.getLineAndCharacterOfPosition(r.pos).line + 1,
  }));
}

/**
 * `eslint-disable` directives with no `-- reason`, as 1-based line numbers.
 * Only a comment that IS a directive counts: one that mentions a directive in
 * prose, or a directive spelled inside a string, does not.
 */
export function undescribedDisables(file, text) {
  return comments(parse(file, text))
    .filter((c) => DISABLE_DIRECTIVE.test(c.text) && !c.text.includes(" -- "))
    .map((c) => c.line)
    .sort((a, b) => a - b);
}

function unwrap(node) {
  let n = node;
  while (ts.isParenthesizedExpression(n)) n = n.expression;
  return n;
}

function containsCall(node) {
  if (ts.isCallExpression(node) || ts.isNewExpression(node)) return true;
  return ts.forEachChild(node, containsCall) ?? false;
}

/**
 * A chain that handles its own rejection: it ends in `.catch(…)` or in a
 * two-handler `.then(ok, fail)`, or a `.finally(…)` follows one of those.
 */
export function handlesRejection(node) {
  const n = unwrap(node);
  if (!ts.isCallExpression(n) || !ts.isPropertyAccessExpression(n.expression))
    return false;
  const method = n.expression.name.text;
  if (method === "catch") return true;
  if (method === "then") return n.arguments.length >= 2;
  if (method === "finally") return handlesRejection(n.expression.expression);
  return false;
}

/**
 * `void <promise>` sites with no comment on the same line or directly above
 * it, as 1-based line numbers. A directive-only comment
 * (`// eslint-disable-next-line …`) is skipped over, not counted.
 */
export function unexplainedVoids(file, text) {
  const source = parse(file, text);
  const lines = text.split("\n");
  const found = [];
  // Lines (0-based) holding a real comment that is not a bare directive,
  // read off the syntax tree so a `//` inside a string (a URL) never counts.
  const commented = new Set(
    comments(source)
      .filter((c) => !DIRECTIVE_ONLY.test(c.text))
      .map((c) => c.line - 1),
  );
  const explained = (line) => {
    if (commented.has(line)) return true;
    for (let i = line - 1; i >= 0 && COMMENT_LINE.test(lines[i]); i--)
      if (!DIRECTIVE_ONLY.test(lines[i])) return true;
    return false;
  };
  const visit = (node) => {
    if (
      ts.isVoidExpression(node) &&
      containsCall(node.expression) &&
      !handlesRejection(node.expression)
    ) {
      const { line } = source.getLineAndCharacterOfPosition(node.getStart());
      if (!explained(line)) found.push(line + 1);
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return found;
}

/** Declarations of a private `isRecord`-shaped guard, as `name:line`. */
export function recordGuardCopies(file, text) {
  const source = parse(file, text);
  const found = [];
  const report = (nameNode) => {
    const { line } = source.getLineAndCharacterOfPosition(nameNode.getStart());
    found.push(`${nameNode.text}:${line + 1}`);
  };
  const visit = (node) => {
    if (
      ts.isFunctionDeclaration(node) &&
      node.name &&
      RECORD_GUARD_NAMES.has(node.name.text)
    )
      report(node.name);
    if (
      ts.isVariableDeclaration(node) &&
      ts.isIdentifier(node.name) &&
      RECORD_GUARD_NAMES.has(node.name.text) &&
      node.initializer &&
      (ts.isArrowFunction(node.initializer) ||
        ts.isFunctionExpression(node.initializer))
    )
      report(node.name);
    ts.forEachChild(node, visit);
  };
  visit(source);
  return found;
}

/** Run every check over `files`, reading each through `read`. */
export function check(files, read) {
  const problems = { header: [], void: [], disable: [], isRecord: [] };
  for (const file of files) {
    const text = read(file);
    const production = !TEST_LIKE.test(file);
    if (production && !hasHeader(text)) problems.header.push(file);
    if (/eslint-disable/.test(text))
      for (const line of undescribedDisables(file, text))
        problems.disable.push(`${file}:${line}`);
    if (production && /\bvoid\b/.test(text))
      for (const line of unexplainedVoids(file, text))
        problems.void.push(`${file}:${line}`);
    if (!RECORD_GUARD_ALLOWED.has(file) && /\b(?:is|as)[A-Z]\w*/.test(text))
      for (const at of recordGuardCopies(file, text))
        problems.isRecord.push(`${file} (${at})`);
  }
  return problems;
}

const HINTS = {
  header:
    "open the file with a `/** … */` (or `//`) header stating what it owns and why (AGENTS.md, Project Structure)",
  void: "add a `// void: <which allowed case>` comment directly above (AGENTS.md, NEVER leave a promise floating), or give the promise a `.catch(…)`",
  disable:
    "add `-- <one-line reason>` to the directive (AGENTS.md, Lint has no warning tier)",
  isRecord:
    "import `isRecord` from `core/json/isRecord.ts` instead of declaring a private copy",
};

export function main(root = repoRoot) {
  const files = trackedSources(root);
  const problems = check(files, (f) =>
    readFileSync(path.join(root, f), "utf8"),
  );
  const failing = Object.entries(problems).filter(([, list]) => list.length);
  if (failing.length > 0) {
    for (const [name, list] of failing)
      console.error(
        `verify:source-conventions — ${name}: ${list.length} finding(s); ${HINTS[name]}\n` +
          list.map((l) => `  ${l}`).join("\n"),
      );
    return 1;
  }
  console.log(
    `verify:source-conventions — OK (${files.length} files; header, void, disable and isRecord checks clean)`,
  );
  return 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href)
  process.exit(main());
