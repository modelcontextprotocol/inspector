#!/usr/bin/env node
/**
 * Connection daemon entrypoint. Spawned detached by {@link ensureDaemon}.
 * Optional foreground `mcpdo daemon run` is not shipped yet (see v2_cli_v2.md).
 */
import { DaemonServer } from "./server.js";
import { generateDaemonToken, getDaemonTokenFromEnv } from "./auth.js";
import { ensureDaemonDir } from "./paths.js";
import { disallowMemorySecretStoreFallback } from "@inspector/core/auth/node/secret-store-selection.js";
import { awaitableError } from "@inspector/core/cli/utils/awaitable-log.js";

// Name the process `mcpdod` (Unix d-suffix convention) so `ps`/`pgrep`/`pkill`
// see the daemon under a greppable name instead of a bare `node .../mcpdod.js`.
process.title = "mcpdod";

// Same policy as mcp-bin.ts: mcpdo is multi-process, so the keychain-less
// automatic fallback must be the (shared) secrets file, never memory.
disallowMemorySecretStoreFallback();

async function main(): Promise<void> {
  const server = new DaemonServer({
    // No tokenless daemons: when the spawner didn't hand one down via
    // MCP_INSPECTOR_DAEMON_TOKEN, generate one. start() publishes it to
    // mcpdod.token (0600) for clients to read.
    requiredToken: getDaemonTokenFromEnv() ?? generateDaemonToken(),
    onShutdown: () => {
      // Allow natural exit once the server closes and idle work finishes.
      process.exitCode = 0;
    },
  });

  // Never keep the cwd of whichever mcpdo invocation happened to spawn this
  // daemon: connects would resolve relative stdio paths against it (and pin
  // the directory against unmounting). The front end always sends an
  // explicit cwd for stdio servers, so the daemon's own cwd is inert.
  ensureDaemonDir(server.dir);
  process.chdir(server.dir);

  const shutdown = () => {
    // A signal listener cannot await, so the chain is terminated here: a
    // rejected stop() is logged and still exits, rather than leaving the
    // process up behind an unhandled rejection (#3190).
    void server.stop("signal").then(
      () => process.exit(0),
      async (error: unknown) => {
        const message = error instanceof Error ? error.message : String(error);
        await awaitableError(`mcpdo daemon: shutdown failed: ${message}\n`);
        process.exit(1);
      },
    );
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);

  await server.start();
}

main().catch(async (error: unknown) => {
  const message = error instanceof Error ? error.message : String(error);
  // Exit only once the write has been performed: on a pipe or file stderr is
  // asynchronous, and process.exit() would discard the diagnostic (#2638).
  await awaitableError(`mcpdo daemon: ${message}\n`);
  process.exit(1);
});
