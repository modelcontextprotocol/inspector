import { describe, it, expect, vi } from "vitest";
import {
  AICatalogSchema,
  discoverServerCards,
  fetchAICatalog,
  fetchServerCard,
  getAICatalogUrl,
  reconcileServerCard,
  requiredRemoteInputs,
  resolveRemote,
  ServerCardError,
  ServerCardSchema,
  trustedExtensionsInfo,
  type ServerCard,
  type ServerCardRemote,
} from "@inspector/core/extension/server-card/sdkShim.js";
import {
  AI_CATALOG_MEDIA_TYPE,
  SERVER_CARD_MEDIA_TYPE,
  SERVER_CARD_SCHEMA_URL,
} from "@inspector/core/extension/server-card/constants.js";

const CARD: ServerCard = {
  $schema: SERVER_CARD_SCHEMA_URL,
  name: "example-org/weather",
  version: "1.0.0",
  description: "Weather data.",
};

type Route = (init: RequestInit) => Response;

/** A fetch answering from a URL → response table, recording each request. */
function routedFetch(routes: Record<string, Route>) {
  const calls: { url: string; init: RequestInit }[] = [];
  const fetchFn = vi.fn(async (input: string | URL, init?: RequestInit) => {
    const url = String(input);
    calls.push({ url, init: init ?? {} });
    const route = routes[url];
    if (route === undefined) throw new TypeError(`unrouted ${url}`);
    return route(init ?? {});
  });
  return { fetchFn, calls };
}

function json(
  body: unknown,
  type = SERVER_CARD_MEDIA_TYPE,
  headers: Record<string, string> = {},
): Route {
  return () =>
    new Response(JSON.stringify(body), {
      status: 200,
      headers: { "content-type": type, ...headers },
    });
}

function status(code: number, headers: Record<string, string> = {}): Route {
  return () => new Response(null, { status: code, headers });
}

async function codeOf(promise: Promise<unknown>): Promise<string> {
  const error: unknown = await promise.then(
    () => undefined,
    (e: unknown) => e,
  );
  expect(error).toBeInstanceOf(ServerCardError);
  return (error as ServerCardError).code;
}

describe("Server Card schemas", () => {
  it("accepts the ext-server-card valid examples", () => {
    expect(ServerCardSchema.safeParse(CARD).success).toBe(true);
    const templated = {
      ...CARD,
      remotes: [
        {
          type: "streamable-http",
          url: "https://{tenant}.example.com/mcp",
          variables: { tenant: { isRequired: true, default: "default" } },
        },
      ],
    };
    expect(ServerCardSchema.safeParse(templated).success).toBe(true);
  });

  it.each([
    ["a range version", { version: "^1.2.3" }],
    ["a comparator version", { version: ">=1" }],
    ["a wildcard version", { version: "1.x" }],
    ["a name without a slash", { name: "weather" }],
    ["a wrong $schema", { $schema: "https://example.com/schema.json" }],
  ])("rejects %s", (_label, patch) => {
    expect(ServerCardSchema.safeParse({ ...CARD, ...patch }).success).toBe(
      false,
    );
  });

  it("passes an exact and a non-semver version", () => {
    expect(
      ServerCardSchema.safeParse({ ...CARD, version: "2.1.0-alpha" }).success,
    ).toBe(true);
    expect(
      ServerCardSchema.safeParse({ ...CARD, version: "nightly" }).success,
    ).toBe(true);
  });

  it("requires exactly one of url or data on a catalog entry", () => {
    const entry = { identifier: "a", type: SERVER_CARD_MEDIA_TYPE };
    const parse = (e: object) =>
      AICatalogSchema.safeParse({ specVersion: "1.0", entries: [e] }).success;
    expect(parse({ ...entry, url: "https://x.test/c" })).toBe(true);
    expect(parse({ ...entry, data: CARD })).toBe(true);
    expect(parse(entry)).toBe(false);
    expect(parse({ ...entry, url: "https://x.test/c", data: CARD })).toBe(
      false,
    );
  });
});

