/**
 * The two client topologies the EMA end-to-end suites run over: the Node path,
 * where the transport presents the token itself, and the web split, where the
 * browser side mints through the backend's fetch proxy and the backend presents
 * the token with the auth state it was handed.
 */

import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { serve, type ServerType } from "@hono/node-server";
import { createTransportNode } from "@inspector/core/mcp/node/transport.js";
import { createRemoteTransport } from "@inspector/core/mcp/remote/createRemoteTransport.js";
import { createRemoteFetch } from "@inspector/core/mcp/remote/createRemoteFetch.js";
import { createRemoteApp } from "@inspector/core/mcp/remote/node/server.js";
import { RemoteOAuthStorage } from "@inspector/core/auth/remote/storage-remote.js";
import { ConsoleNavigation } from "@inspector/core/auth/providers.js";
import { NodeOAuthStorage } from "@inspector/core/auth/node/index.js";
import type { OAuthStorage } from "@inspector/core/auth/storage.js";
import type { InspectorClientEnvironment } from "@inspector/core/mcp/types.js";
import { createStaticRedirectUrlProvider } from "../helpers/oauth-client-fixtures.js";

const testRedirectUrl = "http://127.0.0.1:3001/oauth/callback";

export async function waitForProtectedResourceMetadata(
  serverBase: string,
): Promise<void> {
  const url = `${serverBase}/.well-known/oauth-protected-resource`;
  const start = Date.now();
  while (Date.now() - start < 5000) {
    const res = await fetch(url);
    if (res.ok) return;
    await new Promise((r) => setTimeout(r, 50));
  }
  throw new Error(`protected resource metadata not ready: ${url}`);
}

/** The Inspector's web backend on an ephemeral port, for the web split. */
async function startRemoteBackend(storageDir: string): Promise<{
  baseUrl: string;
  authToken: string;
  server: ServerType;
}> {
  const { app, authToken } = createRemoteApp({
    storageDir,
    initialConfig: { defaultEnvironment: {} },
  });
  return new Promise((resolve, reject) => {
    const server = serve(
      { fetch: app.fetch, port: 0, hostname: "127.0.0.1" },
      (info) => {
        resolve({
          baseUrl: `http://127.0.0.1:${info.port}`,
          authToken,
          server,
        });
      },
    );
    server.on("error", reject);
  });
}

export interface EmaTopology {
  name: string;
  /** The client's environment, and the storage leg 3 saves the key in. */
  setup: () => Promise<{
    storage: OAuthStorage;
    environment: InspectorClientEnvironment;
    stop: () => Promise<void>;
  }>;
}

function oauthEnvironment(
  storage: OAuthStorage,
): InspectorClientEnvironment["oauth"] {
  return {
    storage,
    navigation: new ConsoleNavigation(),
    redirectUrlProvider: createStaticRedirectUrlProvider(testRedirectUrl),
  };
}

/** Both topologies; the Node one keeps its OAuth state at `statePath`. */
export function emaTopologies(statePath: string): EmaTopology[] {
  return [
    {
      name: "Node transport",
      setup: async () => {
        const storage = new NodeOAuthStorage(statePath);
        return {
          storage,
          environment: {
            transport: createTransportNode,
            oauth: oauthEnvironment(storage),
          },
          stop: async () => {},
        };
      },
    },
    {
      name: "web split (backend presents the token)",
      setup: async () => {
        const storageDir = await fs.mkdtemp(
          path.join(os.tmpdir(), "inspector-ema-backend-"),
        );
        const { baseUrl, authToken, server } =
          await startRemoteBackend(storageDir);
        const connection = { baseUrl, authToken };
        const storage = new RemoteOAuthStorage(connection);
        return {
          storage,
          environment: {
            transport: createRemoteTransport(connection),
            fetch: createRemoteFetch(connection),
            oauth: oauthEnvironment(storage),
          },
          stop: async () => {
            await new Promise<void>((done) => server.close(() => done()));
            await fs.rm(storageDir, { recursive: true, force: true });
          },
        };
      },
    },
  ];
}
