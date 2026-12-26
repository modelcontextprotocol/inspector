import { describe, it, expect, vi } from "vitest";
import {
  SERVER_CARD_IDLE,
  ServerCardDocument,
  type ServerCardDocumentClient,
} from "@inspector/core/extension/server-card/serverCardDocument.js";
import { ServerCardCache } from "@inspector/core/extension/server-card/fetchCard.js";
import { ServerCardError } from "@inspector/core/extension/server-card/sdkShim.js";
import {
  AI_CATALOG_MEDIA_TYPE,
  SERVER_CARD_MEDIA_TYPE,
  SERVER_CARD_SCHEMA_URL,
} from "@inspector/core/extension/server-card/constants.js";
import type {
  InspectorServerSettings,
  MCPServerConfig,
} from "@inspector/core/mcp/types.js";
import type {
  DiscoverResult,
  Implementation,
} from "@modelcontextprotocol/client";

const ENDPOINT = "https://weather.example.com/mcp";
const CARD_URL = `${ENDPOINT}/server-card`;
const CATALOG_URL = "https://weather.example.com/.well-known/ai-catalog.json";

const CARD = {
  $schema: SERVER_CARD_SCHEMA_URL,
  name: "com.example/weather",
  version: "1.0.0",
  description: "Weather data.",
  remotes: [
    {
      type: "streamable-http",
      url: ENDPOINT,
      supportedProtocolVersions: ["2025-11-25"],
      extensionsInfo: { "io.modelcontextprotocol/events": { webhooks: {} } },
    },
  ],
};

function json(
  body: unknown,
  type: string,
  headers: Record<string, string> = {},
) {
  return new Response(JSON.stringify(body), {
    status: 200,
    headers: { "content-type": type, ...headers },
  });
}

/** A fetch answering by URL; anything unrouted is a 404. */
function routedFetch(
  routes: Record<string, () => Response | Promise<Response>>,
) {
  return vi.fn(async (input: RequestInfo | URL) => {
    const url = input instanceof Request ? input.url : String(input);
    const route = routes[url];
    return route ? route() : new Response(null, { status: 404 });
  });
}

interface FakeOptions {
  config?: MCPServerConfig;
  settings?: InspectorServerSettings;
  serverInfo?: Implementation;
  protocolVersion?: string;
  discover?: DiscoverResult;
  fetch: typeof fetch;
}

function fakeClient(options: FakeOptions): ServerCardDocumentClient {
  return {
    getTransportConfig: () =>
      options.config ?? { type: "streamable-http", url: ENDPOINT },
    getServerSettings: () => options.settings,
    getServerInfo: () => options.serverInfo,
    getProtocolVersion: () => options.protocolVersion,
    getDiscoverResult: () => options.discover,
    getServerCardFetch: () => options.fetch,
  };
}

/** Full server settings carrying an optional saved card source. */
function settingsWith(
  serverCard?: InspectorServerSettings["serverCard"],
): InspectorServerSettings {
  return {
    headers: [],
    metadata: {},
    env: [],
    connectionTimeout: 0,
    requestTimeout: 0,
    taskTtl: 0,
    maxFetchRequests: 1000,
    roots: [],
    ...(serverCard === undefined ? {} : { serverCard }),
  };
}

const LIVE_INFO = { name: "com.example/weather", version: "1.0.0" };

function documentFor(options: FakeOptions) {
  const cache = new ServerCardCache(() => 5_000);
  return new ServerCardDocument(fakeClient(options), cache);
}

