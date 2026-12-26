/**
 * Switching a server between ordinary OAuth and EMA without clearing its OAuth
 * state (#3307).
 *
 * The two grants sit side by side in storage. Each connection must present its
 * own, whichever was saved first, and must ask for authorization rather than
 * borrow the other. The suite records every access token the MCP server
 * validates, so it sees what was presented, over both topologies.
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
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { InspectorClient } from "@inspector/core/mcp/inspectorClient.js";
import type { InspectorClientEnvironment } from "@inspector/core/mcp/types.js";
import type { OAuthStorage } from "@inspector/core/auth/storage.js";
import { clearEmaIdpSession } from "@inspector/core/auth/ema/idpSession.js";
import { clearAllOAuthClientState } from "@inspector/core/auth/node/index.js";
import {
  TestServerHttp,
  getDefaultServerConfig,
  createExternalResourceOAuthTestServerConfig,
  ExternalAccessTokenValidator,
} from "@modelcontextprotocol/inspector-test-server";
import { completeOAuthAuthorization } from "../helpers/oauth-client-fixtures.js";
import {
  createEmaMockKeyMaterial,
  createMockIdToken,
  EMA_MOCK_IDP_CLIENT_ID,
  EMA_MOCK_IDP_CLIENT_SECRET,
  EMA_MOCK_RESOURCE_CLIENT_ID,
  EMA_MOCK_RESOURCE_CLIENT_SECRET,
  startMockIdpServer,
  startMockResourceAsServer,
  type MockIdpServer,
  type MockResourceAsServer,
} from "./ema-mock-servers.js";
import {
  emaTopologies,
  waitForProtectedResourceMetadata,
} from "./ema-topologies.js";

const oauthTestStatePath = path.join(
  os.tmpdir(),
  `mcp-ema-${process.pid}-inspectorClient-ema-switch-e2e.json`,
);

describe.each(emaTopologies(oauthTestStatePath))(
  "Switching between ordinary OAuth and EMA: $name (#3307)",
  (topology) => {
    let mcpServer: TestServerHttp;
    let mockIdp: MockIdpServer;
    let mockAs: MockResourceAsServer;
    let stopTopology: () => Promise<void>;
    let storage: OAuthStorage;
    let environment: InspectorClientEnvironment;
    let serverUrl: string;
    /** Clients built by the running test, disconnected after it. */
    let clients: InspectorClient[];
    /** Access tokens the MCP server was sent, in order. */
    let presented: string[];

    beforeEach(async () => {
      await clearAllOAuthClientState();
      vi.spyOn(console, "log").mockImplementation(() => {});
      clients = [];
      presented = [];
      const validate =
        ExternalAccessTokenValidator.prototype.validateAccessTokenWithScopes;
      vi.spyOn(
        ExternalAccessTokenValidator.prototype,
        "validateAccessTokenWithScopes",
      ).mockImplementation(async function (
        this: ExternalAccessTokenValidator,
        token,
      ) {
        presented.push(token);
        return validate.call(this, token);
      });

      mockAs = await startMockResourceAsServer({
        keys: await createEmaMockKeyMaterial(),
      });
      mockIdp = await startMockIdpServer();
      mcpServer = new TestServerHttp({
        ...getDefaultServerConfig(),
        serverType: "streamable-http",
        ...createExternalResourceOAuthTestServerConfig({
          authorizationServers: [mockAs.baseUrl],
          requireAuth: true,
          scopesSupported: ["mcp"],
          accessTokenIssuers: [mockAs.baseUrl],
          jwksUri: `${mockAs.baseUrl}/jwks`,
        }),
      });
      const serverBase = `http://127.0.0.1:${await mcpServer.start()}`;
      serverUrl = `${serverBase}/mcp`;
      await waitForProtectedResourceMetadata(serverBase);
      const running = await topology.setup();
      ({ storage, environment } = running);
      stopTopology = running.stop;
    });

    afterEach(async () => {
      for (const client of clients) await client.disconnect();
      await mcpServer.stop();
      await mockIdp.stop();
      await mockAs.stop();
      await stopTopology();
      vi.restoreAllMocks();
    });

    afterAll(async () => {
      await fs.rm(oauthTestStatePath, { force: true });
    });

    /** A client for the server with its EMA setting on or off. */
    function clientFor(mode: "ordinary" | "ema"): InspectorClient {
      const client = new InspectorClient(
        { type: "streamable-http", url: serverUrl },
        {
          environment,
          directAuthRecovery: true,
          oauth: {
            enterpriseManaged: mode === "ema",
            clientId: EMA_MOCK_RESOURCE_CLIENT_ID,
            clientSecret: EMA_MOCK_RESOURCE_CLIENT_SECRET,
            scope: "mcp",
          },
          enterpriseManagedAuth: {
            idp: {
              issuer: mockIdp.baseUrl,
              clientId: EMA_MOCK_IDP_CLIENT_ID,
              clientSecret: EMA_MOCK_IDP_CLIENT_SECRET,
            },
          },
        },
      );
      clients.push(client);
      return client;
    }

    async function saveIdpSession(): Promise<void> {
      await storage.saveIdpSession(mockIdp.baseUrl, {
        idToken: await createMockIdToken(mockIdp.baseUrl),
      });
    }

    /** Connects and disconnects; returns the distinct tokens it presented. */
    async function tokensPresentedBy(
      client: InspectorClient,
    ): Promise<string[]> {
      presented = [];
      await client.connect();
      await client.listTools();
      const tokens = [...new Set(presented)];
      expect((await client.getOAuthTokens())?.access_token).toBe(tokens.at(-1));
      expect((await client.getOAuthState())?.tokens?.access_token).toBe(
        tokens.at(-1),
      );
      await client.disconnect();
      return tokens;
    }

    /** Signs in with ordinary OAuth; returns the token the server was sent. */
    async function signInOrdinarily(): Promise<string> {
      const client = clientFor("ordinary");
      const { code, iss } = await completeOAuthAuthorization(
        (await client.authenticate())!,
      );
      await client.completeOAuthFlow(code, iss);
      const [token] = await tokensPresentedBy(client);
      return token!;
    }

    it("presents the minted token under EMA, and the ordinary one after switching back", async () => {
      const ordinary = await signInOrdinarily();
      await saveIdpSession();

      const underEma = await tokensPresentedBy(clientFor("ema"));
      expect(mockAs.getRedemptions()).toBe(1);
      expect(underEma).toHaveLength(1);
      expect(underEma).not.toContain(ordinary);

      // The ordinary grant was kept, so going back needs no new sign-in.
      expect(await tokensPresentedBy(clientFor("ordinary"))).toEqual([
        ordinary,
      ]);
    });

    it("keeps the ordinary grant and drops the EMA tokens on IdP sign-out (#3315)", async () => {
      const ordinary = await signInOrdinarily();
      await saveIdpSession();
      await tokensPresentedBy(clientFor("ema"));

      await clearEmaIdpSession(storage, mockIdp.baseUrl);

      presented = [];
      await expect(clientFor("ema").connect()).rejects.toThrow();
      expect(presented).toEqual([]);
      expect(await tokensPresentedBy(clientFor("ordinary"))).toEqual([
        ordinary,
      ]);
    });

    it("does not connect under EMA with the ordinary token when there is no IdP session", async () => {
      await signInOrdinarily();
      presented = [];

      await expect(clientFor("ema").connect()).rejects.toThrow();
      expect(presented).toEqual([]);
    });

    it("does not connect with the EMA token once EMA is off", async () => {
      await saveIdpSession();
      await tokensPresentedBy(clientFor("ema"));
      presented = [];

      await expect(clientFor("ordinary").connect()).rejects.toThrow();
      expect(presented).toEqual([]);
    });
  },
);
