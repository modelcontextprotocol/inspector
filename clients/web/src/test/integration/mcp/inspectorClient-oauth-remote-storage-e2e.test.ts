/**
 * End-to-end OAuth tests for InspectorClient using RemoteOAuthStorage.
 * Tests OAuth flows with remote storage (HTTP API) instead of file storage.
 * These tests verify that OAuth state persists correctly via the remote storage API.
 */

import {
  describe,
  it,
  expect,
  beforeEach,
  afterEach,
  afterAll,
  vi,
} from "vitest";
import {
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  unlinkSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { serve } from "@hono/node-server";
import type { ServerType } from "@hono/node-server";
import { InspectorClient } from "@inspector/core/mcp/inspectorClient.js";
import { createRemoteTransport } from "@inspector/core/mcp/remote/createRemoteTransport.js";
import { createRemoteFetch } from "@inspector/core/mcp/remote/createRemoteFetch.js";
import { RemoteOAuthStorage } from "@inspector/core/auth/remote/storage-remote.js";
import { NodeOAuthStorage } from "@inspector/core/auth/node/storage-node.js";
import { createRemoteApp } from "@inspector/core/mcp/remote/node/server.js";
import {
  TestServerHttp,
  waitForOAuthWellKnown,
  waitForRemoteStore,
  getDefaultServerConfig,
  createOAuthTestServerConfig,
  clearOAuthTestData,
  getAcceptedDpopProofs,
} from "@modelcontextprotocol/inspector-test-server";
import {
  createOAuthClientConfig,
  completeOAuthAuthorization,
} from "../helpers/oauth-client-fixtures.js";
import { ConsoleNavigation } from "@inspector/core/auth/providers.js";
import type { InspectorClientOptions } from "@inspector/core/mcp/inspectorClient.js";
import type { MCPServerConfig } from "@inspector/core/mcp/types.js";

const oauthTestStatePath = join(
  tmpdir(),
  `mcp-oauth-${process.pid}-inspectorClient-oauth-remote-storage-e2e.json`,
);

function createTestOAuthConfig(
  options: Parameters<typeof createOAuthClientConfig>[0],
) {
  return {
    ...createOAuthClientConfig(options),
    storage: new NodeOAuthStorage(oauthTestStatePath),
  };
}

interface TransportConfig {
  name: string;
  serverType: "sse" | "streamable-http";
  clientType: "sse" | "streamable-http";
  endpoint: string;
}

const transports: TransportConfig[] = [
  {
    name: "SSE",
    serverType: "sse",
    clientType: "sse",
    endpoint: "/sse",
  },
  {
    name: "Streamable HTTP",
    serverType: "streamable-http",
    clientType: "streamable-http",
    endpoint: "/mcp",
  },
];

interface StartRemoteServerOptions {
  storageDir?: string;
}

async function startRemoteServer(
  port: number,
  options: StartRemoteServerOptions = {},
): Promise<{
  baseUrl: string;
  server: ServerType;
  authToken: string;
}> {
  const { app, authToken } = createRemoteApp({
    storageDir: options.storageDir,
    initialConfig: { defaultEnvironment: {} },
  });
  return new Promise((resolve, reject) => {
    const server = serve(
      { fetch: app.fetch, port, hostname: "127.0.0.1" },
      (info) => {
        const actualPort =
          info && typeof info === "object" && "port" in info
            ? (info as { port: number }).port
            : port;
        resolve({
          baseUrl: `http://127.0.0.1:${actualPort}`,
          server,
          authToken,
        });
      },
    );
    server.on("error", reject);
  });
}

describe("InspectorClient OAuth E2E with Remote Storage", () => {
  let mcpServer: TestServerHttp;
  let remoteServer: ServerType | null = null;
  let remoteBaseUrl: string | null = null;
  let remoteAuthToken: string | null = null;
  let client: InspectorClient;
  let tempDir: string | null = null;
  const testRedirectUrl = "http://localhost:3001/oauth/callback";

  beforeEach(() => {
    clearOAuthTestData();
    tempDir = mkdtempSync(join(tmpdir(), "inspector-remote-storage-test-"));
    vi.spyOn(console, "log").mockImplementation(() => {});
  });

  afterAll(() => {
    try {
      unlinkSync(oauthTestStatePath);
    } catch {
      // Ignore if file does not exist or already removed
    }
  });

  afterEach(async () => {
    if (client) {
      await client.disconnect();
    }
    if (mcpServer) {
      await mcpServer.stop();
    }
    if (remoteServer) {
      await new Promise<void>((resolve, reject) => {
        remoteServer!.close((err) => (err ? reject(err) : resolve()));
      });
      remoteServer = null;
    }
    if (tempDir) {
      try {
        rmSync(tempDir, { recursive: true });
      } catch {
        // Ignore cleanup errors
      }
      tempDir = null;
    }
    vi.restoreAllMocks();
  });

  async function setupRemoteServer(): Promise<void> {
    const { baseUrl, server, authToken } = await startRemoteServer(0, {
      storageDir: tempDir!,
    });
    remoteServer = server;
    remoteBaseUrl = baseUrl;
    remoteAuthToken = authToken;
  }

  describe.each(transports)(
    "Static/Preregistered Client Mode ($name)",
    (transport) => {
      it("should complete OAuth flow with static client using remote storage", async () => {
        await setupRemoteServer();

        const staticClientId = "test-static-client";
        const staticClientSecret = "test-static-secret";

        // Create test server with OAuth enabled and static client
        const serverConfig = {
          ...getDefaultServerConfig(),
          serverType: transport.serverType,
          ...createOAuthTestServerConfig({
            requireAuth: true,
            staticClients: [
              {
                clientId: staticClientId,
                clientSecret: staticClientSecret,
                redirectUris: [testRedirectUrl],
              },
            ],
          }),
        };

        mcpServer = new TestServerHttp(serverConfig);
        const port = await mcpServer.start();
        const serverUrl = `http://localhost:${port}`;
        await waitForOAuthWellKnown(serverUrl);

        // Create client with remote transport and remote OAuth storage
        const createTransport = createRemoteTransport({
          baseUrl: remoteBaseUrl!,
          authToken: remoteAuthToken!,
        });
        const remoteFetch = createRemoteFetch({
          baseUrl: remoteBaseUrl!,
          authToken: remoteAuthToken!,
        });
        const remoteStorage = new RemoteOAuthStorage({
          baseUrl: remoteBaseUrl!,
          authToken: remoteAuthToken!,
        });

        const oauthConfig = createTestOAuthConfig({
          mode: "static",
          clientId: staticClientId,
          clientSecret: staticClientSecret,
          redirectUrl: testRedirectUrl,
        });
        const clientConfig: InspectorClientOptions = {
          environment: {
            transport: createTransport,
            fetch: remoteFetch,
            oauth: {
              storage: remoteStorage,
              navigation: new ConsoleNavigation(),
              redirectUrlProvider: oauthConfig.redirectUrlProvider,
            },
          },
          oauth: {
            clientId: oauthConfig.clientId,
            clientSecret: oauthConfig.clientSecret,
            clientMetadataUrl: oauthConfig.clientMetadataUrl,
            scope: oauthConfig.scope,
          },
        };

        client = new InspectorClient(
          {
            type: transport.clientType,
            url: `${serverUrl}${transport.endpoint}`,
          } as MCPServerConfig,
          clientConfig,
        );

        const authUrl = await client.authenticate();
        if (!authUrl) throw new Error("Expected authorization URL");
        expect(authUrl.href).toContain("/oauth/authorize");

        const { code: authCode, iss: authCodeIss } =
          await completeOAuthAuthorization(authUrl);
        await client.completeOAuthFlow(authCode, authCodeIss);
        await client.connect();

        // Verify tokens are stored
        const tokens = await client.getOAuthTokens();
        expect(tokens).toBeDefined();
        expect(tokens?.access_token).toBeDefined();
        expect(tokens?.token_type).toBe("Bearer");

        // Connection should now be successful
        expect(client.getStatus()).toBe("connected");
      });

      // #2981: the web split. The browser side runs the token exchange (here,
      // through the backend's fetch proxy) and the backend presents the
      // tokens, so both must sign with the one key, which the backend stores.
      it("signs the token exchange and the backend's requests with one DPoP key", async () => {
        await setupRemoteServer();
        mcpServer = new TestServerHttp({
          ...getDefaultServerConfig(),
          serverType: transport.serverType,
          ...createOAuthTestServerConfig({
            requireAuth: true,
            dpop: true,
            dpopRequireNonce: true,
            staticClients: [
              {
                clientId: "test-dpop-remote",
                clientSecret: "test-dpop-remote-secret",
                redirectUris: [testRedirectUrl],
              },
            ],
          }),
        });
        const port = await mcpServer.start();
        const serverUrl = `http://localhost:${port}`;
        await waitForOAuthWellKnown(serverUrl);

        const remoteStorage = new RemoteOAuthStorage({
          baseUrl: remoteBaseUrl!,
          authToken: remoteAuthToken!,
        });
        const oauthConfig = createTestOAuthConfig({
          mode: "static",
          clientId: "test-dpop-remote",
          clientSecret: "test-dpop-remote-secret",
          redirectUrl: testRedirectUrl,
        });
        const mcpUrl = `${serverUrl}${transport.endpoint}`;
        client = new InspectorClient(
          { type: transport.clientType, url: mcpUrl } as MCPServerConfig,
          {
            environment: {
              transport: createRemoteTransport({
                baseUrl: remoteBaseUrl!,
                authToken: remoteAuthToken!,
              }),
              fetch: createRemoteFetch({
                baseUrl: remoteBaseUrl!,
                authToken: remoteAuthToken!,
              }),
              oauth: {
                storage: remoteStorage,
                navigation: new ConsoleNavigation(),
                redirectUrlProvider: oauthConfig.redirectUrlProvider,
              },
            },
            oauth: {
              clientId: oauthConfig.clientId,
              clientSecret: oauthConfig.clientSecret,
              scope: oauthConfig.scope,
              dpop: true,
            },
          },
        );

        const authUrl = await client.authenticate();
        if (!authUrl) throw new Error("Expected authorization URL");
        const { code, iss } = await completeOAuthAuthorization(authUrl);
        await client.completeOAuthFlow(code, iss);
        await client.connect();
        await client.listTools();

        expect((await client.getOAuthTokens())?.token_type).toBe("DPoP");
        const accepted = getAcceptedDpopProofs();
        expect(accepted.token).toBe(1);
        expect(accepted.resource).toBeGreaterThan(0);

        // The key reached the backend's store, and not as plaintext: its
        // private half is in the secret store, never the state files.
        const key = await remoteStorage.getDpopKey(mcpUrl);
        expect(key).toBeDefined();
        for (const file of readdirSync(tempDir!, { recursive: true })) {
          const path = join(tempDir!, String(file));
          let text: string;
          try {
            text = readFileSync(path, "utf8");
          } catch {
            continue; // a directory
          }
          expect(text).not.toContain(key!.privateJwk.d);
        }
      });

      it("should persist OAuth state and reload on new client instance", async () => {
        await setupRemoteServer();

        const staticClientId = "test-static-client-reload";
        const staticClientSecret = "test-static-secret-reload";

        const serverConfig = {
          ...getDefaultServerConfig(),
          serverType: transport.serverType,
          ...createOAuthTestServerConfig({
            requireAuth: true,
            staticClients: [
              {
                clientId: staticClientId,
                clientSecret: staticClientSecret,
                redirectUris: [testRedirectUrl],
              },
            ],
          }),
        };

        mcpServer = new TestServerHttp(serverConfig);
        const port = await mcpServer.start();
        const serverUrl = `http://localhost:${port}`;
        await waitForOAuthWellKnown(serverUrl);

        const createTransport = createRemoteTransport({
          baseUrl: remoteBaseUrl!,
          authToken: remoteAuthToken!,
        });
        const remoteFetch = createRemoteFetch({
          baseUrl: remoteBaseUrl!,
          authToken: remoteAuthToken!,
        });
        const remoteStorage = new RemoteOAuthStorage({
          baseUrl: remoteBaseUrl!,
          authToken: remoteAuthToken!,
        });

        // First client: complete OAuth flow
        const oauthConfig1 = createTestOAuthConfig({
          mode: "static",
          clientId: staticClientId,
          clientSecret: staticClientSecret,
          redirectUrl: testRedirectUrl,
        });
        const clientConfig1: InspectorClientOptions = {
          environment: {
            transport: createTransport,
            fetch: remoteFetch,
            oauth: {
              storage: remoteStorage,
              navigation: oauthConfig1.navigation,
              redirectUrlProvider: oauthConfig1.redirectUrlProvider,
            },
          },
          oauth: {
            clientId: oauthConfig1.clientId,
            clientSecret: oauthConfig1.clientSecret,
            clientMetadataUrl: oauthConfig1.clientMetadataUrl,
            scope: oauthConfig1.scope,
          },
        };

        const client1 = new InspectorClient(
          {
            type: transport.clientType,
            url: `${serverUrl}${transport.endpoint}`,
          } as MCPServerConfig,
          clientConfig1,
        );

        const authUrl = await client1.authenticate();
        if (!authUrl) throw new Error("Expected authorization URL");
        const { code: authCode, iss: authCodeIss } =
          await completeOAuthAuthorization(authUrl);
        await client1.completeOAuthFlow(authCode, authCodeIss);
        await client1.connect();

        const tokens1 = await client1.getOAuthTokens();
        expect(tokens1).toBeDefined();
        await client1.disconnect();

        // Wait until remote server has persisted state before creating second client
        await waitForRemoteStore(
          remoteBaseUrl!,
          "oauth",
          remoteAuthToken!,
          (body) => {
            // SEP-2352: tokens persist under `byIssuer[issuer].tokens`, keyed by
            // authorization-server issuer. Accept the legacy top-level slot too.
            type StoredTokens = { tokens?: { access_token?: string } };
            const b = body as {
              servers?: Record<
                string,
                StoredTokens & { byIssuer?: Record<string, StoredTokens> }
              >;
            };
            return !!(
              b?.servers &&
              Object.values(b.servers).some(
                (s) =>
                  s?.tokens?.access_token ||
                  Object.values(s?.byIssuer ?? {}).some(
                    (slot) => slot?.tokens?.access_token,
                  ),
              )
            );
          },
        );

        // Second client: should load persisted state
        const remoteStorage2 = new RemoteOAuthStorage({
          baseUrl: remoteBaseUrl!,
          authToken: remoteAuthToken!,
        });

        const oauthConfig2 = createTestOAuthConfig({
          mode: "static",
          clientId: staticClientId,
          clientSecret: staticClientSecret,
          redirectUrl: testRedirectUrl,
        });
        const clientConfig2: InspectorClientOptions = {
          environment: {
            transport: createTransport,
            fetch: remoteFetch,
            oauth: {
              storage: remoteStorage2,
              navigation: oauthConfig2.navigation,
              redirectUrlProvider: oauthConfig2.redirectUrlProvider,
            },
          },
          oauth: {
            clientId: oauthConfig2.clientId,
            clientSecret: oauthConfig2.clientSecret,
            clientMetadataUrl: oauthConfig2.clientMetadataUrl,
            scope: oauthConfig2.scope,
          },
        };

        client = new InspectorClient(
          {
            type: transport.clientType,
            url: `${serverUrl}${transport.endpoint}`,
          } as MCPServerConfig,
          clientConfig2,
        );

        // Wait for storage to hydrate and tokens to be available
        await vi.waitFor(
          async () => {
            const tokens = await client.getOAuthTokens();
            if (!tokens) {
              throw new Error("Tokens not yet loaded from storage");
            }
            return tokens;
          },
          { timeout: 2000, interval: 50 },
        );

        // Should be able to connect without re-authenticating
        await client.connect();
        expect(client.getStatus()).toBe("connected");

        // Tokens should be loaded from remote storage
        const tokens2 = await client.getOAuthTokens();
        expect(tokens2).toBeDefined();
        expect(tokens2?.access_token).toBe(tokens1?.access_token);
      });
    },
  );

  describe.each(transports)(
    "DCR (Dynamic Client Registration) Mode ($name)",
    (transport) => {
      it("should register client and complete OAuth flow using remote storage", async () => {
        await setupRemoteServer();

        const serverConfig = {
          ...getDefaultServerConfig(),
          serverType: transport.serverType,
          ...createOAuthTestServerConfig({
            requireAuth: true,
            supportDCR: true,
          }),
        };

        mcpServer = new TestServerHttp(serverConfig);
        const port = await mcpServer.start();
        const serverUrl = `http://localhost:${port}`;
        await waitForOAuthWellKnown(serverUrl);

        const createTransport = createRemoteTransport({
          baseUrl: remoteBaseUrl!,
          authToken: remoteAuthToken!,
        });
        const remoteFetch = createRemoteFetch({
          baseUrl: remoteBaseUrl!,
          authToken: remoteAuthToken!,
        });
        const remoteStorage = new RemoteOAuthStorage({
          baseUrl: remoteBaseUrl!,
          authToken: remoteAuthToken!,
        });

        const oauthConfig = createTestOAuthConfig({
          mode: "dcr",
          redirectUrl: testRedirectUrl,
        });
        const clientConfig: InspectorClientOptions = {
          environment: {
            transport: createTransport,
            fetch: remoteFetch,
            oauth: {
              storage: remoteStorage,
              navigation: new ConsoleNavigation(),
              redirectUrlProvider: oauthConfig.redirectUrlProvider,
            },
          },
          oauth: {
            clientId: oauthConfig.clientId,
            clientSecret: oauthConfig.clientSecret,
            clientMetadataUrl: oauthConfig.clientMetadataUrl,
            scope: oauthConfig.scope,
          },
        };

        client = new InspectorClient(
          {
            type: transport.clientType,
            url: `${serverUrl}${transport.endpoint}`,
          } as MCPServerConfig,
          clientConfig,
        );

        const authUrl = await client.authenticate();
        if (!authUrl) throw new Error("Expected authorization URL");
        expect(authUrl.href).toContain("/oauth/authorize");

        const { code: authCode, iss: authCodeIss } =
          await completeOAuthAuthorization(authUrl);
        await client.completeOAuthFlow(authCode, authCodeIss);
        await client.connect();

        // Verify tokens are stored
        const tokens = await client.getOAuthTokens();
        expect(tokens).toBeDefined();
        expect(tokens?.access_token).toBeDefined();

        expect(client.getStatus()).toBe("connected");
      });
    },
  );
});
