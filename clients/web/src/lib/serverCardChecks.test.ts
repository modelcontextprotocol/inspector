import { afterEach, describe, it, expect, vi } from "vitest";
import {
  createWebHostingChecksStore,
  probeServerCardFromBrowser,
} from "./serverCardChecks";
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
    const broken = new Response("{}", { status: 200 });
    vi.spyOn(broken, "text").mockImplementation(async () => {
      mid.abort();
      throw new Error("aborted mid-body");
    });
    stubFetch(async () => broken);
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
    const broken = new Response("{}", { status: 200 });
    vi.spyOn(broken, "text").mockRejectedValue(new Error("reset"));
    stubFetch(async () => broken);
    await expect(probeServerCardFromBrowser(URL_, ACCEPT)).resolves.toEqual({
      readable: false,
      error: "The body could not be read: reset",
    });
    const odd = new Response("{}", { status: 200 });
    vi.spyOn(odd, "text").mockRejectedValue("gone");
    stubFetch(async () => odd);
    await expect(
      probeServerCardFromBrowser(URL_, ACCEPT),
    ).resolves.toMatchObject({ error: "The body could not be read: gone" });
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
