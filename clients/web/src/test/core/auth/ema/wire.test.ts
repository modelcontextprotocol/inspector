import { describe, it, expect, vi, beforeEach } from "vitest";
import { DpopSession } from "@modelcontextprotocol/client";
import {
  exchangeIdJag,
  redeemIdJagForAccessToken,
} from "@inspector/core/auth/ema/wire.js";
import { GRANT_TYPE_JWT_BEARER } from "@inspector/core/auth/ema/constants.js";
import {
  EMA_MOCK_IDP_CLIENT_ID,
  EMA_MOCK_IDP_CLIENT_SECRET,
  EMA_MOCK_RESOURCE_CLIENT_ID,
  EMA_MOCK_RESOURCE_CLIENT_SECRET,
  minimalOAuthAsMetadata,
} from "../../../integration/mcp/ema-mock-servers.js";

const { mockDiscoverAndRequestJwtAuthGrant } = vi.hoisted(() => ({
  mockDiscoverAndRequestJwtAuthGrant: vi.fn(),
}));

vi.mock("@modelcontextprotocol/client", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("@modelcontextprotocol/client")>();
  return {
    ...actual,
    discoverAndRequestJwtAuthGrant: (
      ...args: Parameters<typeof actual.discoverAndRequestJwtAuthGrant>
    ) => mockDiscoverAndRequestJwtAuthGrant(...args),
  };
});

const IDP_ISSUER = "https://mock-idp.test";
const AS_ISSUER = "https://mock-as.test";
const MCP_RESOURCE = "https://mcp.test/resource";
const ID_TOKEN = "header.idpayload.sig";
const ID_JAG = "mock-id-jag-token";
const ACCESS_TOKEN = "mock-resource-access-token";

function idpMetadata() {
  return minimalOAuthAsMetadata(IDP_ISSUER);
}

function asMetadata() {
  return {
    ...minimalOAuthAsMetadata(AS_ISSUER),
    jwks_uri: `${AS_ISSUER}/jwks`,
  };
}

/** Decode a compact JWS's protected header and payload. */
function decodeJwt(jwt: string): {
  header: Record<string, unknown>;
  payload: Record<string, unknown>;
} {
  const [h, p] = jwt.split(".");
  const decode = (segment: string) =>
    JSON.parse(atob(segment.replace(/-/g, "+").replace(/_/g, "/"))) as Record<
      string,
      unknown
    >;
  return { header: decode(h!), payload: decode(p!) };
}

/** Route the mock through the real SDK helper (canaries for message-map drift). */
async function useRealDiscoverAndRequestJwtAuthGrant() {
  const actual = await vi.importActual<
    typeof import("@modelcontextprotocol/client")
  >("@modelcontextprotocol/client");
  mockDiscoverAndRequestJwtAuthGrant.mockImplementation((options) =>
    actual.discoverAndRequestJwtAuthGrant(options),
  );
}

