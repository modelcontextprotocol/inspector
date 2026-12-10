import { describe, it, expect, vi } from "vitest";
import {
  parseOAuthPersistBlob,
  serializeOAuthPersistBlob,
  mergeOAuthSections,
  parseOAuthPersistSections,
  parseOAuthStoreWriteBody,
  serializeOAuthSectionedWrite,
  createRemoteOAuthPersistBackend,
  createSessionOAuthPersistBackend,
  OAUTH_PERSIST_STORAGE_KEY,
} from "@inspector/core/auth/oauth-persist.js";
import type { OAuthPersistSnapshot } from "@inspector/core/auth/oauth-persist.js";
import { createStoredDpopKey } from "@inspector/core/auth/dpop.js";

const SNAPSHOT: OAuthPersistSnapshot = {
  servers: { "http://s": { scope: "read" } },
  idpSessions: {},
};

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status });
}

describe("parseOAuthPersistBlob", () => {
  it("returns null for empty input", () => {
    expect(parseOAuthPersistBlob(null)).toBeNull();
  });

  it("returns null for an empty object (server missing-file response)", () => {
    // The remote read() path relies on this: the server answers a missing
    // store with `c.json({}, 200)`, and the backend passes that straight
    // through instead of special-casing an empty object.
    expect(parseOAuthPersistBlob({})).toBeNull();
  });

  it("reads plain JSON with servers and idpSessions", () => {
    const snapshot = {
      servers: {
        "http://example.com": { codeVerifier: "v1" },
      },
      idpSessions: {
        "https://idp.example": { idToken: "token" },
      },
    };
    expect(parseOAuthPersistBlob(JSON.stringify(snapshot))).toEqual(snapshot);
  });

  it("accepts an already-parsed object without re-serializing", () => {
    const snapshot = {
      servers: {
        "http://example.com": { codeVerifier: "v1" },
      },
      idpSessions: {},
    };
    expect(parseOAuthPersistBlob(snapshot)).toEqual(snapshot);
  });

  it("promotes legacy persist envelope state to the top level", () => {
    const legacy = {
      state: {
        servers: {
          "http://example.com": {
            tokens: { access_token: "t", token_type: "Bearer" },
          },
        },
        idpSessions: {},
      },
      version: 0,
    };
    expect(parseOAuthPersistBlob(JSON.stringify(legacy))).toEqual({
      servers: legacy.state.servers,
      idpSessions: {},
    });
  });

  it("rejects malformed entry maps instead of coercing them", () => {
    // `{ servers: ["bad"] }` used to be accepted and then coerced into
    // nonsensical entries downstream; a map that is not a record of records
    // must reject the whole payload (400 on the route, unreadable on disk).
    expect(
      parseOAuthPersistBlob({ servers: ["bad"], idpSessions: {} }),
    ).toBeNull();
    expect(parseOAuthPersistBlob({ servers: "nope" })).toBeNull();
    expect(
      parseOAuthPersistBlob({ idpSessions: { issuer: "scalar" } }),
    ).toBeNull();
    expect(
      parseOAuthPersistBlob({ state: { servers: ["bad"] }, version: 0 }),
    ).toBeNull();
  });

  it("rejects non-string verbatim secret fields that would poison the store", () => {
    // `client_secret` / `registration_access_token` pass through the split
    // into the secret store *verbatim* (every other secret is stringified
    // first), and one non-string value in secrets.json makes the store
    // refuse the entire file — corrupting unrelated servers' credentials.
    const entry = (clientInformation: unknown) => ({
      servers: { "http://s": { clientInformation } },
      idpSessions: {},
    });
    expect(
      parseOAuthPersistBlob(entry({ client_id: "x", client_secret: 123 })),
    ).toBeNull();
    expect(
      parseOAuthPersistBlob(
        entry({ client_id: "x", registration_access_token: { a: 1 } }),
      ),
    ).toBeNull();
    // Non-record containers are malformed state, not credentials.
    expect(parseOAuthPersistBlob(entry("not a record"))).toBeNull();
    expect(
      parseOAuthPersistBlob({
        servers: {
          "http://s": {
            preregisteredClientInformation: {
              client_id: "x",
              client_secret: null,
            },
          },
        },
        idpSessions: {},
      }),
    ).toBeNull();
    expect(
      parseOAuthPersistBlob({
        servers: {
          "http://s": {
            byIssuer: {
              "https://as": {
                clientInformation: { client_id: "x", client_secret: 5 },
              },
            },
          },
        },
        idpSessions: {},
      }),
    ).toBeNull();
    // A byIssuer slot that is not a record rejects too.
    expect(
      parseOAuthPersistBlob({
        servers: { "http://s": { byIssuer: { "https://as": "scalar" } } },
        idpSessions: {},
      }),
    ).toBeNull();
    // String secrets — including under a __proto__ issuer key — stay valid.
    const valid = JSON.parse(
      '{"servers":{"http://s":{"clientInformation":{"client_id":"x","client_secret":"s3cret"},"byIssuer":{"__proto__":{"clientInformation":{"client_id":"y","client_secret":"also"}}}}},"idpSessions":{}}',
    ) as Record<string, unknown>;
    expect(parseOAuthPersistBlob(valid)).not.toBeNull();
  });

  it("rejects API write bodies with token payloads the read path would silently drop", () => {
    // The split stringifies whatever `tokens` holds into the store, so a
    // type-corrupt payload would be accepted with apparent success and then
    // dropped when the join validates before serving. An untrusted write
    // gets a 400 instead. Partial shapes are legitimate (see the acceptance
    // cases below): only present-but-mistyped fields reject.
    expect(
      parseOAuthStoreWriteBody({
        servers: { "http://s": { tokens: { access_token: 123 } } },
        idpSessions: {},
      }),
    ).toBeNull();
    expect(
      parseOAuthStoreWriteBody({
        sections: { servers: ["http://s"] },
        snapshot: {
          servers: {
            "http://s": {
              byIssuer: {
                "https://as": { tokens: { refresh_token: 42 } },
              },
            },
          },
          idpSessions: {},
        },
      }),
    ).toBeNull();
    // IdP session secret fields: the join extracts only string-typed
    // `idToken` / `refreshToken`, so a non-string would be dropped the same
    // way.
    expect(
      parseOAuthStoreWriteBody({
        servers: {},
        idpSessions: { "https://idp": { idToken: 42 } },
      }),
    ).toBeNull();
    expect(
      parseOAuthStoreWriteBody({
        servers: {},
        idpSessions: { "https://idp": { refreshToken: { a: 1 } } },
      }),
    ).toBeNull();
    // Valid tokens — including the SEP-2352 issuer stamp the schema strips —
    // and string IdP fields stay accepted. So do partial token shapes: a
    // legacy plaintext file can hold a refresh-only entry that the join
    // serves from the residue, so a GET can return it and a client echoing
    // that state back must not be refused.
    expect(
      parseOAuthStoreWriteBody({
        servers: {
          "http://s": {
            tokens: { refresh_token: "rt", token_type: "Bearer" },
          },
        },
        idpSessions: {},
      }),
    ).not.toBeNull();
    expect(
      parseOAuthStoreWriteBody({
        servers: {
          "http://s": {
            tokens: {
              access_token: "at",
              token_type: "Bearer",
              issuer: "https://as",
            },
            byIssuer: {
              "https://as": {
                tokens: { access_token: "at2", token_type: "Bearer" },
              },
            },
          },
        },
        idpSessions: {
          "https://idp": { idToken: "idt", idTokenExpiresAt: 123 },
        },
      }),
    ).not.toBeNull();
    // File reads stay tolerant on purpose: a corrupt token entry in
    // oauth.json must remain readable so it can be cleared / re-authorized,
    // not brick every mutation of the file. (The store is never at risk —
    // token payloads are JSON-stringified, unlike verbatim client_secret.)
    expect(
      parseOAuthPersistBlob({
        servers: { "http://s": { tokens: { access_token: 123 } } },
        idpSessions: { "https://idp": { idToken: 42 } },
      }),
    ).not.toBeNull();
  });
});

