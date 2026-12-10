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
// Read out of the source text, like the other `verify:*` guards about what a
// file says rather than what it does. `App.css` is parsed only as far as
// selectors and custom-property names, which is all these checks need.

import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const repoRoot = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "..",
);

const WEB = "clients/web";
const APP_CSS = `${WEB}/src/App.css`;
const THEME_DIR = `${WEB}/src/theme/`;
const MANTINE_RESOLVER = `${WEB}/src/theme/cssVariables.ts`;
const TEST_LIKE = /(?:^|\/)test\/|\.(?:test|spec|stories)\.tsx?$/;

/** Remove `/* … *\/` blocks and `//` line comments, keeping line count. */
export function stripComments(text) {
  return text
    .replace(/\/\*[\s\S]*?\*\//g, (m) => m.replace(/[^\n]/g, " "))
    .replace(/(^|[^:"'`])\/\/.*$/gm, "$1");
}

/** The body of each `classNames: …` member, found by brace matching. */
function classNamesBodies(source) {
  const bodies = [];
  const re = /\bclassNames\s*:/g;
  let m;
  while ((m = re.exec(source))) {
    const open = source.indexOf("{", m.index);
    if (open < 0) break;
    let depth = 0;
    let i = open;
    for (; i < source.length; i++) {
      if (source[i] === "{") depth++;
      else if (source[i] === "}" && --depth === 0) break;
    }
    bodies.push(source.slice(open, i + 1));
    re.lastIndex = i;
  }
  return bodies;
}

/** Class names a theme file's `classNames` callbacks assign (`slot: "class"`). */
export function themeClassNames(source) {
  const names = new Set();
  for (const body of classNamesBodies(stripComments(source)))
    for (const m of body.matchAll(
      /\b\w+\s*:\s*["']([\w-]+(?:\s+[\w-]+)*)["']/g,
    ))
      for (const name of m[1].split(/\s+/)) names.add(name);
  return names;
}

/** Class names `App.css` has a selector for. */
export function cssClassSelectors(css) {
  const names = new Set();
  for (const m of stripCssComments(css).matchAll(/\.(-?[_a-zA-Z][\w-]*)/g))
    names.add(m[1]);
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
 * `--inspector-*` names a TypeScript source mentions in code. Any mention
 * counts, not only `var(…)`: the MCP Apps host context maps tokens by bare
 * name and resolves them itself (`AppRenderer/hostContext.ts`).
 */
export function sourceReadTokens(source) {
  return new Set(
    [...stripComments(source).matchAll(/(--inspector-[\w-]*\w)/g)].map(
      (m) => m[1],
    ),
  );
}

/**
 * Fixed Mantine color references and `light-dark(` in a TypeScript source, as
 * 1-based line numbers. A string built from `${…}` interpolation is the
 * parametric case and is skipped.
 */
export function fixedMantineColors(source) {
  const lines = [];
  stripComments(source)
    .split("\n")
    .forEach((line, i) => {
      for (const m of line.matchAll(/(["'`])((?:\\.|(?!\1).)*)\1/g)) {
        const literal = m[2];
        if (literal.includes("${")) continue;
        if (/var\(\s*--mantine-color-|light-dark\(/.test(literal)) {
          lines.push(i + 1);
          break;
        }
      }
    });
  return lines;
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
      for (const token of sourceReadTokens(source)) used.add(token);
    if (file.startsWith(THEME_DIR) && !TEST_LIKE.test(file))
      for (const name of themeClassNames(source))
        if (!selectors.has(name)) problems.classNames.push(`${file}: .${name}`);
    if (!TEST_LIKE.test(file) && file !== MANTINE_RESOLVER)
      for (const line of fixedMantineColors(source))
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
