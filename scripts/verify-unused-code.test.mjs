// Tests for the unused-code guard (#3214). The pass/fail decision is driven
// through an injected `run`, so the report and the exit status are covered
// without a real knip run over the repo; that run is the guard itself, in
// `validate:guards`. The production pass (#3279) is the exception: it is run
// for real over a small throwaway tree holding the committed `knip.jsonc`,
// because it depends on that file's `!` suffixes, and losing them would turn
// the pass into one that silently finds nothing. `knipBin` is checked against the root install, because a
// knip upgrade that moved its CLI would otherwise surface only as a guard that
// cannot start.
// Run via `npm run test:scripts`.
//
// ⚠️ Keep the filename exactly `verify-unused-code.test.mjs`: `node --test`
// silently skips a file its glob misses and still exits 0.

import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { KNIP_PASSES, REMEDY, knipBin, main } from "./verify-unused-code.mjs";

const repoRoot = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "..",
);

/** Run `main` with one scripted exit status per knip pass, in order. */
function capture(...statuses) {
  const out = [];
  const err = [];
  const runs = [];
  const code = main({
    root: "/repo",
    run: (root, args) => {
      runs.push({ root, args });
      return statuses[runs.length - 1];
    },
    log: (line) => out.push(line),
    error: (line) => err.push(line),
  });
  return { code, out, err, runs };
}

test("a clean knip run passes and says so", () => {
  const { code, out, err, runs } = capture(0, 0);
  assert.equal(code, 0);
  assert.match(out.join("\n"), /verify:unused-code — OK/);
  assert.deepEqual(err, []);
  assert.deepEqual(
    runs,
    KNIP_PASSES.map((args) => ({ root: "/repo", args })),
  );
});

test("a finding in either pass fails the guard and prints the remedy", () => {
  for (const statuses of [
    [1, 0],
    [0, 1],
    [1, 1],
  ]) {
    const { code, out, err, runs } = capture(...statuses);
    assert.equal(code, 1);
    assert.deepEqual(out, []);
    assert.equal(err.join("\n"), REMEDY);
    // A failing first pass must not hide what the second one finds.
    assert.equal(runs.length, 2);
  }
});

test("a knip crash (no exit status) fails rather than passing", () => {
  // `spawnSync` reports a signal-killed child with `status: null`; runKnip
  // maps that to 1, and anything non-zero must fail.
  assert.equal(capture(0, 2).code, 1);
});

test("the remedy names knip.jsonc and the reason an exception needs", () => {
  assert.match(REMEDY, /knip\.jsonc/);
  assert.match(REMEDY, /comment stating why/);
  assert.match(REMEDY, /@public/);
});

test("each run is uncached and quiet, so its result is the current tree's", () => {
  for (const args of KNIP_PASSES) {
    assert.ok(!args.includes("--cache"));
    assert.ok(args.includes("--no-progress"));
    assert.ok(args.includes("--no-config-hints"));
    assert.ok(Object.isFrozen(args));
  }
  assert.ok(Object.isFrozen(KNIP_PASSES));
});

test("the production pass reports a web module only its test and story import", () => {
  const root = mkdtempSync(path.join(tmpdir(), "unused-code-"));
  const write = (file, text) => {
    const target = path.join(root, file);
    mkdirSync(path.dirname(target), { recursive: true });
    writeFileSync(target, text);
  };
  const runPass = (args) => {
    const { status, stdout } = spawnSync(
      process.execPath,
      [knipBin(), ...args],
      { cwd: root, encoding: "utf8" },
    );
    return { status, stdout };
  };
  try {
    copyFileSync(
      path.join(repoRoot, "knip.jsonc"),
      path.join(root, "knip.jsonc"),
    );
    write("package.json", JSON.stringify({ name: "root", private: true }));
    write("clients/web/package.json", JSON.stringify({ name: "web" }));
    write("clients/web/src/main.tsx", 'import "./live";\n');
    write("clients/web/src/live.ts", "console.log(1);\n");
    write("clients/web/src/live.fixtures.ts", "export const f = 1;\n");
    write("clients/web/src/live.test.ts", 'import "./live.fixtures";\n');
    write("clients/web/src/test/setup.ts", "export const s = 1;\n");

    const production = KNIP_PASSES[1];
    const clean = runPass(production);
    assert.equal(clean.status, 0, clean.stdout);

    write("clients/web/src/Dead.tsx", "export const Dead = 1;\n");
    write("clients/web/src/Dead.test.tsx", 'import "./Dead";\n');
    write("clients/web/src/Dead.stories.tsx", 'import "./Dead";\n');
    const dirty = runPass(production);
    assert.equal(dirty.status, 1, dirty.stdout);
    assert.match(dirty.stdout, /Unused files \(1\)/);
    assert.match(dirty.stdout, /clients\/web\/src\/Dead\.tsx/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("knipBin resolves the root install's knip CLI", () => {
  const bin = knipBin();
  assert.match(bin, /knip[/\\]bin[/\\]knip\.js$/);
  assert.ok(existsSync(bin), `expected ${bin} to exist`);
});
