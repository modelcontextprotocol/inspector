import { describe, it, expect, vi } from "vitest";
import {
  formatHostingCheckSummary,
  hostingChecksFailed,
  parseHostingCheckTarget,
  runHostingChecks,
  type BrowserCorsProbe,
  type HostingCheck,
  type HostingCheckReport,
} from "@inspector/core/extension/server-card/checks.js";
import {
  AI_CATALOG_MEDIA_TYPE,
  SERVER_CARD_MEDIA_TYPE,
  SERVER_CARD_SCHEMA_URL,
} from "@inspector/core/extension/server-card/constants.js";
import { FetchTargetError } from "@inspector/core/auth/fetchRefusal.js";

const CARD = {
  $schema: SERVER_CARD_SCHEMA_URL,
  name: "example-org/weather",
  version: "1.0.0",
  description: "Weather data.",
};
const CARD_URL = "https://x.test/mcp/server-card";
const CATALOG_URL = "https://x.test/.well-known/ai-catalog.json";
const ETAG = '"a1b2c3"';

const GOOD_CORS: Record<string, string> = {
  "access-control-allow-origin": "*",
  "access-control-expose-headers": "ETag",
};
const GOOD_PREFLIGHT: Record<string, string> = {
  "access-control-allow-origin": "*",
  "access-control-allow-methods": "GET, OPTIONS",
  "access-control-allow-headers": "Content-Type, If-None-Match",
};

interface Route {
  /** Answer to a plain or Origin GET. */
  get?: () => Response;
  /** Answer to the OPTIONS preflight. */
  options?: () => Response;
  /** Answer to an If-None-Match GET. */
  revalidate?: () => Response;
}

/** A host serving `routes` by URL; every request is recorded. */
function fakeHost(routes: Record<string, Route>) {
  const calls: { url: string; method: string; headers: Headers }[] = [];
  const fetchFn = vi.fn<typeof fetch>(
    async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const method = init?.method ?? "GET";
      const headers = new Headers(init?.headers);
      calls.push({ url, method, headers });
      const route = routes[url];
      if (route === undefined) return new Response(null, { status: 404 });
      if (method === "OPTIONS") {
        return route.options?.() ?? new Response(null, { status: 405 });
      }
      if (headers.has("if-none-match") && route.revalidate) {
        return route.revalidate();
      }
      return route.get?.() ?? new Response(null, { status: 404 });
    },
  );
  return { fetchFn, calls };
}

function json(
  body: unknown,
  headers: Record<string, string> = {},
  status = 200,
): () => Response {
  return () =>
    new Response(JSON.stringify(body), {
      status,
      headers: {
        "content-type": SERVER_CARD_MEDIA_TYPE,
        "cache-control": "public, max-age=3600",
        etag: ETAG,
        ...GOOD_CORS,
        ...headers,
      },
    });
}

function empty(status: number, headers: Record<string, string> = {}) {
  return () => new Response(null, { status, headers });
}

/** A well-hosted card at `url`. */
function goodRoute(body: unknown = CARD): Route {
  return {
    get: json(body),
    options: empty(204, GOOD_PREFLIGHT),
    revalidate: empty(304, { etag: ETAG }),
  };
}

function find(
  report: HostingCheckReport,
  group: HostingCheck["group"],
  id: string,
): HostingCheck {
  const found = report.checks.find((c) => c.group === group && c.id === id);
  if (found === undefined) throw new Error(`no ${group}/${id} check`);
  return found;
}

describe("parseHostingCheckTarget", () => {
  it("reads a URL as a card and a well-known catalog URL as a catalog", () => {
    expect(parseHostingCheckTarget(` ${CARD_URL} `)).toEqual({
      kind: "card",
      url: CARD_URL,
    });
    expect(
      parseHostingCheckTarget(
        "http://localhost:3000/.well-known/ai-catalog.json",
      ),
    ).toEqual({
      kind: "catalog",
      url: "http://localhost:3000/.well-known/ai-catalog.json",
    });
  });

  it("reads a bare host as a domain, looked up over HTTPS", () => {
    expect(parseHostingCheckTarget("example.com:8443")).toEqual({
      kind: "catalog",
      url: "https://example.com:8443/.well-known/ai-catalog.json",
    });
  });

  it("refuses a non-http scheme, a bad URL and a non-host", () => {
    expect(() => parseHostingCheckTarget("ftp://x.test/card")).toThrow(
      /Only http and https/,
    );
    expect(() => parseHostingCheckTarget("https://[bad")).toThrow(
      /Not a valid URL/,
    );
    expect(() => parseHostingCheckTarget("not a host")).toThrow(
      /Not a URL or a domain/,
    );
    expect(() => parseHostingCheckTarget("")).toThrow(/Not a URL or a domain/);
    expect(() => parseHostingCheckTarget("[::1")).toThrow(
      /Not a URL or a domain/,
    );
  });
});

