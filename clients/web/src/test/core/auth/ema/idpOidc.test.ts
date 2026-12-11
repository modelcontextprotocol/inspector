import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import type { OAuthStorage } from "@inspector/core/auth/storage.js";
import {
  completeIdpOidcAuthorization,
  discoverIdpMetadata,
  getValidIdToken,
  refreshIdpOidcSession,
  startIdpOidcAuthorization,
} from "@inspector/core/auth/ema/idpOidc.js";
import { minimalOAuthAsMetadata } from "../../../integration/mcp/ema-mock-servers.js";
import { partialMock } from "@inspector/core/__tests__/partialMock.js";

const IDP_ISSUER = "https://idp.refresh.test";

function jwtWithExp(expSec: number): string {
  const payload = btoa(JSON.stringify({ exp: expSec }))
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");
  return `header.${payload}.sig`;
}

describe("idpOidc refresh", () => {
  const idpSessions: Record<
    string,
    { idToken?: string; refreshToken?: string; idTokenExpiresAt?: number }
  > = {};
  let storage: OAuthStorage;

  beforeEach(() => {
    Object.keys(idpSessions).forEach((k) => delete idpSessions[k]);
    storage = partialMock<OAuthStorage>({
      load: vi.fn().mockResolvedValue(undefined),
      getIdpSession: vi.fn(async (issuer: string) => idpSessions[issuer]),
      saveIdpSession: vi.fn(async (issuer: string, updates) => {
        idpSessions[issuer] = { ...idpSessions[issuer], ...updates };
      }),
      getServerMetadata: vi.fn(async () => minimalOAuthAsMetadata(IDP_ISSUER)),
      clearIdpSession: vi.fn(),
    });
  });

  const idp = {
    issuer: IDP_ISSUER,
    clientId: "idp-client",
    clientSecret: "idp-secret",
  };

  it("refreshIdpOidcSession redeems refresh_token and updates IdP session", async () => {
    const expired = jwtWithExp(Math.floor(Date.now() / 1000) - 60);
    const refreshed = jwtWithExp(Math.floor(Date.now() / 1000) + 3600);
    idpSessions[IDP_ISSUER] = {
      idToken: expired,
      refreshToken: "rt-abc",
    };

    const fetchFn = vi.fn(
      async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        if (url === `${IDP_ISSUER}/token`) {
          const body = new URLSearchParams(init?.body as string);
          expect(body.get("grant_type")).toBe("refresh_token");
          expect(body.get("refresh_token")).toBe("rt-abc");
          return new Response(
            JSON.stringify({
              access_token: "idp-access",
              id_token: refreshed,
              refresh_token: "rt-rotated",
              token_type: "Bearer",
            }),
          );
        }
        throw new Error(`unexpected fetch: ${url}`);
      },
    );

    const idToken = await refreshIdpOidcSession({
      idp,
      storage,
      fetchFn,
    });

    expect(idToken).toBe(refreshed);
    expect(idpSessions[IDP_ISSUER]?.idToken).toBe(refreshed);
    expect(idpSessions[IDP_ISSUER]?.refreshToken).toBe("rt-rotated");
  });

  it("getValidIdToken refreshes when ID Token is expired but refresh_token remains", async () => {
    const expired = jwtWithExp(Math.floor(Date.now() / 1000) - 60);
    const refreshed = jwtWithExp(Math.floor(Date.now() / 1000) + 3600);
    idpSessions[IDP_ISSUER] = {
      idToken: expired,
      refreshToken: "rt-abc",
    };

    const fetchFn = vi.fn(async (input: RequestInfo | URL) => {
      if (String(input) === `${IDP_ISSUER}/token`) {
        return new Response(
          JSON.stringify({
            access_token: "idp-access",
            id_token: refreshed,
            token_type: "Bearer",
          }),
        );
      }
      throw new Error(`unexpected fetch: ${String(input)}`);
    });

    const idToken = await getValidIdToken({ idp, storage, fetchFn });
    expect(idToken).toBe(refreshed);
    expect(fetchFn).toHaveBeenCalledTimes(1);
  });

  // The refresh request is the SDK's, so the refresh token and the IdP client
  // secret only go to the token endpoint's own origin, and only over TLS.
  describe("refresh token-request hardening", () => {
    const OTHER_ORIGIN = "https://other-origin.test/token";

    it("refuses a cross-origin 307 without forwarding the body", async () => {
      idpSessions[IDP_ISSUER] = {
        idToken: jwtWithExp(Math.floor(Date.now() / 1000) - 60),
        refreshToken: "rt-abc",
      };
      const calls: string[] = [];
      const fetchFn = vi.fn(async (input: RequestInfo | URL) => {
        calls.push(String(input));
        return new Response(null, {
          status: 307,
          headers: { Location: OTHER_ORIGIN },
        });
      });

      await expect(
        refreshIdpOidcSession({ idp, storage, fetchFn }),
      ).rejects.toThrow(
        `EMA IdP refresh (OIDC refresh_token grant): the token endpoint redirected to ${OTHER_ORIGIN}, which was not followed`,
      );
      expect(calls).toEqual([`${IDP_ISSUER}/token`]);
      // The cached session is left as it was.
      expect(idpSessions[IDP_ISSUER]?.refreshToken).toBe("rt-abc");
    });

    it("refuses a non-loopback http token endpoint before sending anything", async () => {
      idpSessions[IDP_ISSUER] = {
        idToken: jwtWithExp(Math.floor(Date.now() / 1000) - 60),
        refreshToken: "rt-abc",
      };
      storage.getServerMetadata = vi.fn(async () => ({
        ...minimalOAuthAsMetadata(IDP_ISSUER),
        token_endpoint: "http://idp.refresh.test/token",
      })) as OAuthStorage["getServerMetadata"];
      const fetchFn = vi.fn(async () => new Response("{}"));

      await expect(
        refreshIdpOidcSession({ idp, storage, fetchFn }),
      ).rejects.toThrow(/^EMA IdP refresh \(OIDC refresh_token grant\): /);
      expect(fetchFn).not.toHaveBeenCalled();
    });

    it("allows an http token endpoint on loopback", async () => {
      const loopback = "http://127.0.0.1:4456";
      const loopbackIdp = { ...idp, issuer: loopback };
      const refreshed = jwtWithExp(Math.floor(Date.now() / 1000) + 3600);
      idpSessions[loopback] = {
        idToken: jwtWithExp(Math.floor(Date.now() / 1000) - 60),
        refreshToken: "rt-abc",
      };
      storage.getServerMetadata = vi.fn(async () =>
        minimalOAuthAsMetadata(loopback),
      ) as OAuthStorage["getServerMetadata"];
      const fetchFn = vi.fn<typeof fetch>(
        async () =>
          new Response(
            JSON.stringify({
              access_token: "idp-access",
              id_token: refreshed,
              token_type: "Bearer",
            }),
          ),
      );

      expect(
        await refreshIdpOidcSession({ idp: loopbackIdp, storage, fetchFn }),
      ).toBe(refreshed);
      expect(String(fetchFn.mock.calls[0]![0])).toBe(`${loopback}/token`);
    });
  });

  it("getValidIdToken returns undefined when refresh fails", async () => {
    const expired = jwtWithExp(Math.floor(Date.now() / 1000) - 60);
    idpSessions[IDP_ISSUER] = {
      idToken: expired,
      refreshToken: "rt-bad",
    };

    const fetchFn = vi.fn(
      async () =>
        new Response(JSON.stringify({ error: "invalid_grant" }), {
          status: 400,
        }),
    );

    expect(await getValidIdToken({ idp, storage, fetchFn })).toBeUndefined();
  });

  it("getValidIdToken returns undefined when no session exists", async () => {
    expect(
      await getValidIdToken({ idp, storage, fetchFn: vi.fn() }),
    ).toBeUndefined();
  });

  it("getValidIdToken returns a still-valid ID Token without fetching", async () => {
    const valid = jwtWithExp(Math.floor(Date.now() / 1000) + 3600);
    idpSessions[IDP_ISSUER] = { idToken: valid, refreshToken: "rt-abc" };
    const fetchFn = vi.fn();
    expect(await getValidIdToken({ idp, storage, fetchFn })).toBe(valid);
    expect(fetchFn).not.toHaveBeenCalled();
  });

  it("getValidIdToken returns undefined when expired and no refresh token", async () => {
    const expired = jwtWithExp(Math.floor(Date.now() / 1000) - 60);
    idpSessions[IDP_ISSUER] = { idToken: expired };
    const fetchFn = vi.fn();
    expect(await getValidIdToken({ idp, storage, fetchFn })).toBeUndefined();
    expect(fetchFn).not.toHaveBeenCalled();
  });

  it("refreshIdpOidcSession throws when refresh token is absent", async () => {
    idpSessions[IDP_ISSUER] = {
      idToken: jwtWithExp(Math.floor(Date.now() / 1000) - 60),
    };
    await expect(
      refreshIdpOidcSession({ idp, storage, fetchFn: vi.fn() }),
    ).rejects.toThrow("IdP refresh token not available");
  });

  it("refreshIdpOidcSession surfaces token-endpoint error responses", async () => {
    idpSessions[IDP_ISSUER] = {
      idToken: jwtWithExp(Math.floor(Date.now() / 1000) - 60),
      refreshToken: "rt-bad",
    };
    const fetchFn = vi.fn(
      async () =>
        new Response(
          JSON.stringify({
            error: "invalid_grant",
            error_description: "expired",
          }),
          { status: 400 },
        ),
    );
    await expect(
      refreshIdpOidcSession({ idp, storage, fetchFn }),
    ).rejects.toThrow(/EMA IdP refresh.*invalid_grant/);
  });

  it("refreshIdpOidcSession throws when refresh response omits an ID Token", async () => {
    idpSessions[IDP_ISSUER] = {
      idToken: jwtWithExp(Math.floor(Date.now() / 1000) - 60),
      refreshToken: "rt-abc",
    };
    const fetchFn = vi.fn(
      async () =>
        new Response(
          JSON.stringify({ access_token: "idp-access", token_type: "Bearer" }),
        ),
    );
    await expect(
      refreshIdpOidcSession({ idp, storage, fetchFn }),
    ).rejects.toThrow("IdP refresh did not return an ID Token");
  });

  it("refreshIdpOidcSession discovers metadata when none is cached, and retains the old refresh_token", async () => {
    idpSessions[IDP_ISSUER] = {
      idToken: jwtWithExp(Math.floor(Date.now() / 1000) - 60),
      refreshToken: "rt-keep",
    };
    storage.getServerMetadata = vi.fn() as OAuthStorage["getServerMetadata"];
    const refreshed = jwtWithExp(Math.floor(Date.now() / 1000) + 3600);
    const fetchFn = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes("/.well-known/oauth-authorization-server")) {
        return new Response(JSON.stringify(minimalOAuthAsMetadata(IDP_ISSUER)));
      }
      if (url === `${IDP_ISSUER}/token`) {
        return new Response(
          JSON.stringify({
            access_token: "idp-access",
            id_token: refreshed,
            token_type: "Bearer",
          }),
        );
      }
      throw new Error(`unexpected fetch: ${url}`);
    });

    const idToken = await refreshIdpOidcSession({ idp, storage, fetchFn });
    expect(idToken).toBe(refreshed);
    // No rotated refresh_token in the response -> the existing one is retained.
    expect(idpSessions[IDP_ISSUER]?.refreshToken).toBe("rt-keep");
  });

  // NOTE: idpOidc.ts:166-168 (`if (!metadata.token_endpoint) throw "IdP
  // metadata missing token_endpoint"`) is unreachable defensive code. The only
  // two metadata sources both guarantee token_endpoint: a cached entry is only
  // returned by resolveIdpMetadata when `cached?.token_endpoint` is truthy,
  // and discoverIdpMetadata runs the result through OAuthMetadataSchema.parse,
  // which requires token_endpoint (throwing a ZodError otherwise). So no input
  // reaches that guard with a missing token_endpoint — it is left uncovered.
});

