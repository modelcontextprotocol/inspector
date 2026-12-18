/**
 * Unit tests for the pure OAuth secret split/join helpers and the
 * MCP_INSPECTOR_PERSIST_TOKENS policy (core/auth/node/oauth-secrets.ts).
 */

import { describe, it, expect, vi, afterEach } from "vitest";
import {
  PERSIST_TOKENS_ENV,
  getPersistTokensPolicy,
  resetPersistTokensPolicyWarnings,
  oauthSecretServerId,
  oauthIdpSecretServerId,
  isValidSecretsNamespace,
  newSecretsNamespace,
  issuerTokensField,
  issuerClientSecretField,
  issuerRegistrationTokenField,
  LEGACY_TOKENS_FIELD,
  LEGACY_CLIENT_SECRET_FIELD,
  LEGACY_REGISTRATION_TOKEN_FIELD,
  PREREG_CLIENT_SECRET_FIELD,
  PREREG_REGISTRATION_TOKEN_FIELD,
  IDP_SESSION_FIELD,
  DPOP_KEY_FIELD,
  isUsableStoredSecret,
  splitServerOAuthState,
  joinServerOAuthState,
  splitIdpSession,
  joinIdpSession,
  serverSecretFields,
  snapshotHasPlaintextSecrets,
  clientCredentialStamp,
  clientCredentialStampField,
  restampClientCredentials,
  stampedOwner,
} from "@inspector/core/auth/node/oauth-secrets.js";
import type { ServerOAuthState } from "@inspector/core/auth/store.js";
import type { IdpSessionState } from "@inspector/core/auth/storage.js";
import type { OAuthTokens } from "@modelcontextprotocol/client";
import type { OAuthPersistSnapshot } from "@inspector/core/auth/oauth-persist.js";
import { createStoredDpopKey } from "@inspector/core/auth/dpop.js";
import { malformed } from "@inspector/core/__tests__/malformed.js";

const TOKENS = {
  access_token: "at",
  token_type: "Bearer",
  refresh_token: "rt",
} as const;

afterEach(() => {
  resetPersistTokensPolicyWarnings();
  vi.restoreAllMocks();
});

describe("getPersistTokensPolicy", () => {
  it("defaults to 'all' when unset or empty", () => {
    expect(getPersistTokensPolicy({})).toBe("all");
    expect(getPersistTokensPolicy({ [PERSIST_TOKENS_ENV]: "" })).toBe("all");
  });

  it("accepts the three valid values", () => {
    for (const v of ["all", "access", "none"] as const) {
      expect(getPersistTokensPolicy({ [PERSIST_TOKENS_ENV]: v })).toBe(v);
    }
  });

  it("treats an invalid value as 'all' and warns once per value", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const env = { [PERSIST_TOKENS_ENV]: "nope" };
    expect(getPersistTokensPolicy(env)).toBe("all");
    expect(getPersistTokensPolicy(env)).toBe("all");
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls[0]![0]).toContain(PERSIST_TOKENS_ENV);
    // A different invalid value warns again; the reset seam clears the memory.
    expect(getPersistTokensPolicy({ [PERSIST_TOKENS_ENV]: "other" })).toBe(
      "all",
    );
    expect(warn).toHaveBeenCalledTimes(2);
    resetPersistTokensPolicyWarnings();
    expect(getPersistTokensPolicy(env)).toBe("all");
    expect(warn).toHaveBeenCalledTimes(3);
  });
});

