import { describe, it, expect, vi } from "vitest";
import {
  cardServerId,
  classifyCardTarget,
  describeCardError,
  importedServerSettings,
  lookUpCatalog,
  lookUpServerCard,
} from "@inspector/core/extension/server-card/importCard.js";
import { ServerCardCache } from "@inspector/core/extension/server-card/fetchCard.js";
import {
  AI_CATALOG_MEDIA_TYPE,
  SERVER_CARD_MEDIA_TYPE,
  SERVER_CARD_SCHEMA_URL,
} from "@inspector/core/extension/server-card/constants.js";
import {
  ServerCardError,
  type ServerCard,
} from "@inspector/core/extension/server-card/sdkShim.js";

const CARD: ServerCard = {
  $schema: SERVER_CARD_SCHEMA_URL,
  name: "example-org/weather",
  version: "1.0.0",
  description: "Weather data.",
  remotes: [{ type: "streamable-http", url: "https://x.test/mcp" }],
};

type Answer = () => Response;

function json(body: unknown, mediaType: string): Answer {
  return () =>
    new Response(JSON.stringify(body), {
      status: 200,
      headers: { "content-type": mediaType },
    });
}

const cardAnswer = (body: unknown = CARD) => json(body, SERVER_CARD_MEDIA_TYPE);
const catalogAnswer = (body: unknown) => json(body, AI_CATALOG_MEDIA_TYPE);
const status =
  (code: number): Answer =>
  () =>
    new Response(null, { status: code });

/** A fetch answering by URL; an unrouted URL is a 404. */
function routedFetch(routes: Record<string, Answer>) {
  return vi.fn(async (input: RequestInfo | URL) => {
    const url = input instanceof Request ? input.url : String(input);
    return (routes[url] ?? status(404))();
  });
}

function setupFor(routes: Record<string, Answer>) {
  const fetchFn = routedFetch(routes);
  return { setup: { fetch: fetchFn }, fetchFn, cache: new ServerCardCache() };
}

describe("classifyCardTarget", () => {
  it("rejects an empty input", () => {
    expect(classifyCardTarget("  ")).toEqual({
      kind: "invalid",
      message: "Enter a URL or a domain.",
    });
  });

  it("treats a bare host as a domain looked up over HTTPS", () => {
    expect(classifyCardTarget("acme.com")).toEqual({
      kind: "catalog",
      catalogUrl: "https://acme.com/.well-known/ai-catalog.json",
      domain: "acme.com",
    });
    expect(classifyCardTarget("localhost:8443")).toMatchObject({
      kind: "catalog",
      domain: "localhost:8443",
    });
  });

  it("rejects a bare host that does not parse", () => {
    expect(classifyCardTarget("bad host")).toEqual({
      kind: "invalid",
      message: "Not a domain: bad host",
    });
  });

  it("treats a URL as a card, and a host with a path as an HTTPS card URL", () => {
    expect(classifyCardTarget("http://localhost:3000/mcp")).toEqual({
      kind: "card",
      url: "http://localhost:3000/mcp",
    });
    expect(classifyCardTarget("acme.com/mcp")).toEqual({
      kind: "card",
      url: "https://acme.com/mcp",
    });
  });

  it("treats a URL at the well-known catalog path as a catalog", () => {
    expect(
      classifyCardTarget("http://localhost:3000/.well-known/ai-catalog.json"),
    ).toEqual({
      kind: "catalog",
      catalogUrl: "http://localhost:3000/.well-known/ai-catalog.json",
      domain: "localhost:3000",
    });
  });

  it("rejects a non-http scheme and an unparseable URL", () => {
    expect(classifyCardTarget("ftp://acme.com/card")).toEqual({
      kind: "invalid",
      message: "Only http and https URLs can be fetched, not ftp:",
    });
    expect(classifyCardTarget("https://")).toEqual({
      kind: "invalid",
      message: "Not a URL: https://",
    });
  });
});

