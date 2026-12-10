/**
 * Public entry point for core/mcp/node: re-exports the Node-only server config
 * resolution, transport factory and fetch wrappers so the Node clients and the
 * web backend import one path.
 */

export {
  parseKeyValuePair,
  parseHeaderPair,
  parseProtocolEra,
  skillCatalogLimitParser,
  withDefaultCatalogPath,
  resolveServerConfigs,
  getNamedServerConfigs,
  resolveServerSource,
  serverSourceConflict,
  resolveCatalogPath,
  hasAdHocServerOptions,
  readServerListFile,
  type ServerConfigOptions,
  type ResolveServerConfigsMode,
  type ServerSourceFlags,
  type CatalogPathFlags,
} from "./config.js";
export {
  headersToServerSettings,
  loadServerEntries,
  selectServerEntry,
  type ResolvedServer,
  type ServerLoadOptions,
} from "./servers.js";
export { rehydrateMcpConfigFromKeychain } from "./server-secrets.js";
export { createTransportNode } from "./transport.js";
export { createProxyFetch, readProxyEnv } from "./proxyFetch.js";
export { createGuardedFetch, FetchTargetError } from "./fetchGuard.js";