describe("fetchServerCard", () => {
  const URL_ = "https://x.test/mcp/server-card";

  it("sends a credential-free GET with the card Accept and parses the card", async () => {
    const { fetchFn, calls } = routedFetch({
      [URL_]: json(CARD, SERVER_CARD_MEDIA_TYPE, {
        etag: '"v1"',
        "cache-control": "public, max-age=3600",
      }),
    });
    const result = await fetchServerCard(URL_, { fetch: fetchFn });
    expect(result).toMatchObject({
      notModified: false,
      card: CARD,
      url: URL_,
      trustedOrigin: "https://x.test",
      etag: '"v1"',
      cacheControl: "public, max-age=3600",
    });
    expect(calls[0]?.init).toMatchObject({
      method: "GET",
      redirect: "manual",
      credentials: "omit",
      headers: { Accept: SERVER_CARD_MEDIA_TYPE },
    });
  });

  it("sends If-None-Match and reports a 304 as notModified", async () => {
    const { fetchFn, calls } = routedFetch({
      [URL_]: status(304, { etag: '"v1"' }),
    });
    const result = await fetchServerCard(URL_, {
      fetch: fetchFn,
      etag: '"v1"',
    });
    expect(result).toEqual({ notModified: true, etag: '"v1"' });
    expect(calls[0]?.init.headers).toMatchObject({ "If-None-Match": '"v1"' });
  });

  it("tolerates bare application/json and defaults a missing $schema", async () => {
    const noSchema = {
      name: CARD.name,
      version: CARD.version,
      description: CARD.description,
    };
    const { fetchFn } = routedFetch({
      [URL_]: json(noSchema, "application/json; charset=utf-8"),
    });
    const result = await fetchServerCard(URL_, { fetch: fetchFn });
    expect(result.notModified === false && result.card.$schema).toBe(
      SERVER_CARD_SCHEMA_URL,
    );
  });

  it("adds https:// to a bare host and accepts a URL object", async () => {
    const { fetchFn } = routedFetch({ [URL_]: json(CARD) });
    await expect(
      fetchServerCard("x.test/mcp/server-card", { fetch: fetchFn }),
    ).resolves.toMatchObject({ url: URL_ });
    await expect(
      fetchServerCard(new URL(URL_), { fetch: fetchFn }),
    ).resolves.toMatchObject({ url: URL_ });
  });

  it.each([
    ["a non-2xx status", status(500), "http-error"],
    ["a wrong media type", json(CARD, "text/html"), "invalid-media-type"],
    ["no media type", () => new Response("{}"), "invalid-media-type"],
    [
      "a wrong media type with no body",
      () => new Response(null, { headers: { "content-type": "text/html" } }),
      "invalid-media-type",
    ],
    [
      "a non-JSON body",
      () =>
        new Response("not json", {
          headers: { "content-type": SERVER_CARD_MEDIA_TYPE },
        }),
      "invalid-server-card",
    ],
    ["an invalid card", json({ ...CARD, name: "x" }), "invalid-server-card"],
    ["a redirect without Location", status(302), "http-error"],
  ])("fails on %s", async (_label, route, code) => {
    const { fetchFn } = routedFetch({ [URL_]: route });
    expect(await codeOf(fetchServerCard(URL_, { fetch: fetchFn }))).toBe(code);
  });

  it("fails on an unparseable URL", async () => {
    expect(await codeOf(fetchServerCard("http://[bad"))).toBe("invalid-url");
  });

  it("caps the streamed body", async () => {
    const { fetchFn } = routedFetch({
      [URL_]: json({ ...CARD, description: "x".repeat(90) }),
    });
    expect(
      await codeOf(
        fetchServerCard(URL_, { fetch: fetchFn, maxResponseBytes: 16 }),
      ),
    ).toBe("response-too-large");
  });

  it("refuses a wrong media type from the headers, without reading the body (#3388)", async () => {
    // A body that never ends: an MCP endpoint answering with an SSE stream.
    let cancelled = false;
    const endless = (): Response =>
      new Response(
        new ReadableStream<Uint8Array>({
          cancel() {
            cancelled = true;
          },
        }),
        { headers: { "content-type": "text/event-stream" } },
      );
    const { fetchFn } = routedFetch({ [URL_]: endless });
    expect(await codeOf(fetchServerCard(URL_, { fetch: fetchFn }))).toBe(
      "invalid-media-type",
    );
    expect(cancelled).toBe(true);
  });

  it("reports a wrong media type ahead of a body over the cap", async () => {
    const { fetchFn } = routedFetch({
      [URL_]: json({ ...CARD, description: "x".repeat(90) }, "text/html"),
    });
    expect(
      await codeOf(
        fetchServerCard(URL_, { fetch: fetchFn, maxResponseBytes: 16 }),
      ),
    ).toBe("invalid-media-type");
  });

  it("caps a body that arrives without a stream", async () => {
    const big = JSON.stringify(CARD);
    const bodyless = (): Response => {
      const response = new Response(big, {
        headers: { "content-type": SERVER_CARD_MEDIA_TYPE },
      });
      Object.defineProperty(response, "body", { value: null });
      return response;
    };
    const { fetchFn } = routedFetch({ [URL_]: bodyless });
    expect(
      await codeOf(
        fetchServerCard(URL_, { fetch: fetchFn, maxResponseBytes: 8 }),
      ),
    ).toBe("response-too-large");
    const ok = routedFetch({ [URL_]: bodyless });
    await expect(
      fetchServerCard(URL_, { fetch: ok.fetchFn }),
    ).resolves.toMatchObject({ card: CARD });
  });

  it("follows a same-origin redirect and stays trusted", async () => {
    const { fetchFn } = routedFetch({
      [URL_]: status(302, { location: "/v2/server-card" }),
      "https://x.test/v2/server-card": json(CARD),
    });
    const result = await fetchServerCard(URL_, { fetch: fetchFn });
    expect(result).toMatchObject({
      url: "https://x.test/v2/server-card",
      trustedOrigin: "https://x.test",
    });
  });

  it("bounds the redirect chain", async () => {
    const { fetchFn } = routedFetch({
      [URL_]: status(301, { location: URL_ }),
    });
    expect(
      await codeOf(fetchServerCard(URL_, { fetch: fetchFn, maxRedirects: 2 })),
    ).toBe("too-many-redirects");
  });
});

