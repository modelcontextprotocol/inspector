// Tests for the working-tree file listing the git-based guards share (#3262).
// Each case builds a throwaway git repo, so nothing here touches this one.
// Run via `npm run test:scripts`.

import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { workingTreeFiles } from "./working-tree-files.mjs";

/** A git repo with `tracked` staged and `untracked` written afterwards. */
function gitRepo(t, tracked, untracked = []) {
  const root = mkdtempSync(path.join(tmpdir(), "working-tree-files-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const write = ([file, text]) => {
    mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
    writeFileSync(path.join(root, file), text);
  };
  execFileSync("git", ["init", "-q"], { cwd: root });
  Object.entries(tracked).forEach(write);
  execFileSync("git", ["add", "."], { cwd: root });
  untracked.map((f) => [f, "x"]).forEach(write);
  return root;
}

test("lists tracked and untracked files, but not ignored ones", (t) => {
  const root = gitRepo(t, { ".gitignore": "build\n", "a.ts": "x" }, [
    "new/b.ts",
    "new/é.ts",
    "build/out.ts",
  ]);
  assert.deepEqual(workingTreeFiles(root).sort(), [
    ".gitignore",
    "a.ts",
    "new/b.ts",
    "new/é.ts",
  ]);
});

test("drops a tracked file deleted from the working tree", (t) => {
  const root = gitRepo(t, { "a.ts": "x", "gone.ts": "x" });
  rmSync(path.join(root, "gone.ts"));
  assert.deepEqual(workingTreeFiles(root), ["a.ts"]);
});

test("narrows by pathspec, relative to the root it is given", (t) => {
  const root = gitRepo(t, { "sub/a.ts": "x", "b.ts": "x" }, [
    "sub/c.ts",
    "sub/c.md",
  ]);
  assert.deepEqual(workingTreeFiles(path.join(root, "sub"), ["*.ts"]).sort(), [
    "a.ts",
    "c.ts",
  ]);
});

test("lists a conflicted path once", (t) => {
  const root = gitRepo(t, { "a.ts": "x" });
  const blob = execFileSync("git", ["hash-object", "a.ts"], {
    cwd: root,
    encoding: "utf8",
  }).trim();
  // Stages 2 and 3 of one path: the index as an unresolved merge leaves it.
  execFileSync("git", ["update-index", "--index-info"], {
    cwd: root,
    input:
      `0 ${"0".repeat(40)}\ta.ts\n` +
      `100644 ${blob} 2\ta.ts\n100644 ${blob} 3\ta.ts\n`,
  });
  assert.deepEqual(workingTreeFiles(root), ["a.ts"]);
});

test("a directory that is not a git repo throws rather than listing nothing", (t) => {
  const root = mkdtempSync(path.join(tmpdir(), "working-tree-files-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  assert.throws(() => workingTreeFiles(root), /ls-files/);
});
