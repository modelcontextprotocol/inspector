/**
 * Remote transport client - pure TypeScript, runs in browser, Deno, or Node.
 * Talks to the remote server for MCP connections when direct transport is not available.
 */

export { createRemoteTransport } from "./createRemoteTransport.js";
export { createRemoteFetch } from "./createRemoteFetch.js";
export { createRemoteLogger } from "./createRemoteLogger.js";
export type {
  RemoteSessionSummary,
  RemoteSessionListResponse,
} from "./types.js";
export { TabEventChannel } from "./tabEventChannel.js";
