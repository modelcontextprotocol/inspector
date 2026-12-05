/**
 * Remote transport client - pure TypeScript, runs in browser, Deno, or Node.
 * Talks to the remote server for MCP connections when direct transport is not available.
 */

export {
  RemoteClientTransport,
  type RemoteTransportOptions,
  type AuthRecoveryHandlers,
} from "./remoteClientTransport.js";
export {
  createRemoteTransport,
  type RemoteTransportFactoryOptions,
} from "./createRemoteTransport.js";
export {
  createRemoteFetch,
  type RemoteFetchOptions,
} from "./createRemoteFetch.js";
export {
  createRemoteLogger,
  type RemoteLoggerOptions,
} from "./createRemoteLogger.js";
export type {
  RemoteConnectRequest,
  RemoteConnectResponse,
  RemoteSendResponse,
  RemoteEvent,
  RemoteSessionSummary,
  RemoteSessionListResponse,
} from "./types.js";
export { API_SERVER_ENV_VARS, LEGACY_AUTH_TOKEN_ENV } from "./constants.js";
export {
  TabEventChannel,
  TAB_STARVED_AFTER_MS,
  TAB_STREAM_RETRY_MS,
  type TabEventChannelOptions,
  type TabSessionHandler,
} from "./tabEventChannel.js";