describe("serializeOAuthPersistBlob", () => {
  it("writes plain JSON without a state/version envelope", () => {
    const snapshot = {
      servers: { "http://example.com": { scope: "read" } },
      idpSessions: {},
    };
    const raw = serializeOAuthPersistBlob(snapshot);
    expect(JSON.parse(raw)).toEqual(snapshot);
    expect(raw).not.toContain('"version"');
    expect(raw).not.toMatch(/"state"\s*:/);
  });
});

describe("mergeOAuthSections", () => {
  const disk: OAuthPersistSnapshot = {
    servers: {
      "http://a": { scope: "a-disk" },
      "http://b": { scope: "b-disk" },
    },
    idpSessions: { "https://idp1": { idToken: "disk-1" } },
  };

  it("overlays only the named server entries, keeping the rest from disk", () => {
    const snapshot: OAuthPersistSnapshot = {
      // Stale memory: never saw http://b, has an outdated http://a it did not
      // mutate — only the named entry may land.
      servers: { "http://c": { scope: "c-mem" }, "http://a": { scope: "old" } },
      idpSessions: {},
    };
    const merged = mergeOAuthSections(disk, snapshot, {
      servers: ["http://c"],
    });
    expect(merged).toEqual({
      servers: {
        "http://a": { scope: "a-disk" },
        "http://b": { scope: "b-disk" },
        "http://c": { scope: "c-mem" },
      },
      idpSessions: { "https://idp1": { idToken: "disk-1" } },
    });
  });

  it("treats a named key absent from the snapshot as a deletion", () => {
    const snapshot: OAuthPersistSnapshot = { servers: {}, idpSessions: {} };
    const merged = mergeOAuthSections(disk, snapshot, {
      servers: ["http://a"],
      idpSessions: ["https://idp1"],
    });
    expect(merged).toEqual({
      servers: { "http://b": { scope: "b-disk" } },
      idpSessions: {},
    });
  });

  it("overlays named idpSessions independently of servers", () => {
    const snapshot: OAuthPersistSnapshot = {
      servers: {},
      idpSessions: {
        "https://idp1": { idToken: "mem-1" },
        "https://idp2": { idToken: "mem-2" },
      },
    };
    const merged = mergeOAuthSections(disk, snapshot, {
      idpSessions: ["https://idp2"],
    });
    expect(merged.servers).toEqual(disk.servers);
    expect(merged.idpSessions).toEqual({
      "https://idp1": { idToken: "disk-1" },
      "https://idp2": { idToken: "mem-2" },
    });
  });

  it("starts from an empty store when disk is null (first write)", () => {
    const snapshot: OAuthPersistSnapshot = {
      servers: { "http://a": { scope: "mem" } },
      idpSessions: {},
    };
    expect(
      mergeOAuthSections(null, snapshot, { servers: ["http://a"] }),
    ).toEqual({
      servers: { "http://a": { scope: "mem" } },
      idpSessions: {},
    });
  });

  it("keeps a __proto__ key as an own entry instead of hitting the prototype setter", () => {
    // JSON.parse produces "__proto__" as an own key; a plain assignment
    // while merging would invoke the inherited setter, silently dropping
    // the entry (and orphaning its already-split secrets).
    const snapshot: OAuthPersistSnapshot = {
      servers: JSON.parse('{"__proto__": {"scope": "evil-name"}}'),
      idpSessions: JSON.parse('{"__proto__": {"idToken": "t"}}'),
    };
    const merged = mergeOAuthSections(null, snapshot, {
      servers: ["__proto__"],
      idpSessions: ["__proto__"],
    });
    expect(Object.hasOwn(merged.servers, "__proto__")).toBe(true);
    expect(Object.hasOwn(merged.idpSessions, "__proto__")).toBe(true);
    expect(Object.getPrototypeOf(merged.servers)).toBe(Object.prototype);
    // Serialization must carry the entry.
    expect(JSON.stringify(merged)).toContain("evil-name");
  });

  it("propagates a clear of a __proto__ entry instead of resurrecting it", () => {
    // After a clear, `snapshot.servers` is `{}` — a plain lookup for
    // "__proto__" would return the inherited `Object.prototype`, turning
    // the deletion into an update that re-creates an empty entry.
    const diskWithProto: OAuthPersistSnapshot = {
      servers: JSON.parse('{"__proto__": {"scope": "stale"}}'),
      idpSessions: JSON.parse('{"__proto__": {"idToken": "stale"}}'),
    };
    const merged = mergeOAuthSections(
      diskWithProto,
      { servers: {}, idpSessions: {} },
      { servers: ["__proto__"], idpSessions: ["__proto__"] },
    );
    expect(Object.hasOwn(merged.servers, "__proto__")).toBe(false);
    expect(Object.hasOwn(merged.idpSessions, "__proto__")).toBe(false);
    expect(JSON.stringify(merged)).not.toContain("stale");
  });
});

