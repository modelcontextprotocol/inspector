import { describe, it, expect, vi } from "vitest";
import {
  DISCOVERY_REQUEST_TIMEOUT_MS,
  inspectorDiscoveryOptions,
  maxAgeMs,
  MISS_TTL_MS,
  NO_CARD_STATUSES,
  ServerCardCache,
  serverCardCache,
} from "@inspector/core/extension/server-card/fetchCard.js";
import {
  AI_CATALOG_MEDIA_TYPE,
  SERVER_CARD_MEDIA_TYPE,
  SERVER_CARD_SCHEMA_URL,
} from "@inspector/core/extension/server-card/constants.js";
import { ServerCardError } from "@inspector/core/extension/server-card/sdkShim.js";
import { FetchTargetError } from "@inspector/core/auth/fetchRefusal.js";

const CARD = {
  $schema: SERVER_CARD_SCHEMA_URL,
  name: "example-org/weather",
  version: "1.0.0",
  description: "Weather data.",
};
const CARD_URL = "https://x.test/mcp/server-card";
const CATALOG_URL = "https://x.test/.well-known/ai-catalog.json";

/** A fetch whose next answers are queued per call; records request headers. */
function queuedFetch(...answers: (() => Response)[]) {
  const sent: Record<string, string>[] = [];
  const fetchFn = vi.fn(
    async (_input: RequestInfo | URL, init?: RequestInit) => {
      sent.push({ ...(init?.headers as Record<string, string>) });
      const next = answers.shift();
      if (next === undefined) throw new Error("no more answers queued");
      return next();
    },
  );
  return { fetchFn, sent };
}

function card(headers: Record<string, string> = {}): () => Response {
  return () =>
    new Response(JSON.stringify(CARD), {
      status: 200,
      headers: { "content-type": SERVER_CARD_MEDIA_TYPE, ...headers },
    });
}

function status(code: number, headers: Record<string, string> = {}) {
  return () => new Response(null, { status: code, headers });
}

/** A cache on a hand-driven clock. */
function cacheAt(start = 1_000_000) {
  const clock = { now: start };
  return { cache: new ServerCardCache(() => clock.now), clock };
}

describe("inspectorDiscoveryOptions", () => {
  it("relaxes the SDK's HTTP and private-host defaults and uses the client's fetch", () => {
    const fetchFn = vi.fn<typeof fetch>();
    const signal = new AbortController().signal;
    expect(inspectorDiscoveryOptions({ fetch: fetchFn, signal })).toEqual({
      fetch: fetchFn,
      signal,
      allowHttp: true,
      allowPrivateHosts: true,
    });
  });

  it("reports a guard refusal before the load rejects", async () => {
    const refused = new FetchTargetError(
      "Refusing to fetch a link-local address",
      "http://169.254.169.254/card",
    );
    const onRefusal = vi.fn();
    const { cache } = cacheAt();
    const load = cache.loadServerCard("http://169.254.169.254/card", {
      fetch: vi.fn<typeof fetch>().mockRejectedValue(refused),
      onRefusal,
    });
    await expect(load).rejects.toBe(refused);
    expect(onRefusal).toHaveBeenCalledWith({
      url: "http://169.254.169.254/card",
      reason: "Refusing to fetch a link-local address",
    });
  });
});

describe("maxAgeMs", () => {
  it.each([
    [undefined, undefined],
    ["public", undefined],
    ["public, max-age=3600", 3_600_000],
    ['max-age="60"', 60_000],
    ["MAX-AGE=5, public", 5_000],
    ["no-store", 0],
    ["public, no-cache", 0],
  ])("reads %j as %j", (value, expected) => {
    expect(maxAgeMs(value)).toBe(expected);
  });
});

