/**
 * Mid-session OAuth recovery over direct (TUI/CLI) transport.
 * Uses createAuthChallengeInterceptFetch + handleAuthChallenge on InspectorClient.
 */

import { describe, it, expect, beforeEach, afterEach, afterAll } from "vitest";
import { rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { InspectorClient } from "@inspector/core/mcp/inspectorClient.js";
import { createTransportNode } from "@inspector/core/mcp/node/transport.js";
import { NodeOAuthStorage } from "@inspector/core/auth/node/storage-node.js";
import {
  TestServerHttp,
  waitForOAuthWellKnown,
  getDefaultServerConfig,
  createOAuthTestServerConfig,
  clearOAuthTestData,
  invalidateAccessToken,
} from "@modelcontextprotocol/inspector-test-server";
import {
  AuthChallengeError,
  AuthRecoveryRequiredError,
} from "@inspector/core/auth/challenge.js";
import { isUnauthorizedError } from "@inspector/core/auth/utils.js";
import {
  createOAuthClientConfig,
  completeOAuthAuthorization,
} from "../helpers/oauth-client-fixtures.js";
import { ConsoleNavigation } from "@inspector/core/auth/providers.js";
import type { InspectorClientOptions } from "@inspector/core/mcp/inspectorClient.js";
import type { MCPServerConfig } from "@inspector/core/mcp/types.js";

const oauthTestStatePath = join(
  tmpdir(),
  `mcp-oauth-${process.pid}-direct-mid-session-e2e.json`,
);

function createTestOAuthConfig(
  options: Parameters<typeof createOAuthClientConfig>[0],
) {
  return {
    ...createOAuthClientConfig(options),
    storage: new NodeOAuthStorage(oauthTestStatePath),
  };
}

describe("InspectorClient direct mid-session OAuth", () => {
  let mcpServer: TestServerHttp | null = null;
  const testRedirectUrl = "http://localhost:3000/oauth/callback";

  beforeEach(() => {
    clearOAuthTestData();
  });

  afterEach(async () => {
    if (mcpServer) {
      await mcpServer.stop();
      mcpServer = null;
    }
  });

  afterAll(() => {
    try {
      rmSync(oauthTestStatePath, { force: true });
    } catch {
      // ignore
    }
  });

  it("recovers from invalidated access token after connect via silent refresh without disconnect", async () => {
    const staticClientId = "test-direct-mid-session";
    const staticClientSecret = "test-secret-direct-mid-session";

    const serverConfig = {
      ...getDefaultServerConfig(),
      serverType: "streamable-http" as const,
      ...createOAuthTestServerConfig({
        requireAuth: true,
        supportRefreshTokens: true,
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

    const oauthConfig = createTestOAuthConfig({
      mode: "static",
      clientId: staticClientId,
      clientSecret: staticClientSecret,
      redirectUrl: testRedirectUrl,
    });

    const clientConfig: InspectorClientOptions = {
      environment: {
        transport: createTransportNode,
        oauth: {
          storage: oauthConfig.storage,
          navigation: new ConsoleNavigation(),
          redirectUrlProvider: oauthConfig.redirectUrlProvider,
        },
      },
      directAuthRecovery: true,
      oauth: {
        clientId: oauthConfig.clientId,
        clientSecret: oauthConfig.clientSecret,
        clientMetadataUrl: oauthConfig.clientMetadataUrl,
        scope: oauthConfig.scope,
      },
    };

    const client = new InspectorClient(
      {
        type: "streamable-http",
        url: `${serverUrl}/mcp`,
      } as MCPServerConfig,
      clientConfig,
    );

    const authUrl = await client.authenticate();
    if (!authUrl) throw new Error("Expected authorization URL");
    {
      const { code, iss } = await completeOAuthAuthorization(authUrl);
      await client.completeOAuthFlow(code, iss);
    }
    await client.connect();

    const tokens = await client.getOAuthTokens();
    expect(tokens?.refresh_token).toBeDefined();
    const sessionEvents: string[] = [];
    for (const type of ["statusChange", "disconnect", "connect"] as const)
      client.addEventListener(type, () => sessionEvents.push(type));
    invalidateAccessToken(tokens!.access_token);

    const toolsResult = await client.listTools();
    expect(toolsResult.tools.length).toBeGreaterThan(0);
    expect(client.getStatus()).toBe("connected");
    // #3317: the session carried on, so nothing it holds was dropped.
    expect(sessionEvents).toEqual([]);

    // #3304: the client reports the refreshed token, not the sign-in's.
    const stored = await oauthConfig.storage.getTokens(`${serverUrl}/mcp`);
    expect(stored?.access_token).toBeDefined();
    expect(stored?.access_token).not.toBe(tokens!.access_token);
    expect(await client.getOAuthTokens()).toEqual(stored);
    expect((await client.getOAuthState())?.tokens).toEqual(stored);

    await client.disconnect();
  });

  // #3292: the token stops working between sessions, so the connect itself is
  // what gets refused. Over SSE that refusal arrives through an EventSource,
  // which keeps only its text.
  describe.each([
    { serverType: "streamable-http" as const, path: "/mcp" },
    { serverType: "sse" as const, path: "/sse" },
  ])("connecting over $serverType with a refused token", (transport) => {
    /** Answers the transport's MCP requests with a `401` while it is set. */
    let refuseAll: boolean;
    let refusedRequests: number;

    beforeEach(() => {
      refuseAll = false;
      refusedRequests = 0;
    });

    /** An authorized client that connected once and has disconnected since. */
    async function authorizedClient(
      options: {
        refreshTokens?: boolean;
        versionNegotiation?: InspectorClientOptions["versionNegotiation"];
      } = {},
    ): Promise<InspectorClient> {
      const clientId = "test-direct-connect-refused";
      const clientSecret = "test-secret-direct-connect-refused";
      mcpServer = new TestServerHttp({
        ...getDefaultServerConfig(),
        serverType: transport.serverType,
        ...createOAuthTestServerConfig({
          requireAuth: true,
          supportRefreshTokens: options.refreshTokens ?? true,
          staticClients: [
            { clientId, clientSecret, redirectUris: [testRedirectUrl] },
          ],
        }),
      });
      const serverUrl = `http://localhost:${await mcpServer.start()}`;
      await waitForOAuthWellKnown(serverUrl);
      const { storage, redirectUrlProvider } = createTestOAuthConfig({
        mode: "static",
        clientId,
        clientSecret,
        redirectUrl: testRedirectUrl,
      });
      const client = new InspectorClient(
        { type: transport.serverType, url: `${serverUrl}${transport.path}` },
        {
          environment: {
            transport: createTransportNode,
            fetch: async (input, init) => {
              const url = new URL(
                input instanceof Request ? input.url : input.toString(),
              );
              if (refuseAll && url.pathname === transport.path) {
                refusedRequests += 1;
                return new Response(null, {
                  status: 401,
                  headers: {
                    "WWW-Authenticate": 'Bearer error="invalid_token"',
                  },
                });
              }
              return fetch(input, init);
            },
            oauth: {
              storage,
              navigation: new ConsoleNavigation(),
              redirectUrlProvider,
            },
          },
          directAuthRecovery: true,
          ...(options.versionNegotiation && {
            versionNegotiation: options.versionNegotiation,
          }),
          oauth: { clientId, clientSecret },
        },
      );
      const authUrl = await client.authenticate();
      const { code, iss } = await completeOAuthAuthorization(authUrl!);
      await client.completeOAuthFlow(code, iss);
      await client.connect();
      await client.disconnect();
      return client;
    }

    it.each([{ mode: "legacy" as const }, { mode: "auto" as const }])(
      "refreshes it and connects ($mode era)",
      async (versionNegotiation) => {
        const client = await authorizedClient({ versionNegotiation });
        const stale = (await client.getOAuthTokens())!.access_token;
        invalidateAccessToken(stale);

        await client.connect();

        expect(client.getStatus()).toBe("connected");
        expect((await client.listTools()).tools.length).toBeGreaterThan(0);
        await client.disconnect();
      },
    );

    it("reports that authorization is required when it cannot be refreshed", async () => {
      const client = await authorizedClient({ refreshTokens: false });
      invalidateAccessToken((await client.getOAuthTokens())!.access_token);

      await expect(client.connect()).rejects.toBeInstanceOf(
        AuthRecoveryRequiredError,
      );
      await client.disconnect();
    });

    it("gives up with the 401 when the server refuses every refreshed token", async () => {
      const client = await authorizedClient();
      refuseAll = true;

      const err = await client.connect().then(
        () => undefined,
        (reason: unknown) => reason,
      );

      expect(err).toBeInstanceOf(AuthChallengeError);
      expect(isUnauthorizedError(err)).toBe(true);
      // The first connect plus one per nested recovery
      // (`InspectorClient.MAX_NESTED_AUTH_RECOVERIES`).
      expect(refusedRequests).toBe(4);
      await client.disconnect();
    });

    it("reports a later, unrelated connect failure as itself", async () => {
      const client = await authorizedClient();
      refuseAll = true;
      await expect(client.connect()).rejects.toBeInstanceOf(AuthChallengeError);
      await client.disconnect();
      refuseAll = false;
      await mcpServer!.stop();
      mcpServer = null;

      const err = await client.connect().then(
        () => undefined,
        (reason: unknown) => reason,
      );

      expect(err).toBeInstanceOf(Error);
      expect(err).not.toBeInstanceOf(AuthChallengeError);
      expect(isUnauthorizedError(err)).toBe(false);
      await client.disconnect();
    });
  });

  // #3195: with `dpop` the token is DPoP-bound, so the server challenges under
  // the `DPoP` scheme and the step-up has to read its scope from that.
  it.each([
    { scheme: "Bearer", dpop: false },
    { scheme: "DPoP", dpop: true },
  ])(
    "step-up after a $scheme insufficient_scope throws AuthRecoveryRequiredError then succeeds after OAuth",
    async ({ scheme, dpop }) => {
      const staticClientId = "test-direct-step-up";
      const staticClientSecret = "test-secret-direct-step-up";

      const baseConfig = getDefaultServerConfig();
      const serverConfig = {
        ...baseConfig,
        serverType: "streamable-http" as const,
        tools: baseConfig.tools!.map((tool) =>
          tool.name === "get_temp"
            ? { ...tool, requiredScopes: ["weather:read"] }
            : tool,
        ),
        ...createOAuthTestServerConfig({
          requireAuth: true,
          supportRefreshTokens: true,
          dpop,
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

      const oauthConfig = createTestOAuthConfig({
        mode: "static",
        clientId: staticClientId,
        clientSecret: staticClientSecret,
        redirectUrl: testRedirectUrl,
        scope: "mcp tools:read",
      });

      const clientConfig: InspectorClientOptions = {
        environment: {
          transport: createTransportNode,
          oauth: {
            storage: oauthConfig.storage,
            navigation: new ConsoleNavigation(),
            redirectUrlProvider: oauthConfig.redirectUrlProvider,
          },
        },
        directAuthRecovery: true,
        oauth: {
          clientId: oauthConfig.clientId,
          clientSecret: oauthConfig.clientSecret,
          clientMetadataUrl: oauthConfig.clientMetadataUrl,
          scope: oauthConfig.scope,
          ...(dpop && { dpop: true }),
        },
      };

      const client = new InspectorClient(
        {
          type: "streamable-http",
          url: `${serverUrl}/mcp`,
        } as MCPServerConfig,
        clientConfig,
      );

      const authUrl = await client.authenticate();
      if (!authUrl) throw new Error("Expected authorization URL");
      {
        const { code, iss } = await completeOAuthAuthorization(authUrl);
        await client.completeOAuthFlow(code, iss);
      }
      await client.connect();

      const toolsResult = await client.listTools();
      const getTempTool = toolsResult.tools.find((t) => t.name === "get_temp");
      expect(getTempTool).toBeDefined();

      const statuses: string[] = [];
      client.addEventListener("statusChange", (event) => {
        statuses.push(event.detail);
      });

      let recovery: AuthRecoveryRequiredError | undefined;
      try {
        await client.callTool(getTempTool!, { city: "NYC", units: "C" });
      } catch (error) {
        if (error instanceof AuthRecoveryRequiredError) {
          recovery = error;
        } else {
          throw error;
        }
      }
      expect(recovery?.authChallenge.reason).toBe("insufficient_scope");
      expect(recovery!.authChallenge.raw?.wwwAuthenticate).toMatch(
        new RegExp(`^${scheme} `),
      );
      expect(recovery!.authChallenge.requiredScopes).toEqual(["weather:read"]);
      expect(recovery!.authorizationUrl.searchParams.get("scope")).toContain(
        "weather:read",
      );

      // #3259: the challenge refused one call, not the session, so nothing
      // told the list stores to clear and the original scopes still work.
      expect(statuses).toEqual([]);
      expect(client.getStatus()).toBe("connected");
      expect((await client.listTools()).tools).toEqual(toolsResult.tools);

      const { code: stepUpCode, iss: stepUpCodeIss } =
        await completeOAuthAuthorization(recovery!.authorizationUrl);
      await client.completeOAuthFlow(stepUpCode, stepUpCodeIss);

      const result = await client.callTool(getTempTool!, {
        city: "NYC",
        units: "C",
      });
      expect(result.success).toBe(true);
      expect((await client.getOAuthTokens())?.token_type).toBe(scheme);

      await client.disconnect();
    },
  );
});
