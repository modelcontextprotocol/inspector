/**
 * End-to-end DPoP under enterprise-managed authorization (#3227).
 *
 * #3194 signs EMA's leg-3 token request (redeeming the ID-JAG at the resource
 * AS) with the server's DPoP key, and presents the DPoP-bound token it returns
 * with proofs. Its unit tests cover each piece; this runs them together over
 * real sockets: the mock resource AS verifies the leg-3 proof and binds the
 * JWT it mints through `cnf.jkt`, and the protected-resource test server
 * checks every request's proof against that binding. So the suite fails if
 * leg 3 goes out unsigned (the AS mints a Bearer token, which the assertions
 * on the token type and the AS's proof count catch) or if the transport
 * presents the bound token without a proof (the server refuses it).
 *
 * Both client topologies run: the Node path, where the transport signs, and
 * the web split, where the browser side runs leg 3 through the backend's fetch
 * proxy and the backend presents the token with the key it was handed.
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
import { serve, type ServerType } from "@hono/node-server";
import crypto from "node:crypto";
import {
  decodeJwt,
  exportJWK,
  generateKeyPair,
  importJWK,
  SignJWT,
  type JWK,
} from "jose";
import { InspectorClient } from "@inspector/core/mcp/inspectorClient.js";
import { createTransportNode } from "@inspector/core/mcp/node/transport.js";
import { createRemoteTransport } from "@inspector/core/mcp/remote/createRemoteTransport.js";
import { createRemoteFetch } from "@inspector/core/mcp/remote/createRemoteFetch.js";
import { createRemoteApp } from "@inspector/core/mcp/remote/node/server.js";
import { RemoteOAuthStorage } from "@inspector/core/auth/remote/storage-remote.js";
import { ConsoleNavigation } from "@inspector/core/auth/providers.js";
import {
  clearAllOAuthClientState,
  NodeOAuthStorage,
} from "@inspector/core/auth/node/index.js";
import { flushStoreFileWrites } from "@inspector/core/storage/store-io.js";
import type { OAuthStorage } from "@inspector/core/auth/storage.js";
import type { InspectorClientOptions } from "@inspector/core/mcp/inspectorClient.js";
import type {
  InspectorClientEnvironment,
  MCPServerConfig,
} from "@inspector/core/mcp/types.js";
import {
  TestServerHttp,
  getDefaultServerConfig,
  createExternalResourceOAuthTestServerConfig,
  clearDpopTestData,
  getAcceptedDpopProofs,
  jwkThumbprint,
} from "@modelcontextprotocol/inspector-test-server";
import { createStaticRedirectUrlProvider } from "../helpers/oauth-client-fixtures.js";
import {
  createEmaMockKeyMaterial,
  createMockIdToken,
  EMA_MOCK_IDP_CLIENT_ID,
  EMA_MOCK_IDP_CLIENT_SECRET,
  EMA_MOCK_RESOURCE_CLIENT_ID,
  EMA_MOCK_RESOURCE_CLIENT_SECRET,
  startMockIdpServer,
  startMockResourceAsServer,
  type MockResourceAsServer,
  type StoppableMockServer,
} from "./ema-mock-servers.js";

const testRedirectUrl = "http://127.0.0.1:3001/oauth/callback";
const oauthTestStatePath = path.join(
  os.tmpdir(),
  `mcp-ema-${process.pid}-inspectorClient-ema-dpop-e2e.json`,
);

async function waitForProtectedResourceMetadata(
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

/** POST a JSON-RPC ping to the MCP server with the given credentials. */
function postPing(
  mcpUrl: string,
  authorization: string,
  proof?: string,
): Promise<Response> {
  return fetch(mcpUrl, {
    method: "POST",
    headers: {
      Authorization: authorization,
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
      ...(proof !== undefined && { DPoP: proof }),
    },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" }),
  });
}

