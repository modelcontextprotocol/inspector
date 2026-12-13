// Tests for the source-conventions guard (#3153). The per-check helpers are
// driven with inline sources; `main` against a throwaway git repo, so the file
// discovery and the exit status are covered too.
// Run via `npm run test:scripts`.

import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  check,
  hasHeader,
  main,
  recordGuardCopies,
  undescribedDisables,
  unexplainedVoids,
} from "./verify-source-conventions.mjs";

const src = (...lines) => lines.join("\n");

test("a header comment may follow a shebang and blank lines", () => {
  assert.equal(hasHeader("#!/usr/bin/env node\n\n/** What. */\nx;"), true);
  assert.equal(hasHeader("// What.\nx;"), true);
  assert.equal(hasHeader("\n"), true);
  assert.equal(hasHeader('import x from "y";\n/** late */'), false);
});

test("an eslint-disable directive needs a -- reason", () => {
  const text = src(
    "// eslint-disable-next-line no-console -- printing is the point",
    "// eslint-disable-next-line no-console",
    "/* eslint-disable no-undef */",
    "x; // eslint-disable-line no-console",
    "// eslint-enable no-console",
    "// mentions the eslint-disable-next-line directive in prose",
    "/** Or in a doc comment: `// eslint-disable-next-line x`. */",
    'const s = "// eslint-disable-next-line inside a string";',
    "y;",
  );
  assert.deepEqual(undescribedDisables("a.ts", text), [2, 3, 4]);
});

test("a bare void on a call is reported; a commented one is not", () => {
  const text = src(
    "async function f() {}",
    "void f();",
    "// void: a listener cannot await; f owns its failures.",
    "void f();",
    "// Any explanation counts, on the line above,",
    "// even across a block.",
    "void f();",
    "void f(); // or trailing on the same line",
    "// eslint-disable-next-line some-rule -- a directive alone is not a reason",
    "void f();",
  );
  assert.deepEqual(unexplainedVoids("a.ts", text), [2, 10]);
});

test("a chain that handles its own rejection needs no comment", () => {
  const text = src(
    "declare const p: Promise<void>;",
    "void p.catch(() => {});",
    "void p.then(() => {}, () => {});",
    "void p.catch(() => {}).finally(() => {});",
    "void (p.then(() => {}, () => {}));",
    "void p.then(() => {});",
    "void p.finally(() => {});",
  );
  assert.deepEqual(unexplainedVoids("a.ts", text), [6, 7]);
});

test("a void with no call in it is a plain discard, not a promise", () => {
  assert.deepEqual(unexplainedVoids("a.ts", "const a = 1;\nvoid a;\n"), []);
});

test("async IIFEs and voids in JSX are read through the TSX parser", () => {
  const text = src(
    "export const C = () => <button onClick={() => void go()} />;",
    "void (async () => {})();",
  );
  assert.deepEqual(unexplainedVoids("a.tsx", text), [1, 2]);
});

test("private isRecord-shaped guards are reported by name and line", () => {
  const text = src(
    "function isRecord(v: unknown) { return !!v; }",
    "const isPlainObject = (v: unknown) => !!v;",
    "const asRecord = function (v: unknown) { return v; };",
    "const isObject = true;",
    "function isRecordLike(v: unknown) { return !!v; }",
  );
  assert.deepEqual(recordGuardCopies("a.ts", text), [
    "isRecord:1",
    "isPlainObject:2",
    "asRecord:3",
  ]);
});

test("check scopes header and void to production sources, and allows the shared isRecord", () => {
  const files = {
    "core/a.ts": "void go();\n",
    "core/a.test.ts": "void go();\n",
    "clients/web/src/test/setup.ts": "void go();\n",
    "clients/tui/__tests__/x.tsx": "function isRecord() {}\n",
    "core/json/isRecord.ts": "/** Home. */\nexport function isRecord() {}\n",
    "clients/web/src/X.stories.tsx": "// eslint-disable-next-line x\n",
  };
  const problems = check(Object.keys(files), (f) => files[f]);
  assert.deepEqual(problems, {
    header: ["core/a.ts"],
    void: ["core/a.ts:1"],
    disable: ["clients/web/src/X.stories.tsx:1"],
    isRecord: ["clients/tui/__tests__/x.tsx (isRecord:1)"],
  });
});

function gitRepo(files) {
  const root = mkdtempSync(path.join(tmpdir(), "verify-conventions-"));
  for (const [file, text] of Object.entries(files)) {
    mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
    writeFileSync(path.join(root, file), text);
  }
  execFileSync("git", ["init", "-q"], { cwd: root });
  execFileSync("git", ["add", "."], { cwd: root });
  return root;
}

test("main exits 0 on a clean tree and 1 on a finding", (t) => {
  const quiet = t.mock.method(console, "log", () => {});
  const loud = t.mock.method(console, "error", () => {});
  const clean = gitRepo({ "core/a.ts": "/** Header. */\nexport {};\n" });
  const dirty = gitRepo({ "core/a.ts": "export {};\n", "README.md": "x" });
  try {
    assert.equal(main(clean), 0);
    assert.equal(main(dirty), 1);
    assert.match(loud.mock.calls[0].arguments[0], /header: 1 finding/);
    assert.equal(quiet.mock.callCount(), 1);
  } finally {
    rmSync(clean, { recursive: true, force: true });
    rmSync(dirty, { recursive: true, force: true });
  }
});

test("main checks a new file before it is staged, and skips a deleted one (#3262)", (t) => {
  t.mock.method(console, "log", () => {});
  const loud = t.mock.method(console, "error", () => {});
  const headed = "/** Header. */\nexport {};\n";
  const root = gitRepo({
    ".gitignore": "build\n",
    "core/a.ts": headed,
    "core/gone.ts": headed,
  });
  try {
    // Deleted without `git rm`: still in the index, with nothing to read.
    rmSync(path.join(root, "core/gone.ts"));
    mkdirSync(path.join(root, "build"));
    writeFileSync(path.join(root, "build/out.js"), "export {};\n");
    assert.equal(main(root), 0);
    writeFileSync(path.join(root, "core/new.ts"), "export {};\n");
    assert.equal(main(root), 1);
    assert.match(
      loud.mock.calls[0].arguments[0],
      /header: 1 finding[^]*core\/new\.ts/,
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("a // inside a string on the void's line is not a comment", () => {
  const text = src(
    'void fetch("https://example.com");',
    'void fetch("https://example.com"); // void: fire-and-forget beacon',
  );
  assert.deepEqual(unexplainedVoids("a.ts", text), [1]);
});

test("a block-form eslint directive is not an explanation either", () => {
  const text = src(
    "/* eslint-disable-next-line no-console -- existing waiver */",
    "void go();",
    "void go(); /* eslint-disable-line no-console -- existing waiver */",
  );
  assert.deepEqual(unexplainedVoids("a.ts", text), [2, 3]);
});