describe("runHostingChecks: a well-hosted card", () => {
  it("passes every group and lists each request", async () => {
    const { fetchFn, calls } = fakeHost({ [CARD_URL]: goodRoute() });
    const report = await runHostingChecks(CARD_URL, { fetch: fetchFn });

    expect(report.kind).toBe("card");
    expect(report.checks.filter((c) => c.status === "fail")).toEqual([]);
    expect(report.summary).toEqual({ pass: 13, warn: 0, fail: 0, skip: 1 });
    expect(find(report, "consistency", "compare").detail).toMatch(/Connect/);
    expect(hostingChecksFailed(report)).toBe(false);
    expect(report.requests.map((r) => [r.purpose, r.method, r.status])).toEqual(
      [
        ["Plain GET", "GET", 200],
        ["CORS preflight", "OPTIONS", 204],
        ["GET with Origin", "GET", 200],
        ["Revalidate", "GET", 304],
      ],
    );
    const preflight = calls.find((c) => c.method === "OPTIONS");
    expect(preflight?.headers.get("access-control-request-headers")).toBe(
      "content-type, if-none-match",
    );
    expect(preflight?.headers.get("origin")).toBe("https://inspector.invalid");
    expect(calls[0]?.headers.get("origin")).toBeNull();
    expect(calls[0]?.headers.get("accept")).toBe(SERVER_CARD_MEDIA_TYPE);
    // Grades taken from #605 rather than discovery.md say so.
    expect(find(report, "caching", "cacheControl").source).toBe(
      "conformance-605",
    );
    expect(find(report, "document", "https").source).toBe("discovery");
  });

  it("uses a custom Origin and reports a refusal through onRefusal", async () => {
    const onRefusal = vi.fn();
    const fetchFn = vi.fn<typeof fetch>(async () => {
      throw new FetchTargetError("refused: link-local", CARD_URL);
    });
    const report = await runHostingChecks(CARD_URL, {
      fetch: fetchFn,
      onRefusal,
      origin: "https://elsewhere.test",
    });
    expect(onRefusal).toHaveBeenCalled();
    expect(find(report, "document", "reachable")).toMatchObject({
      status: "fail",
      detail: "refused: link-local",
    });
    expect(find(report, "corsGet", "allowOrigin").detail).toBe(
      "The document could not be fetched",
    );
    expect(report.requests[0]?.error).toBe("refused: link-local");
  });

  it("accepts an origin echo on the preflight and Expose-Headers: *", async () => {
    const { fetchFn } = fakeHost({
      [CARD_URL]: {
        get: json(CARD, { "access-control-expose-headers": "*" }),
        options: empty(200, {
          ...GOOD_PREFLIGHT,
          "access-control-allow-origin": "https://inspector.invalid",
          "access-control-allow-methods": "*",
          "access-control-allow-headers": "*",
        }),
        revalidate: empty(304),
      },
    });
    const report = await runHostingChecks(CARD_URL, { fetch: fetchFn });
    expect(report.summary.fail).toBe(0);
    expect(find(report, "corsGet", "exposeHeaders").status).toBe("pass");
  });

  it("requires * on the GET, where an origin echo is not enough", async () => {
    const { fetchFn } = fakeHost({
      [CARD_URL]: {
        ...goodRoute(),
        get: json(CARD, {
          "access-control-allow-origin": "https://inspector.invalid",
        }),
      },
    });
    const report = await runHostingChecks(CARD_URL, { fetch: fetchFn });
    expect(find(report, "corsGet", "allowOrigin")).toMatchObject({
      status: "fail",
      detail: "Access-Control-Allow-Origin is https://inspector.invalid, not *",
    });
  });
});

/** Bodies whose `cancel()` was called, across a describe block. */
const cancelled: Response[] = [];

/** Records `response` in {@link cancelled} when its body is cancelled. */
function trackCancel(response: Response): Response {
  const body = response.body;
  if (body !== null) {
    const cancel = body.cancel.bind(body);
    vi.spyOn(body, "cancel").mockImplementation((reason) => {
      cancelled.push(response);
      return cancel(reason);
    });
  }
  return response;
}

