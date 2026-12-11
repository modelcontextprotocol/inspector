/**
 * DPoP key custody (#2981): the persisted key shape, rebuilding the SDK
 * session from it, the OAuth storage slot that holds it beside the tokens,
 * and `BaseOAuthClientProvider.dpop()`. Proof construction is the SDK's; the
 * tests here only check that a proof signed with a restored key verifies
 * against the stored public half, which is what persistence has to preserve.
 */
import { describe, it, expect, vi } from "vitest";
import {
  createStoredDpopKey,
  dpopSessionFromStoredKey,
  isCompleteDpopKey,
  isEs256Jwk,
  isStoredDpopKey,
  type CompleteDpopKey,
} from "@inspector/core/auth/dpop.js";
import { OAuthStorageBase } from "@inspector/core/auth/oauth-storage.js";
import { OAuthMemoryStore } from "@inspector/core/auth/store.js";
import type { OAuthPersistBackend } from "@inspector/core/auth/oauth-persist.js";
import {
  BaseOAuthClientProvider,
  MutableRedirectUrlProvider,
  CallbackNavigation,
} from "@inspector/core/auth/providers.js";
import type { OAuthStorage } from "@inspector/core/auth/storage.js";

const SERVER = "https://mcp.example.com/mcp";
const TOKENS = { access_token: "at", token_type: "DPoP" };

function memoryStorage(): OAuthStorageBase {
  const backend: OAuthPersistBackend = {
    read: async () => null,
    write: async () => {},
  };
  return new OAuthStorageBase(new OAuthMemoryStore(), backend);
}

function provider(storage: OAuthStorage, dpop?: boolean) {
  return new BaseOAuthClientProvider(SERVER, {
    storage,
    redirectUrlProvider: new MutableRedirectUrlProvider(),
    navigation: new CallbackNavigation(() => {}),
    ...(dpop !== undefined && { dpop }),
  });
}

function base64UrlDecode(part: string): Uint8Array {
  const b64 = part.replaceAll("-", "+").replaceAll("_", "/");
  const padded = b64 + "=".repeat((4 - (b64.length % 4)) % 4);
  return Uint8Array.from(atob(padded), (c) => c.charCodeAt(0));
}

/** Verify a compact ES256 JWS against `publicJwk` with Web Crypto. */
async function verifiesWith(
  jws: string,
  publicJwk: JsonWebKey,
): Promise<boolean> {
  const [header, payload, signature] = jws.split(".");
  const key = await crypto.subtle.importKey(
    "jwk",
    publicJwk,
    { name: "ECDSA", namedCurve: "P-256" },
    false,
    ["verify"],
  );
  return crypto.subtle.verify(
    { name: "ECDSA", hash: "SHA-256" },
    key,
    base64UrlDecode(signature!) as BufferSource,
    new TextEncoder().encode(`${header}.${payload}`),
  );
}

describe("stored DPoP key shape", () => {
  it("mints an ES256 key whose public half carries no private scalar", async () => {
    const key = await createStoredDpopKey();
    expect(key.alg).toBe("ES256");
    expect(key.thumbprint).not.toBe("");
    expect(key.publicJwk.d).toBeUndefined();
    expect(typeof key.privateJwk.d).toBe("string");
    expect(isStoredDpopKey(key)).toBe(true);
    expect(isCompleteDpopKey(key)).toBe(true);
  });

  it("accepts a residue without its private half, but not as complete", async () => {
    const key = await createStoredDpopKey();
    const residue = {
      alg: key.alg,
      publicJwk: key.publicJwk,
      thumbprint: key.thumbprint,
    };
    expect(isStoredDpopKey(residue)).toBe(true);
    expect(isCompleteDpopKey(residue)).toBe(false);
  });

  it("rejects anything that is not the persisted shape", async () => {
    const key = await createStoredDpopKey();
    for (const bad of [
      null,
      "key",
      [],
      { ...key, alg: "RS256" },
      { ...key, thumbprint: "" },
      { ...key, thumbprint: 1 },
      // A public JWK carrying `d` would put the private key in plaintext.
      { ...key, publicJwk: { ...key.publicJwk, d: "x" } },
      { ...key, publicJwk: { ...key.publicJwk, crv: "P-384" } },
      { ...key, privateJwk: { ...key.privateJwk, d: undefined } },
    ]) {
      expect(isStoredDpopKey(bad)).toBe(false);
    }
    expect(isEs256Jwk({ kty: "RSA" }, false)).toBe(false);
    expect(isEs256Jwk({ kty: "EC", crv: "P-256", x: "a" }, false)).toBe(false);
  });

  it("restores a session that signs proofs the stored public key verifies", async () => {
    const key = await createStoredDpopKey();
    // Survive a JSON round trip, as persistence does.
    const restored = JSON.parse(JSON.stringify(key)) as CompleteDpopKey;
    const session = await dpopSessionFromStoredKey(restored);
    expect(session.thumbprint).toBe(key.thumbprint);
    expect(session.publicJwk).toEqual(key.publicJwk);
    const proof = await session.buildProof({
      htm: "POST",
      htu: SERVER,
      accessToken: "at",
    });
    expect(await verifiesWith(proof, key.publicJwk)).toBe(true);
  });
});

