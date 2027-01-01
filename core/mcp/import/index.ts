/**
 * Barrel for the MCP config import layer (#1348). Re-exports the strategy
 * registry, the client-config + registry-server.json parsers, and the
 * strategy-agnostic merge helpers. Pure + isomorphic — safe to import from the
 * browser and from the Node backend route alike.
 */
export type { ImportSourceResult } from "./types.js";
export { parseClientConfig } from "./clientConfig.js";
export {
  argInputs,
  parseServerJson,
  buildServerConfigForSelection,
  selectServerJsonOption,
} from "./serverJson.js";
export type {
  ParsedServerJson,
  ServerJsonArgInput,
  ServerJsonOption,
} from "./serverJson.js";
export { isRuntimeControlEnvVar } from "./runtimeControlEnv.js";
export { IMPORT_STRATEGY_LIST } from "./strategies.js";
export { planImport, splitImportedServer, uniqueId } from "./merge.js";
export type {
  ConflictResolution,
  ImportConflict,
  ImportPlan,
} from "./merge.js";