describe("id and field schemes", () => {
  it("namespaces store ids and issuer fields", () => {
    expect(oauthSecretServerId("https://s.example/mcp")).toBe(
      "oauth+https%3A%2F%2Fs.example%2Fmcp",
    );
    expect(oauthIdpSecretServerId("https://idp.example")).toBe(
      "oauth-idp+https%3A%2F%2Fidp.example",
    );
    expect(issuerTokensField("https://as.example")).toBe(
      "tokens:https://as.example",
    );
    expect(issuerClientSecretField("https://as.example")).toBe(
      "client-secret:https://as.example",
    );
  });

  it("store ids are colon-free and prefix-unambiguous", () => {
    // Accounts are `serverId:field` and the keyring's deleteAllForServer
    // parses at the FIRST colon — a colon inside the id would make purges
    // never match (tokens left in the OS keychain forever).
    expect(oauthSecretServerId("https://s.example:8443/mcp")).not.toContain(
      ":",
    );
    expect(oauthIdpSecretServerId("https://idp.example:8443")).not.toContain(
      ":",
    );
    // A raw-URL id would be a prefix of its port-qualified sibling, letting
    // prefix-matching stores purge the wrong server's secrets.
    const plain = `${oauthSecretServerId("https://a.example")}:`;
    const withPort = `${oauthSecretServerId("https://a.example:8080")}:tokens`;
    expect(withPort.startsWith(plain)).toBe(false);
  });

  it("scopes ids by secrets namespace with an unforgeable delimiter", () => {
    const ns = "9a3c2e1f-0b4d-4c5e-8f6a-7b8c9d0e1f2a";
    expect(oauthSecretServerId("https://s.example/mcp", ns)).toBe(
      `oauth+${ns}+https%3A%2F%2Fs.example%2Fmcp`,
    );
    expect(oauthIdpSecretServerId("https://idp.example", ns)).toBe(
      `oauth-idp+${ns}+https%3A%2F%2Fidp.example`,
    );
    // Namespaced ids stay colon-free (same keyring purge constraint).
    expect(oauthSecretServerId("https://s.example:8443/mcp", ns)).not.toContain(
      ":",
    );
    // encodeURIComponent escapes `+`, so a URL cannot forge the delimiter:
    // a legacy id over a `+`-bearing URL never collides with a namespaced id.
    expect(oauthSecretServerId(`${ns}+https://s.example/mcp`)).not.toBe(
      oauthSecretServerId("https://s.example/mcp", ns),
    );
  });

  it("validates and mints namespaces", () => {
    expect(isValidSecretsNamespace(newSecretsNamespace())).toBe(true);
    expect(isValidSecretsNamespace("abc-123.DEF_456")).toBe(true);
    for (const bad of [
      undefined,
      null,
      42,
      "",
      "-leading-separator",
      "has:colon",
      "has+plus",
      "has space",
      "a".repeat(129),
    ]) {
      expect(isValidSecretsNamespace(bad)).toBe(false);
    }
  });
});

