/**
 * Vitest config for clients/mcpdo. Gates every `src/` file at 90% except the
 * two process entry points, which only run in spawned processes, and pins the
 * in-memory secret store so spawned daemons never touch the OS keychain.
 */

import path from "node:path";
import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";
import {
  NO_RETRY_SETUP,
  TIMEOUTS,
  vitestSharedPaths,
} from "../../vitest.shared.mts";

const dirname = path.dirname(fileURLToPath(import.meta.url));
const { projectResolve } = vitestSharedPaths(dirname);

export default defineConfig({
  resolve: projectResolve,
  test: {
    globals: false,
    environment: "node",
    include: ["__tests__/**/*.test.ts"],
    setupFiles: [NO_RETRY_SETUP],
    // OAuth tokens/client secrets are split into the selected secret store by
    // the shared file persistence backend. Pin the in-memory store so
    // stored-auth tests (and spawned daemons, which inherit process.env)
    // never probe or write the real OS keychain on a dev machine.
    env: { MCP_INSPECTOR_SECRET_STORE: "memory" },
    // Shared budgets (#2323).
    ...TIMEOUTS,
    pool: "forks",
    coverage: {
      provider: "v8",
      reporter: ["text", "html", "json-summary"],
      include: ["src/**/*.ts"],
      // Process entry points only: argv/env wiring plus a top-level call into
      // covered modules. Exercised by spawning real processes (daemon spawn in
      // tests, smoke), which v8 coverage can't observe from the parent.
      exclude: ["src/mcp-bin.ts", "src/daemon/run.ts"],
      // Enforced on every platform: the daemon suites run on Windows too,
      // against a named pipe (#2922; see __tests__/helpers/daemon-endpoint.ts).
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
