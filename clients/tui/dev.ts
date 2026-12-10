#!/usr/bin/env node

/**
 * Development entry for the TUI: runs `runTui` straight from source
 * (`npm run dev` runs it under vite-node) without the bin's `isMain` guard
 * or its message-only error formatting.
 */

import { runTui } from "./tui.js";

runTui(process.argv).catch((err: unknown) => {
  console.error(err);
  process.exit(1);
});