describe("lookUpServerCard", () => {
  it("returns the card at the URL with a url source", async () => {
    const { setup, cache } = setupFor({
      "https://x.test/mcp/server-card": cardAnswer(),
    });
    const result = await lookUpServerCard(
      "https://x.test/mcp/server-card",
      setup,
      { cache },
    );
    expect(result).toEqual({
      status: "found",
      card: CARD,
      cardUrl: "https://x.test/mcp/server-card",
      viaReserved: false,
      trustedOrigin: "https://x.test",
      source: { kind: "url", cardUrl: "https://x.test/mcp/server-card" },
    });
  });

  it("omits trustedOrigin for a card fetched over plain HTTP", async () => {
    const { setup, cache } = setupFor({
      "http://x.test/mcp/server-card": cardAnswer(),
    });
    const result = await lookUpServerCard(
      "http://x.test/mcp/server-card",
      setup,
      { cache },
    );
    expect(result).not.toHaveProperty("trustedOrigin");
  });

  it("falls back to <url>/server-card when an MCP URL is not a card", async () => {
    const { setup, cache, fetchFn } = setupFor({
      "https://x.test/mcp": status(405),
      "https://x.test/mcp/server-card": cardAnswer(),
    });
    const result = await lookUpServerCard("https://x.test/mcp", setup, {
      cache,
    });
    expect(result).toMatchObject({
      status: "found",
      viaReserved: true,
      cardUrl: "https://x.test/mcp/server-card",
    });
    expect(fetchFn).toHaveBeenCalledTimes(2);
  });

  it("falls back when the URL answers with a document that is not a card", async () => {
    const { setup, cache } = setupFor({
      "https://x.test/mcp": json({ hello: "world" }, "application/json"),
      "https://x.test/mcp/server-card": status(404),
    });
    const result = await lookUpServerCard("https://x.test/mcp", setup, {
      cache,
    });
    expect(result.status).toBe("not-found");
    if (result.status !== "not-found") return;
    expect(result.attempts).toHaveLength(2);
    expect(result.attempts[0]?.outcome).toContain("failed validation");
    expect(result.attempts[1]).toEqual({
      url: "https://x.test/mcp/server-card",
      outcome: "HTTP 404",
    });
  });

  it("does not probe again when the URL already ends in /server-card", async () => {
    const { setup, cache, fetchFn } = setupFor({});
    const result = await lookUpServerCard(
      "https://x.test/mcp/server-card",
      setup,
      { cache },
    );
    expect(result).toEqual({
      status: "not-found",
      attempts: [
        { url: "https://x.test/mcp/server-card", outcome: "HTTP 404" },
      ],
    });
    expect(fetchFn).toHaveBeenCalledTimes(1);
  });

  it("falls back past an MCP endpoint that requires auth", async () => {
    for (const code of [401, 403]) {
      const { setup, cache } = setupFor({
        "https://x.test/mcp": status(code),
        "https://x.test/mcp/server-card": cardAnswer(),
      });
      const result = await lookUpServerCard("https://x.test/mcp", setup, {
        cache,
      });
      expect(result).toMatchObject({ status: "found", viaReserved: true });
    }
  });

  it("still rethrows an auth failure from the card location itself", async () => {
    const { setup, cache } = setupFor({
      "https://x.test/mcp": status(401),
      "https://x.test/mcp/server-card": status(401),
    });
    await expect(
      lookUpServerCard("https://x.test/mcp", setup, { cache }),
    ).rejects.toMatchObject({ code: "http-error", status: 401 });
    const direct = setupFor({ "https://x.test/server-card": status(401) });
    await expect(
      lookUpServerCard("https://x.test/server-card", direct.setup, {
        cache: direct.cache,
      }),
    ).rejects.toMatchObject({ code: "http-error", status: 401 });
  });

  it("rethrows a failure that is not 'no card here'", async () => {
    const { setup, cache } = setupFor({ "https://x.test/mcp": status(500) });
    await expect(
      lookUpServerCard("https://x.test/mcp", setup, { cache }),
    ).rejects.toMatchObject({ code: "http-error", status: 500 });
  });
});