describe("the trust rule (trustedOrigin + trustedExtensionsInfo)", () => {
  const remote: ServerCardRemote = {
    type: "streamable-http",
    url: "https://x.test/mcp",
    extensionsInfo: { "io.modelcontextprotocol/events": { webhooks: {} } },
  };

  it("trusts a card fetched over HTTPS from the remote's own origin", async () => {
    const { fetchFn } = routedFetch({
      "https://x.test/mcp/server-card": json(CARD),
    });
    const result = await fetchServerCard("https://x.test/mcp/server-card", {
      fetch: fetchFn,
    });
    const origin = result.notModified ? undefined : result.trustedOrigin;
    expect(trustedExtensionsInfo(remote, remote.url, origin)).toEqual(
      remote.extensionsInfo,
    );
  });

  it("does not trust a card that redirected to another origin, even back again", async () => {
    const { fetchFn } = routedFetch({
      "https://x.test/mcp/server-card": status(302, {
        location: "https://cdn.test/card",
      }),
      "https://cdn.test/card": status(302, {
        location: "https://x.test/mcp/server-card-2",
      }),
      "https://x.test/mcp/server-card-2": json(CARD),
    });
    const result = await fetchServerCard("https://x.test/mcp/server-card", {
      fetch: fetchFn,
    });
    expect(result.notModified === false && result.trustedOrigin).toBe(
      undefined,
    );
    expect(trustedExtensionsInfo(remote, remote.url, undefined)).toBe(
      undefined,
    );
  });

  it("never trusts plain HTTP", async () => {
    const { fetchFn } = routedFetch({
      "http://localhost:3000/mcp/server-card": json(CARD),
    });
    const result = await fetchServerCard(
      "http://localhost:3000/mcp/server-card",
      { fetch: fetchFn },
    );
    expect(result.notModified === false && result.trustedOrigin).toBe(
      undefined,
    );
  });

  it("does not trust a card hosted on another origin than the remote", () => {
    expect(
      trustedExtensionsInfo(remote, remote.url, "https://cards.test"),
    ).toBe(undefined);
  });

  it("does not trust an inline catalog entry (no trustedOrigin)", async () => {
    const catalogUrl = "https://x.test/.well-known/ai-catalog.json";
    const { fetchFn } = routedFetch({
      [catalogUrl]: json(
        {
          specVersion: "1.0",
          entries: [
            {
              identifier: "inline",
              type: SERVER_CARD_MEDIA_TYPE,
              data: { ...CARD, remotes: [remote] },
            },
          ],
        },
        AI_CATALOG_MEDIA_TYPE,
      ),
    });
    const [hit] = await discoverServerCards("x.test", { fetch: fetchFn });
    expect(hit?.trustedOrigin).toBeUndefined();
    expect(trustedExtensionsInfo(remote, remote.url, hit?.trustedOrigin)).toBe(
      undefined,
    );
  });

  it("fails closed on an unparseable remote URL and on no extensionsInfo", () => {
    expect(
      trustedExtensionsInfo(remote, "https://{tenant}x", "https://x.test"),
    ).toBe(undefined);
    expect(
      trustedExtensionsInfo(
        { type: "sse", url: "https://x.test/sse" },
        "https://x.test/sse",
        "https://x.test",
      ),
    ).toBe(undefined);
  });
});

