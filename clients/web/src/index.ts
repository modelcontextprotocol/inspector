#!/usr/bin/env node
/**
 * Bin entry for the web client: re-exports `runWeb` for the launcher's
 * in-process dispatch, and runs it directly when executed as a script. A thin
 * bootstrap, so it is excluded from the web coverage whitelist.
 */

import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { runWeb } from "../server/run-web.js";

export { runWeb };

const __filename = fileURLToPath(import.meta.url);
const isMain =
  process.argv[1] !== undefined &&
  resolve(process.argv[1]) === resolve(__filename);

if (isMain) {
  runWeb(process.argv)
    .then((code) => process.exit(code ?? 0))
    .catch((e) => {
      console.error(e);
      process.exit(1);
    });
}
