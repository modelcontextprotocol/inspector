import { describe, it, expect, vi, beforeEach } from "vitest";
import {
  createStoredDpopKey,
  dpopSessionFromStoredKey,
} from "@inspector/core/auth/dpop.js";
import type { OAuthStorage } from "@inspector/core/auth/storage.js";
import {
  mintEmaResourceTokens,
  trySilentEmaAuth,
  startEmaIdpAuthorization,
  completeEmaIdpAuthorizationAndMint,
  refreshEmaResourceTokens,
  emaDpopBinding,
  type EmaFlowConfig,
} from "@inspector/core/auth/ema/emaFlow.js";
import type { EmaResourceContext } from "@inspector/core/auth/ema/resourceContext.js";
import {
  GRANT_TYPE_JWT_BEARER,
  GRANT_TYPE_TOKEN_EXCHANGE,
  TOKEN_TYPE_ID_JAG,
} from "@inspector/core/auth/ema/constants.js";
import {
  EMA_MOCK_IDP_CLIENT_ID,
  EMA_MOCK_IDP_CLIENT_SECRET,
  EMA_MOCK_RESOURCE_CLIENT_ID,
  EMA_MOCK_RESOURCE_CLIENT_SECRET,
  minimalOAuthAsMetadata,
} from "../../../integration/mcp/ema-mock-servers.js";
import { partialMock } from "@inspector/core/__tests__/partialMock.js";

type ClientInfo = Awaited<ReturnType<OAuthStorage["getClientInformation"]>>;

const IDP_ISSUER = "https://idp.ema.test";
const AS_ISSUER = "https://as.ema.test";
const MCP_RESOURCE = "http://127.0.0.1:9999/";
const SERVER_URL = "http://127.0.0.1:9999/mcp";

function jwtWithExp(expSec: number): string {
  const payload = btoa(JSON.stringify({ exp: expSec }))
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");
  return `header.${payload}.sig`;
}

function createMemoryStorage(
  idpSessions: Record<string, { idToken?: string; refreshToken?: string }> = {},
  savedTokens: Record<string, unknown> = {},
): OAuthStorage {
  const metadataByKey: Record<string, unknown> = {};
  const clientInfoByKey: Record<string, ClientInfo> = {};
  const codeVerifierByKey: Record<string, string> = {};
  return partialMock<OAuthStorage>({
    load: vi.fn().mockResolvedValue(undefined),
    getIdpSession: vi.fn(async (issuer: string) => idpSessions[issuer]),
    saveIdpSession: vi.fn(async (issuer: string, updates) => {
      idpSessions[issuer] = { ...idpSessions[issuer], ...updates };
    }),
    clearIdpSession: vi.fn(),
    getServerMetadata: vi.fn(async (key: string) => metadataByKey[key] ?? null),
    saveServerMetadata: vi.fn(async (key: string, metadata: unknown) => {
      metadataByKey[key] = metadata;
    }),
    getClientInformation: vi.fn(async (key: string) => clientInfoByKey[key]),
    savePreregisteredClientInformation: vi.fn(
      async (key: string, info: ClientInfo) => {
        clientInfoByKey[key] = info;
      },
    ),
    getCodeVerifier: vi.fn(async (key: string) => codeVerifierByKey[key]),
    saveCodeVerifier: vi.fn(async (key: string, verifier: string) => {
      codeVerifierByKey[key] = verifier;
    }),
    clearCodeVerifier: vi.fn(async (key: string) => {
      delete codeVerifierByKey[key];
    }),
    getTokens: vi.fn(async (url: string) => savedTokens[url] as never),
    saveTokens: vi.fn(async (url: string, tokens) => {
      savedTokens[url] = tokens;
    }),
    getScope: vi.fn(async () => undefined),
    saveScope: vi.fn(),
    saveDpopKey: vi.fn(async () => undefined),
    clear: vi.fn(),
    clearEnterpriseManagedResourceServers: vi.fn(),
    takeRevocationSnapshot: vi.fn().mockResolvedValue({ byIssuer: {} }),
  });
}