describe("ServerCardDocument", () => {
  it("starts idle", () => {
    const doc = documentFor({ fetch: routedFetch({}) });
    expect(doc.getState()).toBe(SERVER_CARD_IDLE);
  });

  it("does nothing for a stdio connection", async () => {
    const fetchFn = routedFetch({});
    const doc = documentFor({
      config: { type: "stdio", command: "node" },
      fetch: fetchFn,
    });
    await doc.load();
    expect(doc.getState()).toBe(SERVER_CARD_IDLE);
    expect(fetchFn).not.toHaveBeenCalled();
  });

  it("loads the reserved location and reconciles it", async () => {
    const doc = documentFor({
      serverInfo: LIVE_INFO,
      protocolVersion: "2025-11-25",
      fetch: routedFetch({
        [CARD_URL]: () => json(CARD, SERVER_CARD_MEDIA_TYPE, { etag: '"a1"' }),
      }),
    });
    const seen: string[] = [];
    doc.addEventListener("serverCardDocumentChange", () =>
      seen.push(doc.getState().status),
    );
    await doc.load();
    expect(seen).toEqual(["loading", "found"]);
    const state = doc.getState();
    expect(state.status).toBe("found");
    if (state.status !== "found") return;
    expect(state.lookup).toEqual({ kind: "reserved", url: CARD_URL });
    expect(state.cardUrl).toBe(CARD_URL);
    expect(state.etag).toBe('"a1"');
    expect(state.originPath).toBe("same");
    expect(state.fetchedAt).toBe(5_000);
    expect(state.reconciliation.differences).toEqual([]);
    expect(state.extensionsInfo).toHaveLength(1);
    expect(state.extensionsInfo[0]?.trust).toEqual({ trusted: true });
    // The use path checks a matched remote against this (#3370).
    expect(state.connectedUrl).toBe(ENDPOINT);
  });

  it("uses a saved card URL", async () => {
    const saved = "https://cards.example.net/weather";
    const doc = documentFor({
      serverInfo: LIVE_INFO,
      settings: settingsWith({ kind: "url", cardUrl: saved }),
      fetch: routedFetch({ [saved]: () => json(CARD, SERVER_CARD_MEDIA_TYPE) }),
    });
    await doc.load();
    const state = doc.getState();
    expect(state.status).toBe("found");
    if (state.status !== "found") return;
    expect(state.lookup.kind).toBe("saved-url");
    expect(state.extensionsInfo[0]?.trust).toEqual({
      trusted: false,
      reason: "other-origin",
    });
  });

  it("reports a 404 as no card offered", async () => {
    const doc = documentFor({ fetch: routedFetch({}) });
    await doc.load();
    expect(doc.getState()).toEqual({
      status: "none",
      lookup: { kind: "reserved", url: CARD_URL },
      httpStatus: 404,
    });
  });

  it("reports an invalid card as an error with its code", async () => {
    const doc = documentFor({
      fetch: routedFetch({
        [CARD_URL]: () => json({ nope: true }, SERVER_CARD_MEDIA_TYPE),
      }),
    });
    await doc.load();
    const state = doc.getState();
    expect(state.status).toBe("error");
    if (state.status !== "error") return;
    expect(state.code).toBe("invalid-server-card");
  });

  it("reports a non-ServerCardError failure by its message", async () => {
    const doc = documentFor({
      fetch: routedFetch({
        [CARD_URL]: () => {
          throw new Error("boom");
        },
      }),
    });
    await doc.load();
    const state = doc.getState();
    expect(state.status).toBe("error");
    if (state.status !== "error") return;
    expect(state.message).toMatch(/boom|could not be fetched|Network/i);
  });

  it("redacts a credential in a URL the error message quotes", async () => {
    const saved = "https://cards.example.com/card?token=secret";
    const cache = new ServerCardCache();
    vi.spyOn(cache, "loadServerCard").mockRejectedValue(
      new ServerCardError("http-error", `HTTP 500 from ${saved}`),
    );
    const doc = new ServerCardDocument(
      fakeClient({
        settings: settingsWith({ kind: "url", cardUrl: saved }),
        fetch: routedFetch({}),
      }),
      cache,
    );
    await doc.load();
    const state = doc.getState();
    expect(state.status).toBe("error");
    if (state.status !== "error") return;
    expect(state.message).not.toContain("secret");
    expect(state.message).toContain("https://cards.example.com/card?");
  });

  it("reports a thrown non-Error by its string", async () => {
    const cache = new ServerCardCache();
    vi.spyOn(cache, "loadServerCard").mockRejectedValue("plain");
    const doc = new ServerCardDocument(
      fakeClient({ fetch: routedFetch({}) }),
      cache,
    );
    await doc.load();
    expect(doc.getState()).toMatchObject({ status: "error", message: "plain" });
  });

  it("reports an unparseable endpoint URL as an error", async () => {
    const doc = documentFor({
      config: { type: "sse", url: "not a url" },
      fetch: routedFetch({}),
    });
    await doc.load();
    expect(doc.getState()).toMatchObject({
      status: "error",
      lookup: { kind: "reserved", url: "not a url" },
    });
  });

  it("marks a cross-origin redirect and withholds trust", async () => {
    const elsewhere = "https://cdn.example.net/card";
    const doc = documentFor({
      serverInfo: LIVE_INFO,
      fetch: routedFetch({
        [CARD_URL]: () =>
          new Response(null, { status: 302, headers: { location: elsewhere } }),
        [elsewhere]: () => json(CARD, SERVER_CARD_MEDIA_TYPE),
      }),
    });
    await doc.load();
    const state = doc.getState();
    expect(state.status).toBe("found");
    if (state.status !== "found") return;
    expect(state.originPath).toBe("redirected");
    expect(state.originChain).toEqual([
      "https://weather.example.com",
      "https://cdn.example.net",
    ]);
    expect(state.extensionsInfo[0]?.trust).toEqual({
      trusted: false,
      reason: "redirected",
    });
  });

  it("marks an HTTP fetch that left the first origin", async () => {
    const start = "http://weather.example.com/mcp/server-card";
    const elsewhere = "http://cdn.example.net/card";
    const doc = documentFor({
      config: {
        type: "streamable-http",
        url: "http://weather.example.com/mcp",
      },
      fetch: routedFetch({
        [start]: () =>
          new Response(null, { status: 302, headers: { location: elsewhere } }),
        [elsewhere]: () => json(CARD, SERVER_CARD_MEDIA_TYPE),
      }),
    });
    await doc.load();
    expect(doc.getState()).toMatchObject({
      status: "found",
      originPath: "redirected",
      originChain: ["http://weather.example.com", "http://cdn.example.net"],
    });
  });

  it("knows a plain HTTP fetch that never left its origin stayed put", async () => {
    const start = "http://weather.example.com/mcp/server-card";
    const doc = documentFor({
      config: {
        type: "streamable-http",
        url: "http://weather.example.com/mcp",
      },
      fetch: routedFetch({ [start]: () => json(CARD, SERVER_CARD_MEDIA_TYPE) }),
    });
    await doc.load();
    expect(doc.getState()).toMatchObject({
      status: "found",
      originPath: "same",
      originChain: ["http://weather.example.com"],
    });
  });

  it("marks an HTTP fetch that left its origin and came back", async () => {
    const start = "http://weather.example.com/mcp/server-card";
    const away = "http://cdn.example.net/bounce";
    const back = "http://weather.example.com/card";
    const doc = documentFor({
      config: {
        type: "streamable-http",
        url: "http://weather.example.com/mcp",
      },
      fetch: routedFetch({
        [start]: () =>
          new Response(null, { status: 302, headers: { location: away } }),
        [away]: () =>
          new Response(null, { status: 302, headers: { location: back } }),
        [back]: () => json(CARD, SERVER_CARD_MEDIA_TYPE),
      }),
    });
    await doc.load();
    expect(doc.getState()).toMatchObject({
      status: "found",
      cardUrl: back,
      originPath: "redirected",
      originChain: [
        "http://weather.example.com",
        "http://cdn.example.net",
        "http://weather.example.com",
      ],
    });
  });

  it("reads an inline card from the saved catalog", async () => {
    const doc = documentFor({
      serverInfo: LIVE_INFO,
      discover: { supportedVersions: ["2025-11-25"] } as DiscoverResult,
      settings: settingsWith({
        kind: "inline",
        catalogUrl: CATALOG_URL,
        identifier: "wx",
      }),
      fetch: routedFetch({
        [CATALOG_URL]: () =>
          json(
            {
              specVersion: "1.0",
              entries: [
                {
                  identifier: "other",
                  type: SERVER_CARD_MEDIA_TYPE,
                  data: CARD,
                },
                {
                  identifier: "wx",
                  type: SERVER_CARD_MEDIA_TYPE,
                  data: { ...CARD, $schema: undefined },
                },
              ],
            },
            AI_CATALOG_MEDIA_TYPE,
          ),
      }),
    });
    await doc.load();
    const state = doc.getState();
    expect(state.status).toBe("found");
    if (state.status !== "found") return;
    expect(state.provenance).toEqual({ kind: "inline" });
    expect(state.originChain).toEqual([]);
    expect(state.cardUrl).toBeUndefined();
    expect(state.extensionsInfo[0]?.trust).toEqual({
      trusted: false,
      reason: "inline",
    });
  });

  it("defaults a missing $schema on an inline card", async () => {
    const noSchema: Record<string, unknown> = { ...CARD };
    delete noSchema.$schema;
    const doc = documentFor({
      settings: settingsWith({
        kind: "inline",
        catalogUrl: CATALOG_URL,
        identifier: "wx",
      }),
      fetch: routedFetch({
        [CATALOG_URL]: () =>
          json(
            {
              specVersion: "1.0",
              entries: [
                {
                  identifier: "wx",
                  type: SERVER_CARD_MEDIA_TYPE,
                  data: noSchema,
                },
              ],
            },
            AI_CATALOG_MEDIA_TYPE,
          ),
      }),
    });
    await doc.load();
    expect(doc.getState().status).toBe("found");
  });

  it("follows a catalog entry that now points at a URL", async () => {
    const doc = documentFor({
      settings: settingsWith({
        kind: "inline",
        catalogUrl: CATALOG_URL,
        identifier: "wx",
      }),
      fetch: routedFetch({
        [CATALOG_URL]: () =>
          json(
            {
              specVersion: "1.0",
              entries: [
                {
                  identifier: "wx",
                  type: SERVER_CARD_MEDIA_TYPE,
                  url: CARD_URL,
                },
              ],
            },
            AI_CATALOG_MEDIA_TYPE,
          ),
        [CARD_URL]: () => json(CARD, SERVER_CARD_MEDIA_TYPE),
      }),
    });
    await doc.load();
    expect(doc.getState()).toMatchObject({
      status: "found",
      cardUrl: CARD_URL,
      lookup: { kind: "saved-inline" },
    });
  });

  it("reports a missing catalog, entry and invalid inline card", async () => {
    const inline = settingsWith({
      kind: "inline" as const,
      catalogUrl: CATALOG_URL,
      identifier: "wx",
    });
    const missing = documentFor({ settings: inline, fetch: routedFetch({}) });
    await missing.load();
    expect(missing.getState()).toMatchObject({
      status: "none",
      httpStatus: 404,
    });

    const noEntry = documentFor({
      settings: inline,
      fetch: routedFetch({
        [CATALOG_URL]: () =>
          json(
            {
              specVersion: "1.0",
              entries: [{ identifier: "wx", type: "text/plain", data: {} }],
            },
            AI_CATALOG_MEDIA_TYPE,
          ),
      }),
    });
    await noEntry.load();
    expect(noEntry.getState()).toMatchObject({
      status: "error",
      message: expect.stringContaining('no Server Card entry "wx"'),
    });

    const invalid = documentFor({
      settings: inline,
      fetch: routedFetch({
        [CATALOG_URL]: () =>
          json(
            {
              specVersion: "1.0",
              entries: [
                { identifier: "wx", type: SERVER_CARD_MEDIA_TYPE, data: [1] },
              ],
            },
            AI_CATALOG_MEDIA_TYPE,
          ),
      }),
    });
    await invalid.load();
    expect(invalid.getState()).toMatchObject({
      status: "error",
      code: "invalid-server-card",
    });
  });

  it("lets a newer load supersede an older one", async () => {
    const slowUrl = "https://slow.example.net/card";
    let release: (response: Response) => void = () => {};
    const slow = new Promise<Response>((resolve) => {
      release = resolve;
    });
    const options: FakeOptions = {
      settings: settingsWith({ kind: "url", cardUrl: slowUrl }),
      fetch: routedFetch({ [slowUrl]: () => slow }),
    };
    const doc = documentFor(options);
    const first = doc.load();
    // The saved source is cleared; the next load looks at the reserved URL.
    options.settings = settingsWith();
    await doc.load();
    expect(doc.getState().status).toBe("none");
    release(json(CARD, SERVER_CARD_MEDIA_TYPE));
    await first;
    expect(doc.getState().status).toBe("none");
  });
});