describe("runHostingChecks: Reachable", () => {
  it.each([400, 404, 405, 406, 410])(
    "treats %i as no card offered and skips everything else",
    async (code) => {
      const { fetchFn, calls } = fakeHost({
        [CARD_URL]: { get: empty(code) },
      });
      const report = await runHostingChecks(CARD_URL, { fetch: fetchFn });
      expect(find(report, "document", "reachable")).toMatchObject({
        status: "skip",
        source: "conformance-605",
      });
      expect(report.checks.every((c) => c.status === "skip")).toBe(true);
      expect(report.checks).toHaveLength(14);
      expect(calls).toHaveLength(1);
    },
  );

  it("fails another error status", async () => {
    const { fetchFn } = fakeHost({ [CARD_URL]: { get: empty(500) } });
    const report = await runHostingChecks(CARD_URL, { fetch: fetchFn });
    expect(find(report, "document", "reachable")).toMatchObject({
      status: "fail",
      detail: "Answered 500",
    });
    expect(report.summary).toEqual({ pass: 0, warn: 0, fail: 1, skip: 13 });
  });

  it("follows a same-origin redirect and says so", async () => {
    const moved = "https://x.test/cards/weather.json";
    const { fetchFn } = fakeHost({
      [CARD_URL]: {
        get: empty(302, { location: "/cards/weather.json", ...GOOD_CORS }),
        options: empty(204, GOOD_PREFLIGHT),
      },
      [moved]: goodRoute(),
    });
    const report = await runHostingChecks(CARD_URL, { fetch: fetchFn });
    expect(find(report, "document", "reachable").detail).toContain(moved);
    expect(report.summary.fail).toBe(0);
  });

  it("fails Allow-Origin on a redirect hop that lacks it, and drains the hop", async () => {
    const moved = "https://x.test/cards/weather.json";
    const hops: Response[] = [];
    const before = cancelled.length;
    const { fetchFn } = fakeHost({
      [CARD_URL]: {
        get: () => {
          const hop = new Response("moved", {
            status: 302,
            headers: { location: "/cards/weather.json" },
          });
          hops.push(hop);
          return trackCancel(hop);
        },
        options: empty(204, GOOD_PREFLIGHT),
      },
      [moved]: goodRoute(),
    });
    const report = await runHostingChecks(CARD_URL, { fetch: fetchFn });
    expect(find(report, "corsGet", "allowOrigin")).toMatchObject({
      status: "fail",
      detail: `Missing Access-Control-Allow-Origin on ${CARD_URL} (every response of the redirect chain needs it), so browser clients can't read the card`,
    });
    expect(hops.length).toBeGreaterThan(0);
    expect(cancelled.length - before).toBe(hops.length);
  });

  it("drains the body of a status it does not read", async () => {
    const before = cancelled.length;
    const { fetchFn } = fakeHost({
      [CARD_URL]: {
        get: () => trackCancel(new Response("oops", { status: 500 })),
      },
    });
    await runHostingChecks(CARD_URL, { fetch: fetchFn });
    expect(cancelled.length).toBe(before + 1);
  });

  it("fails Reachable when the body breaks off mid-read", async () => {
    const broken = () =>
      new Response(
        new ReadableStream({
          pull(controller) {
            controller.error(new Error("connection reset"));
          },
        }),
        { status: 200 },
      );
    const { fetchFn } = fakeHost({ [CARD_URL]: { get: broken } });
    const report = await runHostingChecks(CARD_URL, { fetch: fetchFn });
    expect(find(report, "document", "reachable")).toMatchObject({
      status: "fail",
      detail: "The body could not be read: connection reset",
    });
    expect(find(report, "document", "schema").detail).toBe(
      "The document could not be read",
    );
  });

  it("propagates an abort that breaks off the body", async () => {
    const controller = new AbortController();
    const fetchFn = vi.fn<typeof fetch>(
      async () =>
        new Response(
          new ReadableStream({
            pull(stream) {
              controller.abort(new Error("cancelled"));
              stream.error(new Error("aborted mid-body"));
            },
          }),
          { status: 200 },
        ),
    );
    await expect(
      runHostingChecks(CARD_URL, { fetch: fetchFn, signal: controller.signal }),
    ).rejects.toThrow("aborted mid-body");
  });

  it("fails a cross-origin redirect and skips the rest", async () => {
    const { fetchFn } = fakeHost({
      [CARD_URL]: {
        get: empty(301, { location: "https://other.test/card" }),
      },
    });
    const report = await runHostingChecks(CARD_URL, { fetch: fetchFn });
    expect(find(report, "document", "reachable")).toMatchObject({
      status: "fail",
    });
    expect(find(report, "document", "reachable").detail).toMatch(
      /another origin \(https:\/\/other\.test\/card\)/,
    );
    expect(find(report, "document", "schema").detail).toBe(
      "The document is served from another origin",
    );
  });

  it("fails a redirect with no Location, a bad Location and a loop", async () => {
    const cases: [Route, RegExp][] = [
      [{ get: empty(307) }, /no Location header/],
      [{ get: empty(308, { location: "http://[bad" }) }, /Unusable Location/],
      [{ get: empty(302, { location: CARD_URL }) }, /More than 3 redirects/],
    ];
    for (const [route, detail] of cases) {
      const { fetchFn } = fakeHost({ [CARD_URL]: route });
      const report = await runHostingChecks(CARD_URL, { fetch: fetchFn });
      expect(find(report, "document", "reachable").detail).toMatch(detail);
    }
  });

  it("fails a body over the size cap", async () => {
    const big = "x".repeat(1_048_577);
    const { fetchFn } = fakeHost({
      [CARD_URL]: { get: () => new Response(big, { status: 200 }) },
    });
    const report = await runHostingChecks(CARD_URL, { fetch: fetchFn });
    expect(find(report, "document", "reachable").detail).toMatch(/exceeds/);
  });

  it("reads a body-less 2xx and fails its schema", async () => {
    const response = new Response(null, { status: 200 });
    const { fetchFn } = fakeHost({
      [CARD_URL]: { get: () => response, options: empty(204, GOOD_PREFLIGHT) },
    });
    const report = await runHostingChecks(CARD_URL, { fetch: fetchFn });
    expect(find(report, "document", "schema").detail).toBe(
      "The body is not JSON",
    );
  });

  it("propagates an abort rather than grading it", async () => {
    const controller = new AbortController();
    controller.abort(new Error("cancelled"));
    const fetchFn = vi.fn<typeof fetch>(async () => {
      throw new Error("aborted");
    });
    await expect(
      runHostingChecks(CARD_URL, {
        fetch: fetchFn,
        signal: controller.signal,
      }),
    ).rejects.toThrow("aborted");
  });

  it("fails a request whose body never finishes once its deadline passes", async () => {
    const fetchFn = vi.fn<typeof fetch>(
      async (_input, init) =>
        new Response(
          new ReadableStream<Uint8Array>({
            start(controller) {
              controller.enqueue(new TextEncoder().encode("{"));
              init?.signal?.addEventListener("abort", () =>
                controller.error(init.signal?.reason),
              );
            },
          }),
          { status: 200 },
        ),
    );
    const report = await runHostingChecks(CARD_URL, {
      fetch: fetchFn,
      requestTimeoutMs: 20.4,
    });
    expect(find(report, "document", "reachable")).toMatchObject({
      status: "fail",
      detail: "The body could not be read: No complete answer within 20 ms",
    });
  });

  it("fails a request that never answers, and the browser probe likewise", async () => {
    const hang = (_input: RequestInfo | URL, init?: RequestInit) =>
      new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () =>
          reject(init.signal?.reason),
        );
      });
    const silent = await runHostingChecks(CARD_URL, {
      fetch: vi.fn<typeof fetch>(hang),
      requestTimeoutMs: 20,
    });
    expect(find(silent, "document", "reachable").detail).toBe(
      "No complete answer within 20 ms",
    );

    const { fetchFn } = fakeHost({ [CARD_URL]: goodRoute() });
    const probed = await runHostingChecks(CARD_URL, {
      fetch: fetchFn,
      requestTimeoutMs: 20,
      browserProbe: (url, accept, signal) =>
        hang(url, { signal, headers: { Accept: accept } }).then(() => ({
          readable: true as const,
          etagVisible: true,
        })),
    });
    expect(find(probed, "corsBrowser", "readable")).toMatchObject({
      status: "fail",
      detail: "No complete answer within 20 ms",
    });
  });

  it("reports a thrown non-Error as text", async () => {
    const fetchFn = vi.fn<typeof fetch>(async () => {
      throw "socket hang up";
    });
    const report = await runHostingChecks(CARD_URL, { fetch: fetchFn });
    expect(find(report, "document", "reachable").detail).toBe("socket hang up");
  });
});