describe("ServerCardCache card loads", () => {
  it("reuses a fresh entry without a request", async () => {
    const { cache, clock } = cacheAt();
    const { fetchFn } = queuedFetch(
      card({ "cache-control": "public, max-age=60", etag: '"v1"' }),
    );
    const first = await cache.loadServerCard(CARD_URL, { fetch: fetchFn });
    expect(first).toMatchObject({
      status: "found",
      card: CARD,
      url: CARD_URL,
      requestUrl: CARD_URL,
      trustedOrigin: "https://x.test",
      originChain: ["https://x.test"],
      etag: '"v1"',
      fromCache: false,
      fetchedAt: clock.now,
    });
    clock.now += 59_000;
    const second = await cache.loadServerCard(CARD_URL, { fetch: fetchFn });
    expect(second).toMatchObject({ status: "found", fromCache: true });
    expect(fetchFn).toHaveBeenCalledTimes(1);
  });

  it("revalidates a stale entry with If-None-Match and keeps it on a 304", async () => {
    const { cache, clock } = cacheAt();
    const { fetchFn, sent } = queuedFetch(
      card({ "cache-control": "max-age=60", etag: '"v1"' }),
      status(304, { etag: '"v1"', "cache-control": "max-age=120" }),
    );
    await cache.loadServerCard(CARD_URL, { fetch: fetchFn });
    clock.now += 61_000;
    const revalidated = await cache.loadServerCard(CARD_URL, {
      fetch: fetchFn,
    });
    expect(sent[1]).toMatchObject({ "If-None-Match": '"v1"' });
    expect(revalidated).toMatchObject({
      status: "found",
      card: CARD,
      fromCache: true,
      cacheControl: "max-age=120",
      fetchedAt: clock.now,
    });
  });

  it("keeps the old validators on a bare 304", async () => {
    const { cache } = cacheAt();
    const { fetchFn } = queuedFetch(
      card({ "cache-control": "max-age=60", etag: '"v1"' }),
      status(304),
    );
    await cache.loadServerCard(CARD_URL, { fetch: fetchFn });
    const again = await cache.loadServerCard(
      CARD_URL,
      { fetch: fetchFn },
      { refresh: true },
    );
    expect(again).toMatchObject({ etag: '"v1"', cacheControl: "max-age=60" });
  });

  it("always revalidates on refresh, and on every load with no max-age", async () => {
    const { cache } = cacheAt();
    const { fetchFn } = queuedFetch(
      card({ "cache-control": "max-age=3600" }),
      card(),
      card(),
    );
    await cache.loadServerCard(CARD_URL, { fetch: fetchFn });
    const refreshed = await cache.loadServerCard(
      CARD_URL,
      { fetch: fetchFn },
      { refresh: true },
    );
    expect(refreshed.fromCache).toBe(false);
    await cache.loadServerCard(CARD_URL, { fetch: fetchFn });
    expect(fetchFn).toHaveBeenCalledTimes(3);
  });

  it.each([...NO_CARD_STATUSES])(
    "treats a %i as no card and caches the miss for MISS_TTL_MS",
    async (code) => {
      const { cache, clock } = cacheAt();
      const { fetchFn } = queuedFetch(status(code), status(code));
      expect(
        await cache.loadServerCard(CARD_URL, { fetch: fetchFn }),
      ).toMatchObject({ status: "none", httpStatus: code, fromCache: false });
      clock.now += MISS_TTL_MS - 1;
      expect(
        await cache.loadServerCard(CARD_URL, { fetch: fetchFn }),
      ).toMatchObject({ status: "none", fromCache: true });
      clock.now += 1;
      await cache.loadServerCard(CARD_URL, { fetch: fetchFn });
      expect(fetchFn).toHaveBeenCalledTimes(2);
    },
  );

  it("rethrows other failures without caching them", async () => {
    const { cache } = cacheAt();
    const { fetchFn } = queuedFetch(status(500), card());
    await expect(
      cache.loadServerCard(CARD_URL, { fetch: fetchFn }),
    ).rejects.toMatchObject({ code: "http-error", status: 500 });
    await expect(
      cache.loadServerCard(CARD_URL, { fetch: fetchFn }),
    ).resolves.toMatchObject({ status: "found" });
  });

  it("rejects a 304 to a request that sent no validator", async () => {
    const { cache } = cacheAt();
    const { fetchFn } = queuedFetch(status(304));
    const error: unknown = await cache
      .loadServerCard(CARD_URL, { fetch: fetchFn })
      .catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ServerCardError);
    expect(error).toMatchObject({ code: "http-error", status: 304 });
  });

  it("shares one request between concurrent loads of a URL", async () => {
    const { cache } = cacheAt();
    const { fetchFn } = queuedFetch(card());
    const [a, b] = await Promise.all([
      cache.loadServerCard(CARD_URL, { fetch: fetchFn }),
      cache.loadServerCard(CARD_URL, { fetch: fetchFn }),
    ]);
    expect(a).toBe(b);
    expect(fetchFn).toHaveBeenCalledTimes(1);
  });

  it("renews a 304 untrusted when revalidation went off-origin and back", async () => {
    const { cache } = cacheAt();
    const { fetchFn } = queuedFetch(
      card({ etag: '"v1"' }),
      status(302, { location: "https://elsewhere.test/card" }),
      status(302, { location: CARD_URL }),
      status(304),
    );
    const first = await cache.loadServerCard(CARD_URL, { fetch: fetchFn });
    expect(first.status === "found" && first.trustedOrigin).toBe(
      "https://x.test",
    );
    const renewed = await cache.loadServerCard(CARD_URL, { fetch: fetchFn });
    expect(renewed).toMatchObject({
      status: "found",
      fromCache: true,
      // The renewing request's chain, not the first fetch's.
      originChain: [
        "https://x.test",
        "https://elsewhere.test",
        "https://x.test",
      ],
    });
    expect("trustedOrigin" in renewed).toBe(false);
  });

  it("keeps trust on a same-origin 304", async () => {
    const { cache } = cacheAt();
    const { fetchFn } = queuedFetch(card({ etag: '"v1"' }), status(304));
    await cache.loadServerCard(CARD_URL, { fetch: fetchFn });
    const renewed = await cache.loadServerCard(CARD_URL, { fetch: fetchFn });
    expect(renewed.status === "found" && renewed.trustedOrigin).toBe(
      "https://x.test",
    );
  });

  it("rejects a 304 when the cached card had no ETag to send", async () => {
    const { cache } = cacheAt();
    const { fetchFn, sent } = queuedFetch(card(), status(304));
    await cache.loadServerCard(CARD_URL, { fetch: fetchFn });
    await expect(
      cache.loadServerCard(CARD_URL, { fetch: fetchFn }),
    ).rejects.toMatchObject({ code: "http-error", status: 304 });
    expect(sent[1]).not.toHaveProperty("If-None-Match");
  });

  it("never retains a no-store card, and drops an entry that turns no-store", async () => {
    const { cache } = cacheAt();
    const { fetchFn, sent } = queuedFetch(
      card({ etag: '"v1"', "cache-control": "no-store" }),
      card({ etag: '"v2"', "cache-control": "max-age=0" }),
      status(304, { "cache-control": "no-store" }),
      card(),
    );
    await cache.loadServerCard(CARD_URL, { fetch: fetchFn });
    await cache.loadServerCard(CARD_URL, { fetch: fetchFn });
    // Nothing was kept from the no-store response, so no validator went out.
    expect(sent[1]).not.toHaveProperty("If-None-Match");
    const turned = await cache.loadServerCard(CARD_URL, { fetch: fetchFn });
    expect(turned).toMatchObject({ status: "found", cacheControl: "no-store" });
    await cache.loadServerCard(CARD_URL, { fetch: fetchFn });
    expect(sent[3]).not.toHaveProperty("If-None-Match");
  });

  it("fetches again in full when the redirect now lands on another resource", async () => {
    const { cache } = cacheAt();
    const v2 = { ...CARD, description: "Weather data, v2." };
    const { fetchFn, sent } = queuedFetch(
      status(302, { location: "/v1/card" }),
      card({ etag: '"1"' }),
      status(302, { location: "/v2/card" }),
      status(304),
      status(302, { location: "/v2/card" }),
      () =>
        new Response(JSON.stringify(v2), {
          headers: { "content-type": SERVER_CARD_MEDIA_TYPE, etag: '"1"' },
        }),
    );
    await cache.loadServerCard(CARD_URL, { fetch: fetchFn });
    const again = await cache.loadServerCard(CARD_URL, { fetch: fetchFn });
    expect(again).toMatchObject({
      status: "found",
      url: "https://x.test/v2/card",
      fromCache: false,
    });
    expect(again.status === "found" && again.card.description).toBe(
      v2.description,
    );
    // The full re-fetch sent no validator.
    expect(sent[4]).not.toHaveProperty("If-None-Match");
    expect(sent[5]).not.toHaveProperty("If-None-Match");
  });

  it("renews a bare-host URL on a 304", async () => {
    const { cache } = cacheAt();
    const { fetchFn } = queuedFetch(card({ etag: '"v1"' }), status(304));
    await cache.loadServerCard("x.test/mcp/server-card", { fetch: fetchFn });
    const renewed = await cache.loadServerCard("x.test/mcp/server-card", {
      fetch: fetchFn,
    });
    expect(renewed).toMatchObject({
      status: "found",
      fromCache: true,
      trustedOrigin: "https://x.test",
    });
  });

  it("lets only the newest load write the entry when loads finish out of order", async () => {
    const { cache } = cacheAt();
    const v2 = { ...CARD, description: "Weather data, v2." };
    let releaseOld: (response: Response) => void = () => {};
    const held = new Promise<Response>((resolve) => {
      releaseOld = resolve;
    });
    const answers: (() => Promise<Response>)[] = [
      () => held,
      async () =>
        new Response(JSON.stringify(v2), {
          headers: {
            "content-type": SERVER_CARD_MEDIA_TYPE,
            "cache-control": "max-age=60",
          },
        }),
    ];
    const fetchFn = vi.fn(async () => {
      const next = answers.shift();
      if (next === undefined) throw new Error("no more answers queued");
      return next();
    });
    const old = cache.loadServerCard(CARD_URL, {
      fetch: fetchFn,
      signal: new AbortController().signal,
    });
    const newest = await cache.loadServerCard(
      CARD_URL,
      { fetch: fetchFn, signal: new AbortController().signal },
      { refresh: true },
    );
    releaseOld(card({ "cache-control": "max-age=60" })());
    const stale = await old;
    expect(stale.status === "found" && stale.card.description).toBe(
      CARD.description,
    );
    const read = await cache.loadServerCard(CARD_URL, { fetch: fetchFn });
    expect(read).toMatchObject({ fromCache: true });
    expect(read.status === "found" && read.card.description).toBe(
      newest.status === "found" ? newest.card.description : "",
    );
    expect(read.status === "found" && read.card.description).toBe(
      v2.description,
    );
  });

  it("does not let a Refresh join a request already in flight", async () => {
    const { cache } = cacheAt();
    const { fetchFn } = queuedFetch(card(), card());
    const [a, b] = await Promise.all([
      cache.loadServerCard(CARD_URL, { fetch: fetchFn }),
      cache.loadServerCard(CARD_URL, { fetch: fetchFn }, { refresh: true }),
    ]);
    expect(a).not.toBe(b);
    expect(fetchFn).toHaveBeenCalledTimes(2);
  });

  it("keeps a pending Refresh joinable after an older load finishes first", async () => {
    const { cache } = cacheAt();
    let releaseRefresh: (response: Response) => void = () => {};
    const held = new Promise<Response>((resolve) => {
      releaseRefresh = resolve;
    });
    const answers: (() => Promise<Response>)[] = [
      async () => card()(),
      () => held,
    ];
    const fetchFn = vi.fn(async () => {
      const next = answers.shift();
      if (next === undefined) throw new Error("no more answers queued");
      return next();
    });
    const older = cache.loadServerCard(CARD_URL, { fetch: fetchFn });
    const refresh = cache.loadServerCard(
      CARD_URL,
      { fetch: fetchFn },
      { refresh: true },
    );
    await older;
    const joined = cache.loadServerCard(CARD_URL, { fetch: fetchFn });
    releaseRefresh(card()());
    expect(await joined).toBe(await refresh);
    expect(fetchFn).toHaveBeenCalledTimes(2);
  });

  it("stops later loads joining a shared request a signal-bearing load superseded", async () => {
    const { cache } = cacheAt();
    const v2 = { ...CARD, description: "Weather data, v2." };
    let releaseOld: (response: Response) => void = () => {};
    const held = new Promise<Response>((resolve) => {
      releaseOld = resolve;
    });
    const answers: (() => Promise<Response>)[] = [
      () => held,
      async () =>
        new Response(JSON.stringify(v2), {
          headers: { "content-type": SERVER_CARD_MEDIA_TYPE },
        }),
      async () =>
        new Response(JSON.stringify(v2), {
          headers: { "content-type": SERVER_CARD_MEDIA_TYPE },
        }),
    ];
    const fetchFn = vi.fn(async () => {
      const next = answers.shift();
      if (next === undefined) throw new Error("no more answers queued");
      return next();
    });
    const old = cache.loadServerCard(CARD_URL, { fetch: fetchFn });
    await cache.loadServerCard(
      CARD_URL,
      { fetch: fetchFn, signal: new AbortController().signal },
      { refresh: true },
    );
    const later = await cache.loadServerCard(CARD_URL, { fetch: fetchFn });
    expect(later.status === "found" && later.card.description).toBe(
      v2.description,
    );
    releaseOld(card()());
    await old;
  });

  it("does not share a load that carries its own abort signal", async () => {
    const { cache } = cacheAt();
    const { fetchFn } = queuedFetch(card(), card());
    const controller = new AbortController();
    const [a, b] = await Promise.all([
      cache.loadServerCard(CARD_URL, {
        fetch: fetchFn,
        signal: controller.signal,
      }),
      cache.loadServerCard(CARD_URL, { fetch: fetchFn }),
    ]);
    expect(a).not.toBe(b);
    expect(fetchFn).toHaveBeenCalledTimes(2);
  });

  it("forgets everything on clear", async () => {
    const { cache } = cacheAt();
    const { fetchFn } = queuedFetch(
      card({ "cache-control": "max-age=60" }),
      card(),
    );
    await cache.loadServerCard(CARD_URL, { fetch: fetchFn });
    cache.clear();
    await cache.loadServerCard(CARD_URL, { fetch: fetchFn });
    expect(fetchFn).toHaveBeenCalledTimes(2);
  });

  it("omits trustedOrigin for a card fetched over HTTP", async () => {
    const { cache } = cacheAt();
    const { fetchFn } = queuedFetch(card());
    const load = await cache.loadServerCard(
      "http://localhost:3000/mcp/server-card",
      { fetch: fetchFn },
    );
    expect(load.status === "found" && "trustedOrigin" in load).toBe(false);
  });

  it("reports the origin chain of an HTTP fetch, which trust never sees", async () => {
    const { cache } = cacheAt();
    const start = "http://localhost:3000/mcp/server-card";
    const { fetchFn } = queuedFetch(
      status(302, { location: "http://127.0.0.1:3000/bounce" }),
      status(302, { location: start }),
      card(),
    );
    const load = await cache.loadServerCard(start, { fetch: fetchFn });
    expect(load).toMatchObject({
      status: "found",
      url: start,
      originChain: [
        "http://localhost:3000",
        "http://127.0.0.1:3000",
        "http://localhost:3000",
      ],
    });
    expect(load.status === "found" && "trustedOrigin" in load).toBe(false);
  });
});

