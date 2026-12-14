/**
 * How many times an EMA connection mints (#3256).
 *
 * Each mint is a token exchange at the enterprise IdP (leg 2) plus a redemption
 * at the resource authorization server (leg 3), so the count is what those
 * servers see. The suite counts them at the mock servers for three cases: a
 * connect right after the IdP callback (one mint, shared by the callback and
 * the connect), a server that refuses every token (one re-mint, then an error
 * naming the rejection), and a server that revokes the token mid-session (one
 * re-mint, however many requests it refuses, and they succeed).
 *
 * It runs over both topologies and both token types, with a DPoP server nonce,
 * since the recovery path differs per topology and a nonce challenge is also a
 * `401` that must not count as a rejection.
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
import type { VersionNegotiationOptions } from "@modelcontextprotocol/client";
import { AccessTokenRejectedError } from "@inspector/core/auth/challenge.js";
import { isUnauthorizedError } from "@inspector/core/auth/utils.js";
import { clearAllOAuthClientState } from "@inspector/core/auth/node/index.js";
import {
  TestServerHttp,
  getDefaultServerConfig,
  createExternalResourceOAuthTestServerConfig,
  clearDpopTestData,
  ExternalAccessTokenValidator,
  type ToolDefinition,
} from "@modelcontextprotocol/inspector-test-server";
import { EMPTY_SETTINGS } from "../../../utils/serverSettingsDefaults";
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
  type EmaTopology,
} from "./ema-topologies.js";

const oauthTestStatePath = path.join(
  os.tmpdir(),
  `mcp-ema-${process.pid}-inspectorClient-ema-remint-e2e.json`,
);

interface SetupOptions {
  topology: EmaTopology;
  dpop: boolean;
  /** Seed an IdP session, so EMA runs silently (legs 2–3 only). */
  idpSession: boolean;
  versionNegotiation?: VersionNegotiationOptions;
  /** The MCP server's transport; Streamable HTTP unless said otherwise. */
  serverType?: "streamable-http" | "sse";
}

interface HeldCall {
  runs: number;
  release: () => void;
  tool: ToolDefinition;
}

/**
 * A tool that counts its runs and answers only once released. It reports
 * progress first, so the call's response stream is already open while held.
 */
function createHeldCall(): HeldCall {
  let release!: () => void;
  const released = new Promise<void>((resolve) => {
    release = resolve;
  });
  const held: HeldCall = {
    runs: 0,
    release,
    tool: {
      name: "held_write",
      description: "Counts its runs and answers once released",
      handler: async (_params, _context, extra) => {
        held.runs += 1;
        await extra!.sendNotification!({
          method: "notifications/progress",
          params: {
            progressToken: extra!._meta!.progressToken!,
            progress: 1,
          },
        });
        await released;
        return { content: [] };
      },
    },
  };
  return held;
}

