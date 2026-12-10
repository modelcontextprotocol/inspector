/**
 * The backend both web servers stand up before they serve a page: the MCP Apps
 * sandbox, the dedicated app origin, the resolved secret store and the
 * `/api/*` Hono app. The production server (`server.ts`) and the dev Vite
 * plugin (`vite-hono-plugin.ts`) each carried this sequence inline (#3203);
 * they differ only in how they front it — a standalone Hono app versus Vite
 * middleware — and in where the API token comes from, so the token is the
 * one input beyond the config.
 */

import { createRemoteApp } from "../../../core/mcp/remote/node/server.ts";
import { createSandboxController } from "./sandbox-controller.js";
import {
  createAppOriginController,
  appDocumentEmbedders,
} from "./app-origin-controller.js";
import type { WebServerConfig } from "./web-server-config.js";
import { getSecretStorageInfo } from "../../../core/auth/node/secret-store-selection.ts";
import type { SecretStorageInfo } from "../../../core/auth/secret-storage-info.ts";
import { webServerConfigToInitialPayload } from "./web-server-config.js";

export interface BackendServices {
  /** The sandbox proxy's URL, or `null` when it is not listening. */
  sandboxUrl: string | null;
  /** The secret store the banner prints and `/api/config` first reports. */
  secretStorage: SecretStorageInfo;
  /** What `createRemoteApp` returned: the API app, its token, the receiver. */
  remote: ReturnType<typeof createRemoteApp>;
  /** Close the API (mcp.json watcher), then the sandbox, then the app origin. */
  close(): Promise<void>;
}

/**
 * Start the sandbox and the app origin, resolve the secret store, and build
 * the API app. `authToken` is passed to `createRemoteApp` as is: `undefined`
 * lets it generate one, and the caller decides that per server.
 */
export async function startBackendServices(
  config: WebServerConfig,
  authToken: string | undefined,
): Promise<BackendServices> {
  const sandboxController = createSandboxController({
    port: config.sandboxPort,
    host: config.sandboxHost,
    allowedOrigins: config.allowedOrigins,
    publicUrl: config.sandboxPublicUrl,
    allowedHosts: config.allowedHosts,
  });
  await sandboxController.start();
  // The dedicated origin apps declaring `_meta.ui.domain` are served from
  // (#2056). Started after the sandbox because its `frame-ancestors` names the
  // sandbox proxy's origin — the proxy is what embeds the app frame.
  const appOriginController = createAppOriginController({
    port: config.appOriginPort,
    host: config.sandboxHost,
    publicOrigin: config.appOriginPublicOrigin,
    embedderOrigins: appDocumentEmbedders(
      sandboxController.getUrl(),
      config.allowedOrigins,
    ),
  });
  await appOriginController.start();
  // Resolve the secret store before the API is built so the descriptor the
  // browser reads (`/api/config`) and the one the banner prints come from the
  // same resolution — the selection is cached, so this is also the only place
  // the keychain probe actually runs.
  const secretStorage = await getSecretStorageInfo();

  const remote = createRemoteApp({
    authToken,
    dangerouslyOmitAuth: config.dangerouslyOmitAuth,
    storageDir: config.storageDir,
    mcpConfigPath: config.mcpConfigPath,
    writable: config.writable,
    initialServers: config.initialServers ?? undefined,
    allowedOrigins: config.allowedOrigins,
    sandboxUrl: sandboxController.getUrl() ?? undefined,
    publishAppDocument: (doc) => appOriginController.publish(doc),
    logger: config.logger,
    initialConfig: webServerConfigToInitialPayload(config, secretStorage),
    // The startup value above is what the banner printed; the route
    // re-resolves per request, because the first write under a newly-set
    // passphrase encrypts a pre-existing plaintext file and a captured
    // descriptor would keep reporting the old state until a restart.
    secretStorageResolver: getSecretStorageInfo,
    webhookReceiverUrl: config.webhookReceiverUrl,
  });

  return {
    sandboxUrl: sandboxController.getUrl(),
    secretStorage,
    remote,
    async close() {
      await remote.close();
      await sandboxController.close();
      await appOriginController.close();
    },
  };
}