describe("runHostingChecks: Document", () => {
  it("fails a schema-invalid card, listing at most five errors", async () => {
    const { fetchFn } = fakeHost({
      [CARD_URL]: goodRoute({
        $schema: "https://example.test/wrong",
        name: "x",
        version: "^1.0.0",
        description: "",
        websiteUrl: "not a url",
        remotes: "nope",
        title: "",
      }),
    });
    const report = await runHostingChecks(CARD_URL, {
      fetch: fetchFn,
      compare: () => [],
    });
    const schema = find(report, "document", "schema");
    expect(schema.status).toBe("fail");
    expect(schema.detail).toMatch(/and \d+ more$/);
    expect(find(report, "consistency", "compare").detail).toBe(
      "The card did not validate",
    );
  });

  it("names a top-level schema error without a path", async () => {
    const { fetchFn } = fakeHost({ [CARD_URL]: goodRoute([1, 2]) });
    const report = await runHostingChecks(CARD_URL, { fetch: fetchFn });
    expect(find(report, "document", "schema").detail).not.toMatch(/^:/);
  });

  it("warns on a card with no $schema", async () => {
    const { $schema: _omit, ...noSchema } = CARD;
    void _omit;
    const { fetchFn } = fakeHost({ [CARD_URL]: goodRoute(noSchema) });
    const report = await runHostingChecks(CARD_URL, { fetch: fetchFn });
    expect(find(report, "document", "schema")).toMatchObject({
      status: "warn",
    });
  });

  it("fails a non-JSON body", async () => {
    const { fetchFn } = fakeHost({
      [CARD_URL]: {
        get: () => new Response("<html>", { status: 200 }),
        options: empty(204, GOOD_PREFLIGHT),
      },
    });
    const report = await runHostingChecks(CARD_URL, { fetch: fetchFn });
    expect(find(report, "document", "schema").detail).toBe(
      "The body is not JSON",
    );
  });

  it("warns on a wrong or missing media type and on plain HTTP", async () => {
    const httpUrl = "http://localhost:3000/mcp/server-card";
    const { fetchFn } = fakeHost({
      [CARD_URL]: {
        ...goodRoute(),
        get: json(CARD, { "content-type": "application/json; charset=utf-8" }),
      },
      [httpUrl]: {
        ...goodRoute(),
        get: () =>
          new Response(JSON.stringify(CARD), {
            status: 200,
            headers: GOOD_CORS,
          }),
      },
    });
    const wrong = await runHostingChecks(CARD_URL, { fetch: fetchFn });
    expect(find(wrong, "document", "mediaType").detail).toBe(
      `Content-Type is application/json; expected ${SERVER_CARD_MEDIA_TYPE}`,
    );
    const local = await runHostingChecks(httpUrl, { fetch: fetchFn });
    // A Response with a string body defaults to text/plain.
    expect(find(local, "document", "mediaType").status).toBe("warn");
    expect(find(local, "document", "https")).toMatchObject({
      status: "warn",
      detail: "Served over plain HTTP: local development only",
    });
  });

  it("warns when there is no Content-Type at all", async () => {
    const body = new TextEncoder().encode(JSON.stringify(CARD));
    const { fetchFn } = fakeHost({
      [CARD_URL]: {
        ...goodRoute(),
        get: () => {
          const response = new Response(body, { status: 200 });
          response.headers.delete("content-type");
          return response;
        },
      },
    });
    const report = await runHostingChecks(CARD_URL, { fetch: fetchFn });
    expect(find(report, "document", "mediaType").detail).toMatch(
      /^No Content-Type/,
    );
  });
});