/** A DPoP proof (RFC 9449 §4.2) for a POST to `url` presenting `accessToken`. */
async function buildProof(
  privateJwk: JWK,
  publicJwk: JWK,
  url: string,
  accessToken: string,
): Promise<string> {
  const { kty, crv, x, y } = publicJwk;
  return new SignJWT({
    htm: "POST",
    htu: url,
    jti: crypto.randomUUID(),
    ath: crypto.createHash("sha256").update(accessToken).digest("base64url"),
  })
    .setProtectedHeader({
      typ: "dpop+jwt",
      alg: "ES256",
      jwk: { kty, crv, x, y },
    })
    .setIssuedAt()
    .sign(await importJWK(privateJwk, "ES256"));
}

/** A fresh P-256 key pair as JWKs, unrelated to any key the client holds. */
async function freshEs256Jwks(): Promise<{ privateJwk: JWK; publicJwk: JWK }> {
  const pair = await generateKeyPair("ES256", { extractable: true });
  return {
    privateJwk: await exportJWK(pair.privateKey),
    publicJwk: await exportJWK(pair.publicKey),
  };
}

interface Topology {
  name: string;
  /** The client's environment, and the storage leg 3 saves the key in. */
  setup: () => Promise<{
    storage: OAuthStorage;
    environment: (storage: OAuthStorage) => InspectorClientEnvironment;
  }>;
}