describe("splitServerOAuthState", () => {
  it("moves legacy tokens and client secrets to the store, keeps residue", () => {
    const state: ServerOAuthState = {
      scope: "read",
      codeVerifier: "cv",
      tokens: { ...TOKENS },
      clientInformation: { client_id: "cid", client_secret: "cs" },
      preregisteredClientInformation: {
        client_id: "pre",
        client_secret: "pre-cs",
      },
    };
    const { residue, secrets } = splitServerOAuthState(state, "all");
    expect(residue.tokens).toBeUndefined();
    expect(residue.scope).toBe("read");
    expect(residue.codeVerifier).toBe("cv");
    expect(residue.clientInformation).toEqual({ client_id: "cid" });
    expect(residue.preregisteredClientInformation).toEqual({
      client_id: "pre",
    });
    expect(JSON.parse(secrets[LEGACY_TOKENS_FIELD]!)).toEqual(TOKENS);
    expect(secrets[LEGACY_CLIENT_SECRET_FIELD]).toBe("cs");
    expect(secrets[PREREG_CLIENT_SECRET_FIELD]).toBe("pre-cs");
    // Input untouched.
    expect(state.tokens).toEqual(TOKENS);
    expect(state.clientInformation!.client_secret).toBe("cs");
  });

  it("splits per-issuer slots under their issuer-suffixed fields", () => {
    const issuer = "https://as.example";
    const state: ServerOAuthState = {
      activeIssuer: issuer,
      byIssuer: {
        [issuer]: {
          tokens: { ...TOKENS },
          clientInformation: { client_id: "cid", client_secret: "cs" },
        },
      },
    };
    const { residue, secrets } = splitServerOAuthState(state, "all");
    expect(residue.byIssuer![issuer]!.tokens).toBeUndefined();
    expect(residue.byIssuer![issuer]!.clientInformation).toEqual({
      client_id: "cid",
    });
    expect(JSON.parse(secrets[issuerTokensField(issuer)]!)).toEqual(TOKENS);
    expect(secrets[issuerClientSecretField(issuer)]).toBe("cs");
  });

  it("policy 'access' strips refresh tokens; 'none' drops tokens entirely", () => {
    const state: ServerOAuthState = {
      tokens: { ...TOKENS },
      clientInformation: { client_id: "cid", client_secret: "cs" },
    };
    const access = splitServerOAuthState(state, "access");
    expect(JSON.parse(access.secrets[LEGACY_TOKENS_FIELD]!)).toEqual({
      access_token: "at",
      token_type: "Bearer",
    });
    const none = splitServerOAuthState(state, "none");
    expect(none.secrets[LEGACY_TOKENS_FIELD]).toBeUndefined();
    // Client secrets are registration credentials, not acquired tokens —
    // the policy does not affect them.
    expect(none.secrets[LEGACY_CLIENT_SECRET_FIELD]).toBe("cs");
  });

  it("passes a secretless state through with no secrets", () => {
    const state: ServerOAuthState = {
      scope: "read",
      clientInformation: { client_id: "public-only" },
    };
    const { residue, secrets } = splitServerOAuthState(state, "all");
    expect(residue).toEqual(state);
    expect(secrets).toEqual({});
  });

  it("drops a post-policy token payload with no secret-bearing field", () => {
    // Policy "access" applied to a refresh-only entry leaves only
    // { token_type } — nothing worth preserving. Keeping it plaintext
    // would plant a secretless artifact that lingers in the file forever.
    const state: ServerOAuthState = {
      tokens: {
        refresh_token: "rt-only",
        token_type: "Bearer",
      } as OAuthTokens,
    };
    const { residue, secrets } = splitServerOAuthState(state, "access");
    expect(secrets[LEGACY_TOKENS_FIELD]).toBeUndefined();
    expect(residue.tokens).toBeUndefined();
  });

  it("moves a partial-but-legitimate token payload to the store", () => {
    // Store write and read share the partial-schema contract, so a
    // refresh-only payload belongs in the store like any full token set —
    // never as plaintext in the residue.
    const partial = { refresh_token: "rt-only", token_type: "Bearer" };
    const state: ServerOAuthState = {
      tokens: { ...partial } as OAuthTokens,
    };
    const { residue, secrets } = splitServerOAuthState(state, "all");
    expect(residue.tokens).toBeUndefined();
    expect(JSON.parse(secrets[LEGACY_TOKENS_FIELD]!)).toEqual(partial);
  });

  it("keeps a type-corrupt token payload in the residue, not the store", () => {
    // The store must never hold junk the join cannot serve; the corrupt
    // entry stays in the file, where it remains visible and clearable.
    const corrupt = { access_token: 123, token_type: "Bearer" };
    const state: ServerOAuthState = {
      tokens: malformed<OAuthTokens>({ ...corrupt }),
    };
    const { residue, secrets } = splitServerOAuthState(state, "all");
    expect(secrets[LEGACY_TOKENS_FIELD]).toBeUndefined();
    expect(residue.tokens).toEqual(corrupt);
  });
});