describe("describeCardError", () => {
  it("appends the schema issues when the error carries them", async () => {
    const { setup, cache } = setupFor({
      "https://x.test/server-card": cardAnswer({ ...CARD, version: "^1.0.0" }),
    });
    const result = await lookUpServerCard("https://x.test/server-card", setup, {
      cache,
    });
    expect(result.status).toBe("not-found");
    if (result.status !== "not-found") return;
    expect(result.attempts[0]?.outcome).toMatch(/version: version must be/);
  });

  it("returns the message alone without issues", () => {
    expect(
      describeCardError(new ServerCardError("network-error", "offline")),
    ).toBe("offline");
    expect(
      describeCardError(
        new ServerCardError("network-error", "offline", { cause: "x" }),
      ),
    ).toBe("offline");
  });

  it("formats an issue without a path by its message", () => {
    const error = new ServerCardError("invalid-server-card", "bad", {
      cause: { issues: [{ path: [], message: "Expected object" }, {}] },
    });
    expect(describeCardError(error)).toBe("bad: Expected object; undefined");
  });
});

const CATALOG_URL = "https://acme.test/.well-known/ai-catalog.json";

function entry(identifier: string, extra: Record<string, unknown>) {
  return { identifier, type: SERVER_CARD_MEDIA_TYPE, ...extra };
}