function baseConfig(storage: OAuthStorage): EmaFlowConfig {
  return {
    serverUrl: SERVER_URL,
    idp: {
      issuer: IDP_ISSUER,
      clientId: EMA_MOCK_IDP_CLIENT_ID,
      clientSecret: EMA_MOCK_IDP_CLIENT_SECRET,
    },
    resourceClientId: EMA_MOCK_RESOURCE_CLIENT_ID,
    resourceClientSecret: EMA_MOCK_RESOURCE_CLIENT_SECRET,
    scope: "mcp",
    redirectUrl: "http://127.0.0.1:3000/oauth/callback",
    storage,
  };
}

function resourceContext(): EmaResourceContext {
  return {
    resourceMetadata: {
      resource: MCP_RESOURCE,
      authorization_servers: [AS_ISSUER],
      scopes_supported: ["mcp"],
    },
    resourceAsUrl: new URL(AS_ISSUER),
    resourceUrl: new URL(MCP_RESOURCE),
    scope: "mcp",
  };
}

function mockEmaFetch(idToken: string) {
  return vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    if (url.includes("/.well-known/oauth-protected-resource")) {
      return new Response(
        JSON.stringify({
          resource: MCP_RESOURCE,
          authorization_servers: [AS_ISSUER],
          scopes_supported: ["mcp"],
        }),
      );
    }
    if (
      url.includes("/.well-known/oauth-authorization-server") &&
      url.startsWith(IDP_ISSUER)
    ) {
      return new Response(JSON.stringify(minimalOAuthAsMetadata(IDP_ISSUER)));
    }
    if (url === `${IDP_ISSUER}/token`) {
      const body = new URLSearchParams(init?.body as string);
      if (body.get("grant_type") === "refresh_token") {
        const refreshed = jwtWithExp(Math.floor(Date.now() / 1000) + 3600);
        return new Response(
          JSON.stringify({
            access_token: "idp-access",
            id_token: refreshed,
            token_type: "Bearer",
          }),
        );
      }
      if (body.get("grant_type") === "authorization_code") {
        return new Response(
          JSON.stringify({
            access_token: "idp-access",
            id_token: idToken,
            refresh_token: "idp-refresh",
            token_type: "Bearer",
          }),
        );
      }
      expect(body.get("grant_type")).toBe(GRANT_TYPE_TOKEN_EXCHANGE);
      expect(body.get("subject_token")).toBe(idToken);
      return new Response(
        JSON.stringify({
          access_token: "id-jag-from-mock",
          issued_token_type: TOKEN_TYPE_ID_JAG,
        }),
      );
    }
    if (
      url.includes("/.well-known/oauth-authorization-server") &&
      url.startsWith(AS_ISSUER)
    ) {
      return new Response(JSON.stringify(minimalOAuthAsMetadata(AS_ISSUER)));
    }
    if (url === `${AS_ISSUER}/token`) {
      const body = new URLSearchParams(init?.body as string);
      expect(body.get("grant_type")).toBe(GRANT_TYPE_JWT_BEARER);
      return new Response(
        JSON.stringify({
          access_token: "resource-access-token",
          token_type: "Bearer",
        }),
      );
    }
    throw new Error(`unexpected fetch: ${url}`);
  });
}