describe("joinServerOAuthState", () => {
  it("rejoins tokens and client secrets, store wins over plaintext", () => {
    const issuer = "https://as.example";
    const residue: ServerOAuthState = {
      tokens: { access_token: "stale", token_type: "Bearer" },
      clientInformation: { client_id: "cid" },
      preregisteredClientInformation: { client_id: "pre" },
      byIssuer: {
        [issuer]: { clientInformation: { client_id: "icid" } },
      },
    };
    const joined = joinServerOAuthState(residue, {
      [LEGACY_TOKENS_FIELD]: JSON.stringify(TOKENS),
      [LEGACY_CLIENT_SECRET_FIELD]: "cs",
      [PREREG_CLIENT_SECRET_FIELD]: "pre-cs",
      [issuerTokensField(issuer)]: JSON.stringify(TOKENS),
      [issuerClientSecretField(issuer)]: "ics",
    });
    expect(joined.tokens).toEqual(TOKENS);
    expect(joined.clientInformation).toEqual({
      client_id: "cid",
      client_secret: "cs",
    });
    expect(joined.preregisteredClientInformation).toEqual({
      client_id: "pre",
      client_secret: "pre-cs",
    });
    expect(joined.byIssuer![issuer]).toEqual({
      clientInformation: { client_id: "icid", client_secret: "ics" },
      tokens: TOKENS,
    });
  });

  it("ignores orphaned secrets whose residue slot was cleared", () => {
    const joined = joinServerOAuthState(
      { scope: "read" },
      {
        [LEGACY_CLIENT_SECRET_FIELD]: "orphan",
        [PREREG_CLIENT_SECRET_FIELD]: "orphan",
      },
    );
    expect(joined).toEqual({ scope: "read" });
  });

  it("treats a corrupt stored-tokens entry as absent", () => {
    const issuer = "https://as.example";
    const joined = joinServerOAuthState(
      { byIssuer: { [issuer]: {} } },
      {
        [LEGACY_TOKENS_FIELD]: "not json",
        [issuerTokensField(issuer)]: JSON.stringify({ no_access_token: 1 }),
      },
    );
    expect(joined.tokens).toBeUndefined();
    expect(joined.byIssuer![issuer]!.tokens).toBeUndefined();
  });
});

describe("splitIdpSession / joinIdpSession", () => {
  const session = {
    idToken: "idt",
    refreshToken: "rt",
    idTokenExpiresAt: 123,
  };

  it("moves tokens to the store and keeps the expiry in the residue", () => {
    const { residue, secrets } = splitIdpSession(session, "all");
    expect(residue).toEqual({ idTokenExpiresAt: 123 });
    expect(JSON.parse(secrets[IDP_SESSION_FIELD]!)).toEqual({
      idToken: "idt",
      refreshToken: "rt",
    });
  });

  it("policy 'access' keeps the id token but drops the refresh token", () => {
    const { secrets } = splitIdpSession(session, "access");
    expect(JSON.parse(secrets[IDP_SESSION_FIELD]!)).toEqual({
      idToken: "idt",
    });
  });

  it("policy 'none' stores nothing", () => {
    expect(splitIdpSession(session, "none").secrets).toEqual({});
  });

  it("stores nothing for a session with no tokens", () => {
    expect(splitIdpSession({ idTokenExpiresAt: 5 }, "all").secrets).toEqual({});
  });

  it("stringifies only string-typed fields: non-strings never reach the store", () => {
    // parseStoredIdpSession extracts only string fields on read, so a
    // non-string (corrupt data tolerated by the file parser) would be
    // stored with apparent success and yield nothing. It is dropped here.
    const corrupt = malformed<IdpSessionState>({
      idToken: 42,
      refreshToken: "rt",
      idTokenExpiresAt: 5,
    });
    const { residue, secrets } = splitIdpSession(corrupt, "all");
    expect(JSON.parse(secrets[IDP_SESSION_FIELD]!)).toEqual({
      refreshToken: "rt",
    });
    expect(residue).toEqual({ idTokenExpiresAt: 5 });
    // Both fields corrupt: nothing usable, nothing stored.
    const junk = malformed<IdpSessionState>({ idToken: 42 });
    expect(splitIdpSession(junk, "all").secrets).toEqual({});
  });

  it("rejoins, and tolerates absent or corrupt store entries", () => {
    const residue = { idTokenExpiresAt: 123 };
    expect(
      joinIdpSession(residue, {
        [IDP_SESSION_FIELD]: JSON.stringify({
          idToken: "idt",
          refreshToken: "rt",
        }),
      }),
    ).toEqual(session);
    expect(joinIdpSession(residue, {})).toEqual(residue);
    expect(joinIdpSession(residue, { [IDP_SESSION_FIELD]: "corrupt" })).toEqual(
      residue,
    );
    expect(joinIdpSession(residue, { [IDP_SESSION_FIELD]: "42" })).toEqual(
      residue,
    );
  });
});

