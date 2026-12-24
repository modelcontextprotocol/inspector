import { describe, it, expect, afterEach } from "vitest";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  createTestServerHttp,
  type TestServerHttp,
  loadConfig,
  resolveConfig,
  buildServerCard,
  buildAICatalog,
  getServerCardUrl,
  serverCardResponse,
  aiCatalogResponse,
  serverCardCatalogEntry,
  normalizeServerCardConfig,
  serverCardVariantPath,
  SERVER_CARD_VARIANTS,
  SERVER_CARD_MEDIA_TYPE,
  AI_CATALOG_MEDIA_TYPE,
  createTestServerInfo,
} from "@modelcontextprotocol/inspector-test-server";

/**
 * Live coverage of the Server Card fixture (#3371): the showcase configs
 * `server-card-http.json`, `server-card-modern-http.json` and
 * `server-card-version-mismatch-http.json`, and the SDK-named helpers in
 * `test-servers/src/server-card.ts` that stand in for typescript-sdk#2527.
 *
 * What it protects is the fixture, not any Inspector code: the import (#3367),
 * card view (#3368) and hosting checks (#3369) are all tested and demoed
 * against these routes, and each broken variant is only useful if it is
 * broken in exactly the one way its name says and correct in every other.
 */

const CONFIG_DIR = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../../../../../../test-servers/configs",
);

let server: TestServerHttp | null = null;

afterEach(async () => {
  if (server) {
    try {
      await server.stop();
    } catch {
      // ignore
    }
    server = null;
  }
});

async function startConfig(name: string): Promise<string> {
  const started = createTestServerHttp({
    ...resolveConfig(loadConfig(path.join(CONFIG_DIR, name))),
    port: undefined,
  });
  await started.start();
  server = started;
  return new URL(started.url).origin;
}

/** The same port on the other host (`localhost` ↔ `127.0.0.1`). */
function otherOrigin(origin: string): string {
  const url = new URL(origin);
  url.hostname = url.hostname === "localhost" ? "127.0.0.1" : "localhost";
  return url.origin;
}

interface FixtureCard {
  name: string;
  version: string;
  title?: string;
  remotes: Array<{
    url: string;
    variables: Record<string, { choices?: string[]; isRequired?: boolean }>;
    headers: Array<{
      name: string;
      isSecret?: boolean;
      isRequired?: boolean;
      value?: string;
    }>;
    supportedProtocolVersions: string[];
    extensionsInfo: Record<string, unknown>;
  }>;
}

async function readCard(url: string): Promise<FixtureCard> {
  const res = await fetch(url);
  expect(res.status).toBe(200);
  return (await res.json()) as FixtureCard;
}

