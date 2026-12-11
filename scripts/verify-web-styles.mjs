#!/usr/bin/env node
// Guard: the web client's styling layers stay connected (#3153, closing out the
// #3140 housekeeping tracker). Three checks, each a drift the #3142 and #3143
// sweeps found by hand and nothing had been reporting:
//
//   classNames  Every class a `src/theme/*.ts` `classNames` callback assigns has
//               a rule in `App.css`. #3142 found two (`paper-code`,
//               `card-responsive`) whose rule had been deleted or moved into
//               `styles` while the assignment stayed behind — dead, and
//               invisible, because a class with no rule renders nothing.
//
//   tokens      Every `--inspector-*` custom property `App.css` declares is read
//               somewhere: a `var(--inspector-…)` in App.css, or any mention in
//               the web client's non-test TypeScript (the MCP Apps host context
//               maps tokens by bare name).
//               #3143 deleted twelve tokens nothing read; no check notices an
//               unused custom property, so the set only grows.
//
//   mantine     No fixed `var(--mantine-color-…)` reference and no `light-dark(`
//               in the web client's TypeScript. AGENTS.md routes colors through
//               `--inspector-*` tokens; #3143 found the same per-scheme contrast
//               fix written in place across seven files, and "a `light-dark()`
//               in a prop" was the tell. A reference built from a caller's color
//               name (`var(--mantine-color-${c}-6)`) is the legitimate parametric
//               case and is not matched; `src/theme/cssVariables.ts` is Mantine's
//               own variable resolver, the one TypeScript file whose job is to
//               define them, and is exempt. Comments are not code.
//
// Read out of the source with the TypeScript parser (literals and comments
// are never confused), like the other `verify:*` guards about what a file
// says rather than what it does. `App.css` is parsed only as far as
// selectors and custom-property names, which is all these checks need.

import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import ts from "typescript";

const repoRoot = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "..",
);

const WEB = "clients/web";
const APP_CSS = `${WEB}/src/App.css`;
const THEME_DIR = `${WEB}/src/theme/`;
const MANTINE_RESOLVER = `${WEB}/src/theme/cssVariables.ts`;
const TEST_LIKE = /(?:^|\/)test\/|\.(?:test|spec|stories)\.tsx?$/;

function parse(file, text) {
  return ts.createSourceFile(
    file,
    text,
    ts.ScriptTarget.Latest,
    true,
    file.endsWith(".tsx") ? ts.ScriptKind.TSX : ts.ScriptKind.TS,
  );
}

/**
 * Every string-ish literal in a source, read off the syntax tree (so never a
 * comment): each piece is one run of literal text, and a template's pieces are
 * its head and the text between interpolations, so `${…}` splits them.
 */
function literalPieces(source) {
  const pieces = [];
  const add = (node, text) =>
    pieces.push({
      text,
      line: source.getLineAndCharacterOfPosition(node.getStart()).line + 1,
    });
  const visit = (node) => {
    if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node))
      add(node, node.text);
    else if (ts.isTemplateExpression(node)) {
      add(node.head, node.head.text);
      for (const span of node.templateSpans)
        add(span.literal, span.literal.text);
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return pieces;
}

/** Class names a theme file's `classNames` callbacks assign (`slot: "class"`). */
export function themeClassNames(source, file = "theme.ts") {
  const names = new Set();
  const collect = (node) => {
    if (
      ts.isPropertyAssignment(node) &&
      (ts.isStringLiteral(node.initializer) ||
        ts.isNoSubstitutionTemplateLiteral(node.initializer))
    )
      for (const name of node.initializer.text.split(/\s+/).filter(Boolean))
        names.add(name);
    ts.forEachChild(node, collect);
  };
  const visit = (node) => {
    if (
      (ts.isPropertyAssignment(node) || ts.isMethodDeclaration(node)) &&
      node.name &&
      ts.isIdentifier(node.name) &&
      node.name.text === "classNames"
    ) {
      const fn = ts.isPropertyAssignment(node) ? node.initializer : node;
      // Only the body: a parameter default or destructuring is not a class.
      if (fn.body) collect(fn.body);
      else collect(fn);
      return;
    }
    ts.forEachChild(node, visit);
  };
  visit(parse(file, source));
  return names;
}

/**
 * Class names `App.css` has a selector for. Strings and declaration bodies
 * are removed first, so a `.name` inside a value (`content: ".x"`) or a
 * `url(…)` is never read as a selector.
 */