describe("serverSecretFields", () => {
  it("always includes the legacy/prereg fields, plus per-issuer pairs", () => {
    expect(serverSecretFields(undefined).sort()).toEqual(
      [
        LEGACY_TOKENS_FIELD,
        LEGACY_CLIENT_SECRET_FIELD,
        clientCredentialStampField(LEGACY_CLIENT_SECRET_FIELD),
        LEGACY_REGISTRATION_TOKEN_FIELD,
        clientCredentialStampField(LEGACY_REGISTRATION_TOKEN_FIELD),
        PREREG_CLIENT_SECRET_FIELD,
        PREREG_REGISTRATION_TOKEN_FIELD,
        DPOP_KEY_FIELD,
      ].sort(),
    );
    const issuer = "https://as.example";
    const fields = serverSecretFields({ byIssuer: { [issuer]: {} } });
    for (const field of [
      issuerTokensField(issuer),
      issuerClientSecretField(issuer),
      clientCredentialStampField(issuerClientSecretField(issuer)),
      issuerRegistrationTokenField(issuer),
      clientCredentialStampField(issuerRegistrationTokenField(issuer)),
    ]) {
      expect(fields).toContain(field);
    }
  });
});

describe("client-credential owner stamps (#2734)", () => {
  const issuer = "https://as.example";
  const SECRET = issuerClientSecretField(issuer);
  const STAMP = clientCredentialStampField(SECRET);
  const dcr = (clientId: string, secret?: string): ServerOAuthState => ({
    byIssuer: {
      [issuer]: {
        clientInformation: {
          client_id: clientId,
          ...(secret !== undefined && { client_secret: secret }),
        },
      },
    },
  });

  it("stamps each DCR client credential with its client, and never a pre-registered one", () => {
    const { secrets } = splitServerOAuthState(
      {
        ...dcr("cid", "ics"),
        clientInformation: {
          client_id: "legacy",
          client_secret: "cs",
          registration_access_token: "rat",
        } as ServerOAuthState["clientInformation"],
        preregisteredClientInformation: {
          client_id: "pre",
          client_secret: "pre-cs",
        },
      },
      "all",
    );
    expect(stampedOwner(secrets[STAMP], "ics")).toBe("cid");
    expect(
      stampedOwner(
        secrets[clientCredentialStampField(LEGACY_CLIENT_SECRET_FIELD)],
        "cs",
      ),
    ).toBe("legacy");
    expect(
      stampedOwner(
        secrets[clientCredentialStampField(LEGACY_REGISTRATION_TOKEN_FIELD)],
        "rat",
      ),
    ).toBe("legacy");
    expect(
      secrets[clientCredentialStampField(PREREG_CLIENT_SECRET_FIELD)],
    ).toBeUndefined();
    // The join serves the values and ignores the stamps.
    expect(
      joinServerOAuthState(
        { byIssuer: { [issuer]: { clientInformation: { client_id: "cid" } } } },
        secrets,
      ).byIssuer![issuer]!.clientInformation,
    ).toEqual({ client_id: "cid", client_secret: "ics" });
  });

  it("stamps nothing for a client with no client_id", () => {
    const { secrets } = splitServerOAuthState(
      {
        clientInformation: {
          client_secret: "cs",
        } as ServerOAuthState["clientInformation"],
      },
      "all",
    );
    expect(secrets).toEqual({ [LEGACY_CLIENT_SECRET_FIELD]: "cs" });
  });

  it.each([
    ["no stamp", undefined],
    ["a malformed stamp", "{"],
    ["a non-object stamp", "null"],
    ["a non-string client_id", JSON.stringify({ client_id: 7, mac: "" })],
    ["another value's stamp", clientCredentialStamp("cid", "other")],
    [
      "a stamp whose client was swapped",
      JSON.stringify({
        ...(JSON.parse(clientCredentialStamp("cid", "ics")) as object),
        client_id: "other",
      }),
    ],
  ])("names no owner for %s", (_label, stamp) => {
    expect(stampedOwner(stamp, "ics")).toBeUndefined();
  });

  describe("join reads a value stamped for another client as absent (#2768)", () => {
    const REG = issuerRegistrationTokenField(issuer);
    const clientOf = (
      residue: ServerOAuthState,
      secrets: Record<string, string>,
    ) =>
      joinServerOAuthState(residue, secrets).byIssuer![issuer]!
        .clientInformation;

    it("drops a secret and registration token whose stamps name another client", () => {
      expect(
        clientOf(dcr("client-b"), {
          [SECRET]: "secret-a",
          [STAMP]: clientCredentialStamp("client-a", "secret-a"),
          [REG]: "rat-a",
          [clientCredentialStampField(REG)]: clientCredentialStamp(
            "client-a",
            "rat-a",
          ),
        }),
      ).toEqual({ client_id: "client-b" });
    });

    it("drops only the mismatched field", () => {
      expect(
        clientOf(dcr("client-b"), {
          [SECRET]: "secret-a",
          [STAMP]: clientCredentialStamp("client-a", "secret-a"),
          [REG]: "rat-b",
          [clientCredentialStampField(REG)]: clientCredentialStamp(
            "client-b",
            "rat-b",
          ),
        }),
      ).toEqual({ client_id: "client-b", registration_access_token: "rat-b" });
    });

    it.each([
      ["no stamp", undefined],
      ["a stamp for another value", clientCredentialStamp("client-a", "other")],
    ])("still serves a value with %s", (_label, stamp) => {
      expect(
        clientOf(dcr("client-b"), {
          [SECRET]: "secret-a",
          ...(stamp !== undefined && { [STAMP]: stamp }),
        }),
      ).toEqual({ client_id: "client-b", client_secret: "secret-a" });
    });

    it("applies to the legacy unkeyed slot, but not to a pre-registered client", () => {
      const joined = joinServerOAuthState(
        {
          clientInformation: { client_id: "client-b" },
          preregisteredClientInformation: { client_id: "pre-b" },
        },
        {
          [LEGACY_CLIENT_SECRET_FIELD]: "secret-a",
          [clientCredentialStampField(LEGACY_CLIENT_SECRET_FIELD)]:
            clientCredentialStamp("client-a", "secret-a"),
          [PREREG_CLIENT_SECRET_FIELD]: "pre-secret",
          [clientCredentialStampField(PREREG_CLIENT_SECRET_FIELD)]:
            clientCredentialStamp("pre-a", "pre-secret"),
        },
      );
      expect(joined.clientInformation).toEqual({ client_id: "client-b" });
      expect(joined.preregisteredClientInformation).toEqual({
        client_id: "pre-b",
        client_secret: "pre-secret",
      });
    });

    it("serves a stamped value to a slot with no client_id", () => {
      expect(
        joinServerOAuthState(
          {
            clientInformation: {} as ServerOAuthState["clientInformation"],
          },
          {
            [LEGACY_CLIENT_SECRET_FIELD]: "secret-a",
            [clientCredentialStampField(LEGACY_CLIENT_SECRET_FIELD)]:
              clientCredentialStamp("client-a", "secret-a"),
          },
        ).clientInformation,
      ).toEqual({ client_secret: "secret-a" });
    });
  });

  it("restamps only what no stamp vouches for, keeping a valid one whatever client it names", () => {
    const valid = clientCredentialStamp("earlier", "ics");
    expect(
      restampClientCredentials(dcr("cid"), { [SECRET]: "ics", [STAMP]: valid }),
    ).toEqual({ [SECRET]: "ics", [STAMP]: valid });
    expect(
      restampClientCredentials(dcr("cid"), {
        [SECRET]: "ics",
        [STAMP]: clientCredentialStamp("cid", "other"),
      }),
    ).toEqual({
      [SECRET]: "ics",
      [STAMP]: clientCredentialStamp("cid", "ics"),
    });
    expect(restampClientCredentials(dcr("cid"), { [SECRET]: "ics" })).toEqual({
      [SECRET]: "ics",
      [STAMP]: clientCredentialStamp("cid", "ics"),
    });
    // A stamp with no value beside it vouches for nothing.
    expect(restampClientCredentials(dcr("cid"), { [STAMP]: valid })).toEqual(
      {},
    );
  });
});

