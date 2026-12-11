/**
 * Vitest config for clients/launcher. It takes only the shared timeouts and
 * no-retry guard from vitest.shared.mts, and excludes the `src/index.ts`
 * bootstrap from the per-file coverage gate since the launcher smokes cover it.
 */

import { defineConfig } from "vitest/config";
import { NO_RETRY_SETUP, TIMEOUTS } from "../../vitest.shared.mts";

export default defineConfig({
  test: {
    globals: false,
    environment: "node",
    include: ["__tests__/**/*.test.ts"],
    setupFiles: [NO_RETRY_SETUP],
    // Shared budgets (#2323). This project holds a single test file, which is
    // exactly why it is pinned rather than left on the defaults: it is cheap to
    // include and expensive to remember when a second file arrives. This import
    // is the only thing this config takes from the shared module — the resolve
    // aliases are for clients that load React or `core/`.
    ...TIMEOUTS,
    coverage: {
      provider: "v8",
      reporter: ["text", "html", "json-summary"],
      include: ["src/**/*.ts"],
      exclude: [
        // Binary bootstrap: shebang + commander wiring that dynamically imports
        // each client's build/index.js and dispatches via process.exit. It only
        // runs when launched as the real binary and is covered end-to-end by the
        // launcher smokes (smoke:launcher / smoke:cli / smoke:tui / smoke:web).
        // Mirrors the cli/web `index.ts` exclusion. The pure arg-parsing logic
        // lives in parse-launcher-argv.ts, which is unit-tested and gated below.
        "src/index.ts",
      ],
      thresholds: {
        perFile: true,
        lines: 90,
        statements: 90,
        functions: 90,
        branches: 90,
      },
    },
  },
});
