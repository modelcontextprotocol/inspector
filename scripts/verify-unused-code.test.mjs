// Tests for the unused-code guard (#3214). The pass/fail decision is driven
// through an injected `run`, so the report and the exit status are covered
// without a real knip run; the real run is the guard itself, in
// `validate:guards`. `knipBin` is checked against the root install, because a
// knip upgrade that moved its CLI would otherwise surface only as a guard that
// cannot start.
// Run via `npm run test:scripts`.
//
// ⚠️ Keep the filename exactly `verify-unused-code.test.mjs`: `node --test`
// silently skips a file its glob misses and still exits 0.

import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { KNIP_ARGS, REMEDY, knipBin, main } from "./verify-unused-code.mjs";

function capture(status) {
  const out = [];
  const err = [];
  const roots = [];
  const code = main({
    root: "/repo",
    run: (root) => {
      roots.push(root);
      return status;
    },
    log: (line) => out.push(line),
    error: (line) => err.push(line),
  });
  return { code, out, err, roots };
}

test("a clean knip run passes and says so", () => {
  const { code, out, err, roots } = capture(0);
  assert.equal(code, 0);
  assert.match(out.join("\n"), /verify:unused-code — OK/);
  assert.deepEqual(err, []);
  assert.deepEqual(roots, ["/repo"]);
});

test("any finding fails the guard and prints the remedy", () => {
  const { code, out, err } = capture(1);
  assert.equal(code, 1);
  assert.deepEqual(out, []);
  assert.equal(err.join("\n"), REMEDY);
});

test("a knip crash (no exit status) fails rather than passing", () => {
  // `spawnSync` reports a signal-killed child with `status: null`; runKnip
  // maps that to 1, and anything non-zero must fail.
  assert.equal(capture(2).code, 1);
});

test("the remedy names knip.jsonc and the reason an exception needs", () => {
  assert.match(REMEDY, /knip\.jsonc/);
  assert.match(REMEDY, /comment stating why/);
  assert.match(REMEDY, /@public/);
});

test("the run is uncached and quiet, so its result is the current tree's", () => {
  assert.ok(!KNIP_ARGS.includes("--cache"));
  assert.ok(KNIP_ARGS.includes("--no-progress"));
  assert.ok(KNIP_ARGS.includes("--no-config-hints"));
  assert.ok(Object.isFrozen(KNIP_ARGS));
});

test("knipBin resolves the root install's knip CLI", () => {
  const bin = knipBin();
  assert.match(bin, /knip[/\\]bin[/\\]knip\.js$/);
  assert.ok(existsSync(bin), `expected ${bin} to exist`);
});