describe("ServerCardCache catalog loads", () => {
  it("loads a catalog and treats a 404 as none, but not a 405", async () => {
    const { cache } = cacheAt();
    const catalog = { specVersion: "1.0", entries: [] };
    const { fetchFn } = queuedFetch(
      () =>
        new Response(JSON.stringify(catalog), {
          headers: { "content-type": AI_CATALOG_MEDIA_TYPE },
        }),
    );
    expect(
      await cache.loadAICatalog(CATALOG_URL, { fetch: fetchFn }),
    ).toMatchObject({
      status: "found",
      catalog,
      url: CATALOG_URL,
      originChain: [new URL(CATALOG_URL).origin],
    });

    const missing = queuedFetch(status(404), status(405));
    expect(
      await cache.loadAICatalog("https://y.test/c.json", {
        fetch: missing.fetchFn,
      }),
    ).toMatchObject({ status: "none", httpStatus: 404 });
    await expect(
      cache.loadAICatalog("https://z.test/c.json", { fetch: missing.fetchFn }),
    ).rejects.toMatchObject({ code: "http-error", status: 405 });
  });
});

describe("ServerCardCache catalog size", () => {
  it("keeps every entry of a large catalog, card entries past 100 included", async () => {
    const { cache } = cacheAt();
    const entries = Array.from({ length: 150 }, (_, n) => ({
      identifier: `e${n}`,
      type: n < 120 ? "application/a2a+json" : SERVER_CARD_MEDIA_TYPE,
      url: `https://x.test/${n}`,
    }));
    const { fetchFn } = queuedFetch(
      () =>
        new Response(JSON.stringify({ specVersion: "1.0", entries }), {
          headers: { "content-type": AI_CATALOG_MEDIA_TYPE },
        }),
    );
    const load = await cache.loadAICatalog(CATALOG_URL, { fetch: fetchFn });
    expect(load.status === "found" && load.catalog.entries).toHaveLength(150);
  });
});

