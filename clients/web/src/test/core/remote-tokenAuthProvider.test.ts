import { describe, it, expect, vi } from "vitest";
import { createRemoteAuthProvider } from "@inspector/core/mcp/remote/node/tokenAuthProvider.js";
import {
  createStoredDpopKey,
  type CompleteDpopKey,
} from "@inspector/core/auth/dpop.js";

describe("createRemoteAuthProvider", () => {
  it("returns undefined when no auth state is provided", () => {
    expect(createRemoteAuthProvider(undefined)).toBeUndefined();
    expect(createRemoteAuthProvider({})).toBeUndefined();
  });

  it("returns a provider whose tokens() resolves with the supplied tokens", async () => {
    const tokens = { access_token: "abc", token_type: "Bearer" };
    const handle = createRemoteAuthProvider({ oauthTokens: tokens });
    expect(handle).toBeDefined();
    await expect(handle!.provider.tokens()).resolves.toEqual(tokens);
  });

  it("updates tokens via setAuthState without replacing the provider", async () => {
    const handle = createRemoteAuthProvider({
      oauthTokens: { access_token: "old", token_type: "Bearer" },
    });
    handle!.setAuthState({
      oauthTokens: {
        access_token: "new",
        token_type: "Bearer",
        refresh_token: "rt",
      },
    });
    await expect(handle!.provider.tokens()).resolves.toEqual({
      access_token: "new",
      token_type: "Bearer",
      refresh_token: "rt",
    });
    expect(handle!.getAuthState().oauthTokens?.access_token).toBe("new");
  });

  it("exposes clientInformation when oauthClient is set", async () => {
    const handle = createRemoteAuthProvider({
      oauthClient: { client_id: "cid", client_secret: "sec" },
    });
    await expect(handle!.provider.clientInformation()).resolves.toEqual({
      client_id: "cid",
      client_secret: "sec",
    });
  });

  it("exposes no-op stubs for auxiliary OAuthClientProvider methods", async () => {
    const handle = createRemoteAuthProvider({
      oauthTokens: { access_token: "abc", token_type: "Bearer" },
    });
    const p = handle!.provider as unknown as {
      clientInformation: () => Promise<undefined>;
      saveTokens: (t: {
        access_token: string;
        token_type: string;
      }) => Promise<void>;
      codeVerifier: () => string | undefined;
      saveCodeVerifier: (v: string) => Promise<void>;
      clear: () => void;
      redirectToAuthorization: (url: URL) => Promise<void>;
      state: () => string;
    };

    await expect(p.clientInformation()).resolves.toBeUndefined();
    await expect(
      p.saveTokens({ access_token: "saved", token_type: "Bearer" }),
    ).resolves.toBeUndefined();
    await expect(handle!.provider.tokens()).resolves.toEqual({
      access_token: "saved",
      token_type: "Bearer",
    });
    expect(p.codeVerifier()).toBeUndefined();
    await expect(p.saveCodeVerifier("v")).resolves.toBeUndefined();
    expect(() => p.clear()).not.toThrow();
    await expect(
      p.redirectToAuthorization(new URL("https://example.com/")),
    ).rejects.toThrow(/remote server cannot complete OAuth flows/);
    expect(p.state()).toBe("");
  });

  it("exposes clientMetadata so SDK auth() does not throw on 401 retry", () => {
    const handle = createRemoteAuthProvider({
      oauthTokens: { access_token: "abc", token_type: "Bearer" },
    });
    expect(handle!.provider.clientMetadata.scope).toBe("");
  });
});

describe("createRemoteAuthProvider DPoP (#2981)", () => {
  const tokens = { access_token: "abc", token_type: "DPoP" };

  it("has no DPoP session without a pushed key", async () => {
    const handle = createRemoteAuthProvider({ oauthTokens: tokens });
    await expect(handle!.provider.dpop!()).resolves.toBeUndefined();
  });

  it("ignores a malformed key from the browser", async () => {
    const handle = createRemoteAuthProvider({
      oauthTokens: tokens,
      dpopKey: { alg: "ES256" } as unknown as CompleteDpopKey,
    });
    await expect(handle!.provider.dpop!()).resolves.toBeUndefined();
  });

  it("signs with the pushed key, keeps it across saveTokens, and rebuilds on a new key", async () => {
    const key = await createStoredDpopKey();
    const handle = createRemoteAuthProvider({
      oauthTokens: tokens,
      dpopKey: key,
    });
    const session = await handle!.provider.dpop!();
    expect(session?.thumbprint).toBe(key.thumbprint);
    expect(await handle!.provider.dpop!()).toBe(session);

    await handle!.provider.saveTokens!({
      access_token: "x",
      token_type: "DPoP",
    });
    expect(handle!.getAuthState().dpopKey).toEqual(key);

    const next = await createStoredDpopKey();
    handle!.setAuthState({ oauthTokens: tokens, dpopKey: next });
    expect((await handle!.provider.dpop!())?.thumbprint).toBe(next.thumbprint);
  });

  it("does not cache a key that fails to import", async () => {
    const key = await createStoredDpopKey();
    const importKey = vi
      .spyOn(globalThis.crypto.subtle, "importKey")
      .mockRejectedValueOnce(new Error("import failed"));
    const handle = createRemoteAuthProvider({
      oauthTokens: tokens,
      dpopKey: key,
    });
    await expect(handle!.provider.dpop!()).rejects.toThrow("import failed");
    importKey.mockRestore();
    expect((await handle!.provider.dpop!())?.thumbprint).toBe(key.thumbprint);
  });
});
