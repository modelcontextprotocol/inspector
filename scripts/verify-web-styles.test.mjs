// Tests for the web styling-layer guard (#3153). The parsers are driven with
// inline sources, `check` with an in-memory tree, and `main` against a
// throwaway git repo so the file discovery and the exit status are covered.
// Run via `npm run test:scripts`.

import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  check,
  cssClassSelectors,
  declaredTokens,
  fixedMantineColors,
  main,
  sourceReadTokens,
  themeClassNames,
} from "./verify-web-styles.mjs";

const src = (...lines) => lines.join("\n");

test("themeClassNames reads the classes a classNames callback assigns", () => {
  const theme = src(
    "export const ThemeX = X.extend({",
    "  classNames: (_theme, props) => {",
    '    // a comment naming "not-a-class" is ignored',
    '    if (props.variant === "a") return { root: "alpha", label: "beta gamma" };',
    "    return {};",
    "  },",
    '  styles: () => ({ root: { display: "block" } }),',
    "});",
  );
  assert.deepEqual([...themeClassNames(theme)].sort(), [
    "alpha",
    "beta",
    "gamma",
  ]);
});

test("cssClassSelectors and declaredTokens read App.css, comments aside", () => {
  const css = src(
    "/* .commented-out { } --inspector-ghost: red; */",
    ":root { --inspector-a: red; --inspector-b: var(--inspector-a); }",
    ".alpha:hover > .beta p { color: var(--inspector-a); }",
  );
  assert.deepEqual([...cssClassSelectors(css)].sort(), ["alpha", "beta"]);
  assert.deepEqual([...declaredTokens(css)].sort(), [
    "--inspector-a",
    "--inspector-b",
  ]);
});

test("sourceReadTokens counts any code mention, not comments", () => {
  const source = src(
    '// "--inspector-commented" in a comment',
    'const a = "var(--inspector-a)";',
    'const map = { "--color-x": "--inspector-b" };',
  );
  assert.deepEqual([...sourceReadTokens(source)].sort(), [
    "--inspector-a",
    "--inspector-b",
  ]);
});

test("fixedMantineColors flags fixed references and light-dark, not parametric ones", () => {
  const source = src(
    'const a = { bg: "var(--mantine-color-body)" };',
    "const b = `light-dark(var(--mantine-color-red-1), red)`;",
    "const c = `var(--mantine-color-${color}-6)`;",
    "// var(--mantine-color-gray-3) in a comment",
    'const d = "var(--inspector-surface-base)";',
    "const e = 'light-dark(a, b)';",
  );
  assert.deepEqual(fixedMantineColors(source), [1, 2, 6]);
});

const APP_CSS = "clients/web/src/App.css";

test("check reports every drift and honors the exemptions", () => {
  const files = {
    [APP_CSS]: src(
      ":root { --inspector-used: red; --inspector-orphan: red; --inspector-by-name: red; --inspector-test-only: red; }",
      ".kept { color: var(--inspector-used); }",
    ),
    "clients/web/src/theme/Paper.ts":
      'Paper.extend({ classNames: () => ({ root: "kept", inner: "gone" }) });',
    "clients/web/src/theme/cssVariables.ts":
      'const v = { "--mantine-color-body": "var(--mantine-color-dark-9)" };',
    "clients/web/src/components/A.tsx": src(
      'const map = { "--color-x": "--inspector-by-name" };',
      'const bg = "var(--mantine-color-body)";',
    ),
    "clients/web/src/components/A.test.tsx": src(
      'const t = "var(--inspector-test-only)";',
      'const bg = "light-dark(a, b)";',
    ),
  };
  const problems = check(
    Object.keys(files).filter((f) => f !== APP_CSS),
    (f) => files[f],
  );
  assert.deepEqual(problems, {
    classNames: ["clients/web/src/theme/Paper.ts: .gone"],
    tokens: ["--inspector-orphan", "--inspector-test-only"],
    mantine: ["clients/web/src/components/A.tsx:2"],
  });
});

function gitRepo(files) {
  const root = mkdtempSync(path.join(tmpdir(), "verify-web-styles-"));
  for (const [file, text] of Object.entries(files)) {
    mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
    writeFileSync(path.join(root, file), text);
  }
  execFileSync("git", ["init", "-q"], { cwd: root });
  execFileSync("git", ["add", "."], { cwd: root });
  return root;
}

test("main exits 0 on a clean tree and 1 on a finding", (t) => {
  t.mock.method(console, "log", () => {});
  const loud = t.mock.method(console, "error", () => {});
  const clean = gitRepo({
    [APP_CSS]: ":root { --inspector-a: red; }",
    "clients/web/src/A.tsx": 'const a = "var(--inspector-a)";',
  });
  const dirty = gitRepo({
    [APP_CSS]: ":root { --inspector-a: red; }",
    "clients/web/src/A.tsx": "export {};",
  });
  try {
    assert.equal(main(clean), 0);
    assert.equal(main(dirty), 1);
    assert.match(loud.mock.calls[0].arguments[0], /tokens: 1 finding/);
  } finally {
    rmSync(clean, { recursive: true, force: true });
    rmSync(dirty, { recursive: true, force: true });
  }
});

test("main checks a new file before it is staged (#3262)", (t) => {
  t.mock.method(console, "log", () => {});
  const loud = t.mock.method(console, "error", () => {});
  const root = gitRepo({
    [APP_CSS]: ":root { --inspector-a: red; }",
    "clients/web/src/A.tsx": 'const a = "var(--inspector-a)";',
  });
  try {
    writeFileSync(
      path.join(root, "clients/web/src/New.tsx"),
      'const c = "var(--mantine-color-body)";',
    );
    assert.equal(main(root), 1);
    assert.match(
      loud.mock.calls[0].arguments[0],
      /mantine: 1 finding[^]*New\.tsx/,
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("a destructured classNames parameter does not hide the classes it assigns", () => {
  const theme = src(
    "export const ThemeX = X.extend({",
    '  classNames: (_theme, { variant = "plain" }) =>',
    '    variant === "a" ? { root: "missing-rule" } : {},',
    "});",
  );
  assert.deepEqual([...themeClassNames(theme)], ["missing-rule"]);
});

test("a // inside a string does not hide the token after it", () => {
  const source =
    'const bg = "url(//cdn.example/bg.png) var(--inspector-used)";\n';
  assert.deepEqual([...sourceReadTokens(source)], ["--inspector-used"]);
});

test("multiline and partly interpolated templates are still checked", () => {
  const source = src(
    "const a = `",
    "  var(--mantine-color-body)",
    "`;",
    "const b = `${width}px solid var(--mantine-color-red-6)`;",
    "const c = `light-dark(var(--mantine-color-${c}-light), var(--mantine-color-${c}-filled))`;",
  );
  assert.deepEqual(fixedMantineColors(source), [1, 4]);
});

test("a class-like string in a declaration value is not a selector", () => {
  const css = src(
    '.kept::before { content: ".removed"; background: url(a.b/x.png); }',
    "@media (max-width: 40em) { .narrow { width: 1.5rem; } }",
  );
  assert.deepEqual([...cssClassSelectors(css)].sort(), ["kept", "narrow"]);
});