describe("ServerCardCache deadline (#3388)", () => {
  /** A card answer whose body never ends; records whether it was torn down. */
  function endlessCard() {
    const seen: { signal?: AbortSignal } = {};
    const fetchFn = vi.fn(
      async (_input: RequestInfo | URL, init?: RequestInit) => {
        seen.signal = init?.signal ?? undefined;
        return new Response(new ReadableStream<Uint8Array>(), {
          headers: { "content-type": SERVER_CARD_MEDIA_TYPE },
        });
      },
    );
    return { fetchFn, seen };
  }

  /** A fetch that never answers and ignores its signal. */
  function deafFetch() {
    return vi.fn(() => new Promise<Response>(() => {}));
  }

  it("uses a 10 s bound by default, shared with the hosting checks", () => {
    expect(DISCOVERY_REQUEST_TIMEOUT_MS).toBe(10_000);
  });

  it("fails a body that never ends, aborts its request, and caches nothing", async () => {
    vi.useFakeTimers();
    try {
      const cache = new ServerCardCache(() => 0, 50);
      const endless = endlessCard();
      const load = cache.loadServerCard(CARD_URL, { fetch: endless.fetchFn });
      const settled = expect(load).rejects.toMatchObject({
        name: "ServerCardError",
        code: "network-error",
        url: CARD_URL,
        message: `${CARD_URL} did not finish answering within 0.05 s`,
      });
      await vi.advanceTimersByTimeAsync(50);
      await settled;
      expect(endless.seen.signal?.aborted).toBe(true);
      // Nothing was kept: the next load asks the host again.
      const { fetchFn } = queuedFetch(card());
      await expect(
        cache.loadServerCard(CARD_URL, { fetch: fetchFn }),
      ).resolves.toMatchObject({ status: "found", fromCache: false });
      expect(fetchFn).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it("aborts the request when it refuses a response it never read", async () => {
    // Another reader of the response (the fetch tracker's cloned branch)
    // must not be left waiting on a body that never ends.
    const seen: { signal?: AbortSignal } = {};
    const fetchFn = vi.fn(
      async (_input: RequestInfo | URL, init?: RequestInit) => {
        seen.signal = init?.signal ?? undefined;
        return new Response(new ReadableStream<Uint8Array>(), {
          headers: { "content-type": "text/html" },
        });
      },
    );
    const cache = new ServerCardCache(() => 0, 60_000);
    await expect(
      cache.loadServerCard(CARD_URL, { fetch: fetchFn }),
    ).rejects.toMatchObject({ code: "invalid-media-type" });
    expect(seen.signal?.aborted).toBe(true);
  });

  it("does not abort the request of a load that succeeds", async () => {
    const seen: { signal?: AbortSignal } = {};
    const answer = card();
    const fetchFn = vi.fn(
      async (_input: RequestInfo | URL, init?: RequestInit) => {
        seen.signal = init?.signal ?? undefined;
        return answer();
      },
    );
    const cache = new ServerCardCache(() => 0, 60_000);
    await cache.loadServerCard(CARD_URL, { fetch: fetchFn });
    expect(seen.signal?.aborted).toBe(false);
  });

  it("settles even when the fetch ignores its signal", async () => {
    vi.useFakeTimers();
    try {
      const cache = new ServerCardCache(() => 0, 50);
      const load = cache.loadAICatalog(CATALOG_URL, { fetch: deafFetch() });
      const settled = expect(load).rejects.toMatchObject({
        code: "network-error",
      });
      await vi.advanceTimersByTimeAsync(50);
      await settled;
    } finally {
      vi.useRealTimers();
    }
  });

  it("rejects every waiter of a shared load that times out, and starts afresh after", async () => {
    vi.useFakeTimers();
    try {
      const cache = new ServerCardCache(() => 0, 50);
      const deaf = deafFetch();
      const first = cache.loadServerCard(CARD_URL, { fetch: deaf });
      const second = cache.loadServerCard(CARD_URL, { fetch: deaf });
      const both = Promise.allSettled([first, second]);
      await vi.advanceTimersByTimeAsync(50);
      const [a, b] = await both;
      expect(deaf).toHaveBeenCalledTimes(1);
      expect(a.status === "rejected" && a.reason).toBeInstanceOf(
        ServerCardError,
      );
      // The same request, so the same error, not two different outcomes.
      expect(b.status === "rejected" && b.reason).toBe(
        a.status === "rejected" && a.reason,
      );
      const { fetchFn } = queuedFetch(card());
      await expect(
        cache.loadServerCard(CARD_URL, { fetch: fetchFn }),
      ).resolves.toMatchObject({ status: "found" });
    } finally {
      vi.useRealTimers();
    }
  });

  it("lets a Refresh started during a stalled shared load answer, and keeps its entry", async () => {
    vi.useFakeTimers();
    try {
      const cache = new ServerCardCache(() => 0, 50);
      const stalled = cache.loadServerCard(CARD_URL, { fetch: deafFetch() });
      const stalledSettled = expect(stalled).rejects.toMatchObject({
        code: "network-error",
      });
      const { fetchFn } = queuedFetch(
        card({ "cache-control": "max-age=3600" }),
      );
      await expect(
        cache.loadServerCard(CARD_URL, { fetch: fetchFn }, { refresh: true }),
      ).resolves.toMatchObject({ status: "found", fromCache: false });
      await vi.advanceTimersByTimeAsync(50);
      await stalledSettled;
      // The older load's timeout neither replaced nor evicted the Refresh.
      await expect(
        cache.loadServerCard(CARD_URL, { fetch: deafFetch() }),
      ).resolves.toMatchObject({ status: "found", fromCache: true });
    } finally {
      vi.useRealTimers();
    }
  });

  it("rejects with the caller's reason when the caller aborts a stalled body", async () => {
    const cache = new ServerCardCache(() => 0, 60_000);
    const endless = endlessCard();
    const controller = new AbortController();
    const load = cache.loadServerCard(CARD_URL, {
      fetch: endless.fetchFn,
      signal: controller.signal,
    });
    await vi.waitFor(() => expect(endless.fetchFn).toHaveBeenCalled());
    const reason = new Error("closed");
    controller.abort(reason);
    await expect(load).rejects.toBe(reason);
    expect(endless.seen.signal?.aborted).toBe(true);
  });

  it("rejects at once with the reason of an already-aborted signal", async () => {
    const cache = new ServerCardCache(() => 0, 60_000);
    const reason = new Error("gone");
    const deaf = deafFetch();
    await expect(
      cache.loadServerCard(CARD_URL, {
        fetch: deaf,
        signal: AbortSignal.abort(reason),
      }),
    ).rejects.toBe(reason);
  });

  it("leaves no timer behind once a load succeeds", async () => {
    vi.useFakeTimers();
    try {
      const cache = new ServerCardCache(() => 0, 50);
      const { fetchFn } = queuedFetch(card());
      await cache.loadServerCard(CARD_URL, { fetch: fetchFn });
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("serverCardCache", () => {
  it("is one shared instance", () => {
    expect(serverCardCache).toBeInstanceOf(ServerCardCache);
  });
});