describe("the discovery URL guard", () => {
  const ok: Route = json(CARD);

  // Routed by the parsed href: WHATWG URL normalizes IPv6 literals.
  async function guardCode(url: string, options = {}): Promise<string> {
    const { fetchFn } = routedFetch({ [new URL(url).href]: ok });
    return codeOf(fetchServerCard(url, { fetch: fetchFn, ...options }));
  }

  async function passes(url: string, options = {}): Promise<boolean> {
    const { fetchFn } = routedFetch({ [new URL(url).href]: ok });
    const result = await fetchServerCard(url, {
      fetch: fetchFn,
      ...options,
    }).then(
      () => true,
      () => false,
    );
    return result;
  }

  it.each([
    "https://user:pw@x.test/c",
    "ftp://x.test/c",
    "http://x.test/c",
    "https://10.0.0.1/c",
    "https://169.254.169.254/c",
    "https://100.64.0.1/c",
    "https://172.16.0.1/c",
    "https://192.168.1.1/c",
    "https://192.0.0.1/c",
    "https://198.18.0.1/c",
    "https://224.0.0.1/c",
    "https://0.1.2.3/c",
    "https://[fe80::1]/c",
    "https://[fd00::1]/c",
    "https://[::ffff:10.0.0.1]/c",
    "https://[::]/c",
    "https://[2002:a00:1::]/c",
    "https://[64:ff9b::a00:1]/c",
    "https://intranet/c",
  ])("blocks %s by default", async (url) => {
    expect(await guardCode(url)).toBe("blocked-host");
  });

  it.each([
    "https://8.8.8.8/c",
    "https://[2001:db8::1]/c",
    "https://[2002:808:808::]/c",
    "https://[64:ff9b::808:808]/c",
    "https://[1:2:3:4:5:6:7:8]/c",
    "http://localhost:3000/c",
    "http://127.0.0.1:3000/c",
    "http://[::1]:3000/c",
  ])("allows %s by default", async (url) => {
    expect(await passes(url)).toBe(true);
  });

  it("allows http and private hosts when the Inspector opts in", async () => {
    const relaxed = { allowHttp: true, allowPrivateHosts: true };
    expect(await passes("http://192.168.1.10:8080/c", relaxed)).toBe(true);
    expect(await passes("https://intranet/c", relaxed)).toBe(true);
    // Userinfo and non-http schemes stay refused even then.
    expect(await guardCode("https://u:p@x.test/c", relaxed)).toBe(
      "blocked-host",
    );
  });

  it("re-checks every redirect hop", async () => {
    const { fetchFn } = routedFetch({
      "https://x.test/c": status(302, { location: "https://10.0.0.1/c" }),
    });
    expect(
      await codeOf(fetchServerCard("https://x.test/c", { fetch: fetchFn })),
    ).toBe("blocked-host");
  });

  it("reads an IPv4-mapped literal however it was written", async () => {
    // WHATWG URL rewrites the dotted tail to hex before the guard sees it.
    expect(await passes("https://[::ffff:8.8.8.8]/c")).toBe(true);
    expect(await guardCode("https://[::ffff:127.0.0.1]/c")).toBe(
      "blocked-host",
    );
  });
});