describe("OAuthStorageBase DPoP key slot", () => {
  it("saves and reads the key, and answers none for a residue", async () => {
    const storage = memoryStorage();
    expect(await storage.getDpopKey(SERVER)).toBeUndefined();
    const key = await createStoredDpopKey();
    await storage.saveDpopKey(SERVER, key);
    expect(await storage.getDpopKey(SERVER)).toEqual(key);
  });

  it("drops the key with the last token, and keeps it while another issuer has one", async () => {
    const storage = memoryStorage();
    const key = await createStoredDpopKey();
    await storage.saveDpopKey(SERVER, key);
    await storage.saveTokens(SERVER, TOKENS, { issuer: "https://as1" });
    await storage.saveTokens(SERVER, TOKENS, { issuer: "https://as2" });

    await storage.clearTokens(SERVER, "https://as1");
    expect(await storage.getDpopKey(SERVER)).toEqual(key);

    await storage.clearTokens(SERVER, "https://as2");
    expect(await storage.getDpopKey(SERVER)).toBeUndefined();
  });

  it("keeps the key while a legacy unkeyed token remains, and clears it with all tokens", async () => {
    const storage = memoryStorage();
    await storage.saveDpopKey(SERVER, await createStoredDpopKey());
    // An issuer-stamped save migrates the legacy slot away, so it goes first.
    await storage.saveTokens(SERVER, TOKENS, { issuer: "https://as1" });
    await storage.saveTokens(SERVER, TOKENS);
    await storage.clearTokens(SERVER, "https://as1");
    expect(await storage.getDpopKey(SERVER)).toBeDefined();
    await storage.clearTokens(SERVER);
    expect(await storage.getDpopKey(SERVER)).toBeUndefined();
  });

  it("is cleared by a full clear", async () => {
    const storage = memoryStorage();
    await storage.saveDpopKey(SERVER, await createStoredDpopKey());
    await storage.clear(SERVER);
    expect(await storage.getDpopKey(SERVER)).toBeUndefined();
  });
});