describe("runHostingChecks: CORS", () => {
  it("fails a preflight with no CORS headers at all", async () => {
    const { fetchFn } = fakeHost({
      [CARD_URL]: { ...goodRoute(), options: empty(404) },
    });
    const report = await runHostingChecks(CARD_URL, { fetch: fetchFn });
    expect(find(report, "corsPreflight", "status").detail).toMatch(
      /Answered 404/,
    );
    expect(find(report, "corsPreflight", "allowOrigin").detail).toBe(
      "Missing Access-Control-Allow-Origin",
    );
    expect(find(report, "corsPreflight", "allowMethods").detail).toBe(
      "Missing Access-Control-Allow-Methods",
    );
    expect(find(report, "corsPreflight", "allowHeaders").detail).toBe(
      "Missing Access-Control-Allow-Headers",
    );
  });

  it("names a wrong origin, a missing GET and a missing header", async () => {
    const { fetchFn } = fakeHost({
      [CARD_URL]: {
        ...goodRoute(),
        get: json(CARD, {
          "access-control-allow-origin": "https://a.test",
          "access-control-expose-headers": "Content-Length",
        }),
        options: empty(204, {
          "access-control-allow-origin": "https://a.test",
          "access-control-allow-methods": "POST",
          "access-control-allow-headers": "content-type",
        }),
      },
    });
    const report = await runHostingChecks(CARD_URL, { fetch: fetchFn });
    expect(find(report, "corsPreflight", "allowOrigin").detail).toMatch(
      /is https:\/\/a\.test, which does not allow/,
    );
    expect(find(report, "corsPreflight", "allowMethods").detail).toMatch(
      /does not include GET/,
    );
    expect(find(report, "corsPreflight", "allowHeaders").detail).toBe(
      "Access-Control-Allow-Headers is missing if-none-match",
    );
    expect(find(report, "corsGet", "allowOrigin").detail).toBe(
      "Access-Control-Allow-Origin is https://a.test, not *",
    );
    expect(find(report, "corsGet", "exposeHeaders")).toMatchObject({
      status: "fail",
      detail: "Missing ETag, so browser clients can't revalidate",
    });
  });

  it("fails the GET group when the Origin GET has no CORS headers", async () => {
    const { fetchFn } = fakeHost({
      [CARD_URL]: {
        ...goodRoute(),
        get: () =>
          new Response(JSON.stringify(CARD), {
            status: 200,
            headers: { "content-type": SERVER_CARD_MEDIA_TYPE },
          }),
      },
    });
    const report = await runHostingChecks(CARD_URL, { fetch: fetchFn });
    expect(find(report, "corsGet", "allowOrigin").detail).toMatch(
      /^Missing Access-Control-Allow-Origin/,
    );
  });

  it("fails the GET group when the Origin GET is not a 2xx", async () => {
    let n = 0;
    const fetchFn = vi.fn<typeof fetch>(async (_input, init) => {
      const origin = new Headers(init?.headers).get("origin");
      if (init?.method === "OPTIONS") return empty(204, GOOD_PREFLIGHT)();
      if (origin !== null) {
        n += 1;
        return empty(403, GOOD_CORS)();
      }
      return json(CARD)();
    });
    const report = await runHostingChecks(CARD_URL, { fetch: fetchFn });
    expect(n).toBe(1);
    for (const id of ["allowOrigin", "exposeHeaders"]) {
      expect(find(report, "corsGet", id)).toMatchObject({
        status: "fail",
        detail: "The GET with Origin answered 403",
      });
    }
  });

  it("fails both backend CORS groups when those requests get no answer", async () => {
    let n = 0;
    const fetchFn = vi.fn<typeof fetch>(async () => {
      n += 1;
      if (n === 1) return json(CARD)();
      throw new Error("reset");
    });
    const report = await runHostingChecks(CARD_URL, { fetch: fetchFn });
    expect(find(report, "corsPreflight", "status").detail).toBe(
      "No answer: reset",
    );
    expect(find(report, "corsGet", "exposeHeaders").detail).toBe(
      "No answer: reset",
    );
    expect(find(report, "caching", "notModified")).toMatchObject({
      status: "warn",
      detail: "No answer: reset",
    });
  });

  it("fails the GET group on a cross-origin redirect of the Origin GET", async () => {
    const fetchFn = vi.fn<typeof fetch>(
      async (_input: RequestInfo | URL, init?: RequestInit) => {
        const headers = new Headers(init?.headers);
        if (init?.method === "OPTIONS") return empty(204, GOOD_PREFLIGHT)();
        if (headers.has("origin")) {
          return empty(302, { location: "https://cdn.test/card" })();
        }
        return json(CARD)();
      },
    );
    const report = await runHostingChecks(CARD_URL, { fetch: fetchFn });
    expect(find(report, "corsGet", "allowOrigin").detail).toBe(
      "Redirected to another origin (https://cdn.test/card)",
    );
  });
});

