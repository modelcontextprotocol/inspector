import { afterEach, describe, it, expect, vi } from "vitest";
import {
  compareWithConnection,
  createWebHostingChecksStore,
  probeServerCardFromBrowser,
  type HostingChecksConnection,
} from "./serverCardChecks";
import {
  SERVER_CARD_MEDIA_TYPE,
  SERVER_CARD_SCHEMA_URL,
} from "@inspector/core/extension/server-card/constants.js";
import type { ServerCard } from "@inspector/core/extension/server-card/sdkShim.js";
import { resetWebProxiedFetchCacheForTests } from "./webProxiedFetch";

const URL_ = "https://x.test/mcp/server-card";
const ACCEPT = "application/mcp-server-card+json";

afterEach(() => {
  vi.unstubAllGlobals();
  resetWebProxiedFetchCacheForTests();
});

function stubFetch(impl: typeof fetch) {
  const fetchFn = vi.fn<typeof fetch>(impl);
  vi.stubGlobal("fetch", fetchFn);
  return fetchFn;
}

/** A 200 whose body errors with `reason()` on the first read. */
function failingBody(reason: () => unknown): Response {
  return new Response(
    new ReadableStream({
      pull(controller) {
        controller.error(reason());
      },
    }),
    { status: 200 },
  );
}

describe("probeServerCardFromBrowser", () => {
  it("reads the card credential-free and reports a visible ETag", async () => {
    const fetchFn = stubFetch(
      async () => new Response("{}", { status: 200, headers: { etag: '"1"' } }),
    );
    await expect(probeServerCardFromBrowser(URL_, ACCEPT)).resolves.toEqual({
      readable: true,
      etagVisible: true,
    });
    expect(fetchFn).toHaveBeenCalledWith(URL_, {
      headers: { Accept: ACCEPT },
      credentials: "omit",
      mode: "cors",
      cache: "no-store",
      signal: undefined,
    });
  });

  it("passes the run's signal and rethrows once it aborts", async () => {
    const controller = new AbortController();
    const fetchFn = stubFetch(async () => {
      controller.abort();
      throw new DOMException("aborted", "AbortError");
    });
    await expect(
      probeServerCardFromBrowser(URL_, ACCEPT, controller.signal),
    ).rejects.toThrow("aborted");
    expect(fetchFn.mock.calls[0]?.[1]?.signal).toBe(controller.signal);

    const mid = new AbortController();
    stubFetch(async () =>
      failingBody(() => {
        mid.abort();
        return new Error("aborted mid-body");
      }),
    );
    await expect(
      probeServerCardFromBrowser(URL_, ACCEPT, mid.signal),
    ).rejects.toThrow("aborted mid-body");
  });

  it("reports a hidden ETag", async () => {
    stubFetch(async () => new Response("{}", { status: 200 }));
    await expect(probeServerCardFromBrowser(URL_, ACCEPT)).resolves.toEqual({
      readable: true,
      etagVisible: false,
    });
  });

  it("explains a network error, Error or not", async () => {
    stubFetch(async () => {
      throw new TypeError("Failed to fetch");
    });
    const failed = await probeServerCardFromBrowser(URL_, ACCEPT);
    expect(failed).toMatchObject({ readable: false });
    expect(failed.readable === false && failed.error).toMatch(
      /^Failed to fetch: .*CORS/,
    );
    stubFetch(async () => {
      throw "blocked";
    });
    const odd = await probeServerCardFromBrowser(URL_, ACCEPT);
    expect(odd.readable === false && odd.error).toMatch(/^blocked:/);
  });

  it("reports a non-2xx answer", async () => {
    stubFetch(async () => new Response("nope", { status: 404 }));
    await expect(probeServerCardFromBrowser(URL_, ACCEPT)).resolves.toEqual({
      readable: false,
      error: "The page received 404 instead of the document",
    });
    // A body whose cancel rejects: the probe swallows it.
    const failing = new Response("x", { status: 500 });
    vi.spyOn(failing.body!, "cancel").mockRejectedValue(new Error("stuck"));
    stubFetch(async () => failing);
    await expect(
      probeServerCardFromBrowser(URL_, ACCEPT),
    ).resolves.toMatchObject({ readable: false });
  });

  it("reports a body that fails mid-read", async () => {
    stubFetch(async () => failingBody(() => new Error("reset")));
    await expect(probeServerCardFromBrowser(URL_, ACCEPT)).resolves.toEqual({
      readable: false,
      error: "The body could not be read: reset",
    });
    stubFetch(async () => failingBody(() => "gone"));
    await expect(
      probeServerCardFromBrowser(URL_, ACCEPT),
    ).resolves.toMatchObject({ error: "The body could not be read: gone" });
  });

  it("reads one chunk, never the whole body, and accepts a body-less 2xx", async () => {
    let pulls = 0;
    const endless = new ReadableStream<Uint8Array>({
      pull(controller) {
        pulls += 1;
        controller.enqueue(new Uint8Array(1024));
      },
    });
    stubFetch(async () => new Response(endless, { status: 200 }));
    await expect(probeServerCardFromBrowser(URL_, ACCEPT)).resolves.toEqual({
      readable: true,
      etagVisible: false,
    });
    expect(pulls).toBeLessThan(4);
    // A source whose cancel rejects: the probe swallows it.
    const stuck = new ReadableStream<Uint8Array>({
      pull(controller) {
        controller.enqueue(new Uint8Array(1));
      },
      cancel() {
        throw new Error("stuck");
      },
    });
    stubFetch(async () => new Response(stuck, { status: 200 }));
    await expect(
      probeServerCardFromBrowser(URL_, ACCEPT),
    ).resolves.toMatchObject({ readable: true });
    stubFetch(async () => new Response(null, { status: 200 }));
    await expect(probeServerCardFromBrowser(URL_, ACCEPT)).resolves.toEqual({
      readable: true,
      etagVisible: false,
    });
  });
});