export function cssClassSelectors(css) {
  let text = stripCssComments(css).replace(
    /"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'/g,
    '""',
  );
  // Innermost blocks are declarations; at-rule blocks (`@media`) keep their
  // nested selectors because only brace-free bodies are emptied.
  text = text.replace(/\{[^{}]*\}/g, "{}");
  const names = new Set();
  for (const m of text.matchAll(/\.(-?[_a-zA-Z][\w-]*)/g)) names.add(m[1]);
  return names;
}

function stripCssComments(css) {
  return css.replace(/\/\*[\s\S]*?\*\//g, "");
}

/** `--inspector-*` properties `App.css` declares. */
export function declaredTokens(css) {
  return new Set(
    [...stripCssComments(css).matchAll(/(--inspector-[\w-]+)\s*:/g)].map(
      (m) => m[1],
    ),
  );
}

/** `--inspector-*` properties read through `var(…)` in CSS. */
export function cssReadTokens(css) {
  return new Set(
    [...css.matchAll(/var\(\s*(--inspector-[\w-]+)/g)].map((m) => m[1]),
  );
}

/**
 * `--inspector-*` names a TypeScript source's literals mention. Any mention
 * counts, not only `var(…)`: the MCP Apps host context maps tokens by bare
 * name and resolves them itself (`AppRenderer/hostContext.ts`).
 */
export function sourceReadTokens(source, file = "source.ts") {
  const tokens = new Set();
  for (const { text } of literalPieces(parse(file, source)))
    for (const m of text.matchAll(/(--inspector-[\w-]*\w)/g)) tokens.add(m[1]);
  return tokens;
}

// A complete reference inside one literal piece is fixed: an interpolated
// color name splits the reference across pieces, so it never matches whole.
const FIXED_MANTINE = /var\(\s*--mantine-color-[\w-]+\s*\)/;
const FIXED_LIGHT_DARK = /light-dark\([^()]*(?:\([^()]*\)[^()]*)*\)/;

/**
 * Fixed Mantine color references and `light-dark(…)` in a TypeScript source,
 * as 1-based line numbers. Each literal piece is checked on its own, so a
 * fixed reference beside an unrelated interpolation (`${w}px solid var(…)`)
 * is still found, while one built from `${c}` is the parametric case.
 */
export function fixedMantineColors(source, file = "source.ts") {
  const lines = new Set();
  for (const { text, line } of literalPieces(parse(file, source)))
    if (FIXED_MANTINE.test(text) || FIXED_LIGHT_DARK.test(text))
      lines.add(line);
  return [...lines].sort((a, b) => a - b);
}

export function check(files, read) {
  const css = read(APP_CSS);
  const selectors = cssClassSelectors(css);
  const problems = { classNames: [], tokens: [], mantine: [] };
  const used = cssReadTokens(stripCssComments(css));
  for (const file of files) {
    const source = read(file);
    // A token read only by a test or a story is still unused by the app.
    if (!TEST_LIKE.test(file))
      for (const token of sourceReadTokens(source, file)) used.add(token);
    if (file.startsWith(THEME_DIR) && !TEST_LIKE.test(file))
      for (const name of themeClassNames(source, file))
        if (!selectors.has(name)) problems.classNames.push(`${file}: .${name}`);
    if (!TEST_LIKE.test(file) && file !== MANTINE_RESOLVER)
      for (const line of fixedMantineColors(source, file))
        problems.mantine.push(`${file}:${line}`);
  }
  for (const token of declaredTokens(css))
    if (!used.has(token)) problems.tokens.push(token);
  return problems;
}

const HINTS = {
  classNames:
    "a theme `classNames` entry assigns a class App.css has no rule for — delete the entry, or restore the rule",
  tokens:
    "an `--inspector-*` token in App.css is read nowhere — delete it (both scheme blocks), or use it",
  mantine:
    "a fixed Mantine color variable or `light-dark()` outside App.css — add an `--inspector-*` token to App.css `:root` and use `var(--inspector-…)`",
};

export function main(root = repoRoot) {
  const files = execFileSync("git", ["ls-files", "-z", WEB], {
    cwd: root,
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
  })
    .split("\0")
    .filter((f) => /\.tsx?$/.test(f) && !/\.d\.ts$/.test(f));
  const problems = check(files, (f) =>
    readFileSync(path.join(root, f), "utf8"),
  );
  const failing = Object.entries(problems).filter(([, list]) => list.length);
  if (failing.length > 0) {
    for (const [name, list] of failing)
      console.error(
        `verify:web-styles — ${name}: ${list.length} finding(s); ${HINTS[name]}\n` +
          list.map((l) => `  ${l}`).join("\n"),
      );
    return 1;
  }
  console.log(
    `verify:web-styles — OK (${files.length} files; theme classNames, --inspector-* tokens and Mantine color references clean)`,
  );
  return 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href)
  process.exit(main());