describe("discoverIdpMetadata", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("prefers the OIDC discovery document and preserves end_session_endpoint", async () => {
    const fetchFn = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url === `${IDP_ISSUER}/.well-known/openid-configuration`) {
        return new Response(
          JSON.stringify({
            ...minimalOAuthAsMetadata(IDP_ISSUER),
            end_session_endpoint: `${IDP_ISSUER}/session/end`,
          }),
        );
      }
      throw new Error(`unexpected fetch: ${url}`);
    });
    const metadata = await discoverIdpMetadata(IDP_ISSUER, fetchFn);
    expect(metadata.issuer).toBe(IDP_ISSUER);
    expect(
      (metadata as { end_session_endpoint?: unknown }).end_session_endpoint,
    ).toBe(`${IDP_ISSUER}/session/end`);
    // The RFC 8414 path is never consulted when the OIDC document answers.
    expect(fetchFn).toHaveBeenCalledTimes(1);
  });

  it("appends the well-known path after a path-suffixed issuer (OIDC Discovery §4.1)", async () => {
    const issuer = "https://idp.refresh.test/tenant";
    const fetchFn = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url === `${issuer}/.well-known/openid-configuration`) {
        return new Response(JSON.stringify(minimalOAuthAsMetadata(issuer)));
      }
      throw new Error(`unexpected fetch: ${url}`);
    });
    const metadata = await discoverIdpMetadata(issuer, fetchFn);
    expect(metadata.issuer).toBe(issuer);
  });

  it("falls back to SDK discovery when the OIDC document is unavailable", async () => {
    const fetchFn = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes("/.well-known/openid-configuration")) {
        return new Response("not found", { status: 404 });
      }
      if (url.includes("/.well-known/oauth-authorization-server")) {
        return new Response(JSON.stringify(minimalOAuthAsMetadata(IDP_ISSUER)));
      }
      throw new Error(`unexpected fetch: ${url}`);
    });
    const metadata = await discoverIdpMetadata(IDP_ISSUER, fetchFn);
    expect(metadata.token_endpoint).toBe(`${IDP_ISSUER}/token`);
    expect(metadata.issuer).toBe(IDP_ISSUER);
  });

  it("rejects an OIDC document whose issuer does not match (OIDC Discovery §4.3), falling back to SDK discovery", async () => {
    const fetchFn = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes("/.well-known/openid-configuration")) {
        // Valid metadata, wrong issuer — must be treated as invalid.
        return new Response(
          JSON.stringify(minimalOAuthAsMetadata("https://evil.example")),
        );
      }
      if (url.includes("/.well-known/oauth-authorization-server")) {
        return new Response(JSON.stringify(minimalOAuthAsMetadata(IDP_ISSUER)));
      }
      throw new Error(`unexpected fetch: ${url}`);
    });
    const metadata = await discoverIdpMetadata(IDP_ISSUER, fetchFn);
    expect(metadata.issuer).toBe(IDP_ISSUER);
  });

  it("rejects an OIDC document whose issuer differs even by a trailing slash (exact match), falling back to SDK discovery", async () => {
    const fetchFn = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url === `${IDP_ISSUER}/.well-known/openid-configuration`) {
        return new Response(
          JSON.stringify(minimalOAuthAsMetadata(`${IDP_ISSUER}/`)),
        );
      }
      if (url.includes("/.well-known/oauth-authorization-server")) {
        return new Response(JSON.stringify(minimalOAuthAsMetadata(IDP_ISSUER)));
      }
      throw new Error(`unexpected fetch: ${url}`);
    });
    const metadata = await discoverIdpMetadata(IDP_ISSUER, fetchFn);
    expect(metadata.issuer).toBe(IDP_ISSUER);
    // The OIDC document was rejected; the SDK path answered.
    expect(fetchFn.mock.calls.length).toBeGreaterThan(1);
  });

  it("falls back to SDK discovery when the OIDC document is not valid metadata", async () => {
    const fetchFn = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes("/.well-known/openid-configuration")) {
        // Parses as JSON but fails OAuthMetadataSchema (missing endpoints).
        return new Response(JSON.stringify({ hello: "world" }));
      }
      if (url.includes("/.well-known/oauth-authorization-server")) {
        return new Response(JSON.stringify(minimalOAuthAsMetadata(IDP_ISSUER)));
      }
      throw new Error(`unexpected fetch: ${url}`);
    });
    const metadata = await discoverIdpMetadata(IDP_ISSUER, fetchFn);
    expect(metadata.issuer).toBe(IDP_ISSUER);
  });

  it("throws when discovery yields no metadata (all probes 404)", async () => {
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const fetchFn = vi.fn(
      async () => new Response("not found", { status: 404 }),
    );
    await expect(discoverIdpMetadata(IDP_ISSUER, fetchFn)).rejects.toThrow(
      /Failed to discover OIDC metadata/,
    );
    errorSpy.mockRestore();
  });

  it("rejects non-http(s) issuer URLs", async () => {
    await expect(
      discoverIdpMetadata("ftp://idp.test", vi.fn()),
    ).rejects.toThrow();
  });
});