describe("emaFlow", () => {
  let storage: OAuthStorage;
  const idpSessions: Record<
    string,
    { idToken?: string; refreshToken?: string }
  > = {};

  beforeEach(() => {
    Object.keys(idpSessions).forEach((k) => delete idpSessions[k]);
    storage = createMemoryStorage(idpSessions);
  });

  it("mintEmaResourceTokens runs legs 2–3 when IdP session is valid", async () => {
    const exp = Math.floor(Date.now() / 1000) + 3600;
    const idToken = jwtWithExp(exp);
    idpSessions[IDP_ISSUER] = { idToken };

    const { tokens } = await mintEmaResourceTokens(
      { ...baseConfig(storage), fetchFn: mockEmaFetch(idToken) },
      resourceContext(),
    );

    expect(tokens.access_token).toBe("resource-access-token");
  });

  // #3194: with DPoP on, leg 3 carries a proof from the configured session;
  // leg 2 (the IdP's token exchange) never does. The key that signed is saved
  // beside the tokens, so a key replaced mid-flight cannot orphan them.
  it("signs only the leg-3 token request with DPoP and saves its key with the tokens", async () => {
    const exp = Math.floor(Date.now() / 1000) + 3600;
    const idToken = jwtWithExp(exp);
    idpSessions[IDP_ISSUER] = { idToken };
    const key = await createStoredDpopKey();
    const session = await dpopSessionFromStoredKey(key);
    const baseFetch = mockEmaFetch(idToken);
    const dpopByUrl = new Map<string, string | null>();
    const fetchFn = vi.fn(
      async (input: RequestInfo | URL, init?: RequestInit) => {
        if (init?.method === "POST") {
          dpopByUrl.set(String(input), new Headers(init.headers).get("DPoP"));
        }
        return baseFetch(input, init);
      },
    ) as typeof fetch;

    const tokens = await refreshEmaResourceTokens({
      ...baseConfig(storage),
      fetchFn,
      dpop: async () => ({ key, session }),
    });

    expect(tokens?.access_token).toBe("resource-access-token");
    expect(dpopByUrl.get(`${AS_ISSUER}/token`)).toMatch(/^ey/);
    expect(dpopByUrl.get(`${IDP_ISSUER}/token`)).toBeNull();
    expect(storage.saveDpopKey).toHaveBeenCalledWith(SERVER_URL, key);
  });

  it("saves no DPoP key when DPoP is off", async () => {
    const exp = Math.floor(Date.now() / 1000) + 3600;
    const idToken = jwtWithExp(exp);
    idpSessions[IDP_ISSUER] = { idToken };
    await refreshEmaResourceTokens({
      ...baseConfig(storage),
      fetchFn: mockEmaFetch(idToken),
    });
    expect(storage.saveDpopKey).not.toHaveBeenCalled();
  });

  describe("emaDpopBinding (#3194)", () => {
    it("is undefined when the provider has no key (DPoP off)", async () => {
      expect(
        await emaDpopBinding({
          dpop: async () => undefined,
          dpopKeyForRemote: async () => undefined,
        }),
      ).toBeUndefined();
    });

    it("reuses the provider's session when it signs with the key", async () => {
      const key = await createStoredDpopKey();
      const session = await dpopSessionFromStoredKey(key);
      const binding = await emaDpopBinding({
        dpop: async () => session,
        dpopKeyForRemote: async () => key,
      });
      expect(binding).toEqual({ key, session });
    });

    it("builds a session over the key when the provider's moved on", async () => {
      const key = await createStoredDpopKey();
      const other = await dpopSessionFromStoredKey(await createStoredDpopKey());
      const binding = await emaDpopBinding({
        dpop: async () => other,
        dpopKeyForRemote: async () => key,
      });
      expect(binding?.key).toBe(key);
      expect(binding?.session).not.toBe(other);
      expect(binding?.session.thumbprint).toBe(key.thumbprint);
    });
  });

  it("mintEmaResourceTokens throws when IdP session is missing", async () => {
    await expect(
      mintEmaResourceTokens(
        { ...baseConfig(storage), fetchFn: mockEmaFetch("unused") },
        resourceContext(),
      ),
    ).rejects.toThrow("Valid IdP ID Token required for EMA token mint");
  });

  // The resource-AS credentials are configured per server, but the MCP
  // server's own metadata names the authorization server. An expected issuer
  // pins it, and a mismatch must stop the mint before anything is sent.
  describe("expected issuer of the resource authorization server", () => {
    function sentTokenRequests(fetchFn: ReturnType<typeof mockEmaFetch>) {
      return fetchFn.mock.calls
        .map(([input]) => String(input))
        .filter((url) => url.endsWith("/token"));
    }

    it("aborts before the ID Token is read or any token request is sent on a mismatch", async () => {
      // Expired, with a refresh token: reading it would POST to the IdP.
      idpSessions[IDP_ISSUER] = {
        idToken: jwtWithExp(Math.floor(Date.now() / 1000) - 60),
        refreshToken: "rt",
      };
      const fetchFn = mockEmaFetch(jwtWithExp(0));

      await expect(
        mintEmaResourceTokens(
          {
            ...baseConfig(storage),
            resourceExpectedIssuer: "https://other-as.ema.test",
            fetchFn,
          },
          resourceContext(),
        ),
      ).rejects.toThrow(
        `The MCP server's authorization server is ${AS_ISSUER}, not the expected issuer https://other-as.ema.test configured for this server; no credentials were sent`,
      );
      expect(sentTokenRequests(fetchFn)).toEqual([]);
      expect(storage.getIdpSession).not.toHaveBeenCalled();
    });

    it("mints when the issuer matches, tolerating one trailing slash", async () => {
      const idToken = jwtWithExp(Math.floor(Date.now() / 1000) + 3600);
      idpSessions[IDP_ISSUER] = { idToken };
      const fetchFn = mockEmaFetch(idToken);

      const { tokens } = await mintEmaResourceTokens(
        {
          ...baseConfig(storage),
          resourceExpectedIssuer: ` ${AS_ISSUER}/ `,
          fetchFn,
        },
        resourceContext(),
      );

      expect(tokens.access_token).toBe("resource-access-token");
      expect(sentTokenRequests(fetchFn)).toEqual([
        `${IDP_ISSUER}/token`,
        `${AS_ISSUER}/token`,
      ]);
    });

    it("is not enforced when unset or blank", async () => {
      const idToken = jwtWithExp(Math.floor(Date.now() / 1000) + 3600);
      idpSessions[IDP_ISSUER] = { idToken };

      const { tokens } = await mintEmaResourceTokens(
        {
          ...baseConfig(storage),
          resourceExpectedIssuer: "  ",
          fetchFn: mockEmaFetch(idToken),
        },
        resourceContext(),
      );

      expect(tokens.access_token).toBe("resource-access-token");
    });
  });

  it("mintEmaResourceTokens throws when resource client id is missing", async () => {
    const exp = Math.floor(Date.now() / 1000) + 3600;
    idpSessions[IDP_ISSUER] = { idToken: jwtWithExp(exp) };

    await expect(
      mintEmaResourceTokens(
        {
          ...baseConfig(storage),
          resourceClientId: "",
          fetchFn: mockEmaFetch(jwtWithExp(exp)),
        },
        resourceContext(),
      ),
    ).rejects.toThrow(/resource authorization server clientId/);
  });

  it("mintEmaResourceTokens redeems leg 3 as a public client when the secret is empty (#2725)", async () => {
    const exp = Math.floor(Date.now() / 1000) + 3600;
    const idToken = jwtWithExp(exp);
    idpSessions[IDP_ISSUER] = { idToken };
    const fetchFn = mockEmaFetch(idToken);

    const { tokens } = await mintEmaResourceTokens(
      { ...baseConfig(storage), resourceClientSecret: "", fetchFn },
      resourceContext(),
    );

    expect(tokens.access_token).toBe("resource-access-token");
    const leg3 = fetchFn.mock.calls.find(
      ([input]) => String(input) === `${AS_ISSUER}/token`,
    );
    expect(leg3).toBeDefined();
    const body = new URLSearchParams(leg3?.[1]?.body as string);
    expect(body.get("client_id")).toBe(EMA_MOCK_RESOURCE_CLIENT_ID);
    expect(body.has("client_secret")).toBe(false);
    expect(new Headers(leg3?.[1]?.headers).has("authorization")).toBe(false);
  });

  it("mintEmaResourceTokens falls back to the PRM resource when the context has no resourceUrl", async () => {
    const exp = Math.floor(Date.now() / 1000) + 3600;
    const idToken = jwtWithExp(exp);
    idpSessions[IDP_ISSUER] = { idToken };
    const fetchFn = mockEmaFetch(idToken);

    await mintEmaResourceTokens(
      { ...baseConfig(storage), fetchFn },
      { ...resourceContext(), resourceUrl: undefined },
    );

    const bodyFor = (url: string) =>
      new URLSearchParams(
        fetchFn.mock.calls.find(([input]) => String(input) === url)?.[1]
          ?.body as string,
      );
    // Leg 2 must carry `resource`, so it takes the PRM's; leg 3 omits it.
    expect(bodyFor(`${IDP_ISSUER}/token`).get("resource")).toBe(MCP_RESOURCE);
    expect(bodyFor(`${AS_ISSUER}/token`).has("resource")).toBe(false);
  });

  // #3098: the ID-JAG's audience must be the resource AS issuer exactly as its
  // metadata advertises it. Auth0 issuers end in `/`; stripping it (the old
  // behavior) or a `URL` round-trip adding one both break a strict IdP.
  describe("leg 2 audience is the discovered resource AS issuer (#3098)", () => {
    const cases: Array<{ name: string; prmIssuer: string; issuer: string }> = [
      {
        name: "origin with a trailing slash (Auth0)",
        prmIssuer: "https://tenant.auth0.test/",
        issuer: "https://tenant.auth0.test/",
      },
      {
        name: "origin without a trailing slash",
        prmIssuer: "https://as.plain.test",
        issuer: "https://as.plain.test",
      },
      {
        name: "path with a trailing slash",
        prmIssuer: "https://as.path.test/tenant/",
        issuer: "https://as.path.test/tenant/",
      },
      {
        name: "path without a trailing slash",
        prmIssuer: "https://as.path.test/tenant",
        issuer: "https://as.path.test/tenant",
      },
    ];

    function issuerFetch(idToken: string, prmIssuer: string, issuer: string) {
      const tokenEndpoint = `${new URL(issuer).origin}/as-token`;
      return vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        const fromIdp = new URL(url).origin === IDP_ISSUER;
        if (url.includes("/.well-known/oauth-protected-resource")) {
          return new Response(
            JSON.stringify({
              resource: MCP_RESOURCE,
              authorization_servers: [prmIssuer],
            }),
          );
        }
        if (
          url.includes("/.well-known/oauth-authorization-server") &&
          fromIdp
        ) {
          return new Response(
            JSON.stringify(minimalOAuthAsMetadata(IDP_ISSUER)),
          );
        }
        if (url === `${IDP_ISSUER}/token`) {
          expect(
            new URLSearchParams(init?.body as string).get("subject_token"),
          ).toBe(idToken);
          return new Response(
            JSON.stringify({
              access_token: "id-jag-from-mock",
              issued_token_type: TOKEN_TYPE_ID_JAG,
            }),
          );
        }
        if (url.includes("/.well-known/oauth-authorization-server")) {
          return new Response(
            JSON.stringify({
              ...minimalOAuthAsMetadata(issuer),
              token_endpoint: tokenEndpoint,
            }),
          );
        }
        if (url === tokenEndpoint) {
          return new Response(
            JSON.stringify({
              access_token: "resource-access-token",
              token_type: "Bearer",
            }),
          );
        }
        throw new Error(`unexpected fetch: ${url}`);
      });
    }

    it.each(cases)("$name", async ({ prmIssuer, issuer }) => {
      const idToken = jwtWithExp(Math.floor(Date.now() / 1000) + 3600);
      idpSessions[IDP_ISSUER] = { idToken };
      const fetchFn = issuerFetch(idToken, prmIssuer, issuer);

      const { tokens } = await mintEmaResourceTokens({
        ...baseConfig(storage),
        fetchFn,
      });

      expect(tokens.access_token).toBe("resource-access-token");
      const leg2 = fetchFn.mock.calls.find(
        ([input]) => String(input) === `${IDP_ISSUER}/token`,
      );
      expect(
        new URLSearchParams(leg2?.[1]?.body as string).get("audience"),
      ).toBe(issuer);
      // Legs 2 and 3 share one discovery of the resource AS metadata.
      const asDiscoveries = fetchFn.mock.calls.filter(
        ([input]) =>
          String(input).includes("/.well-known/") &&
          new URL(String(input)).origin !== IDP_ISSUER &&
          !String(input).includes("oauth-protected-resource"),
      );
      expect(asDiscoveries).toHaveLength(1);
    });
  });

  it("trySilentEmaAuth saves tagged tokens when mint succeeds", async () => {
    const exp = Math.floor(Date.now() / 1000) + 3600;
    const idToken = jwtWithExp(exp);
    idpSessions[IDP_ISSUER] = { idToken };

    const result = await trySilentEmaAuth({
      ...baseConfig(storage),
      fetchFn: mockEmaFetch(idToken),
    });

    expect(result).toEqual({ status: "success" });
    expect(storage.saveTokens).toHaveBeenCalledWith(
      SERVER_URL,
      expect.objectContaining({ access_token: "resource-access-token" }),
      { enterpriseManaged: true },
    );
  });

  it("trySilentEmaAuth returns no_idp_session when IdP session is absent", async () => {
    expect(await trySilentEmaAuth(baseConfig(storage))).toEqual({
      status: "no_idp_session",
    });
  });

  it("trySilentEmaAuth returns mint_failed when IdP session is valid but mint fails", async () => {
    const exp = Math.floor(Date.now() / 1000) + 3600;
    const idToken = jwtWithExp(exp);
    idpSessions[IDP_ISSUER] = { idToken };

    const result = await trySilentEmaAuth({
      ...baseConfig(storage),
      resourceClientId: "",
      fetchFn: mockEmaFetch(idToken),
    });

    expect(result.status).toBe("mint_failed");
    if (result.status === "mint_failed") {
      expect(result.error.message).toMatch(
        /EMA legs 2–3 \(resource token mint\)/,
      );
      expect(result.error.message).toMatch(
        /resource authorization server clientId/,
      );
    }
    expect(storage.saveTokens).not.toHaveBeenCalled();
  });

  it("mintEmaResourceTokens refreshes expired ID Token via refresh_token", async () => {
    const expired = jwtWithExp(Math.floor(Date.now() / 1000) - 60);
    const refreshed = jwtWithExp(Math.floor(Date.now() / 1000) + 3600);
    idpSessions[IDP_ISSUER] = {
      idToken: expired,
      refreshToken: "rt-1",
    };

    const fetchFn = vi.fn(
      async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        if (
          url.includes("/.well-known/oauth-authorization-server") &&
          url.startsWith(IDP_ISSUER)
        ) {
          return new Response(
            JSON.stringify(minimalOAuthAsMetadata(IDP_ISSUER)),
          );
        }
        if (url === `${IDP_ISSUER}/token`) {
          const body = new URLSearchParams(init?.body as string);
          if (body.get("grant_type") === "refresh_token") {
            return new Response(
              JSON.stringify({
                access_token: "idp-access",
                id_token: refreshed,
                token_type: "Bearer",
              }),
            );
          }
          expect(body.get("grant_type")).toBe(GRANT_TYPE_TOKEN_EXCHANGE);
          expect(body.get("subject_token")).toBe(refreshed);
          return new Response(
            JSON.stringify({
              access_token: "id-jag-from-mock",
              issued_token_type: TOKEN_TYPE_ID_JAG,
            }),
          );
        }
        if (
          url.includes("/.well-known/oauth-authorization-server") &&
          url.startsWith(AS_ISSUER)
        ) {
          return new Response(
            JSON.stringify(minimalOAuthAsMetadata(AS_ISSUER)),
          );
        }
        if (url === `${AS_ISSUER}/token`) {
          return new Response(
            JSON.stringify({
              access_token: "resource-access-token",
              token_type: "Bearer",
            }),
          );
        }
        throw new Error(`unexpected fetch: ${url}`);
      },
    );

    const { tokens } = await mintEmaResourceTokens(
      { ...baseConfig(storage), fetchFn },
      resourceContext(),
    );

    expect(tokens.access_token).toBe("resource-access-token");
    expect(idpSessions[IDP_ISSUER]?.idToken).toBe(refreshed);
  });

  it("mintEmaResourceTokens throws when resourceClientId is missing", async () => {
    const exp = Math.floor(Date.now() / 1000) + 3600;
    const idToken = jwtWithExp(exp);
    idpSessions[IDP_ISSUER] = { idToken };

    await expect(
      mintEmaResourceTokens(
        {
          ...baseConfig(storage),
          resourceClientId: undefined,
          fetchFn: mockEmaFetch(idToken),
        },
        resourceContext(),
      ),
    ).rejects.toThrow(/resource authorization server clientId/);
  });

  it("mintEmaResourceTokens discovers resource context when none is passed", async () => {
    const exp = Math.floor(Date.now() / 1000) + 3600;
    const idToken = jwtWithExp(exp);
    idpSessions[IDP_ISSUER] = { idToken };

    const { tokens } = await mintEmaResourceTokens({
      ...baseConfig(storage),
      fetchFn: mockEmaFetch(idToken),
    });

    expect(tokens.access_token).toBe("resource-access-token");
  });

  it("startEmaIdpAuthorization returns the IdP authorization URL", async () => {
    const idToken = jwtWithExp(Math.floor(Date.now() / 1000) + 3600);
    const url = await startEmaIdpAuthorization({
      ...baseConfig(storage),
      fetchFn: mockEmaFetch(idToken),
    });

    expect(url).toBeInstanceOf(URL);
    expect(url.href).toContain(`${IDP_ISSUER}/authorize`);
    expect(storage.saveCodeVerifier).toHaveBeenCalled();
  });

  it("completeEmaIdpAuthorizationAndMint exchanges code, mints, and saves tokens", async () => {
    const exp = Math.floor(Date.now() / 1000) + 3600;
    const idToken = jwtWithExp(exp);
    const fetchFn = mockEmaFetch(idToken);
    const config = { ...baseConfig(storage), fetchFn };

    // Seed code verifier / client info / metadata for the callback exchange.
    await startEmaIdpAuthorization(config);

    const { tokens } = await completeEmaIdpAuthorizationAndMint(
      config,
      "auth-code",
      IDP_ISSUER,
    );

    expect(tokens.access_token).toBe("resource-access-token");
    expect(storage.saveTokens).toHaveBeenCalledWith(
      SERVER_URL,
      expect.objectContaining({ access_token: "resource-access-token" }),
      { enterpriseManaged: true },
    );
  });

  it("completeEmaIdpAuthorizationAndMint reports a metadata-derived scope (#2117)", async () => {
    // With no configured scope, discoverEmaResourceContext resolves the
    // request from the protected resource metadata's `scopes_supported`. That
    // is what both exchanges send, so it is what an omitted `scope` in the
    // response implies was granted -- and the caller can only apply RFC 6749
    // 5.1 if the flow hands it back.
    const idToken = jwtWithExp(Math.floor(Date.now() / 1000) + 3600);
    const storage = createMemoryStorage();
    const inner = mockEmaFetch(idToken);
    const fetchFn = vi.fn(
      async (input: RequestInfo | URL, init?: RequestInit) => {
        if (String(input).includes("/.well-known/oauth-protected-resource")) {
          return new Response(
            JSON.stringify({
              resource: MCP_RESOURCE,
              authorization_servers: [AS_ISSUER],
              scopes_supported: ["mcp:read", "mcp:write"],
            }),
          );
        }
        return inner(input, init);
      },
    );
    const config = { ...baseConfig(storage), scope: undefined, fetchFn };

    await startEmaIdpAuthorization(config);

    const { tokens, requestedScope } = await completeEmaIdpAuthorizationAndMint(
      config,
      "auth-code",
      IDP_ISSUER,
    );

    expect(tokens.access_token).toBe("resource-access-token");
    expect(requestedScope).toBe("mcp:read mcp:write");
  });

  it("completeEmaIdpAuthorizationAndMint wraps leg 1 errors", async () => {
    const errorSpy = vi
      .spyOn(console, "error")
      .mockImplementation(() => undefined);
    // No startEmaIdpAuthorization → no metadata seeded → leg 1 fails.
    await expect(
      completeEmaIdpAuthorizationAndMint(baseConfig(storage), "auth-code"),
    ).rejects.toThrow(/EMA leg 1 \(IdP authorization code exchange\)/);
    errorSpy.mockRestore();
  });

  it("completeEmaIdpAuthorizationAndMint wraps mint failures from legs 2–3", async () => {
    const exp = Math.floor(Date.now() / 1000) + 3600;
    const idToken = jwtWithExp(exp);
    const fetchFn = mockEmaFetch(idToken);
    const config = {
      ...baseConfig(storage),
      resourceClientId: "",
      fetchFn,
    };

    await startEmaIdpAuthorization(config);

    await expect(
      completeEmaIdpAuthorizationAndMint(config, "auth-code", IDP_ISSUER),
    ).rejects.toThrow(/EMA legs 2–3 \(resource token mint\)/);
  });

  it("refreshEmaResourceTokens re-runs legs 2–3 and saves tagged tokens", async () => {
    const exp = Math.floor(Date.now() / 1000) + 3600;
    const idToken = jwtWithExp(exp);
    idpSessions[IDP_ISSUER] = { idToken };

    const tokens = await refreshEmaResourceTokens({
      ...baseConfig(storage),
      fetchFn: mockEmaFetch(idToken),
    });

    expect(tokens?.access_token).toBe("resource-access-token");
    expect(storage.saveTokens).toHaveBeenCalledWith(
      SERVER_URL,
      expect.objectContaining({ access_token: "resource-access-token" }),
      { enterpriseManaged: true },
    );
  });

  it("trySilentEmaAuth persists the scope its mint asked for (#2117)", async () => {
    // The silent path is how an initial EMA authentication completes when the
    // IdP session is still cached, so it is a moment a newly configured scope
    // first takes effect -- and the mock AS answers without a `scope`.
    const idToken = jwtWithExp(Math.floor(Date.now() / 1000) + 3600);
    const storage = createMemoryStorage({ [IDP_ISSUER]: { idToken } });
    const fetchFn = mockEmaFetch(idToken);

    const result = await trySilentEmaAuth({
      ...baseConfig(storage),
      scope: "mcp weather:read",
      fetchFn,
    });

    expect(result.status).toBe("success");
    expect(storage.saveScope).toHaveBeenCalledWith(
      SERVER_URL,
      "mcp weather:read",
    );
  });

  it("refreshEmaResourceTokens persists the scope its mint asked for (#2117)", async () => {
    const idToken = jwtWithExp(Math.floor(Date.now() / 1000) + 3600);
    const storage = createMemoryStorage({ [IDP_ISSUER]: { idToken } });
    const fetchFn = mockEmaFetch(idToken);

    const tokens = await refreshEmaResourceTokens({
      ...baseConfig(storage),
      scope: "mcp weather:read",
      fetchFn,
    });

    expect(tokens?.access_token).toBe("resource-access-token");
    expect(storage.saveScope).toHaveBeenCalledWith(
      SERVER_URL,
      "mcp weather:read",
    );
  });

  it("refreshEmaResourceTokens returns undefined without an IdP session", async () => {
    expect(await refreshEmaResourceTokens(baseConfig(storage))).toBeUndefined();
  });

  it("trySilentEmaAuth wraps non-Error mint failures (String(err) branch)", async () => {
    const exp = Math.floor(Date.now() / 1000) + 3600;
    const idToken = jwtWithExp(exp);
    idpSessions[IDP_ISSUER] = { idToken };

    // Mint itself succeeds; saveTokens throws a non-Error string so the
    // try/catch wraps it via wrapEmaMintError's String(err) branch.
    vi.mocked(storage.saveTokens).mockImplementation(() => {
      throw "boom-non-error";
    });

    const result = await trySilentEmaAuth({
      ...baseConfig(storage),
      fetchFn: mockEmaFetch(idToken),
    });

    expect(result.status).toBe("mint_failed");
    if (result.status === "mint_failed") {
      expect(result.error.message).toBe(
        "EMA legs 2–3 (resource token mint): boom-non-error",
      );
    }
  });

  it("completeEmaIdpAuthorizationAndMint wraps non-Error leg-1 failures (String(err) branch)", async () => {
    const exp = Math.floor(Date.now() / 1000) + 3600;
    const idToken = jwtWithExp(exp);
    const fetchFn = mockEmaFetch(idToken);
    const config = { ...baseConfig(storage), fetchFn };

    // Seed metadata/verifier so leg 1 would otherwise succeed, then make
    // saveIdpSession (called at the end of leg 1) throw a non-Error so the
    // leg-1 catch takes its String(err) branch.
    await startEmaIdpAuthorization(config);
    vi.mocked(storage.saveIdpSession).mockImplementation(() => {
      throw "leg1-non-error";
    });

    await expect(
      completeEmaIdpAuthorizationAndMint(config, "auth-code", IDP_ISSUER),
    ).rejects.toThrow(
      "EMA leg 1 (IdP authorization code exchange): leg1-non-error",
    );
  });
});
