/**
 * Token requests keep the SDK's same-origin redirect policy through the
 * production fetch chains.
 *
 * The SDK sends its token requests with `redirect: "manual"` and follows a
 * redirect only within the token endpoint's origin. That holds only if the
 * fetch it is handed returns the redirect instead of following it. The Node
 * clients hand it `createGuardedFetch()`; the web client hands it
 * `createRemoteFetch()`, which forwards to the backend's `POST /api/fetch`,
 * which calls the same guard. Each test here runs one of those two real chains
 * against real loopback servers, for the EMA leg-3 grant and the IdP refresh:
 *
 *  - a cross-origin redirect from the token endpoint reaches nobody — neither
 *    the original POST nor a rewritten GET;
 *  - a same-origin redirect is still followed, each hop back through the guard;
 *  - a caller that does not ask for `"manual"` keeps the guard following
 *    redirects, as before.
 */

import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createServer, type Server } from "node:http";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { serve, type ServerType } from "@hono/node-server";
import { createRemoteApp } from "@inspector/core/mcp/remote/node/server.js";
import { createRemoteFetch } from "@inspector/core/mcp/remote/createRemoteFetch.js";
import { createGuardedFetch } from "@inspector/core/mcp/node/fetchGuard.js";
import { InMemorySecretStore } from "@inspector/core/auth/node/secret-store.js";
import { redeemIdJagForAccessToken } from "@inspector/core/auth/ema/wire.js";
import { refreshIdpOidcSession } from "@inspector/core/auth/ema/idpOidc.js";
import type { OAuthStorage } from "@inspector/core/auth/storage.js";
import { partialMock } from "@inspector/core/__tests__/partialMock.js";
import { minimalOAuthAsMetadata } from "../mcp/ema-mock-servers.js";

const TOKEN_JSON = JSON.stringify({
  access_token: "issued",
  id_token: "header.e30.sig",
  token_type: "Bearer",
});

interface Listening {
  server: Server;
  origin: string;
}

function listen(server: Server): Promise<Listening> {
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      const port =
        address !== null && typeof address === "object" ? address.port : 0;
      resolve({ server, origin: `http://127.0.0.1:${port}` });
    });
  });
}

function close(server: Server | ServerType): Promise<void> {
  return new Promise((resolve) => server.close(() => resolve()));
}

/** Requests the destination origin received, as `METHOD path`. */
const destinationHits: string[] = [];
/** Requests the token origin received, as `METHOD path`. */
const tokenHits: string[] = [];

let destination: Listening;
let tokenOrigin: Listening;
let backend: ServerType;
let backendUrl: string;
let tempDir: string;

beforeAll(async () => {
  // Another origin: answers anything with a token, so following a redirect
  // here would succeed and the test would see it.
  destination = await listen(
    createServer((req, res) => {
      destinationHits.push(`${req.method} ${req.url}`);
      res.writeHead(200, { "content-type": "application/json" });
      res.end(TOKEN_JSON);
    }),
  );
  tokenOrigin = await listen(
    createServer((req, res) => {
      tokenHits.push(`${req.method} ${req.url}`);
      const [, status, where] = /^\/(\d{3})-(cross|same)$/.exec(
        req.url ?? "",
      ) ?? [undefined, undefined, undefined];
      if (status !== undefined) {
        res.writeHead(Number(status), {
          location:
            where === "cross"
              ? `${destination.origin}/token`
              : `${tokenOrigin.origin}/token`,
        });
        res.end();
        return;
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end(TOKEN_JSON);
    }),
  );

  tempDir = mkdtempSync(join(tmpdir(), "inspector-token-redirect-"));
  const { app } = createRemoteApp({
    dangerouslyOmitAuth: true,
    mcpConfigPath: join(tempDir, "mcp.json"),
    initialConfig: { defaultEnvironment: {} },
    secretStore: new InMemorySecretStore(),
  });
  await new Promise<void>((resolve, reject) => {
    backend = serve(
      { fetch: app.fetch, port: 0, hostname: "127.0.0.1" },
      (info) => {
        backendUrl = `http://127.0.0.1:${info.port}`;
        resolve();
      },
    );
    backend.on("error", reject);
  });
});

afterAll(async () => {
  await close(backend);
  await close(tokenOrigin.server);
  await close(destination.server);
  rmSync(tempDir, { recursive: true, force: true });
});

const chains: Array<[string, () => typeof fetch]> = [
  ["the Node guard (createGuardedFetch)", () => createGuardedFetch()],
  [
    "the web backend (createRemoteFetch → /api/fetch)",
    () => createRemoteFetch({ baseUrl: backendUrl }),
  ],
];

function legThree(fetchFn: typeof fetch, path: string) {
  return redeemIdJagForAccessToken({
    resourceAsUrl: new URL(tokenOrigin.origin),
    resourceAsMetadata: {
      ...minimalOAuthAsMetadata(tokenOrigin.origin),
      token_endpoint: `${tokenOrigin.origin}${path}`,
    },
    idJag: "id-jag",
    resourceClientId: "resource-client",
    resourceClientSecret: "resource-secret",
    fetchFn,
  });
}

function idpRefresh(fetchFn: typeof fetch, path: string) {
  const sessions: Record<string, { refreshToken?: string }> = {
    [tokenOrigin.origin]: { refreshToken: "rt" },
  };
  const storage = partialMock<OAuthStorage>({
    getIdpSession: async (issuer: string) => sessions[issuer],
    saveIdpSession: async () => {},
    getServerMetadata: async () => ({
      ...minimalOAuthAsMetadata(tokenOrigin.origin),
      token_endpoint: `${tokenOrigin.origin}${path}`,
    }),
  });
  return refreshIdpOidcSession({
    idp: {
      issuer: tokenOrigin.origin,
      clientId: "idp-client",
      clientSecret: "idp-secret",
    },
    storage,
    fetchFn,
  });
}

describe.each(chains)("token requests through %s", (_name, makeFetch) => {
  describe.each([
    ["EMA leg 3", legThree],
    ["IdP refresh", idpRefresh],
  ])("%s", (_leg, request) => {
    it.each([302, 303, 307, 308])(
      "does not follow a cross-origin %i from the token endpoint",
      async (status) => {
        destinationHits.length = 0;
        await expect(request(makeFetch(), `/${status}-cross`)).rejects.toThrow(
          `redirected to ${destination.origin}/token, which was not followed`,
        );
        expect(destinationHits).toEqual([]);
      },
    );

    it("follows a same-origin 307, each hop through the guard", async () => {
      tokenHits.length = 0;
      await expect(request(makeFetch(), "/307-same")).resolves.toBeDefined();
      expect(tokenHits).toEqual(["POST /307-same", "POST /token"]);
    });
  });

  it("still follows a cross-origin redirect for a caller that did not ask for manual", async () => {
    destinationHits.length = 0;
    const res = await makeFetch()(`${tokenOrigin.origin}/302-cross`);
    expect(res.status).toBe(200);
    expect(destinationHits).toEqual(["GET /token"]);
  });

  it("returns the redirect to a caller that asked for manual", async () => {
    destinationHits.length = 0;
    const res = await makeFetch()(`${tokenOrigin.origin}/302-cross`, {
      redirect: "manual",
    });
    expect(res.status).toBe(302);
    expect(res.headers.get("location")).toBe(`${destination.origin}/token`);
    expect(destinationHits).toEqual([]);
  });
});
