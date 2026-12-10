/**
 * Public entry point for mcpdo's daemon layer: re-exports the client, spawn
 * and socket-path pieces the front end imports through this path. The rest of
 * the layer is imported from its own modules (trimmed in #3214).
 */

export { callDaemon } from "./client.js";
export { streamDaemon } from "./stream-client.js";
export { ensureDaemon } from "./ensure.js";
export { assertSocketPathWithinLimit, getDaemonSocketPath } from "./paths.js";
