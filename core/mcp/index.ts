// Main MCP client module
// Re-exports the primary API for MCP client/server interaction. Trimmed in
// #3214 to what is actually imported through this path.

export { InspectorClient } from "./inspectorClient.js";
export type {
  InspectorClientOptions,
  InspectorClientEnvironment,
} from "./types.js";

// Re-export type-safe event target types for consumers
export type { InspectorClientEventMap } from "./inspectorClientEventTarget.js";

// Re-export types used by consumers
export type {
  // Config types
  MCPServerConfig,
  // Connection and state types (used by components and hooks)
  ConnectionStatus,
  StderrLogEntry,
  MessageEntry,
  FetchRequestEntry,
  ServerState,
} from "./types.js";

// Per-item list salvage (#1909)
export type { MalformedListItem } from "./listSalvage.js";

// Re-export JSON utilities
export type { JsonValue } from "../json/jsonUtils.js";