describe("parseOAuthPersistSections", () => {
  it("parses servers and idpSessions string arrays", () => {
    expect(
      parseOAuthPersistSections({
        servers: ["http://a"],
        idpSessions: ["https://i"],
      }),
    ).toEqual({ servers: ["http://a"], idpSessions: ["https://i"] });
  });

  it("accepts either key alone or an empty object", () => {
    expect(parseOAuthPersistSections({ servers: [] })).toEqual({
      servers: [],
    });
    expect(parseOAuthPersistSections({})).toEqual({});
  });

  it("rejects non-objects and non-string-array values", () => {
    expect(parseOAuthPersistSections("a string")).toBeNull();
    expect(parseOAuthPersistSections(null)).toBeNull();
    expect(parseOAuthPersistSections({ servers: "http://a" })).toBeNull();
    expect(parseOAuthPersistSections({ servers: [1] })).toBeNull();
    expect(parseOAuthPersistSections({ idpSessions: {} })).toBeNull();
  });

  it("rejects unknown keys so a typo cannot become a silent no-op", () => {
    expect(parseOAuthPersistSections({ server: ["http://a"] })).toBeNull();
    expect(
      parseOAuthPersistSections({ servers: ["http://a"], extra: true }),
    ).toBeNull();
  });
});

describe("parseOAuthStoreWriteBody", () => {
  const SNAP = { servers: {}, idpSessions: {} };

  it("treats a bare blob as a full replacement", () => {
    expect(parseOAuthStoreWriteBody(SNAP)).toEqual({ snapshot: SNAP });
  });

  it("parses a { sections, snapshot } envelope", () => {
    expect(
      parseOAuthStoreWriteBody({
        sections: { servers: ["http://a"] },
        snapshot: SNAP,
      }),
    ).toEqual({ sections: { servers: ["http://a"] }, snapshot: SNAP });
  });

  it("round-trips serializeOAuthSectionedWrite", () => {
    const sections = { servers: ["http://a"] };
    expect(
      parseOAuthStoreWriteBody(
        JSON.parse(serializeOAuthSectionedWrite(SNAPSHOT, sections)),
      ),
    ).toEqual({ sections, snapshot: SNAPSHOT });
  });

  it("rejects bad envelopes and non-OAuth bodies", () => {
    // A `sections` key marks an envelope: a bad descriptor or missing
    // snapshot must not fall back to a full replacement.
    expect(
      parseOAuthStoreWriteBody({
        sections: { servers: "nope" },
        snapshot: SNAP,
      }),
    ).toBeNull();
    expect(parseOAuthStoreWriteBody({ sections: { servers: [] } })).toBeNull();
    expect(parseOAuthStoreWriteBody({ someOtherStore: true })).toBeNull();
    expect(parseOAuthStoreWriteBody("not an object")).toBeNull();
    // Malformed maps inside either form reject the write, not coerce it.
    expect(parseOAuthStoreWriteBody({ servers: ["bad"] })).toBeNull();
    expect(
      parseOAuthStoreWriteBody({
        sections: { servers: ["http://a"] },
        snapshot: { servers: ["bad"], idpSessions: {} },
      }),
    ).toBeNull();
  });

  it("accepts a well-formed DPoP key and rejects a malformed one (#2981)", async () => {
    const dpopKey = await createStoredDpopKey();
    const withKey = (value: unknown) => ({
      servers: { "http://a": { dpopKey: value } },
      idpSessions: {},
    });
    expect(parseOAuthStoreWriteBody(withKey(dpopKey))).not.toBeNull();
    expect(
      parseOAuthStoreWriteBody(withKey({ ...dpopKey, alg: "none" })),
    ).toBeNull();
    // A private scalar in the public half would land in plaintext oauth.json.
    expect(
      parseOAuthStoreWriteBody(
        withKey({ ...dpopKey, publicJwk: dpopKey.privateJwk }),
      ),
    ).toBeNull();
  });

  it("rejects an envelope carrying unknown keys", () => {
    expect(
      parseOAuthStoreWriteBody({
        sections: { servers: ["http://a"] },
        snapshot: SNAP,
        extra: 1,
      }),
    ).toBeNull();
  });
});