describe("runHostingChecks: the browser probe", () => {
  it("passes when the page can read the card and its ETag", async () => {
    const { fetchFn } = fakeHost({ [CARD_URL]: goodRoute() });
    const browserProbe = vi.fn(async () => ({
      readable: true as const,
      etagVisible: true,
    }));
    const report = await runHostingChecks(CARD_URL, {
      fetch: fetchFn,
      browserProbe,
    });
    expect(browserProbe).toHaveBeenCalledWith(
      CARD_URL,
      SERVER_CARD_MEDIA_TYPE,
      expect.any(AbortSignal),
    );
    expect(find(report, "corsBrowser", "readable").detail).toContain(
      location.origin,
    );
    expect(find(report, "corsBrowser", "etagVisible").status).toBe("pass");
  });

  it("fails an ETag the page can't read, and skips it with no ETag", async () => {
    const browserProbe = async () => ({
      readable: true as const,
      etagVisible: false,
    });
    const withEtag = fakeHost({ [CARD_URL]: goodRoute() });
    const failing = await runHostingChecks(CARD_URL, {
      fetch: withEtag.fetchFn,
      browserProbe,
    });
    expect(find(failing, "corsBrowser", "etagVisible").status).toBe("fail");

    const noEtag = fakeHost({
      [CARD_URL]: {
        ...goodRoute(),
        get: () =>
          new Response(JSON.stringify(CARD), {
            status: 200,
            headers: {
              "content-type": SERVER_CARD_MEDIA_TYPE,
              ...GOOD_CORS,
            },
          }),
      },
    });
    const skipped = await runHostingChecks(CARD_URL, {
      fetch: noEtag.fetchFn,
      browserProbe,
    });
    expect(find(skipped, "corsBrowser", "etagVisible").status).toBe("skip");
    expect(find(skipped, "caching", "etag").status).toBe("warn");
    expect(find(skipped, "caching", "notModified").status).toBe("skip");
    expect(find(skipped, "caching", "cacheControl").detail).toMatch(
      /^No Cache-Control/,
    );
  });

  it("hands the probe the run's signal, and ends the run when it aborts", async () => {
    const controller = new AbortController();
    const { fetchFn } = fakeHost({ [CARD_URL]: goodRoute() });
    const browserProbe = vi.fn<BrowserCorsProbe>(async () => {
      controller.abort(new Error("cancelled"));
      throw new Error("probe aborted");
    });
    await expect(
      runHostingChecks(CARD_URL, {
        fetch: fetchFn,
        browserProbe,
        signal: controller.signal,
      }),
    ).rejects.toThrow("probe aborted");
    const handed = browserProbe.mock.calls[0]?.[2];
    expect(handed?.aborted).toBe(true);
    expect(handed?.reason).toBe(controller.signal.reason);
  });

  it("fails Readable with the browser's error, thrown or reported", async () => {
    const { fetchFn } = fakeHost({ [CARD_URL]: goodRoute() });
    const reported = await runHostingChecks(CARD_URL, {
      fetch: fetchFn,
      browserProbe: async () => ({ readable: false, error: "CORS blocked" }),
    });
    expect(find(reported, "corsBrowser", "readable").detail).toBe(
      "CORS blocked",
    );
    expect(find(reported, "corsBrowser", "etagVisible").status).toBe("skip");
    const thrown = await runHostingChecks(CARD_URL, {
      fetch: fetchFn,
      browserProbe: async () => {
        throw new TypeError("Failed to fetch");
      },
    });
    expect(find(thrown, "corsBrowser", "readable").detail).toBe(
      "Failed to fetch",
    );
  });

  it("marks the browser rows skipped when the card is unreachable", async () => {
    const { fetchFn } = fakeHost({ [CARD_URL]: { get: empty(404) } });
    const report = await runHostingChecks(CARD_URL, {
      fetch: fetchFn,
      browserProbe: vi.fn(),
    });
    expect(find(report, "corsBrowser", "readable").status).toBe("skip");
  });
});