describe("snapshotHasPlaintextSecrets", () => {
  const empty: OAuthPersistSnapshot = { servers: {}, idpSessions: {} };

  it("detects each plaintext slot", () => {
    const cases: OAuthPersistSnapshot[] = [
      { servers: { s: { tokens: { ...TOKENS } } }, idpSessions: {} },
      {
        servers: {
          s: { clientInformation: { client_id: "c", client_secret: "x" } },
        },
        idpSessions: {},
      },
      {
        servers: {
          s: {
            preregisteredClientInformation: {
              client_id: "c",
              client_secret: "x",
            },
          },
        },
        idpSessions: {},
      },
      {
        servers: { s: { byIssuer: { i: { tokens: { ...TOKENS } } } } },
        idpSessions: {},
      },
      {
        servers: {
          s: {
            byIssuer: {
              i: { clientInformation: { client_id: "c", client_secret: "x" } },
            },
          },
        },
        idpSessions: {},
      },
      { servers: {}, idpSessions: { i: { idToken: "t" } } },
      { servers: {}, idpSessions: { i: { refreshToken: "t" } } },
    ];
    for (const snapshot of cases) {
      expect(snapshotHasPlaintextSecrets(snapshot)).toBe(true);
    }
  });

  it("is false for residue-only snapshots", () => {
    expect(snapshotHasPlaintextSecrets(empty)).toBe(false);
    expect(
      snapshotHasPlaintextSecrets({
        servers: {
          s: {
            scope: "read",
            clientInformation: { client_id: "public" },
            byIssuer: { i: { clientInformation: { client_id: "public" } } },
          },
        },
        idpSessions: { i: { idTokenExpiresAt: 1 } },
      }),
    ).toBe(false);
  });
});