describe("createRemoteOAuthPersistBackend", () => {
  const baseUrl = "http://remote.example/";
  // The backend is pinned to the OAuth store: only /api/storage/oauth gives
  // the sectioned-write envelope locked-merge semantics; a configurable id
  // would let a caller store the envelope verbatim in a generic store, where
  // the next read would fail to parse it.
  const url = "http://remote.example/api/storage/oauth";

  it("read() returns the parsed snapshot and sends the auth header", async () => {
    const fetchFn = vi.fn(async () => jsonResponse(SNAPSHOT));
    const backend = createRemoteOAuthPersistBackend({
      baseUrl,
      authToken: "tok",
      fetchFn: fetchFn as unknown as typeof fetch,
    });
    expect(await backend.read()).toEqual(SNAPSHOT);
    expect(fetchFn).toHaveBeenCalledWith(url, {
      method: "GET",
      headers: { "x-mcp-remote-auth": "Bearer tok" },
    });
  });

  it("read() returns null for the empty-object missing-file response", async () => {
    const backend = createRemoteOAuthPersistBackend({
      baseUrl,
      fetchFn: (async () => jsonResponse({})) as unknown as typeof fetch,
    });
    expect(await backend.read()).toBeNull();
  });

  it("read() returns null on 404 and throws on other errors", async () => {
    const notFound = createRemoteOAuthPersistBackend({
      baseUrl,
      fetchFn: (async () =>
        new Response("", { status: 404 })) as unknown as typeof fetch,
    });
    expect(await notFound.read()).toBeNull();

    const failing = createRemoteOAuthPersistBackend({
      baseUrl,
      fetchFn: (async () =>
        new Response("", { status: 500 })) as unknown as typeof fetch,
    });
    await expect(failing.read()).rejects.toThrow(/Failed to read store: 500/);
  });

  it("write() POSTs the serialized snapshot and throws on failure", async () => {
    let capturedBody: string | undefined;
    const ok = vi.fn<typeof fetch>(async (_input, init) => {
      capturedBody = init?.body as string | undefined;
      return new Response("", { status: 200 });
    });
    const backend = createRemoteOAuthPersistBackend({
      baseUrl,
      fetchFn: ok,
    });
    await backend.write(SNAPSHOT);
    expect(ok).toHaveBeenCalledWith(
      url,
      expect.objectContaining({ method: "POST" }),
    );
    expect(JSON.parse(capturedBody ?? "")).toEqual(SNAPSHOT);

    const failing = createRemoteOAuthPersistBackend({
      baseUrl,
      fetchFn: (async () =>
        new Response("", { status: 500 })) as unknown as typeof fetch,
    });
    await expect(failing.write(SNAPSHOT)).rejects.toThrow(
      /Failed to write store: 500/,
    );
  });

  it("write() with sections carries them in the body envelope", async () => {
    let capturedUrl: string | undefined;
    let capturedBody: string | undefined;
    const fetchFn = vi.fn<typeof fetch>(async (input, init) => {
      capturedUrl = String(input);
      capturedBody = init?.body as string | undefined;
      return new Response("", { status: 200 });
    });
    const backend = createRemoteOAuthPersistBackend({
      baseUrl,
      fetchFn,
    });
    const sections = { servers: ["http://s"] };
    await backend.write(SNAPSHOT, sections);
    // In the body, not the URL: a descriptor naming many server URLs
    // would otherwise exceed Node's request-target limit.
    const parsed = new URL(capturedUrl ?? "");
    expect(parsed.pathname).toBe("/api/storage/oauth");
    expect(parsed.search).toBe("");
    expect(JSON.parse(capturedBody ?? "")).toEqual({
      sections,
      snapshot: SNAPSHOT,
    });
  });

  it("remove() DELETEs, tolerates 404, and throws on other errors", async () => {
    const ok = createRemoteOAuthPersistBackend({
      baseUrl,
      authToken: "tok",
      fetchFn: (async () =>
        new Response("", { status: 200 })) as unknown as typeof fetch,
    });
    await expect(ok.remove!()).resolves.toBeUndefined();

    const gone = createRemoteOAuthPersistBackend({
      baseUrl,
      fetchFn: (async () =>
        new Response("", { status: 404 })) as unknown as typeof fetch,
    });
    await expect(gone.remove!()).resolves.toBeUndefined();

    const failing = createRemoteOAuthPersistBackend({
      baseUrl,
      fetchFn: (async () =>
        new Response("", { status: 500 })) as unknown as typeof fetch,
    });
    await expect(failing.remove!()).rejects.toThrow(
      /Failed to delete store: 500/,
    );
  });
});

describe("createSessionOAuthPersistBackend", () => {
  function fakeStorage() {
    const map = new Map<string, string>();
    return {
      getItem: (k: string) => map.get(k) ?? null,
      setItem: (k: string, v: string) => void map.set(k, v),
      removeItem: (k: string) => void map.delete(k),
      map,
    } as unknown as Storage & { map: Map<string, string> };
  }

  it("round-trips a snapshot through the default storage key", async () => {
    const storage = fakeStorage();
    const backend = createSessionOAuthPersistBackend({
      getStorage: () => storage,
    });
    expect(await backend.read()).toBeNull();
    await backend.write(SNAPSHOT);
    expect(storage.map.has(OAUTH_PERSIST_STORAGE_KEY)).toBe(true);
    expect(await backend.read()).toEqual(SNAPSHOT);
    await backend.remove!();
    expect(await backend.read()).toBeNull();
  });

  it("honors a custom storage key", async () => {
    const storage = fakeStorage();
    const backend = createSessionOAuthPersistBackend({
      storageKey: "custom-key",
      getStorage: () => storage,
    });
    await backend.write(SNAPSHOT);
    expect(storage.map.has("custom-key")).toBe(true);
  });
});