describe("fetchAICatalog and getAICatalogUrl", () => {
  const CATALOG_URL = "https://x.test/.well-known/ai-catalog.json";

  it("derives the well-known URL from a domain or any URL", () => {
    expect(getAICatalogUrl("x.test").href).toBe(CATALOG_URL);
    expect(getAICatalogUrl("https://x.test/anything?q=1").href).toBe(
      CATALOG_URL,
    );
  });

  it("parses a catalog and truncates past maxEntries", async () => {
    const entries = [1, 2, 3].map((n) => ({
      identifier: `e${n}`,
      type: SERVER_CARD_MEDIA_TYPE,
      url: `https://x.test/${n}`,
    }));
    const { fetchFn } = routedFetch({
      [CATALOG_URL]: json(
        { specVersion: "1.0", entries },
        AI_CATALOG_MEDIA_TYPE,
        {
          etag: '"c1"',
        },
      ),
    });
    const result = await fetchAICatalog(CATALOG_URL, {
      fetch: fetchFn,
      maxEntries: 2,
    });
    expect(result.notModified === false && result.catalog.entries).toHaveLength(
      2,
    );
    expect(result.etag).toBe('"c1"');
    const all = await fetchAICatalog(CATALOG_URL, { fetch: fetchFn });
    expect(all.notModified === false && all.catalog.entries).toHaveLength(3);
  });

  it("reports a 304 and an invalid catalog", async () => {
    const notModified = routedFetch({ [CATALOG_URL]: status(304) });
    await expect(
      fetchAICatalog(CATALOG_URL, { fetch: notModified.fetchFn, etag: '"c"' }),
    ).resolves.toEqual({ notModified: true });
    const invalid = routedFetch({
      [CATALOG_URL]: json({ entries: [] }, AI_CATALOG_MEDIA_TYPE),
    });
    expect(
      await codeOf(fetchAICatalog(CATALOG_URL, { fetch: invalid.fetchFn })),
    ).toBe("invalid-ai-catalog");
    const notJson = routedFetch({
      [CATALOG_URL]: () =>
        new Response("<html>", {
          headers: { "content-type": AI_CATALOG_MEDIA_TYPE },
        }),
    });
    expect(
      await codeOf(fetchAICatalog(CATALOG_URL, { fetch: notJson.fetchFn })),
    ).toBe("invalid-ai-catalog");
  });
});