describe("startIdpOidcAuthorization", () => {
  let storage: OAuthStorage;
  const saved: Record<string, unknown> = {};

  beforeEach(() => {
    Object.keys(saved).forEach((k) => delete saved[k]);
    storage = partialMock<OAuthStorage>({
      load: vi.fn().mockResolvedValue(undefined),
      getServerMetadata: vi.fn(async () => null),
      saveCodeVerifier: vi.fn(async (key: string, value: string) => {
        saved[`cv:${key}`] = value;
      }),
      savePreregisteredClientInformation: vi.fn(
        async (key: string, info: unknown) => {
          saved[`client:${key}`] = info;
        },
      ),
      saveServerMetadata: vi.fn(async (key: string, meta: unknown) => {
        saved[`meta:${key}`] = meta;
      }),
    });
  });

  const idp = {
    issuer: `${IDP_ISSUER}/`,
    clientId: "idp-client",
    clientSecret: "idp-secret",
  };

  it("discovers metadata, builds an authorization URL, and persists PKCE state", async () => {
    const fetchFn = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes("/.well-known/oauth-authorization-server")) {
        return new Response(JSON.stringify(minimalOAuthAsMetadata(IDP_ISSUER)));
      }
      throw new Error(`unexpected fetch: ${url}`);
    });

    const { authorizationUrl } = await startIdpOidcAuthorization({
      idp,
      redirectUrl: "http://127.0.0.1:3000/oauth/callback",
      storage,
      fetchFn,
    });

    expect(authorizationUrl).toBeInstanceOf(URL);
    expect(authorizationUrl.searchParams.get("client_id")).toBe("idp-client");
    expect(authorizationUrl.searchParams.get("scope")).toBe(
      "openid offline_access",
    );
    expect(authorizationUrl.searchParams.get("state")).toBeTruthy();

    // Issuer was normalized (trailing slash dropped) for the storage key.
    const key = `ema-idp:${IDP_ISSUER}`;
    expect(storage.saveCodeVerifier).toHaveBeenCalledWith(
      key,
      expect.any(String),
    );
    expect(storage.savePreregisteredClientInformation).toHaveBeenCalledWith(
      key,
      expect.objectContaining({ client_id: "idp-client" }),
    );
    expect(storage.saveServerMetadata).toHaveBeenCalledWith(
      key,
      expect.objectContaining({ token_endpoint: `${IDP_ISSUER}/token` }),
    );
  });
});