describe("lookUpCatalog", () => {
  it("is 'none' when the domain publishes no catalog", async () => {
    const { setup, cache } = setupFor({});
    await expect(lookUpCatalog(CATALOG_URL, setup, { cache })).resolves.toEqual(
      { status: "none", catalogUrl: CATALOG_URL, httpStatus: 404 },
    );
  });

  it("lists url and inline entries, keeping failures with their reason", async () => {
    const inlineCard = {
      name: "acme/inline",
      version: "2.0.0",
      description: "Inline card.",
      title: "Inline",
      remotes: [{ type: "sse", url: "https://acme.test/sse" }],
    };
    const { setup, cache } = setupFor({
      [CATALOG_URL]: catalogAnswer({
        specVersion: "1.0",
        entries: [
          entry("hosted", {
            url: "https://saas.test/acme/server-card",
            displayName: "Hosted entry",
          }),
          entry("inline", { data: inlineCard }),
          entry("missing", {
            url: "https://acme.test/missing/server-card",
            displayName: "Missing",
            description: "Gone",
            version: "0.1.0",
          }),
          entry("broken", { data: { name: "x" } }),
          entry("no-remote", {
            data: { name: "acme/bare", version: "1", description: "Bare." },
          }),
          { identifier: "agent", type: "application/a2a+json", url: "x" },
        ],
      }),
      "https://saas.test/acme/server-card": cardAnswer({
        ...CARD,
        remotes: [{ type: "streamable-http", url: "https://saas.test/mcp" }],
      }),
    });
    const result = await lookUpCatalog(CATALOG_URL, setup, { cache });
    expect(result.status).toBe("found");
    if (result.status !== "found") return;
    const [hosted, inline, missing, broken, bare] = result.rows;
    expect(result.rows).toHaveLength(5);
    expect(hosted).toMatchObject({
      identifier: "hosted",
      title: "example-org/weather",
      version: "1.0.0",
      listedBy: "acme.test",
      hostedBy: "saas.test",
      otherDomain: true,
      found: { source: { kind: "url" } },
    });
    expect(inline).toMatchObject({
      title: "Inline",
      hostedBy: "acme.test",
      otherDomain: false,
      found: {
        cardUrl: CATALOG_URL,
        source: {
          kind: "inline",
          catalogUrl: CATALOG_URL,
          identifier: "inline",
        },
      },
    });
    expect(inline?.found).not.toHaveProperty("trustedOrigin");
    expect(missing).toEqual({
      identifier: "missing",
      title: "Missing",
      description: "Gone",
      version: "0.1.0",
      listedBy: "acme.test",
      hostedBy: "acme.test",
      otherDomain: false,
      error: "Card could not be fetched: HTTP 404",
    });
    expect(broken).toMatchObject({
      identifier: "broken",
      title: "broken",
      otherDomain: false,
      error: expect.stringContaining("Inline Server Card failed validation"),
    });
    expect(broken).not.toHaveProperty("hostedBy");
    expect(bare).toMatchObject({
      error: "The card declares no remote endpoint to connect to.",
    });
    expect(bare).not.toHaveProperty("found");
  });

  it("keeps a failed url entry's host, and a templated remote falls back to the card's", async () => {
    const { setup, cache } = setupFor({
      [CATALOG_URL]: catalogAnswer({
        specVersion: "1.0",
        entries: [
          entry("down", { url: "https://down.test/server-card" }),
          entry("templated", { url: "https://acme.test/t/server-card" }),
        ],
      }),
      "https://down.test/server-card": status(500),
      "https://acme.test/t/server-card": cardAnswer({
        ...CARD,
        remotes: [{ type: "sse", url: "https://{tenant}.acme.test/sse" }],
      }),
    });
    const result = await lookUpCatalog(CATALOG_URL, setup, { cache });
    if (result.status !== "found") throw new Error("expected a catalog");
    expect(result.rows[0]).toMatchObject({
      hostedBy: "down.test",
      otherDomain: true,
      error: expect.stringContaining("Card could not be fetched"),
    });
    expect(result.rows[1]).toMatchObject({
      hostedBy: "acme.test",
      otherDomain: false,
    });
  });

  it("drops an entry whose remotes an earlier row already listed", async () => {
    const { setup, cache } = setupFor({
      [CATALOG_URL]: catalogAnswer({
        specVersion: "1.0",
        entries: [
          entry("first", { data: CARD }),
          entry("again", { data: { ...CARD, name: "other/name" } }),
        ],
      }),
    });
    const result = await lookUpCatalog(CATALOG_URL, setup, { cache });
    if (result.status !== "found") throw new Error("expected a catalog");
    expect(result.rows.map((row) => row.identifier)).toEqual(["first"]);
  });

  it("keeps cards sharing a template whose fixed values lead elsewhere", async () => {
    const tenantCard = (name: string, tenant: string) => ({
      ...CARD,
      name,
      remotes: [
        {
          type: "streamable-http",
          url: "https://saas.test/{tenant}/mcp",
          variables: { tenant: { value: tenant } },
          headers: [{ name: "X-Api-Key", isRequired: true, isSecret: true }],
        },
      ],
    });
    const { setup, cache } = setupFor({
      [CATALOG_URL]: catalogAnswer({
        specVersion: "1.0",
        entries: [
          entry("alpha", { data: tenantCard("acme/alpha", "alpha") }),
          entry("beta", { data: tenantCard("acme/beta", "beta") }),
          entry("alpha-again", { data: tenantCard("acme/a2", "alpha") }),
        ],
      }),
    });
    const result = await lookUpCatalog(CATALOG_URL, setup, { cache });
    if (result.status !== "found") throw new Error("expected a catalog");
    expect(result.rows.map((row) => row.identifier)).toEqual(["alpha", "beta"]);
  });

  it("an entry with no url and no host in its remote shows no host", async () => {
    const { setup, cache } = setupFor({
      [CATALOG_URL]: catalogAnswer({
        specVersion: "1.0",
        entries: [
          entry("tpl", {
            data: {
              ...CARD,
              remotes: [{ type: "sse", url: "{base}/sse" }],
            },
          }),
        ],
      }),
    });
    const result = await lookUpCatalog(CATALOG_URL, setup, { cache });
    if (result.status !== "found") throw new Error("expected a catalog");
    expect(result.rows[0]).not.toHaveProperty("hostedBy");
    expect(result.rows[0]?.otherDomain).toBe(false);
  });
});

describe("cardServerId", () => {
  it("derives the id from the card name's last segment", () => {
    expect(cardServerId(CARD)).toBe("weather");
  });
});

describe("importedServerSettings", () => {
  it("is undefined with no headers and no source", () => {
    expect(importedServerSettings({})).toBeUndefined();
  });

  it("carries the headers and the card source", () => {
    const settings = importedServerSettings(
      { "X-Key": "v" },
      { kind: "url", cardUrl: "https://x.test/server-card" },
    );
    expect(settings?.headers).toEqual([{ key: "X-Key", value: "v" }]);
    expect(settings?.serverCard).toEqual({
      kind: "url",
      cardUrl: "https://x.test/server-card",
    });
  });

  it("carries a source alone, with no headers", () => {
    const settings = importedServerSettings(
      {},
      { kind: "inline", catalogUrl: CATALOG_URL, identifier: "a" },
    );
    expect(settings?.headers).toEqual([]);
    expect(settings?.serverCard).toMatchObject({ kind: "inline" });
  });
});