describe("registration_access_token split (RFC 7592)", () => {
  // The DCR management credential rides inside clientInformation because DCR
  // responses are saved whole. It is bearer-grade (maskSecrets.ts) and must
  // never remain in the oauth.json residue — including when there is no
  // client_secret alongside it, the shape that used to slip through.
  const issuer = "https://as.example";

  it("splits and rejoins per-issuer, with and without client_secret", () => {
    const state: ServerOAuthState = {
      byIssuer: {
        [issuer]: {
          clientInformation: {
            client_id: "cid",
            registration_access_token: "rat",
          },
        },
      },
    };
    const { residue, secrets } = splitServerOAuthState(state, "all");
    expect(secrets[issuerRegistrationTokenField(issuer)]).toBe("rat");
    expect(residue.byIssuer![issuer]!.clientInformation).toEqual({
      client_id: "cid",
    });

    const joined = joinServerOAuthState(residue, secrets);
    expect(joined.byIssuer![issuer]!.clientInformation).toEqual({
      client_id: "cid",
      registration_access_token: "rat",
    });
  });

  it("splits both bearer keys from one legacy clientInformation", () => {
    const state: ServerOAuthState = {
      clientInformation: {
        client_id: "cid",
        client_secret: "cs",
        registration_access_token: "rat",
      },
    };
    const { residue, secrets } = splitServerOAuthState(state, "all");
    expect(secrets[LEGACY_CLIENT_SECRET_FIELD]).toBe("cs");
    expect(secrets[LEGACY_REGISTRATION_TOKEN_FIELD]).toBe("rat");
    expect(residue.clientInformation).toEqual({ client_id: "cid" });

    const joined = joinServerOAuthState(residue, secrets);
    expect(joined.clientInformation).toEqual(state.clientInformation);
  });

  it("splits and rejoins the preregistered client's token", () => {
    const state: ServerOAuthState = {
      preregisteredClientInformation: {
        client_id: "cid",
        registration_access_token: "rat",
      },
    };
    const { residue, secrets } = splitServerOAuthState(state, "all");
    expect(secrets[PREREG_REGISTRATION_TOKEN_FIELD]).toBe("rat");
    expect(residue.preregisteredClientInformation).toEqual({
      client_id: "cid",
    });
    const joined = joinServerOAuthState(residue, secrets);
    expect(joined.preregisteredClientInformation).toEqual(
      state.preregisteredClientInformation,
    );
  });

  it("a plaintext registration token alone marks the snapshot for migration", () => {
    const snapshot: OAuthPersistSnapshot = {
      servers: {
        "https://api.example/mcp": {
          clientInformation: {
            client_id: "cid",
            registration_access_token: "rat",
          },
        },
      },
      idpSessions: {},
    };
    expect(snapshotHasPlaintextSecrets(snapshot)).toBe(true);
  });
});

