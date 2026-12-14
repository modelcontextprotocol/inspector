#!/usr/bin/env node
// Guard: no unused code (#3214).
//
// The #3151 dead-code sweep found four kinds of unused code that no check
// reported: exports only their own file reads, barrels re-exporting far more
// than anything imports through them, dependencies declared with no importer
// (or imported with no declaration), and files nothing reaches. It cleared
// them with a throwaway `knip` run; this makes that run a committed guard, so
// they cannot return. The config, and the reason for every exception in it,
// is `knip.jsonc` at the repo root.
//
// Offline and deterministic: knip reads the source, the manifests and the
// installed `node_modules`, and never the network. `--cache` stays off so a
// stale cache cannot answer for the current tree.
//
// Two passes. The first reads everything, tests and stories included. The
// second (#3279) is knip's `--production` mode over `clients/web`, files only:
// it starts from the production entries, so it catches the module nothing live
// imports but whose own test and story keep it "used" in the first pass. Web
// only, because that is where the class occurs (a component kept alive by its
// story); files only, because an export a test reads is a deliberate test seam
// here, not dead code. Both passes always run, so one report names everything.
//
// Configuration hints are suppressed. The one knip emits on this tree is
// informational and has no fix in a JSON config: Storybook's `stories` glob
// names `src/**/*.mdx`, web has no MDX file, and knip reports that it would
// not follow MDX imports. A hint that is always printed and never acted on is
// noise in the one channel this guard has.
//
// The unused-import half of the problem (`import React` under
// `jsx: react-jsx`) is not knip's to find; it is `noUnusedLocals`, which tsc
// enforces in the `typecheck` of each client whose tsconfig sets it (web and
// cli, and tui since #3214).

import { spawnSync } from "node:child_process";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const repoRoot = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "..",
);

const COMMON_ARGS = [
  "--no-progress",
  "--no-config-hints",
  "--reporter",
  "compact",
];

export const KNIP_PASSES = Object.freeze([
  Object.freeze([...COMMON_ARGS]),
  Object.freeze([
    ...COMMON_ARGS,
    "--production",
    "--include",
    "files",
    "--workspace",
    "clients/web",
  ]),
]);

export const REMEDY = `verify:unused-code — FAILED. For each finding above:
  - an export nothing imports: drop the \`export\` keyword, or delete the
    declaration if its own file does not use it either;
  - a barrel re-export nothing imports through: remove it from the barrel;
  - an unused file: delete it, or import it from where it is meant to be used.
    A clients/web file that its own test or story does import is a module no
    production code reaches: delete it together with that test and story;
  - an unused or unlisted dependency: remove it, or declare it in the manifest
    AGENTS.md's Dependency placement rules name;
  - genuinely needed with no importer: add an exception to knip.jsonc WITH a
    comment stating why (a staged type takes a \`@public\` JSDoc tag instead).`;

/** The knip CLI entry, resolved from the root install. */
export function knipBin(root = repoRoot) {
  const require = createRequire(path.join(root, "package.json"));
  // `knip`'s exports map does not expose `bin/`, so step out of `dist/`.
  return path.join(
    path.dirname(require.resolve("knip")),
    "..",
    "bin",
    "knip.js",
  );
}

function runKnip(root, args) {
  const result = spawnSync(process.execPath, [knipBin(root), ...args], {
    cwd: root,
    stdio: "inherit",
  });
  if (result.error) throw result.error;
  return result.status ?? 1;
}

/**
 * Run every knip pass over the repo and report. `run` returns one pass's exit
 * status; it is injectable so the pass/fail decision can be tested without a
 * real run.
 */
export function main({
  root = repoRoot,
  run = runKnip,
  log = console.log,
  error = console.error,
} = {}) {
  const statuses = KNIP_PASSES.map((args) => run(root, args));
  if (statuses.every((status) => status === 0)) {
    log(
      "verify:unused-code — OK (no unused files, exports, or dependencies; config: knip.jsonc)",
    );
    return 0;
  }
  error(REMEDY);
  return 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href)
  process.exit(main());