describe("createWebHostingChecksStore", () => {
  it("runs the checks through the backend relay with the auth token", async () => {
    const fetchFn = stubFetch(async () => new Response(null, { status: 500 }));
    const store = createWebHostingChecksStore("tok");
    await store.run(URL_);
    const state = store.getState();
    expect(state.status).toBe("done");
    const [relayUrl, relayInit] = fetchFn.mock.calls[0] ?? [];
    expect(String(relayUrl)).toBe(`${location.origin}/api/fetch`);
    expect(new Headers(relayInit?.headers).get("x-mcp-remote-auth")).toBe(
      "Bearer tok",
    );
  });
});

const ENDPOINT = "https://x.test/mcp";
const LIVE_CARD: ServerCard = {
  $schema: SERVER_CARD_SCHEMA_URL,
  name: "example-org/weather",
  version: "1.0.0",
  description: "Weather data.",
  remotes: [{ type: "streamable-http", url: ENDPOINT }],
};

function connection(
  overrides: Partial<HostingChecksConnection> = {},
): HostingChecksConnection {
  return {
    getTransportConfig: () => ({ type: "streamable-http", url: ENDPOINT }),
    getServerInfo: () => ({ name: "example-org/weather", version: "1.0.0" }),
    getProtocolVersion: () => undefined,
    getDiscoverResult: () => undefined,
    ...overrides,
  };
}

describe("compareWithConnection", () => {
  it("finds nothing when the card matches the live server", () => {
    const compare = compareWithConnection(connection());
    expect(compare?.(LIVE_CARD)).toEqual([]);
  });

  it("labels each difference the reconciliation finds", () => {
    const compare = compareWithConnection(
      connection({
        getServerInfo: () => ({
          name: "example-org/weather",
          version: "2.0.0",
        }),
      }),
    );
    expect(compare?.(LIVE_CARD)).toEqual([
      {
        label: "Version",
        detail: "Card says 1.0.0; the live server says 2.0.0",
      },
    ]);
  });

  it("compares nothing for a transport that cannot publish a card", () => {
    expect(
      compareWithConnection(
        connection({
          getTransportConfig: () => ({ type: "stdio", command: "server" }),
        }),
      ),
    ).toBeUndefined();
  });

  it("is what turns the store's Consistency group on", async () => {
    const card = JSON.stringify(LIVE_CARD);
    stubFetch(async (input) =>
      String(input).endsWith("/api/fetch")
        ? new Response(
            JSON.stringify({
              ok: true,
              status: 200,
              statusText: "OK",
              headers: { "content-type": SERVER_CARD_MEDIA_TYPE },
              body: card,
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          )
        : new Response(card, { status: 200 }),
    );
    const store = createWebHostingChecksStore("tok");
    await store.run(
      `${ENDPOINT}/server-card`,
      compareWithConnection(connection()),
    );
    const state = store.getState();
    const consistency =
      state.status === "done"
        ? state.report.checks.filter((c) => c.group === "consistency")
        : [];
    expect(consistency.map((c) => [c.status, c.detail])).toEqual([
      ["pass", "No differences"],
    ]);
  });
});