/** A stored DPoP key without its private half, as the split leaves it. */
function publicHalf(
  key: NonNullable<ServerOAuthState["dpopKey"]>,
): NonNullable<ServerOAuthState["dpopKey"]> {
  return { alg: key.alg, publicJwk: key.publicJwk, thumbprint: key.thumbprint };
}

describe("DPoP key split (#2981)", () => {
  it("moves the private JWK to the store and keeps the public record", async () => {
    const key = await createStoredDpopKey();
    const { residue, secrets } = splitServerOAuthState({ dpopKey: key }, "all");
    expect(residue.dpopKey).toEqual({
      alg: key.alg,
      publicJwk: key.publicJwk,
      thumbprint: key.thumbprint,
    });
    expect(JSON.parse(secrets[DPOP_KEY_FIELD]!)).toEqual(key.privateJwk);
    expect(JSON.stringify(residue)).not.toContain(key.privateJwk.d);
    expect(joinServerOAuthState(residue, secrets).dpopKey).toEqual(key);
  });

  it("keeps the key under policy access, and stores none under policy none", async () => {
    const key = await createStoredDpopKey();
    expect(
      splitServerOAuthState({ dpopKey: key }, "access").secrets[DPOP_KEY_FIELD],
    ).toBeDefined();
    const none = splitServerOAuthState({ dpopKey: key }, "none");
    expect(none.residue.dpopKey).toBeUndefined();
    expect(none.secrets[DPOP_KEY_FIELD]).toBeUndefined();
  });

  it("splits a residue that already lacks the private half unchanged", async () => {
    const key = await createStoredDpopKey();
    const publicKey = publicHalf(key);
    const { residue, secrets } = splitServerOAuthState(
      { dpopKey: publicKey },
      "all",
    );
    expect(residue.dpopKey).toEqual(publicKey);
    expect(secrets[DPOP_KEY_FIELD]).toBeUndefined();
  });

  it("never resurrects a cleared key, and drops a corrupt stored value", async () => {
    const key = await createStoredDpopKey();
    const { residue, secrets } = splitServerOAuthState({ dpopKey: key }, "all");
    expect(joinServerOAuthState({}, secrets).dpopKey).toBeUndefined();
    expect(joinServerOAuthState(residue, {}).dpopKey).toEqual(residue.dpopKey);
    expect(
      joinServerOAuthState(residue, { [DPOP_KEY_FIELD]: "{not json" }).dpopKey,
    ).toEqual(residue.dpopKey);
    expect(
      joinServerOAuthState(residue, { [DPOP_KEY_FIELD]: '{"kty":"EC"}' })
        .dpopKey,
    ).toEqual(residue.dpopKey);
  });

  it("judges a stored value usable only when it is a private EC JWK", async () => {
    const key = await createStoredDpopKey();
    expect(
      isUsableStoredSecret(DPOP_KEY_FIELD, JSON.stringify(key.privateJwk)),
    ).toBe(true);
    expect(
      isUsableStoredSecret(DPOP_KEY_FIELD, JSON.stringify(key.publicJwk)),
    ).toBe(false);
    expect(isUsableStoredSecret(DPOP_KEY_FIELD, "nope")).toBe(false);
  });

  it("counts a plaintext private JWK as a plaintext secret", async () => {
    const key = await createStoredDpopKey();
    const publicKey = publicHalf(key);
    const snapshot = (dpopKey: ServerOAuthState["dpopKey"]) => ({
      servers: { s: { dpopKey } },
      idpSessions: {},
    });
    expect(snapshotHasPlaintextSecrets(snapshot(key))).toBe(true);
    expect(snapshotHasPlaintextSecrets(snapshot(publicKey))).toBe(false);
  });
});