describe("Server Card fixture: the valid card (server-card-http.json)", () => {
  it("serves the card at the reserved location with every hosting header", async () => {
    const origin = await startConfig("server-card-http.json");
    const res = await fetch(`${origin}/mcp/server-card`, {
      headers: { Origin: "https://elsewhere.example" },
    });
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe(SERVER_CARD_MEDIA_TYPE);
    expect(res.headers.get("access-control-allow-origin")).toBe("*");
    expect(res.headers.get("access-control-expose-headers")).toBe("ETag");
    expect(res.headers.get("cache-control")).toBe("public, max-age=3600");
    expect(res.headers.get("etag")).toMatch(/^"[0-9a-f]{64}"$/);
  });

  it("describes a remote matching serverInfo, with every input shape", async () => {
    const origin = await startConfig("server-card-http.json");
    const card = await readCard(`${origin}/mcp/server-card`);
    expect(card.name).toBe(
      "io.modelcontextprotocol.inspector/server-card-fixture",
    );
    expect(card.version).toBe("1.0.0");
    const [remote] = card.remotes;
    expect(remote.url).toBe(`${origin}/mcp?region={region}`);
    expect(remote.variables.region).toMatchObject({
      isRequired: true,
      choices: ["us", "eu"],
    });
    expect(remote.headers).toEqual([
      expect.objectContaining({
        name: "X-Fixture-Api-Key",
        isRequired: true,
        isSecret: true,
      }),
      expect.objectContaining({ name: "X-Fixture-Client", value: "inspector" }),
    ]);
    expect(remote.supportedProtocolVersions).toContain("2025-11-25");
    expect(remote.supportedProtocolVersions).not.toContain("2026-07-28");
    expect(Object.keys(remote.extensionsInfo)).toEqual([
      "io.modelcontextprotocol/events",
    ]);
  });

  it("describes the origin it was fetched from", async () => {
    const origin = await startConfig("server-card-http.json");
    const other = otherOrigin(origin);
    const card = await readCard(`${other}/mcp/server-card`);
    expect(card.remotes[0].url).toBe(`${other}/mcp?region={region}`);
  });

  it("answers If-None-Match with 304 and HEAD with no body", async () => {
    const origin = await startConfig("server-card-http.json");
    const url = `${origin}/mcp/server-card`;
    const etag = (await fetch(url)).headers.get("etag")!;
    const revalidated = await fetch(url, {
      headers: { "If-None-Match": etag },
    });
    expect(revalidated.status).toBe(304);
    expect(revalidated.headers.get("etag")).toBe(etag);
    const star = await fetch(url, { headers: { "If-None-Match": "*" } });
    expect(star.status).toBe(304);
    const stale = await fetch(url, {
      headers: { "If-None-Match": '"not-it"' },
    });
    expect(stale.status).toBe(200);
    const head = await fetch(url, { method: "HEAD" });
    expect(head.status).toBe(200);
    expect(await head.text()).toBe("");
  });

  it("answers the CORS preflight, reflecting the requested headers", async () => {
    const origin = await startConfig("server-card-http.json");
    const res = await fetch(`${origin}/mcp/server-card`, {
      method: "OPTIONS",
      headers: {
        Origin: "https://elsewhere.example",
        "Access-Control-Request-Method": "GET",
        "Access-Control-Request-Headers": "content-type, if-none-match",
      },
    });
    expect(res.status).toBe(204);
    expect(res.headers.get("access-control-allow-origin")).toBe("*");
    expect(res.headers.get("access-control-allow-methods")).toBe(
      "GET, HEAD, OPTIONS",
    );
    expect(res.headers.get("access-control-allow-headers")).toBe(
      "content-type, if-none-match",
    );
    const bare = await fetch(`${origin}/mcp/server-card`, {
      method: "OPTIONS",
    });
    expect(bare.headers.get("access-control-allow-headers")).toBeNull();
  });

  it("refuses other methods with 405 and leaves the MCP endpoint alone", async () => {
    const origin = await startConfig("server-card-http.json");
    const post = await fetch(`${origin}/mcp/server-card`, { method: "POST" });
    expect(post.status).toBe(405);
    expect(post.headers.get("allow")).toBe("GET, HEAD, OPTIONS");
    const init = await fetch(`${origin}/mcp`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: {
          protocolVersion: "2025-11-25",
          capabilities: {},
          clientInfo: { name: "t", version: "1" },
        },
      }),
    });
    expect(init.status).toBe(200);
  });
});

describe("Server Card fixture: the AI Catalog", () => {
  it("lists a URL entry, an inline entry, a second-origin entry and a missing one", async () => {
    const origin = await startConfig("server-card-http.json");
    const res = await fetch(`${origin}/.well-known/ai-catalog.json`);
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe(AI_CATALOG_MEDIA_TYPE);
    const catalog = (await res.json()) as {
      specVersion: string;
      entries: Array<{ identifier: string; url?: string; data?: unknown }>;
    };
    expect(catalog.specVersion).toBe("1.0");
    const [byUrl, inline, secondOrigin, missing] = catalog.entries;
    expect(new Set(catalog.entries.map((e) => e.identifier)).size).toBe(4);

    expect(byUrl.url).toBe(`${origin}/mcp/server-card`);
    expect(inline.url).toBeUndefined();
    expect(inline.data).toMatchObject({ version: "1.0.0" });

    // Served from the other host, describing this host's remote.
    const other = otherOrigin(origin);
    expect(new URL(secondOrigin.url!).origin).toBe(other);
    const card = await readCard(secondOrigin.url!);
    expect(new URL(card.remotes[0].url.replace("{region}", "us")).origin).toBe(
      origin,
    );

    expect((await fetch(missing.url!)).status).toBe(404);
  });
});

