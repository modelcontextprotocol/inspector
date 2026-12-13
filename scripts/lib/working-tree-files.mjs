/**
 * The repo's files as they stand in the working tree: everything the next
 * commit could hold, whether or not it has been staged yet.
 *
 * Every guard that enumerates "the repo's source" through git lists it from
 * here, so they all share one answer to what that means (#3262). A bare
 * `git ls-files` lists only the index, so a brand-new file was invisible to a
 * guard until `git add`: the local gate passed on it and CI, where every file
 * of a pushed commit is tracked, then failed.
 *
 *   - **Untracked files are included, ignored ones are not**
 *     (`--others --exclude-standard`). Gitignored build output is never a gate
 *     target.
 *   - **A tracked file deleted from the working tree is dropped.** `--cached`
 *     still lists it until the deletion is staged, but there is nothing to
 *     read, and a caller that tried would die on `ENOENT`.
 *   - **`-z`**, because the default output quotes a non-ASCII path, which then
 *     matches no glob and opens no file.
 */

import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import path from "node:path";

/**
 * Tracked plus untracked-not-ignored files under `root` that exist on disk, as
 * POSIX paths relative to `root`, optionally narrowed by git `pathspecs`.
 */
export function workingTreeFiles(root, pathspecs = []) {
  const out = execFileSync(
    "git",
    [
      "ls-files",
      "-z",
      "--cached",
      "--others",
      "--exclude-standard",
      "--",
      ...pathspecs,
    ],
    {
      cwd: root,
      encoding: "utf8",
      maxBuffer: 64 * 1024 * 1024,
      // Piped, not inherited: git's diagnostic is then carried once, in the
      // thrown error's message, rather than also printed past the caller.
      stdio: ["ignore", "pipe", "pipe"],
    },
  );
  // A Set, because `--cached` repeats a path once per stage mid-merge.
  return [...new Set(out.split("\0").filter(Boolean))].filter((f) =>
    existsSync(path.join(root, f)),
  );
}