describe("runHostingChecks: caching", () => {
  it("warns on another Cache-Control and a non-304 revalidation", async () => {
    const { fetchFn } = fakeHost({
      [CARD_URL]: {
        ...goodRoute(),
        get: json(CARD, { "cache-control": "max-age=60" }),
        revalidate: json(CARD),
      },
    });
    const report = await runHostingChecks(CARD_URL, { fetch: fetchFn });
    expect(find(report, "caching", "cacheControl")).toMatchObject({
      status: "warn",
      detail: "Cache-Control is max-age=60; expected public, max-age=3600",
    });
    expect(find(report, "caching", "notModified").detail).toMatch(
      /→ 200; expected 304/,
    );
  });
});

describe("runHostingChecks: consistency", () => {
  it("passes with no differences and warns per difference", async () => {
    const { fetchFn } = fakeHost({ [CARD_URL]: goodRoute() });
    const same = await runHostingChecks(CARD_URL, {
      fetch: fetchFn,
      compare: () => [],
    });
    expect(find(same, "consistency", "compare").status).toBe("pass");
    const compare = vi.fn(() => [
      { label: "Name", detail: "card says a, server says b" },
      { label: "Version", detail: "card says 1, server says 2" },
    ]);
    const differ = await runHostingChecks(CARD_URL, {
      fetch: fetchFn,
      compare,
    });
    expect(compare).toHaveBeenCalledWith(expect.objectContaining(CARD));
    expect(
      differ.checks
        .filter((c) => c.group === "consistency")
        .map((c) => [c.label, c.status]),
    ).toEqual([
      ["Name", "warn"],
      ["Version", "warn"],
    ]);
  });
});