describe("discoverServerCards", () => {
  const CATALOG_URL = "https://x.test/.well-known/ai-catalog.json";

  it("walks card entries by URL and inline, reporting and skipping failures", async () => {
    const catalog = {
      specVersion: "1.0",
      entries: [
        {
          identifier: "other",
          type: "application/a2a+json",
          url: "https://x.test/a2a",
        },
        {
          identifier: "by-url",
          type: SERVER_CARD_MEDIA_TYPE,
          url: "https://cards.test/weather",
        },
        { identifier: "inline", type: SERVER_CARD_MEDIA_TYPE, data: CARD },
        {
          identifier: "broken",
          type: SERVER_CARD_MEDIA_TYPE,
          url: "https://cards.test/broken",
        },
        {
          identifier: "offline",
          type: SERVER_CARD_MEDIA_TYPE,
          url: "https://cards.test/offline",
        },
      ],
    };
    const { fetchFn } = routedFetch({
      [CATALOG_URL]: json(catalog, AI_CATALOG_MEDIA_TYPE),
      "https://cards.test/weather": json(CARD),
      "https://cards.test/broken": json({ nope: true }),
    });
    const onEntryError = vi.fn();
    const hits = await discoverServerCards("x.test", {
      fetch: fetchFn,
      onEntryError,
    });
    expect(hits.map((hit) => hit.entry.identifier)).toEqual([
      "by-url",
      "inline",
    ]);
    expect(hits[0]).toMatchObject({
      listingDomain: "x.test",
      hostingDomain: "cards.test",
      cardUrl: "https://cards.test/weather",
      trustedOrigin: "https://cards.test",
    });
    expect(hits[1]?.cardUrl).toBeUndefined();
    expect(
      onEntryError.mock.calls.map(([error]) => (error as ServerCardError).code),
    ).toEqual(["invalid-server-card", "network-error"]);
  });

  it("caps card entries after the type filter", async () => {
    const entries = [
      { identifier: "x", type: "text/plain", url: "https://x.test/x" },
      { identifier: "a", type: SERVER_CARD_MEDIA_TYPE, data: CARD },
      { identifier: "b", type: SERVER_CARD_MEDIA_TYPE, data: CARD },
    ];
    const { fetchFn } = routedFetch({
      [CATALOG_URL]: json(
        { specVersion: "1.0", entries },
        AI_CATALOG_MEDIA_TYPE,
      ),
    });
    const hits = await discoverServerCards("x.test", {
      fetch: fetchFn,
      maxEntries: 1,
    });
    expect(hits.map((hit) => hit.entry.identifier)).toEqual(["a"]);
  });

  it("treats a catalog 404 or 410 as no cards and rethrows anything else", async () => {
    for (const code of [404, 410]) {
      const { fetchFn } = routedFetch({ [CATALOG_URL]: status(code) });
      await expect(
        discoverServerCards("x.test", { fetch: fetchFn }),
      ).resolves.toEqual([]);
    }
    const { fetchFn } = routedFetch({ [CATALOG_URL]: status(503) });
    expect(
      await codeOf(discoverServerCards("x.test", { fetch: fetchFn })),
    ).toBe("http-error");
  });

  it("works with no onEntryError and no optional trust", async () => {
    const { fetchFn } = routedFetch({
      [CATALOG_URL]: json(
        {
          specVersion: "1.0",
          entries: [
            {
              identifier: "http",
              type: SERVER_CARD_MEDIA_TYPE,
              url: "http://localhost:9/card",
            },
            {
              identifier: "gone",
              type: SERVER_CARD_MEDIA_TYPE,
              url: "https://x.test/gone",
            },
          ],
        },
        AI_CATALOG_MEDIA_TYPE,
      ),
      "http://localhost:9/card": json(CARD),
      "https://x.test/gone": status(404),
    });
    const hits = await discoverServerCards("x.test", { fetch: fetchFn });
    expect(hits).toHaveLength(1);
    expect(hits[0]?.trustedOrigin).toBeUndefined();
  });
});

