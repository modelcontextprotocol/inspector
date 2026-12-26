/**
 * Whether the web client's browser source is on disk next to the running
 * server bundle (#3309).
 *
 * `--web --dev` serves that source through Vite, and building `dist/` compiles
 * it. The published package ships only `clients/web/{build,dist,static}`, so
 * neither can work from an install. Callers ask here first, so a user gets one
 * actionable line instead of Vite's stack trace or advice that cannot help.
 */

import { existsSync } from "node:fs";
import { join } from "node:path";

/**
 * True in a source checkout, false in an installed package. Keyed on
 * `index.html`, Vite's entry document: it sits at the web client root
 * (`dist/index.html` is the built copy) and is not in the published `files`.
 */
export function hasWebSource(
  webRoot: string,
  exists: (path: string) => boolean = existsSync,
): boolean {
  return exists(join(webRoot, "index.html"));
}