describe("InspectorClient EMA mint count E2E (#3256)", () => {
  let mcpServer: TestServerHttp | undefined;
  let client: InspectorClient | undefined;
  let mockIdp: MockIdpServer | undefined;
  let mockAs: MockResourceAsServer | undefined;
  let stopTopology: (() => Promise<void>) | undefined;
  /** Decides, per access token, whether the MCP server refuses it. */
  let refuses: (token: string) => boolean | Promise<boolean>;
  /** A tool call the MCP server holds open until released. */
  let heldCall: HeldCall;

  afterAll(async () => {
    await fs.rm(oauthTestStatePath, { force: true });
  });

  beforeEach(async () => {
    await clearAllOAuthClientState();
    clearDpopTestData();
    vi.spyOn(console, "log").mockImplementation(() => {});
    refuses = () => false;
    heldCall = createHeldCall();
    const validate =
      ExternalAccessTokenValidator.prototype.validateAccessTokenWithScopes;
    vi.spyOn(
      ExternalAccessTokenValidator.prototype,
      "validateAccessTokenWithScopes",
    ).mockImplementation(async function (
      this: ExternalAccessTokenValidator,
      token,
    ) {
      return (await refuses(token))
        ? { valid: false, scopes: [] }
        : validate.call(this, token);
    });
  });

  afterEach(async () => {
    heldCall.release();
    await client?.disconnect();
    await mcpServer?.stop();
    await mockIdp?.stop();
    await mockAs?.stop();
    await stopTopology?.();
    client = mcpServer = mockIdp = mockAs = stopTopology = undefined;
    vi.restoreAllMocks();
  });

  async function setup(options: SetupOptions): Promise<InspectorClient> {
    const { dpop, serverType = "streamable-http" } = options;
    mockAs = await startMockResourceAsServer({
      keys: await createEmaMockKeyMaterial(),
      ...(dpop && { dpop: { requireNonce: true } }),
    });
    mockIdp = await startMockIdpServer();
    const defaults = getDefaultServerConfig();
    mcpServer = new TestServerHttp({
      ...defaults,
      tools: [...defaults.tools!, heldCall.tool],
      serverType,
      ...createExternalResourceOAuthTestServerConfig({
        authorizationServers: [mockAs.baseUrl],
        requireAuth: true,
        scopesSupported: ["mcp"],
        accessTokenIssuers: [mockAs.baseUrl],
        jwksUri: `${mockAs.baseUrl}/jwks`,
        ...(dpop && { dpop: true, dpopRequireNonce: true }),
      }),
    });
    const serverBase = `http://127.0.0.1:${await mcpServer.start()}`;
    await waitForProtectedResourceMetadata(serverBase);

    const { storage, environment, stop } = await options.topology.setup();
    stopTopology = stop;
    if (options.idpSession) {
      await storage.saveIdpSession(mockIdp.baseUrl, {
        idToken: await createMockIdToken(mockIdp.baseUrl),
      });
    }

    client = new InspectorClient(
      {
        type: serverType,
        url: `${serverBase}/${serverType === "sse" ? "sse" : "mcp"}`,
      },
      {
        environment,
        // What `core/client/runner.ts` sets for every OAuth-configured server.
        directAuthRecovery: true,
        // No background GET: its own `401` would be a second challenge racing
        // the one under test, and the mint count would depend on which won.
        serverSettings: {
          ...EMPTY_SETTINGS,
          suppressNotificationStream: true,
        },
        ...(options.versionNegotiation && {
          versionNegotiation: options.versionNegotiation,
        }),
        oauth: {
          enterpriseManaged: true,
          clientId: EMA_MOCK_RESOURCE_CLIENT_ID,
          clientSecret: EMA_MOCK_RESOURCE_CLIENT_SECRET,
          scope: "mcp",
          dpop,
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
    return client;
  }

  /** Legs 2 and 3 as the IdP and the resource AS counted them. */
  function mints(): { exchanges: number; redemptions: number } {
    return {
      exchanges: mockIdp!.getTokenExchanges(),
      redemptions: mockAs!.getRedemptions(),
    };
  }

  /** The rejection `connect()` ends in. */
  async function connectFailure(failing: InspectorClient): Promise<unknown> {
    return failing.connect().then(
      () => {
        throw new Error("connect() succeeded");
      },
      (err: unknown) => err,
    );
  }

  describe.each(emaTopologies(oauthTestStatePath))("$name", (topology) => {
    describe.each([
      // What the error names: the server's own code, or the status of a 401
      // that carried no challenge, which is how the test server refuses Bearer.
      { scheme: "Bearer", dpop: false, named: "(HTTP 401)" },
      { scheme: "DPoP", dpop: true, named: "(invalid_token)" },
    ])("$scheme", ({ scheme, dpop, named }) => {
      it("mints once for a connect that follows the IdP callback", async () => {
        const connecting = await setup({ topology, dpop, idpSession: false });
        const authUrl = await connecting.authenticate();
        const { code, iss } = await completeOAuthAuthorization(authUrl!);

        await connecting.resumeAfterOAuth(code, { iss });

        expect(connecting.getStatus()).toBe("connected");
        expect((await connecting.getOAuthTokens())?.token_type).toBe(scheme);
        expect(mints()).toEqual({ exchanges: 1, redemptions: 1 });
      });

      // #3304: the tokens the IdP callback completed with are not the ones in
      // use once the server has made the client mint again.
      it("reports the re-minted token after an interactive IdP login", async () => {
        const session = await setup({ topology, dpop, idpSession: false });
        const authUrl = await session.authenticate();
        const { code, iss } = await completeOAuthAuthorization(authUrl!);
        await session.resumeAfterOAuth(code, { iss });
        const signedIn = (await session.getOAuthTokens())!.access_token;
        const presented: string[] = [];
        refuses = (token) => {
          presented.push(token);
          return token === signedIn;
        };

        await session.listTools();

        const current = (await session.getOAuthTokens())!.access_token;
        expect(current).not.toBe(signedIn);
        expect(presented.at(-1)).toBe(current);
      });

      it("mints once for a connect over a stored IdP session", async () => {
        const connecting = await setup({ topology, dpop, idpSession: true });
        await connecting.connect();
        expect(mints()).toEqual({ exchanges: 1, redemptions: 1 });
      });

      it.each([
        { era: "legacy", mode: "legacy" as const },
        { era: "auto", mode: "auto" as const },
      ])(
        "re-mints once, then names the rejection, when every token is refused ($era era)",
        async ({ mode }) => {
          refuses = () => true;
          const rejected = await setup({
            topology,
            dpop,
            idpSession: true,
            versionNegotiation: { mode },
          });

          const err = await connectFailure(rejected);

          expect(err).toBeInstanceOf(AccessTokenRejectedError);
          expect((err as Error).message).toContain(named);
          // Not an "authorize again" signal: a client that acted on one would
          // only mint more tokens this server refuses.
          expect(isUnauthorizedError(err)).toBe(false);
          expect(rejected.getStatus()).toBe("error");
          expect(mints()).toEqual({ exchanges: 2, redemptions: 2 });
        },
      );

      // #3292: over SSE the refusal reaches the client through an EventSource,
      // which keeps only its text.
      it("re-mints once for an SSE connect whose token is refused", async () => {
        const session = await setup({
          topology,
          dpop,
          idpSession: true,
          serverType: "sse",
        });
        let refused: string | undefined;
        refuses = (token) => token === (refused ??= token);

        await session.connect();

        expect(session.getStatus()).toBe("connected");
        expect((await session.listTools()).tools.length).toBeGreaterThan(0);
        expect(mints()).toEqual({ exchanges: 2, redemptions: 2 });
      });

      it("re-mints once, then names the rejection, when an SSE server refuses every token", async () => {
        refuses = () => true;
        const rejected = await setup({
          topology,
          dpop,
          idpSession: true,
          serverType: "sse",
        });

        const err = await connectFailure(rejected);

        expect(err).toBeInstanceOf(AccessTokenRejectedError);
        expect((err as Error).message).toContain(named);
        expect(rejected.getStatus()).toBe("error");
        expect(mints()).toEqual({ exchanges: 2, redemptions: 2 });
      });

      it("re-mints once, every time, when the server revokes the token mid-session", async () => {
        const session = await setup({ topology, dpop, idpSession: true });
        await session.connect();
        const revoked = new Set<string>();
        refuses = (token) => revoked.has(token);

        // Twice over: a re-minted token that went on to work earns the next
        // rejection a re-mint of its own.
        for (const round of [1, 2]) {
          revoked.add((await session.getOAuthTokens())!.access_token);
          const { tools } = await session.listTools();
          expect(tools.length).toBeGreaterThan(0);
          expect(session.getStatus()).toBe("connected");
          expect(mints()).toEqual({
            exchanges: 1 + round,
            redemptions: 1 + round,
          });
        }
      });

      it("re-mints once for two requests refused together, leaving a call in flight alone", async () => {
        const session = await setup({ topology, dpop, idpSession: true });
        await session.connect();
        const { tools } = await session.listTools();
        const inFlight = session.callTool(
          tools.find((tool) => tool.name === "held_write")!,
          {},
        );
        await vi.waitFor(() => expect(heldCall.runs).toBe(1));
        const revoked = (await session.getOAuthTokens())!.access_token;
        // Neither refusal is sent until the server has both requests.
        let refused = 0;
        let refuseBoth!: () => void;
        const bothArrived = new Promise<void>((resolve) => {
          refuseBoth = resolve;
        });
        refuses = async (token) => {
          if (token !== revoked) return false;
          refused += 1;
          if (refused === 2) refuseBoth();
          await bothArrived;
          return true;
        };

        await Promise.all([session.listTools(), session.listPrompts()]);
        expect(refused).toBe(2);
        // Sent again, the held call would have run a second time by the end of
        // a further round trip.
        await session.listTools();
        heldCall.release();
        expect((await inFlight).success).toBe(true);
        expect(heldCall.runs).toBe(1);
        expect(mints()).toEqual({ exchanges: 2, redemptions: 2 });
      });

      it("mints for a new connect after one that had to re-mint", async () => {
        const session = await setup({ topology, dpop, idpSession: true });
        let refused: string | undefined;
        refuses = (token) => token === (refused ??= token);

        await session.connect();
        expect(mints()).toEqual({ exchanges: 2, redemptions: 2 });

        await session.disconnect();
        await session.connect();
        expect(mints()).toEqual({ exchanges: 3, redemptions: 3 });
      });

      it("names the rejection when the server starts refusing every token mid-session", async () => {
        const session = await setup({ topology, dpop, idpSession: true });
        await session.connect();
        refuses = () => true;

        await expect(session.listTools()).rejects.toBeInstanceOf(
          AccessTokenRejectedError,
        );
        expect(mints()).toEqual({ exchanges: 2, redemptions: 2 });
      });
    });
  });
});