describe("Server Card fixture: the broken variants", () => {
  const variantUrl = (origin: string, variant: string) =>
    `${origin}${serverCardVariantPath(variant as (typeof SERVER_CARD_VARIANTS)[number])}`;

  it("serves every variant at its own path", async () => {
    const origin = await startConfig("server-card-http.json");
    const statuses: Record<string, number> = {};
    for (const variant of SERVER_CARD_VARIANTS) {
      const res = await fetch(variantUrl(origin, variant), {
        redirect: "manual",
      });
      statuses[variant] = res.status;
    }
    expect(statuses).toEqual({
      valid: 200,
      "invalid-schema": 200,
      "wrong-media-type": 200,
      "no-cors": 200,
      "no-expose-etag": 200,
      "no-etag": 200,
      "no-304": 200,
      "wrong-cache-control": 200,
      "version-mismatch": 200,
      "cross-origin-redirect": 302,
      "second-origin": 200,
      "not-found": 404,
      "method-not-allowed": 405,
    });
    expect(
      (await fetch(`${origin}/server-card-variants/nope/server-card`)).status,
    ).toBe(404);
  });

  it("breaks each variant in exactly its one way", async () => {
    const origin = await startConfig("server-card-http.json");
    const get = (variant: string) => fetch(variantUrl(origin, variant));

    const invalid = (await (await get("invalid-schema")).json()) as Record<
      string,
      unknown
    >;
    expect(invalid.name).toBe("not-reverse-dns");
    expect(invalid.description).toBeUndefined();

    expect((await get("wrong-media-type")).headers.get("content-type")).toBe(
      "application/json",
    );

    const noCors = await get("no-cors");
    expect(noCors.headers.get("access-control-allow-origin")).toBeNull();
    expect(noCors.headers.get("access-control-expose-headers")).toBeNull();
    expect(noCors.headers.get("etag")).not.toBeNull();
    const noCorsPreflight = await fetch(variantUrl(origin, "no-cors"), {
      method: "OPTIONS",
      headers: { "Access-Control-Request-Headers": "if-none-match" },
    });
    expect(
      noCorsPreflight.headers.get("access-control-allow-origin"),
    ).toBeNull();
    expect(
      noCorsPreflight.headers.get("access-control-allow-headers"),
    ).toBeNull();

    const noExpose = await get("no-expose-etag");
    expect(noExpose.headers.get("access-control-allow-origin")).toBe("*");
    expect(noExpose.headers.get("access-control-expose-headers")).toBeNull();
    expect(noExpose.headers.get("etag")).not.toBeNull();

    expect((await get("no-etag")).headers.get("etag")).toBeNull();

    const no304Url = variantUrl(origin, "no-304");
    const etag = (await fetch(no304Url)).headers.get("etag")!;
    expect(
      (await fetch(no304Url, { headers: { "If-None-Match": etag } })).status,
    ).toBe(200);

    expect(
      (await get("wrong-cache-control")).headers.get("cache-control"),
    ).toBe("no-store");

    const mismatch = await readCard(variantUrl(origin, "version-mismatch"));
    expect(mismatch.version).toBe("0.0.0-stale-card");
    expect(mismatch.title).toBe("Stale Card Title");
  });

  it("redirects cross-origin to a valid card", async () => {
    const origin = await startConfig("server-card-http.json");
    const url = variantUrl(origin, "cross-origin-redirect");
    const res = await fetch(url, { redirect: "manual" });
    const location = res.headers.get("location")!;
    expect(new URL(location).origin).toBe(otherOrigin(origin));
    const followed = await fetch(url);
    expect(followed.status).toBe(200);
    expect(followed.url).toBe(location);
  });
});