describe("requiredRemoteInputs and resolveRemote", () => {
  const templated: ServerCardRemote = {
    type: "streamable-http",
    url: "https://{tenant}.example.com/mcp",
    variables: { tenant: { isRequired: true, default: "default" } },
    headers: [
      {
        name: "Authorization",
        isRequired: true,
        isSecret: true,
        value: "Bearer {token}",
        variables: { token: { isRequired: true, isSecret: true } },
      },
      { name: "X-Region", choices: ["eu", "us"] },
      { name: "X-Fixed", value: "on" },
      { name: "X-Optional", value: "{opt}", variables: { opt: {} } },
    ],
    supportedProtocolVersions: ["2025-06-18"],
  };

  it("walks every promptable input with its path", () => {
    expect(
      requiredRemoteInputs(templated).map(({ key, path, required }) => ({
        key,
        path,
        required,
      })),
    ).toEqual([
      { key: "tenant", path: "variables.tenant", required: true },
      {
        key: "token",
        path: "headers.Authorization.variables.token",
        required: true,
      },
      { key: "X-Region", path: "headers.X-Region", required: false },
      {
        key: "opt",
        path: "headers.X-Optional.variables.opt",
        required: false,
      },
    ]);
    expect(
      requiredRemoteInputs({ type: "sse", url: "https://x.test" }),
    ).toEqual([]);
  });

  it("resolves inputs, defaults and fixed values", () => {
    const resolved = resolveRemote(templated, {
      token: "t0k",
      "X-Region": "eu",
    });
    expect(resolved.url.href).toBe("https://default.example.com/mcp");
    expect(resolved.headers).toEqual({
      Authorization: "Bearer t0k",
      "X-Region": "eu",
      "X-Fixed": "on",
    });
    expect(resolved.supportedProtocolVersions).toEqual(["2025-06-18"]);
    expect(
      resolveRemote({ type: "sse", url: "https://x.test/sse" }),
    ).not.toHaveProperty("supportedProtocolVersions");
  });

  it("aggregates every missing required input into one error", () => {
    const remote: ServerCardRemote = {
      ...templated,
      variables: { tenant: { isRequired: true } },
      headers: [
        ...(templated.headers ?? []),
        { name: "X-Key", isRequired: true },
        {
          name: "X-Undeclared",
          isRequired: true,
          value: "{ghost}",
        },
      ],
    };
    let error: unknown;
    try {
      resolveRemote(remote);
    } catch (e) {
      error = e;
    }
    expect(error).toBeInstanceOf(ServerCardError);
    const failure = error as ServerCardError;
    expect(failure.code).toBe("missing-input");
    expect(failure.missing?.map((m) => m.key)).toEqual([
      "tenant",
      "token",
      "X-Key",
      "ghost",
    ]);
    expect(failure.message).toMatch(/inputs: /);
  });

  it("names a single missing input in the singular", () => {
    expect(() =>
      resolveRemote({
        type: "sse",
        url: "https://x.test",
        headers: [{ name: "X-Key", isRequired: true }],
      }),
    ).toThrow("Missing required input: X-Key");
  });

  it("rejects a choice outside the list, in a header or a variable", () => {
    expect(() =>
      resolveRemote(templated, { token: "t", "X-Region": "ap" }),
    ).toThrow(/must be one of/);
    expect(() =>
      resolveRemote(
        {
          type: "sse",
          url: "https://{env}.x.test",
          variables: { env: { choices: ["a"] } },
        },
        { env: "b" },
      ),
    ).toThrow(/must be one of/);
  });

  it.each([
    ["an unresolved optional URL variable", "https://{opt}.x.test", {}],
    ["an unparseable resolved URL", "{host}", { host: "not a url" }],
    ["a non-http result", "{host}", { host: "ftp://x.test" }],
  ])("rejects %s", (_label, url, inputs) => {
    let code: string | undefined;
    try {
      resolveRemote({ type: "sse", url }, inputs);
    } catch (e) {
      code = (e as ServerCardError).code;
    }
    expect(code).toBe("invalid-input");
  });
});

describe("reconcileServerCard", () => {
  const card: ServerCard = {
    ...CARD,
    title: "Weather",
    websiteUrl: "https://x.test",
  };

  it("returns nothing when the card and the connection agree", () => {
    expect(
      reconcileServerCard(card, {
        name: card.name,
        version: card.version,
        title: "Weather",
        websiteUrl: "https://x.test",
      }),
    ).toEqual([]);
  });

  it("reports each disagreeing field, runtime value included", () => {
    expect(
      reconcileServerCard(
        card,
        { name: "weather", version: "1.0.1" },
        {
          remote: {
            type: "streamable-http",
            url: "https://x.test/mcp",
            supportedProtocolVersions: ["2025-06-18", "2025-11-25"],
          },
          negotiatedProtocolVersion: "2026-07-28",
        },
      ).map((mismatch) => mismatch.field),
    ).toEqual(["name", "version", "title", "websiteUrl", "protocolVersion"]);
  });

  it("skips optional fields the card does not state, and versions it cannot compare", () => {
    expect(
      reconcileServerCard(
        CARD,
        { name: CARD.name, version: CARD.version, title: "Anything" },
        { negotiatedProtocolVersion: "2025-06-18" },
      ),
    ).toEqual([]);
    expect(
      reconcileServerCard(
        CARD,
        { name: CARD.name, version: CARD.version },
        {
          remote: {
            type: "sse",
            url: "https://x.test",
            supportedProtocolVersions: ["2025-06-18"],
          },
          negotiatedProtocolVersion: "2025-06-18",
        },
      ),
    ).toEqual([]);
  });
});

describe("ServerCardError", () => {
  it("carries its detail and cause", () => {
    const cause = new Error("root");
    const error = new ServerCardError("http-error", "boom", {
      url: "https://x.test",
      status: 500,
      mediaType: "text/html",
      cause,
    });
    expect(error).toMatchObject({
      name: "ServerCardError",
      code: "http-error",
      url: "https://x.test",
      status: 500,
      mediaType: "text/html",
      cause,
    });
    expect(new ServerCardError("invalid-url", "x").cause).toBeUndefined();
  });
});