describe("runHostingChecks: an AI Catalog", () => {
  const inlineCard = { ...CARD, name: "example-org/inline" };
  const catalog = {
    specVersion: "1.0",
    entries: [
      {
        identifier: "weather",
        type: SERVER_CARD_MEDIA_TYPE,
        url: "/mcp/server-card",
        displayName: "Weather",
      },
      { identifier: "inline", type: SERVER_CARD_MEDIA_TYPE, data: inlineCard },
      {
        identifier: "broken-inline",
        type: SERVER_CARD_MEDIA_TYPE,
        data: { name: "x" },
      },
      {
        identifier: "missing",
        type: SERVER_CARD_MEDIA_TYPE,
        url: "https://x.test/missing",
      },
      {
        identifier: "bad-url",
        type: SERVER_CARD_MEDIA_TYPE,
        url: "http://[bad",
      },
    ],
  };

  it("checks the catalog's hosting, then every entry", async () => {
    const { fetchFn, calls } = fakeHost({
      [CATALOG_URL]: {
        get: json(catalog, { "content-type": AI_CATALOG_MEDIA_TYPE }),
        options: empty(204, GOOD_PREFLIGHT),
        revalidate: empty(304),
      },
      [CARD_URL]: goodRoute(),
    });
    const report = await runHostingChecks("x.test", { fetch: fetchFn });
    expect(report.kind).toBe("catalog");
    expect(report.url).toBe(CATALOG_URL);
    expect(calls[0]?.headers.get("accept")).toBe(AI_CATALOG_MEDIA_TYPE);
    expect(find(report, "document", "schema").detail).toBe(
      "Valid AI Catalog with 5 entries",
    );
    expect(report.checks.some((c) => c.group === "consistency")).toBe(false);
    const byId = Object.fromEntries(
      (report.entries ?? []).map((e) => [e.identifier, e]),
    );
    expect(byId.weather).toMatchObject({
      carriage: "url",
      displayName: "Weather",
    });
    expect(byId.weather?.report.summary.fail).toBe(0);
    expect(byId.weather?.report.requests).toHaveLength(4);
    expect(byId.inline?.report.checks.map((c) => c.status)).toEqual(["pass"]);
    expect(byId["broken-inline"]?.report.summary.fail).toBe(1);
    expect(byId.missing?.report.checks[0]?.status).toBe("skip");
    expect(byId["bad-url"]?.report.checks[0]?.detail).toMatch(/not a URL/);
    expect(report.summary.fail).toBe(2);
    expect(hostingChecksFailed(report)).toBe(true);
  });

  it("skips entries past the cap", async () => {
    const { fetchFn } = fakeHost({
      [CATALOG_URL]: {
        get: json(catalog, { "content-type": AI_CATALOG_MEDIA_TYPE }),
        options: empty(204, GOOD_PREFLIGHT),
        revalidate: empty(304),
      },
      [CARD_URL]: goodRoute(),
    });
    const report = await runHostingChecks(CATALOG_URL, {
      fetch: fetchFn,
      maxCatalogEntries: 1,
    });
    expect(report.entries?.[1]?.report.checks[0]).toMatchObject({
      status: "skip",
      detail: "Not checked: only the first 1 entries are",
    });
    expect(report.entries?.[1]?.carriage).toBe("inline");
    expect(report.entries?.[3]?.carriage).toBe("url");
  });

  it("treats a 404 catalog as none offered, and fails an invalid one", async () => {
    const none = fakeHost({});
    const missing = await runHostingChecks(CATALOG_URL, {
      fetch: none.fetchFn,
    });
    expect(find(missing, "document", "reachable")).toMatchObject({
      status: "skip",
      source: "discovery",
    });
    expect(missing.entries).toBeUndefined();

    const invalid = fakeHost({
      [CATALOG_URL]: {
        get: json({ entries: "x" }, { "content-type": AI_CATALOG_MEDIA_TYPE }),
        options: empty(204, GOOD_PREFLIGHT),
        revalidate: empty(304),
      },
    });
    const bad = await runHostingChecks(CATALOG_URL, { fetch: invalid.fetchFn });
    expect(find(bad, "document", "schema").status).toBe("fail");
    expect(bad.entries).toBeUndefined();
  });

  it("grades only Server Card entries, and counts only them toward the cap", async () => {
    const mixed = {
      specVersion: "1.0",
      entries: [
        {
          identifier: "agent",
          type: "application/a2a-agent-card+json",
          data: {},
        },
        catalog.entries[1],
      ],
    };
    const { fetchFn } = fakeHost({
      [CATALOG_URL]: {
        get: json(mixed, { "content-type": AI_CATALOG_MEDIA_TYPE }),
        options: empty(204, GOOD_PREFLIGHT),
        revalidate: empty(304),
      },
    });
    const report = await runHostingChecks(CATALOG_URL, {
      fetch: fetchFn,
      maxCatalogEntries: 1,
    });
    expect(report.entries?.map((e) => e.identifier)).toEqual(["inline"]);
    expect(report.entries?.[0]?.report.checks[0]?.status).toBe("pass");
  });

  it("resolves relative entries against the catalog's final URL", async () => {
    const moved = "https://x.test/catalog/index.json";
    const relative = {
      specVersion: "1.0",
      entries: [
        {
          identifier: "weather",
          type: SERVER_CARD_MEDIA_TYPE,
          url: "weather.json",
        },
      ],
    };
    const { fetchFn } = fakeHost({
      [CATALOG_URL]: {
        get: empty(302, { location: "/catalog/index.json", ...GOOD_CORS }),
        options: empty(204, GOOD_PREFLIGHT),
      },
      [moved]: {
        get: json(relative, { "content-type": AI_CATALOG_MEDIA_TYPE }),
        revalidate: empty(304),
      },
      "https://x.test/catalog/weather.json": goodRoute(),
    });
    const report = await runHostingChecks(CATALOG_URL, { fetch: fetchFn });
    expect(report.entries?.[0]?.report.url).toBe(
      "https://x.test/catalog/weather.json",
    );
    expect(report.entries?.[0]?.report.summary.fail).toBe(0);
  });

  it("counts one entry in the singular", async () => {
    const one = { specVersion: "1.0", entries: [catalog.entries[1]] };
    const { fetchFn } = fakeHost({
      [CATALOG_URL]: {
        get: json(one, { "content-type": AI_CATALOG_MEDIA_TYPE }),
        options: empty(204, GOOD_PREFLIGHT),
        revalidate: empty(304),
      },
    });
    const report = await runHostingChecks(CATALOG_URL, { fetch: fetchFn });
    expect(find(report, "document", "schema").detail).toBe(
      "Valid AI Catalog with 1 entry",
    );
  });
});

describe("formatHostingCheckSummary", () => {
  it("joins the non-zero counts", () => {
    expect(
      formatHostingCheckSummary({ pass: 12, warn: 1, fail: 2, skip: 1 }),
    ).toBe("12 passed · 1 warning · 2 failed · 1 skipped");
    expect(
      formatHostingCheckSummary({ pass: 0, warn: 2, fail: 0, skip: 0 }),
    ).toBe("2 warnings");
    expect(
      formatHostingCheckSummary({ pass: 0, warn: 0, fail: 0, skip: 0 }),
    ).toBe("No checks ran");
  });
});