describe("Server Card fixture: the single-purpose configs", () => {
  it("server-card-modern-http.json lists the modern version and serves no catalog or variants", async () => {
    const origin = await startConfig("server-card-modern-http.json");
    const card = await readCard(`${origin}/mcp/server-card`);
    expect(card.remotes[0].supportedProtocolVersions[0]).toBe("2026-07-28");
    expect(card.remotes[0].supportedProtocolVersions).toContain("2025-11-25");
    expect((await fetch(`${origin}/.well-known/ai-catalog.json`)).status).toBe(
      404,
    );
    expect(
      (await fetch(`${origin}${serverCardVariantPath("no-etag")}`)).status,
    ).toBe(404);
    // Still answered with variants off: it is where a redirect lands.
    expect(
      (await fetch(`${origin}${serverCardVariantPath("valid")}`)).status,
    ).toBe(200);
  });

  it("server-card-version-mismatch-http.json disagrees with serverInfo at the reserved location", async () => {
    const origin = await startConfig("server-card-version-mismatch-http.json");
    const card = await readCard(`${origin}/mcp/server-card`);
    expect(card.version).toBe("0.0.0-stale-card");
  });

  it("puts a cross-origin redirect at the reserved location without looping", async () => {
    const started = createTestServerHttp({
      serverInfo: createTestServerInfo("com.example/redirecting", "1.0.0"),
      serverCard: { variant: "cross-origin-redirect", variants: false },
    });
    await started.start();
    server = started;
    const res = await fetch(`${new URL(started.url).origin}/mcp/server-card`);
    expect(res.status).toBe(200);
  });

  it("drops the legacy versions from a modern server that rejects legacy", async () => {
    const started = createTestServerHttp({
      serverInfo: createTestServerInfo("com.example/modern-only", "1.0.0"),
      modern: { legacy: "reject" },
      serverCard: true,
    });
    await started.start();
    server = started;
    const card = await readCard(
      `${new URL(started.url).origin}/mcp/server-card`,
    );
    expect(card.remotes[0].supportedProtocolVersions).toEqual(["2026-07-28"]);
  });

  it("answers 500 when serverInfo.name is not a valid card name", async () => {
    const started = createTestServerHttp({
      serverInfo: createTestServerInfo("not-reverse-dns", "1.0.0"),
      serverCard: true,
    });
    await started.start();
    server = started;
    const res = await fetch(`${new URL(started.url).origin}/mcp/server-card`);
    expect(res.status).toBe(500);
    // Confined to the fixture's routes: the MCP endpoint still answers.
    const init = await fetch(started.url, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: {
          protocolVersion: "2025-11-25",
          capabilities: {},
          clientInfo: { name: "t", version: "1" },
        },
      }),
    });
    expect(init.status).toBe(200);
  });

  it("refuses an sse transport and an unknown variant at start", async () => {
    await expect(
      createTestServerHttp({
        serverInfo: createTestServerInfo("com.example/sse", "1.0.0"),
        serverType: "sse",
        serverCard: true,
      }).start(),
    ).rejects.toThrow(/streamable-http/);
    expect(() =>
      normalizeServerCardConfig({
        variant: "bogus" as (typeof SERVER_CARD_VARIANTS)[number],
      }),
    ).toThrow(/bogus/);
    expect(normalizeServerCardConfig(false)).toBeUndefined();
  });
});

describe("Server Card SDK stand-ins", () => {
  const card = buildServerCard({
    name: "com.example/weather",
    description: "Weather.",
    serverInfo: { version: "2.0.0", title: "Weather" },
  });

  it("buildServerCard prefills from serverInfo and rejects a version range", () => {
    expect(card).toMatchObject({ version: "2.0.0", title: "Weather" });
    expect(Object.keys(card)).not.toContain("remotes");
    expect(() =>
      buildServerCard({
        name: "com.example/weather",
        description: "x",
        version: "^1.0.0",
      }),
    ).toThrow();
    expect(() =>
      buildServerCard({
        name: "com.example/weather",
        description: "x",
        version: "1.x",
      }),
    ).toThrow();
  });

  it("getServerCardUrl appends to the MCP path and drops query and fragment", () => {
    expect(getServerCardUrl("https://h.example/mcp/?a=1#f")).toBe(
      "https://h.example/mcp/server-card",
    );
    expect(getServerCardUrl("https://h.example/")).toBe(
      "https://h.example/server-card",
    );
  });

  it("the responders fall through off their own path", async () => {
    const off = new Request("https://h.example/other");
    expect(
      serverCardResponse(off, { card, mcpUrl: "https://h.example/mcp" }),
    ).toBeUndefined();
    const catalog = buildAICatalog({
      entries: [serverCardCatalogEntry(card, { url: "https://h.example/c" })],
    });
    expect(aiCatalogResponse(off, { catalog })).toBeUndefined();
    const custom = await aiCatalogResponse(
      new Request("https://h.example/cat.json"),
      { catalog, path: "/cat.json", cacheControl: false, etag: false },
    );
    expect(custom!.headers.get("cache-control")).toBeNull();
    expect(custom!.headers.get("etag")).toBeNull();
    expect(catalog.entries[0].identifier).toBe(
      "urn:air:example.com:mcp:weather",
    );
    const put = await serverCardResponse(
      new Request("https://h.example/mcp/server-card", { method: "PUT" }),
      { card, mcpUrl: "https://h.example/mcp" },
    );
    expect(put!.status).toBe(405);
  });

  it("serverCardCatalogEntry embeds the card for an inline entry", () => {
    const entry = serverCardCatalogEntry(card, { inline: true });
    expect(entry.data).toEqual(card);
    expect(entry.url).toBeUndefined();
    expect(() =>
      buildAICatalog({ entries: [], host: { displayName: "H" } }),
    ).not.toThrow();
  });
});
