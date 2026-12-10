/**
 * File-backed OAuthStorage for the Node clients (CLI, TUI, mcpdo, web backend),
 * defaulting to ~/.mcp-inspector/storage/oauth.json. Instances are cached per
 * resolved state-file path and share one memory store and coordination object,
 * so two callers on the same file cannot overwrite each other's writes. See the
 * comment on `getStateFilePath` below for path resolution.
 */

import {
  OAuthStorageBase,
  OAuthStorageCoordination,
} from "../oauth-storage.js";
import { OAuthMemoryStore } from "../store.js";
import { createFileOAuthPersistBackend } from "./oauth-persist-file.js";
import type { SecretStore } from "./secret-store.js";
import {
  getDefaultStorageDir,
  getStoreFilePath,
} from "../../storage/store-io.js";

/** Default path: ~/.mcp-inspector/storage/oauth.json */
const DEFAULT_STATE_PATH = getStoreFilePath(getDefaultStorageDir(), "oauth");

/**
 * Get path to OAuth state file. Resolution order:
 *  1. explicit `customPath`
 *  2. `MCP_INSPECTOR_OAUTH_STATE_PATH` — the per-file override (so tests and
 *     scripted runs can point at an isolated fixture without touching
 *     `~/.mcp-inspector`)
 *  3. `<MCP_STORAGE_DIR>/oauth.json` — the storage-directory override for the
 *     OAuth state file specifically, so the CLI's stored-auth flows and the web
 *     backend agree on where `oauth.json` lives when the env var is set. Note
 *     this branch scopes `MCP_STORAGE_DIR` to the OAuth backend only; it does
 *     NOT relocate `client.json` / `mcp.json` (those still resolve from
 *     `getDefaultStorageDir()`, which reads `HOME`/`USERPROFILE`). Resolving it
 *     here (rather than in `getDefaultStorageDir()`) is deliberate: the default
 *     path constant above is evaluated at module load, so a runtime-set
 *     `MCP_STORAGE_DIR` — how the CLI stored-auth tests and the `--wait-for-auth`
 *     flow set it — is only honoured by reading the env var at call time.
 *  4. the default `~/.mcp-inspector/storage/oauth.json`
 */
export function getStateFilePath(customPath?: string): string {
  if (customPath) return customPath;
  if (process.env.MCP_INSPECTOR_OAUTH_STATE_PATH) {
    return process.env.MCP_INSPECTOR_OAUTH_STATE_PATH;
  }
  if (process.env.MCP_STORAGE_DIR) {
    return getStoreFilePath(process.env.MCP_STORAGE_DIR, "oauth");
  }
  return DEFAULT_STATE_PATH;
}

/**
 * Per-path shared storage state. The memory store and its load/persist
 * coordination travel together: every {@link NodeOAuthStorage} for the same
 * state file must share BOTH, or a second instance's first `load()` would
 * `replace()` the shared memory with older disk state and silently drop a
 * mutation another instance had just made (see {@link OAuthStorageCoordination}).
 */
interface SharedStorageState {
  memory: OAuthMemoryStore;
  coordination: OAuthStorageCoordination;
}

const sharedStateCache = new Map<string, SharedStorageState>();
const storageCache = new Map<string, NodeOAuthStorage>();

function getSharedState(stateFilePath?: string): SharedStorageState {
  const key = getStateFilePath(stateFilePath);
  let shared = sharedStateCache.get(key);
  if (!shared) {
    shared = {
      memory: new OAuthMemoryStore(),
      coordination: new OAuthStorageCoordination(),
    };
    sharedStateCache.set(key, shared);
  }
  return shared;
}

/**
 * Drop cached in-memory and {@link NodeOAuthStorage} instances for a path.
 * Used for test isolation and by CLI `--relogin` after clearing on-disk state
 * so the next connect cannot reuse a stale in-process storage singleton.
 */
export function resetNodeOAuthStorageCache(stateFilePath?: string): void {
  const key = getStateFilePath(stateFilePath);
  sharedStateCache.delete(key);
  storageCache.delete(key);
}

/**
 * Clear all OAuth client state (all servers) in the default store.
 * Useful for test isolation in E2E OAuth tests.
 * Use a custom-path store and clear per serverUrl if you need to clear non-default storage.
 */
export async function clearAllOAuthClientState(): Promise<void> {
  const storage = getNodeOAuthStorage();
  const filePath = getStateFilePath();
  const snapshot = await createFileOAuthPersistBackend({ filePath }).read();
  const urls = Object.keys(snapshot?.servers ?? {});
  for (const url of urls) {
    await storage.clear(url);
  }
}

/**
 * Node.js storage implementation with file-based persistence.
 * For InspectorClient, CLI, and TUI.
 */
export class NodeOAuthStorage extends OAuthStorageBase {
  /**
   * @param storagePath - Optional path to state file. Default: ~/.mcp-inspector/storage/oauth.json
   * @param secretStore - Optional secret store for tokens/client secrets.
   *   Default: the process-wide selected store. Tests inject an in-memory
   *   double here so they never touch the OS keychain.
   */
  constructor(storagePath?: string, secretStore?: SecretStore) {
    const filePath = getStateFilePath(storagePath);
    const shared = getSharedState(storagePath);
    super(
      shared.memory,
      createFileOAuthPersistBackend({ filePath, secretStore }),
      shared.coordination,
    );
  }
}

/** Cached NodeOAuthStorage instances keyed by resolved file path. */
function getNodeOAuthStorage(storagePath?: string): NodeOAuthStorage {
  const key = getStateFilePath(storagePath);
  let storage = storageCache.get(key);
  if (!storage) {
    storage = new NodeOAuthStorage(storagePath);
    storageCache.set(key, storage);
  }
  return storage;
}