describe("ema wire", () => {
  beforeEach(() => {
    mockDiscoverAndRequestJwtAuthGrant.mockReset();
  });

  describe("exchangeIdJag", () => {
    it("delegates to the SDK ID-JAG helper and returns the grant", async () => {
      mockDiscoverAndRequestJwtAuthGrant.mockResolvedValueOnce({
        jwtAuthGrant: ID_JAG,
        authorizationServerUrl: IDP_ISSUER,
      });

      const idJag = await exchangeIdJag({
        idp: {
          issuer: IDP_ISSUER,
          clientId: EMA_MOCK_IDP_CLIENT_ID,
          clientSecret: EMA_MOCK_IDP_CLIENT_SECRET,
        },
        idToken: ID_TOKEN,
        audience: AS_ISSUER,
        resource: MCP_RESOURCE,
        scope: "mcp",
      });

      expect(idJag).toBe(ID_JAG);
      expect(mockDiscoverAndRequestJwtAuthGrant).toHaveBeenCalledWith({
        idpUrl: IDP_ISSUER,
        audience: AS_ISSUER,
        resource: MCP_RESOURCE,
        idToken: ID_TOKEN,
        clientId: EMA_MOCK_IDP_CLIENT_ID,
        clientSecret: EMA_MOCK_IDP_CLIENT_SECRET,
        scope: "mcp",
        fetchFn: undefined,
      });
    });

    // Canaries: call the real `discoverAndRequestJwtAuthGrant` so
    // `wire.ts` regex remaps stay tied to actual SDK error wording. Fabricating
    // those strings in mocks would hide SDK message drift (mapping would fall
    // through to the generic EMA leg 2 wrapper while tests still passed).
    it("maps real SDK missing-token-endpoint errors (canary)", async () => {
      await useRealDiscoverAndRequestJwtAuthGrant();
      const errorSpy = vi
        .spyOn(console, "error")
        .mockImplementation(() => undefined);
      // All discovery endpoints 404 → SDK throws "Failed to discover token endpoint…".
      const fetchFn = vi.fn(
        async () => new Response("not found", { status: 404 }),
      );

      await expect(
        exchangeIdJag({
          idp: {
            issuer: IDP_ISSUER,
            clientId: EMA_MOCK_IDP_CLIENT_ID,
            clientSecret: EMA_MOCK_IDP_CLIENT_SECRET,
          },
          idToken: ID_TOKEN,
          audience: AS_ISSUER,
          resource: MCP_RESOURCE,
          fetchFn,
        }),
      ).rejects.toThrow(/IdP metadata missing token_endpoint/);
      errorSpy.mockRestore();
    });

    it("maps real SDK invalid token-exchange responses (canary)", async () => {
      await useRealDiscoverAndRequestJwtAuthGrant();
      const fetchFn = vi.fn(
        async (input: RequestInfo | URL, init?: RequestInit) => {
          const url = String(input);
          if (url.includes("/.well-known/oauth-authorization-server")) {
            return new Response(JSON.stringify(idpMetadata()));
          }
          if (url === `${IDP_ISSUER}/token`) {
            const body = new URLSearchParams(init?.body as string);
            expect(body.get("resource")).toBe(MCP_RESOURCE);
            expect(body.get("scope")).toBe("mcp profile");
            // 200 OK but invalid ID-JAG shape → SDK "Invalid token exchange response…".
            return new Response(JSON.stringify({ issued_token_type: "x" }));
          }
          throw new Error(`unexpected fetch: ${url}`);
        },
      );

      await expect(
        exchangeIdJag({
          idp: {
            issuer: IDP_ISSUER,
            clientId: EMA_MOCK_IDP_CLIENT_ID,
            clientSecret: EMA_MOCK_IDP_CLIENT_SECRET,
          },
          idToken: ID_TOKEN,
          audience: AS_ISSUER,
          resource: MCP_RESOURCE,
          scope: "mcp profile",
          fetchFn,
        }),
      ).rejects.toThrow(/did not return an ID-JAG/);
    });

    it("throws when IdP token exchange fails", async () => {
      mockDiscoverAndRequestJwtAuthGrant.mockRejectedValueOnce(
        new Error("invalid_grant"),
      );

      await expect(
        exchangeIdJag({
          idp: {
            issuer: IDP_ISSUER,
            clientId: EMA_MOCK_IDP_CLIENT_ID,
            clientSecret: EMA_MOCK_IDP_CLIENT_SECRET,
          },
          idToken: ID_TOKEN,
          audience: AS_ISSUER,
          resource: MCP_RESOURCE,
        }),
      ).rejects.toThrow(/EMA leg 2/);
    });

    it("rejects an empty resource identifier before calling the SDK", async () => {
      await expect(
        exchangeIdJag({
          idp: {
            issuer: IDP_ISSUER,
            clientId: EMA_MOCK_IDP_CLIENT_ID,
            clientSecret: EMA_MOCK_IDP_CLIENT_SECRET,
          },
          idToken: ID_TOKEN,
          audience: AS_ISSUER,
          resource: "   ",
        }),
      ).rejects.toThrow(/EMA leg 2 requires a resource identifier/);
      expect(mockDiscoverAndRequestJwtAuthGrant).not.toHaveBeenCalled();
    });

    it("maps non-Error SDK failures through the generic EMA leg 2 wrapper", async () => {
      mockDiscoverAndRequestJwtAuthGrant.mockRejectedValueOnce("boom");

      await expect(
        exchangeIdJag({
          idp: {
            issuer: IDP_ISSUER,
            clientId: EMA_MOCK_IDP_CLIENT_ID,
            clientSecret: EMA_MOCK_IDP_CLIENT_SECRET,
          },
          idToken: ID_TOKEN,
          audience: AS_ISSUER,
          resource: MCP_RESOURCE,
        }),
      ).rejects.toThrow(/EMA leg 2 \(IdP token exchange for ID-JAG\): boom/);
    });

    it("throws when the SDK returns success without a jwtAuthGrant", async () => {
      mockDiscoverAndRequestJwtAuthGrant.mockResolvedValueOnce({
        jwtAuthGrant: "",
        authorizationServerUrl: IDP_ISSUER,
      });

      await expect(
        exchangeIdJag({
          idp: {
            issuer: IDP_ISSUER,
            clientId: EMA_MOCK_IDP_CLIENT_ID,
            clientSecret: EMA_MOCK_IDP_CLIENT_SECRET,
          },
          idToken: ID_TOKEN,
          audience: AS_ISSUER,
          resource: MCP_RESOURCE,
        }),
      ).rejects.toThrow(/did not return an ID-JAG/);
    });
  });

  describe("redeemIdJagForAccessToken", () => {
    it("posts JWT bearer grant and returns OAuth tokens", async () => {
      const fetchFn = vi.fn(
        async (input: RequestInfo | URL, init?: RequestInit) => {
          const url = String(input);
          if (url.includes("/.well-known/oauth-authorization-server")) {
            return new Response(JSON.stringify(asMetadata()));
          }
          if (url === `${AS_ISSUER}/token`) {
            const body = new URLSearchParams(init?.body as string);
            expect(body.get("grant_type")).toBe(GRANT_TYPE_JWT_BEARER);
            expect(body.get("assertion")).toBe(ID_JAG);
            expect(body.get("client_id")).toBe(EMA_MOCK_RESOURCE_CLIENT_ID);
            expect(body.get("client_secret")).toBe(
              EMA_MOCK_RESOURCE_CLIENT_SECRET,
            );
            return new Response(
              JSON.stringify({
                access_token: ACCESS_TOKEN,
                token_type: "Bearer",
                expires_in: 3600,
              }),
            );
          }
          throw new Error(`unexpected fetch: ${url}`);
        },
      );

      const tokens = await redeemIdJagForAccessToken({
        resourceAsUrl: new URL(AS_ISSUER),
        idJag: ID_JAG,
        resourceClientId: EMA_MOCK_RESOURCE_CLIENT_ID,
        resourceClientSecret: EMA_MOCK_RESOURCE_CLIENT_SECRET,
        scope: "mcp",
        fetchFn,
      });

      expect(tokens.access_token).toBe(ACCESS_TOKEN);
      expect(tokens.token_type).toBe("Bearer");
    });

    it("uses already-discovered AS metadata without fetching it again (#3098)", async () => {
      const fetchFn = vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url === `${AS_ISSUER}/token`) {
          return new Response(
            JSON.stringify({
              access_token: ACCESS_TOKEN,
              token_type: "Bearer",
            }),
          );
        }
        throw new Error(`unexpected fetch: ${url}`);
      });

      const tokens = await redeemIdJagForAccessToken({
        resourceAsUrl: new URL(AS_ISSUER),
        resourceAsMetadata: asMetadata(),
        idJag: ID_JAG,
        resourceClientId: EMA_MOCK_RESOURCE_CLIENT_ID,
        resourceClientSecret: EMA_MOCK_RESOURCE_CLIENT_SECRET,
        fetchFn,
      });

      expect(tokens.access_token).toBe(ACCESS_TOKEN);
      expect(fetchFn).toHaveBeenCalledTimes(1);
    });

    it("sets resource and scope params and uses public-client auth when no secret", async () => {
      const fetchFn = vi.fn(
        async (input: RequestInfo | URL, init?: RequestInit) => {
          const url = String(input);
          if (url.includes("/.well-known/oauth-authorization-server")) {
            return new Response(JSON.stringify(asMetadata()));
          }
          if (url === `${AS_ISSUER}/token`) {
            const body = new URLSearchParams(init?.body as string);
            expect(body.get("scope")).toBe("mcp");
            expect(body.get("resource")).toBe("https://mcp.test/resource");
            expect(body.get("client_id")).toBe(EMA_MOCK_RESOURCE_CLIENT_ID);
            expect(body.get("client_secret")).toBeNull();
            return new Response(
              JSON.stringify({
                access_token: ACCESS_TOKEN,
                token_type: "Bearer",
              }),
            );
          }
          throw new Error(`unexpected fetch: ${url}`);
        },
      );

      const tokens = await redeemIdJagForAccessToken({
        resourceAsUrl: new URL(AS_ISSUER),
        idJag: ID_JAG,
        resourceClientId: EMA_MOCK_RESOURCE_CLIENT_ID,
        resource: "https://mcp.test/resource",
        scope: "mcp",
        fetchFn,
      });

      expect(tokens.access_token).toBe(ACCESS_TOKEN);
    });

    it("authenticates with private_key_jwt and withholds the secret when a key is set (#2989)", async () => {
      const pair = (await crypto.subtle.generateKey(
        { name: "ECDSA", namedCurve: "P-256" },
        true,
        ["sign", "verify"],
      )) as CryptoKeyPair;
      const privateJwk = await crypto.subtle.exportKey("jwk", pair.privateKey);
      let sentBody: URLSearchParams | undefined;
      let sentHeaders: Headers | undefined;
      const fetchFn = vi.fn(
        async (input: RequestInfo | URL, init?: RequestInit) => {
          const url = String(input);
          if (url.includes("/.well-known/oauth-authorization-server")) {
            return new Response(
              JSON.stringify({
                ...asMetadata(),
                token_endpoint_auth_methods_supported: [
                  "private_key_jwt",
                  "client_secret_basic",
                ],
              }),
            );
          }
          if (url === `${AS_ISSUER}/token`) {
            sentBody = new URLSearchParams(init?.body as string);
            sentHeaders = new Headers(init?.headers);
            return new Response(
              JSON.stringify({
                access_token: ACCESS_TOKEN,
                token_type: "Bearer",
              }),
            );
          }
          throw new Error(`unexpected fetch: ${url}`);
        },
      );

      const tokens = await redeemIdJagForAccessToken({
        resourceAsUrl: new URL(AS_ISSUER),
        idJag: ID_JAG,
        resourceClientId: EMA_MOCK_RESOURCE_CLIENT_ID,
        // Configured too, and must not be sent: the key wins.
        resourceClientSecret: EMA_MOCK_RESOURCE_CLIENT_SECRET,
        resourceClientPrivateKey: JSON.stringify(privateJwk),
        fetchFn,
      });

      expect(tokens.access_token).toBe(ACCESS_TOKEN);
      expect(sentBody?.get("grant_type")).toBe(GRANT_TYPE_JWT_BEARER);
      expect(sentBody?.get("assertion")).toBe(ID_JAG);
      expect(sentBody?.get("client_id")).toBe(EMA_MOCK_RESOURCE_CLIENT_ID);
      expect(sentBody?.get("client_secret")).toBeNull();
      expect(sentHeaders?.get("authorization")).toBeNull();
      expect(sentBody?.get("client_assertion_type")).toBe(
        "urn:ietf:params:oauth:client-assertion-type:jwt-bearer",
      );
      const assertion = sentBody?.get("client_assertion");
      expect(assertion).toBeTruthy();
      const [h, p, sig] = assertion!.split(".");
      const decode = (segment: string) =>
        Uint8Array.from(
          atob(segment.replace(/-/g, "+").replace(/_/g, "/")),
          (c) => c.charCodeAt(0),
        );
      expect(
        await crypto.subtle.verify(
          { name: "ECDSA", hash: "SHA-256" },
          pair.publicKey,
          decode(sig!),
          new TextEncoder().encode(`${h}.${p}`),
        ),
      ).toBe(true);
      const payload = JSON.parse(new TextDecoder().decode(decode(p!))) as {
        iss: string;
        sub: string;
        aud: string;
      };
      expect(payload.iss).toBe(EMA_MOCK_RESOURCE_CLIENT_ID);
      expect(payload.sub).toBe(EMA_MOCK_RESOURCE_CLIENT_ID);
      // The token endpoint, not the AS issuer (#2989).
      expect(payload.aud).toBe(`${AS_ISSUER}/token`);
    });

    it("fails leg 3 before any token request when the key is unusable (#2989)", async () => {
      const fetchFn = vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url.includes("/.well-known/oauth-authorization-server")) {
          return new Response(JSON.stringify(asMetadata()));
        }
        throw new Error(`unexpected fetch: ${url}`);
      });

      await expect(
        redeemIdJagForAccessToken({
          resourceAsUrl: new URL(AS_ISSUER),
          idJag: ID_JAG,
          resourceClientId: EMA_MOCK_RESOURCE_CLIENT_ID,
          resourceClientPrivateKey:
            "-----BEGIN RSA PRIVATE KEY-----\nMIIE\n-----END RSA PRIVATE KEY-----",
          fetchFn,
        }),
      ).rejects.toThrow(/openssl pkcs8 -topk8 -nocrypt/);
      expect(
        fetchFn.mock.calls.some(([input]) => String(input).endsWith("/token")),
      ).toBe(false);
    });

    // #3194 — DPoP on the leg-3 token request.
    describe("with a DPoP session (#3194)", () => {
      it("signs the token request with a proof for the token endpoint", async () => {
        const session = await DpopSession.create();
        let sentHeaders: Headers | undefined;
        const fetchFn = vi.fn(
          async (_input: RequestInfo | URL, init?: RequestInit) => {
            sentHeaders = new Headers(init?.headers);
            return new Response(
              JSON.stringify({
                access_token: ACCESS_TOKEN,
                token_type: "DPoP",
              }),
              { headers: { "DPoP-Nonce": "later-nonce" } },
            );
          },
        );

        const tokens = await redeemIdJagForAccessToken({
          resourceAsUrl: new URL(AS_ISSUER),
          resourceAsMetadata: asMetadata(),
          idJag: ID_JAG,
          resourceClientId: EMA_MOCK_RESOURCE_CLIENT_ID,
          resourceClientSecret: EMA_MOCK_RESOURCE_CLIENT_SECRET,
          dpop: session,
          fetchFn,
        });

        expect(tokens.token_type).toBe("DPoP");
        const proof = sentHeaders?.get("DPoP");
        expect(proof).toBeTruthy();
        const { header, payload } = decodeJwt(proof!);
        expect(header.typ).toBe("dpop+jwt");
        expect(header.jwk).toEqual(session.publicJwk);
        expect(payload.htm).toBe("POST");
        expect(payload.htu).toBe(`${AS_ISSUER}/token`);
        expect(payload.nonce).toBeUndefined();
        // A nonce on a successful response is remembered for the next proof.
        expect(session.nonceFor(`${AS_ISSUER}/token`)).toBe("later-nonce");
      });

      it("retries once on use_dpop_nonce with the nonce and fresh proof and assertion", async () => {
        const session = await DpopSession.create();
        const privateJwk = await crypto.subtle.exportKey(
          "jwk",
          (
            (await crypto.subtle.generateKey(
              { name: "ECDSA", namedCurve: "P-256" },
              true,
              ["sign", "verify"],
            )) as CryptoKeyPair
          ).privateKey,
        );
        const sent: { proof: string; assertion: string | null }[] = [];
        const fetchFn = vi.fn(
          async (_input: RequestInfo | URL, init?: RequestInit) => {
            sent.push({
              proof: new Headers(init?.headers).get("DPoP")!,
              assertion: new URLSearchParams(init?.body as string).get(
                "client_assertion",
              ),
            });
            if (sent.length === 1) {
              return new Response(JSON.stringify({ error: "use_dpop_nonce" }), {
                status: 400,
                headers: { "DPoP-Nonce": "as-nonce" },
              });
            }
            return new Response(
              JSON.stringify({
                access_token: ACCESS_TOKEN,
                token_type: "DPoP",
              }),
            );
          },
        );

        const tokens = await redeemIdJagForAccessToken({
          resourceAsUrl: new URL(AS_ISSUER),
          resourceAsMetadata: asMetadata(),
          idJag: ID_JAG,
          resourceClientId: EMA_MOCK_RESOURCE_CLIENT_ID,
          resourceClientPrivateKey: JSON.stringify(privateJwk),
          dpop: session,
          fetchFn,
        });

        expect(tokens.access_token).toBe(ACCESS_TOKEN);
        expect(sent).toHaveLength(2);
        const first = decodeJwt(sent[0]!.proof).payload;
        const second = decodeJwt(sent[1]!.proof).payload;
        expect(first.nonce).toBeUndefined();
        expect(second.nonce).toBe("as-nonce");
        expect(second.jti).not.toBe(first.jti);
        expect(sent[0]!.assertion).toBeTruthy();
        expect(sent[1]!.assertion).not.toBe(sent[0]!.assertion);
      });

      it("does not retry a second use_dpop_nonce, and reports it", async () => {
        const errorSpy = vi
          .spyOn(console, "error")
          .mockImplementation(() => undefined);
        const fetchFn = vi.fn(
          async () =>
            new Response(JSON.stringify({ error: "use_dpop_nonce" }), {
              status: 400,
              headers: { "DPoP-Nonce": "n" },
            }),
        );

        await expect(
          redeemIdJagForAccessToken({
            resourceAsUrl: new URL(AS_ISSUER),
            resourceAsMetadata: asMetadata(),
            idJag: ID_JAG,
            resourceClientId: EMA_MOCK_RESOURCE_CLIENT_ID,
            dpop: await DpopSession.create(),
            fetchFn,
          }),
        ).rejects.toThrow(/EMA leg 3.*use_dpop_nonce/);
        expect(fetchFn).toHaveBeenCalledTimes(2);
        errorSpy.mockRestore();
      });

      it("does not retry other 400s, JSON or not", async () => {
        for (const body of [
          JSON.stringify({ error: "invalid_grant" }),
          "not json",
        ]) {
          const fetchFn = vi.fn(
            async () => new Response(body, { status: 400 }),
          );
          await expect(
            redeemIdJagForAccessToken({
              resourceAsUrl: new URL(AS_ISSUER),
              resourceAsMetadata: asMetadata(),
              idJag: ID_JAG,
              resourceClientId: EMA_MOCK_RESOURCE_CLIENT_ID,
              dpop: await DpopSession.create(),
              fetchFn,
            }),
          ).rejects.toThrow(/EMA leg 3/);
          expect(fetchFn).toHaveBeenCalledTimes(1);
        }
      });
    });

    it("sends no DPoP header and does not retry use_dpop_nonce without a session", async () => {
      let sentHeaders: Headers | undefined;
      const fetchFn = vi.fn(
        async (_input: RequestInfo | URL, init?: RequestInit) => {
          sentHeaders = new Headers(init?.headers);
          return new Response(JSON.stringify({ error: "use_dpop_nonce" }), {
            status: 400,
          });
        },
      );
      await expect(
        redeemIdJagForAccessToken({
          resourceAsUrl: new URL(AS_ISSUER),
          resourceAsMetadata: asMetadata(),
          idJag: ID_JAG,
          resourceClientId: EMA_MOCK_RESOURCE_CLIENT_ID,
          fetchFn,
        }),
      ).rejects.toThrow(/EMA leg 3/);
      expect(sentHeaders?.get("DPoP")).toBeNull();
      expect(fetchFn).toHaveBeenCalledTimes(1);
    });

    it("throws when the resource AS JWT bearer grant fails", async () => {
      const errorSpy = vi
        .spyOn(console, "error")
        .mockImplementation(() => undefined);
      const fetchFn = vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url.includes("/.well-known/oauth-authorization-server")) {
          return new Response(JSON.stringify(asMetadata()));
        }
        if (url === `${AS_ISSUER}/token`) {
          return new Response(JSON.stringify({ error: "invalid_grant" }), {
            status: 400,
          });
        }
        throw new Error(`unexpected fetch: ${url}`);
      });

      await expect(
        redeemIdJagForAccessToken({
          resourceAsUrl: new URL(AS_ISSUER),
          idJag: ID_JAG,
          resourceClientId: EMA_MOCK_RESOURCE_CLIENT_ID,
          resourceClientSecret: EMA_MOCK_RESOURCE_CLIENT_SECRET,
          fetchFn,
        }),
      ).rejects.toThrow(/EMA leg 3/);
      errorSpy.mockRestore();
    });
  });
});