describe("completeIdpOidcAuthorization", () => {
  let storage: OAuthStorage;
  const idpSessions: Record<string, unknown> = {};
  const clearedVerifiers: string[] = [];

  function buildStorage(overrides: Partial<OAuthStorage> = {}): OAuthStorage {
    return partialMock<OAuthStorage>({
      load: vi.fn().mockResolvedValue(undefined),
      getServerMetadata: vi.fn(async () => minimalOAuthAsMetadata(IDP_ISSUER)),
      getClientInformation: vi.fn(async () => ({
        client_id: "idp-client",
        client_secret: "idp-secret",
        token_endpoint_auth_method: "client_secret_post",
      })),
      getCodeVerifier: vi.fn(async () => "verifier-123"),
      clearCodeVerifier: vi.fn(async (key: string) => {
        clearedVerifiers.push(key);
      }),
      saveIdpSession: vi.fn(async (issuer: string, updates: unknown) => {
        idpSessions[issuer] = updates;
      }),
      ...overrides,
    });
  }

  const idp = {
    issuer: IDP_ISSUER,
    clientId: "idp-client",
    clientSecret: "idp-secret",
  };

  beforeEach(() => {
    Object.keys(idpSessions).forEach((k) => delete idpSessions[k]);
    clearedVerifiers.length = 0;
  });

  it("exchanges the authorization code and stores the IdP session", async () => {
    storage = buildStorage();
    const idToken = jwtWithExp(Math.floor(Date.now() / 1000) + 3600);
    const fetchFn = vi.fn(
      async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        if (url === `${IDP_ISSUER}/token`) {
          const body = new URLSearchParams(init?.body as string);
          expect(body.get("grant_type")).toBe("authorization_code");
          expect(body.get("code")).toBe("auth-code-xyz");
          expect(body.get("code_verifier")).toBe("verifier-123");
          return new Response(
            JSON.stringify({
              id_token: idToken,
              refresh_token: "rt-new",
              access_token: "at-new",
              token_type: "Bearer",
            }),
          );
        }
        throw new Error(`unexpected fetch: ${url}`);
      },
    );

    const result = await completeIdpOidcAuthorization({
      idp,
      authorizationCode: "auth-code-xyz",
      iss: IDP_ISSUER,
      redirectUrl: "http://127.0.0.1:3000/oauth/callback",
      storage,
      fetchFn,
    });

    expect(result.idToken).toBe(idToken);
    expect(result.refreshToken).toBe("rt-new");
    expect(result.idTokenExpiresAt).toBeGreaterThan(Date.now());
    expect(clearedVerifiers).toContain(`ema-idp:${IDP_ISSUER}`);
    expect(idpSessions[IDP_ISSUER]).toMatchObject({
      idToken,
      refreshToken: "rt-new",
    });
  });

  it("throws when stored IdP metadata is missing", async () => {
    storage = buildStorage({
      getServerMetadata: vi.fn() as OAuthStorage["getServerMetadata"],
    });
    await expect(
      completeIdpOidcAuthorization({
        idp,
        authorizationCode: "code",
        redirectUrl: "http://127.0.0.1:3000/oauth/callback",
        storage,
        fetchFn: vi.fn(),
      }),
    ).rejects.toThrow("IdP OAuth metadata not found");
  });

  it("throws when client information is missing (both preregistered and dynamic)", async () => {
    storage = buildStorage({
      getClientInformation: vi.fn(async () => undefined),
    });
    await expect(
      completeIdpOidcAuthorization({
        idp,
        authorizationCode: "code",
        redirectUrl: "http://127.0.0.1:3000/oauth/callback",
        storage,
        fetchFn: vi.fn(),
      }),
    ).rejects.toThrow("IdP client information not found");
  });

  it("falls back to dynamic client information when preregistered is absent", async () => {
    let call = 0;
    storage = buildStorage({
      getClientInformation: vi.fn(async () => {
        call += 1;
        // First call (preregistered=true) -> undefined; second -> the client.
        return call === 1
          ? undefined
          : ({
              client_id: "idp-client",
              client_secret: "idp-secret",
              token_endpoint_auth_method: "client_secret_post",
            } as never);
      }),
    });
    const idToken = jwtWithExp(Math.floor(Date.now() / 1000) + 3600);
    const fetchFn = vi.fn(
      async () =>
        new Response(
          JSON.stringify({
            id_token: idToken,
            access_token: "at-new",
            token_type: "Bearer",
          }),
        ),
    );
    const result = await completeIdpOidcAuthorization({
      idp,
      authorizationCode: "code",
      iss: IDP_ISSUER,
      redirectUrl: "http://127.0.0.1:3000/oauth/callback",
      storage,
      fetchFn,
    });
    expect(result.idToken).toBe(idToken);
    expect(storage.getClientInformation).toHaveBeenCalledTimes(2);
  });

  it("throws when the PKCE verifier is missing", async () => {
    storage = buildStorage({ getCodeVerifier: vi.fn(async () => undefined) });
    await expect(
      completeIdpOidcAuthorization({
        idp,
        authorizationCode: "code",
        redirectUrl: "http://127.0.0.1:3000/oauth/callback",
        storage,
        fetchFn: vi.fn(),
      }),
    ).rejects.toThrow("IdP PKCE verifier not found");
  });

  it("throws when the token response omits an ID Token", async () => {
    storage = buildStorage();
    const fetchFn = vi.fn(
      async () =>
        new Response(
          JSON.stringify({ access_token: "at", token_type: "Bearer" }),
        ),
    );
    await expect(
      completeIdpOidcAuthorization({
        idp,
        authorizationCode: "code",
        iss: IDP_ISSUER,
        redirectUrl: "http://127.0.0.1:3000/oauth/callback",
        storage,
        fetchFn,
      }),
    ).rejects.toThrow("IdP token response did not include an ID Token");
  });

  // Regression: the IdP metadata advertises
  // `authorization_response_iss_parameter_supported`, so the SDK enforces
  // RFC 9207 §2.4 and rejects the exchange unless the callback `iss` is
  // forwarded. Dropping `iss` anywhere between the callback and
  // `exchangeAuthorization` breaks EMA leg 1 against every real IdP.
  it("forwards the callback iss to the token exchange (RFC 9207)", async () => {
    storage = buildStorage();
    const idToken = jwtWithExp(Math.floor(Date.now() / 1000) + 3600);
    const fetchFn = vi.fn(
      async () =>
        new Response(
          JSON.stringify({
            id_token: idToken,
            access_token: "at",
            token_type: "Bearer",
          }),
        ),
    );

    await expect(
      completeIdpOidcAuthorization({
        idp,
        authorizationCode: "code",
        redirectUrl: "http://127.0.0.1:3000/oauth/callback",
        storage,
        fetchFn,
      }),
    ).rejects.toThrow(/Issuer mismatch/);

    const result = await completeIdpOidcAuthorization({
      idp,
      authorizationCode: "code",
      iss: IDP_ISSUER,
      redirectUrl: "http://127.0.0.1:3000/oauth/callback",
      storage,
      fetchFn,
    });
    expect(result.idToken).toBe(idToken);
  });

  it("rejects a callback iss from a different issuer (mix-up defense)", async () => {
    storage = buildStorage();
    const fetchFn = vi.fn();
    await expect(
      completeIdpOidcAuthorization({
        idp,
        authorizationCode: "code",
        iss: "https://evil.example.com",
        redirectUrl: "http://127.0.0.1:3000/oauth/callback",
        storage,
        fetchFn,
      }),
    ).rejects.toThrow(/Issuer mismatch/);
    expect(fetchFn).not.toHaveBeenCalled();
  });
});