describe("InspectorClient EMA + DPoP E2E (#3227)", () => {
  let mcpServer: TestServerHttp | undefined;
  let client: InspectorClient | undefined;
  let mockIdp: StoppableMockServer | undefined;
  let mockAs: MockResourceAsServer | undefined;
  let backend: ServerType | undefined;
  let backendDir: string | undefined;

  afterAll(async () => {
    await fs.rm(oauthTestStatePath, { force: true });
  });

  beforeEach(async () => {
    await clearAllOAuthClientState();
    clearDpopTestData();
    vi.spyOn(console, "log").mockImplementation(() => {});
  });

  afterEach(async () => {
    await client?.disconnect();
    await mcpServer?.stop();
    await mockIdp?.stop();
    await mockAs?.stop();
    if (backend) {
      const closing = backend;
      await new Promise<void>((done) => closing.close(() => done()));
    }
    if (backendDir) await fs.rm(backendDir, { recursive: true, force: true });
    client = mcpServer = mockIdp = mockAs = backend = backendDir = undefined;
    vi.restoreAllMocks();
  });

  const topologies: Topology[] = [
    {
      name: "Node transport",
      setup: async () => ({
        storage: new NodeOAuthStorage(oauthTestStatePath),
        environment: (storage) => ({
          transport: createTransportNode,
          oauth: {
            storage,
            navigation: new ConsoleNavigation(),
            redirectUrlProvider:
              createStaticRedirectUrlProvider(testRedirectUrl),
          },
        }),
      }),
    },
    {
      name: "web split (backend presents the token)",
      setup: async () => {
        backendDir = await fs.mkdtemp(
          path.join(os.tmpdir(), "inspector-ema-dpop-backend-"),
        );
        const remote = await startRemoteBackend(backendDir);
        backend = remote.server;
        const connection = {
          baseUrl: remote.baseUrl,
          authToken: remote.authToken,
        };
        return {
          storage: new RemoteOAuthStorage(connection),
          environment: (storage) => ({
            transport: createRemoteTransport(connection),
            fetch: createRemoteFetch(connection),
            oauth: {
              storage,
              navigation: new ConsoleNavigation(),
              redirectUrlProvider:
                createStaticRedirectUrlProvider(testRedirectUrl),
            },
          }),
        };
      },
    },
  ];

  /**
   * Start the mock IdP, the DPoP-speaking mock resource AS and a
   * protected-resource MCP server that accepts its DPoP-bound tokens, seed an
   * IdP session so EMA runs silently (legs 2–3), and build the client.
   */
  async function connectEmaWithDpop(
    topology: Topology,
    requireNonce: boolean,
    getTempScopes?: string[],
  ): Promise<{ storage: OAuthStorage; mcpUrl: string }> {
    const keys = await createEmaMockKeyMaterial();
    mockAs = await startMockResourceAsServer({
      keys,
      dpop: { requireNonce },
    });
    mockIdp = await startMockIdpServer();

    const baseConfig = getDefaultServerConfig();
    mcpServer = new TestServerHttp({
      ...baseConfig,
      ...(getTempScopes && {
        tools: baseConfig.tools!.map((tool) =>
          tool.name === "get_temp"
            ? { ...tool, requiredScopes: getTempScopes }
            : tool,
        ),
      }),
      serverType: "streamable-http",
      ...createExternalResourceOAuthTestServerConfig({
        authorizationServers: [mockAs.baseUrl],
        requireAuth: true,
        scopesSupported: ["mcp"],
        accessTokenIssuers: [mockAs.baseUrl],
        jwksUri: `${mockAs.baseUrl}/jwks`,
        dpop: true,
        dpopRequireNonce: requireNonce,
      }),
    });
    const serverBase = `http://127.0.0.1:${await mcpServer.start()}`;
    const mcpUrl = `${serverBase}/mcp`;
    await waitForProtectedResourceMetadata(serverBase);

    const { storage, environment } = await topology.setup();
    await storage.saveIdpSession(mockIdp.baseUrl, {
      idToken: await createMockIdToken(mockIdp.baseUrl),
    });
    await flushStoreFileWrites(oauthTestStatePath);

    const options: InspectorClientOptions = {
      environment: environment(storage),
      oauth: {
        enterpriseManaged: true,
        clientId: EMA_MOCK_RESOURCE_CLIENT_ID,
        clientSecret: EMA_MOCK_RESOURCE_CLIENT_SECRET,
        scope: "mcp",
        dpop: true,
      },
      enterpriseManagedAuth: {
        idp: {
          issuer: mockIdp.baseUrl,
          clientId: EMA_MOCK_IDP_CLIENT_ID,
          clientSecret: EMA_MOCK_IDP_CLIENT_SECRET,
        },
      },
    };
    client = new InspectorClient(
      { type: "streamable-http", url: mcpUrl } as MCPServerConfig,
      options,
    );
    await client.connect();
    return { storage, mcpUrl };
  }

  describe.each(topologies)("$name", (topology) => {
    it.each([
      { nonce: "without a server nonce", requireNonce: false },
      { nonce: "with a server nonce", requireNonce: true },
    ])(
      "signs leg 3 and presents the bound token with proofs, $nonce",
      async ({ requireNonce }) => {
        const { storage, mcpUrl } = await connectEmaWithDpop(
          topology,
          requireNonce,
        );
        expect(client!.getStatus()).toBe("connected");

        // Leg 3 went out signed: the resource AS verified a proof (after
        // its nonce round trip, when it demands one) and saw no unsigned
        // request, so it minted a DPoP-bound token.
        expect(mockAs!.getDpopStats()).toEqual({
          acceptedProofs: 1,
          nonceChallenges: requireNonce ? 1 : 0,
          unsignedRequests: 0,
        });
        const tokens = await client!.getOAuthTokens();
        expect(tokens?.token_type).toBe("DPoP");

        // The token is bound to the key leg 3 signed with, and that is the
        // key saved for this server — the one the transport signs with.
        const key = await storage.getDpopKey(mcpUrl);
        expect(key).toBeDefined();
        const { crv, kty, x, y } = key!.publicJwk;
        expect(decodeJwt(tokens!.access_token).cnf).toEqual({
          jkt: jwkThumbprint({ crv, kty, x, y }),
        });

        // The resource accepted proofs for the bound token, and a tool call
        // over it succeeds.
        const { tools } = await client!.listTools();
        const echo = tools.find((tool) => tool.name === "echo");
        expect(echo).toBeDefined();
        const result = await client!.callTool(echo!, { message: "dpop" });
        expect(result.success).toBe(true);
        expect(getAcceptedDpopProofs().resource).toBeGreaterThan(0);
      },
    );
  });

  it("refuses the bound token presented without a proof", async () => {
    const [nodeTopology] = topologies;
    const { mcpUrl } = await connectEmaWithDpop(nodeTopology!, false);
    const tokens = await client!.getOAuthTokens();

    // RFC 9449 §7.1: a DPoP-bound token is not a Bearer token. This is the
    // server half the suite relies on to fail a transport that drops the proof.
    for (const authorization of [
      `Bearer ${tokens!.access_token}`,
      `DPoP ${tokens!.access_token}`,
    ]) {
      const res = await postPing(mcpUrl, authorization);
      expect(res.status).toBe(401);
      expect(res.headers.get("www-authenticate")).toMatch(
        /^DPoP error="(invalid_token|invalid_dpop_proof)"/,
      );
    }
  });

  // The fixture half of the suite's guarantee: the server must check the JWT
  // and its `cnf.jkt` binding, not merely that some well-formed proof came
  // along (Copilot, PR #3228).
  it("refuses a proof from another key, and a bound JWT the AS did not sign", async () => {
    const [nodeTopology] = topologies;
    const { storage, mcpUrl } = await connectEmaWithDpop(nodeTopology!, false);
    const token = (await client!.getOAuthTokens())!.access_token;
    const stored = (await storage.getDpopKey(mcpUrl))!;
    const ownKey = {
      privateJwk: { ...stored.privateJwk } as JWK,
      publicJwk: { ...stored.publicJwk } as JWK,
    };

    // Control: the client's own key, signing a correct proof, is accepted.
    const accepted = await postPing(
      mcpUrl,
      `DPoP ${token}`,
      await buildProof(ownKey.privateJwk, ownKey.publicJwk, mcpUrl, token),
    );
    expect(accepted.status).not.toBe(401);

    // A valid proof, but from a key the token is not bound to.
    const other = await freshEs256Jwks();
    const wrongKey = await postPing(
      mcpUrl,
      `DPoP ${token}`,
      await buildProof(other.privateJwk, other.publicJwk, mcpUrl, token),
    );
    expect(wrongKey.status).toBe(401);
    expect(wrongKey.headers.get("www-authenticate")).toMatch(
      /^DPoP error="invalid_token"/,
    );

    // A JWT carrying the same claims and binding, signed by a key that is not
    // the resource AS's, with a valid proof from the bound key.
    const { privateKey: forgerKey } = await generateKeyPair("RS256");
    const forged = await new SignJWT({ ...decodeJwt(token) })
      .setProtectedHeader({ alg: "RS256", kid: "ema-mock-key" })
      .sign(forgerKey);
    const forgedRes = await postPing(
      mcpUrl,
      `DPoP ${forged}`,
      await buildProof(ownKey.privateJwk, ownKey.publicJwk, mcpUrl, forged),
    );
    expect(forgedRes.status).toBe(401);
    expect(forgedRes.headers.get("www-authenticate")).toMatch(
      /^DPoP error="invalid_token"/,
    );
  });

  // An external AS's token is bound by `cnf.jkt`, not in the server's own
  // binding map, so the scope check must still answer it under the `DPoP`
  // scheme (Copilot, PR #3228).
  it("challenges a bound token's insufficient_scope under the DPoP scheme", async () => {
    const [nodeTopology] = topologies;
    const { storage, mcpUrl } = await connectEmaWithDpop(nodeTopology!, false, [
      "weather:read",
    ]);
    const token = (await client!.getOAuthTokens())!.access_token;
    const stored = (await storage.getDpopKey(mcpUrl))!;
    const res = await fetch(mcpUrl, {
      method: "POST",
      headers: {
        Authorization: `DPoP ${token}`,
        DPoP: await buildProof(
          { ...stored.privateJwk } as JWK,
          { ...stored.publicJwk } as JWK,
          mcpUrl,
          token,
        ),
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name: "get_temp", arguments: { city: "NYC" } },
      }),
    });
    expect(res.status).toBe(403);
    expect(res.headers.get("www-authenticate")).toMatch(
      /^DPoP error="insufficient_scope", scope="weather:read"/,
    );
  });
});