describe("BaseOAuthClientProvider.dpop()", () => {
  it("is off by default and touches no storage", async () => {
    const storage = memoryStorage();
    const getDpopKey = vi.spyOn(storage, "getDpopKey");
    const p = provider(storage);
    expect(await p.dpop()).toBeUndefined();
    expect(await p.dpopKeyForRemote()).toBeUndefined();
    expect(getDpopKey).not.toHaveBeenCalled();
  });

  it("mints and stores a key on first use, then reuses one session", async () => {
    const storage = memoryStorage();
    const p = provider(storage, true);
    const first = await p.dpop();
    expect(first).toBeDefined();
    expect(await p.dpop()).toBe(first);
    const stored = await storage.getDpopKey(SERVER);
    expect(stored?.thumbprint).toBe(first?.thumbprint);
    expect(await p.dpopKeyForRemote()).toEqual(stored);
  });

  it("reuses the stored key across providers, as a persisted token needs", async () => {
    const storage = memoryStorage();
    const key = await createStoredDpopKey();
    await storage.saveDpopKey(SERVER, key);
    const session = await provider(storage, true).dpop();
    expect(session?.thumbprint).toBe(key.thumbprint);
  });

  it("does not cache a failure", async () => {
    const storage = memoryStorage();
    vi.spyOn(storage, "getDpopKey").mockRejectedValueOnce(new Error("boom"));
    const p = provider(storage, true);
    await expect(p.dpop()).rejects.toThrow("boom");
    expect(await p.dpop()).toBeDefined();
  });

  it("writes its key back beside tokens saved after a clear removed it", async () => {
    const storage = memoryStorage();
    const p = provider(storage, true);
    const session = await p.dpop();
    // A failed refresh clears the tokens, and the key with the last of them.
    await storage.saveTokens(SERVER, TOKENS);
    await storage.clearTokens(SERVER);
    expect(await storage.getDpopKey(SERVER)).toBeUndefined();

    await p.saveTokens(TOKENS);
    expect((await storage.getDpopKey(SERVER))?.thumbprint).toBe(
      session?.thumbprint,
    );
  });

  it("gives concurrent providers on an empty storage one key", async () => {
    const storage = memoryStorage();
    const saveDpopKey = vi.spyOn(storage, "saveDpopKey");
    const sessions = await Promise.all(
      [1, 2, 3].map(() => provider(storage, true).dpop()),
    );
    const stored = await storage.getDpopKey(SERVER);
    for (const session of sessions) {
      expect(session?.thumbprint).toBe(stored?.thumbprint);
    }
    expect(saveDpopKey).toHaveBeenCalledTimes(1);
    // A second storage is a separate key space.
    const other = memoryStorage();
    expect((await provider(other, true).dpop())?.thumbprint).not.toBe(
      stored?.thumbprint,
    );
  });

  it("adopts the key stored with tokens another provider re-authorized", async () => {
    const storage = memoryStorage();
    const stale = provider(storage, true);
    const old = await stale.dpop();
    expect(await stale.dpop()).toBe(old);

    // Cleared, then re-authorized elsewhere under a fresh key.
    await storage.clear(SERVER);
    const fresh = provider(storage, true);
    const replacement = await fresh.dpop();
    await fresh.saveTokens(TOKENS);
    expect(replacement?.thumbprint).not.toBe(old?.thumbprint);

    // The long-lived provider signs, and hands the backend, the new key.
    expect((await stale.dpop())?.thumbprint).toBe(replacement?.thumbprint);
    expect((await stale.dpopKeyForRemote())?.thumbprint).toBe(
      replacement?.thumbprint,
    );
  });

  it("joins a key creation already in flight for the same server", async () => {
    const storage = memoryStorage();
    const read = vi.spyOn(storage, "getDpopKey");
    // Every read during the race answers "none"; the creation re-reads after
    // its write and returns what it stored.
    read.mockResolvedValueOnce(undefined).mockResolvedValueOnce(undefined);
    const [a, b] = await Promise.all([
      provider(storage, true).dpopKeyForRemote(),
      provider(storage, true).dpopKeyForRemote(),
    ]);
    expect(a?.thumbprint).toBe(b?.thumbprint);
  });

  it("falls back to the key it wrote when the store reads none back", async () => {
    const storage = memoryStorage();
    vi.spyOn(storage, "getDpopKey").mockResolvedValue(undefined);
    const saveDpopKey = vi.spyOn(storage, "saveDpopKey");
    const key = await provider(storage, true).dpopKeyForRemote();
    expect(key?.thumbprint).toBe(saveDpopKey.mock.calls[0]?.[1].thumbprint);
  });

  it("saves tokens without a key write when DPoP never ran or failed", async () => {
    const storage = memoryStorage();
    const saveDpopKey = vi.spyOn(storage, "saveDpopKey");
    await provider(storage, true).saveTokens(TOKENS);
    expect(saveDpopKey).not.toHaveBeenCalled();

    vi.spyOn(storage, "getDpopKey").mockRejectedValueOnce(new Error("boom"));
    const failing = provider(storage, true);
    await expect(failing.dpop()).rejects.toThrow("boom");
    await failing.saveTokens(TOKENS);
    expect(saveDpopKey).not.toHaveBeenCalled();
  });
});
