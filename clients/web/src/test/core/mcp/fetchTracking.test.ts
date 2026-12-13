import { describe, it, expect, vi } from "vitest";
import {
  CHALLENGE_BODY_MAX_BYTES,
  CHALLENGE_BODY_READ_MS,
  TRACKED_BODY_MAX_BYTES,
  TRUNCATED_BODY_SUFFIX,
  WATCHED_LINE_HEAD_CHARS,
  WITHHELD_TRUNCATED_JSON_BODY,
  WITHHELD_UNMASKABLE_BODY,
  createFetchTracker,
  createLineSplitter,
  findHeader,
  redactSensitiveHeaders,
  redactBody,
  redactUrlQuery,
  redactUrlsInText,
  mapUrlsInText,
  redactFetchRequestEntry,
  REDACTED_HEADER_VALUE,
  REDACTED_VALUE,
} from "@inspector/core/mcp/fetchTracking.js";
import type {
  FetchRequestEntryBase,
  FetchStreamState,
} from "@inspector/core/mcp/types.js";
import { malformed } from "@inspector/core/__tests__/malformed.js";

// The tracker fires `trackRequest` synchronously with an entry whose
// responseBody is always undefined, then reads the body in the background
// and calls `updateResponseBody(id, body)` when done. This helper waits a
// microtask so the background read can complete before assertions.
const flush = () => new Promise((r) => setTimeout(r, 0));

// happy-dom's Headers.forEach preserves the original key casing whereas
// Node's lowercases — normalise in tests so assertions are env-independent.
function lowerKeys(
  headers: Record<string, string> | undefined,
): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(headers ?? {})) out[k.toLowerCase()] = v;
  return out;
}

// Serialize a recorded entry MINUS its volatile `id` for whole-entry
// secret-leak assertions. The tracker mints `id` as
// `${timestamp}-${Math.random().toString(36)…}` (see fetchTracking.ts), so its
// random base36 tail can coincidentally contain a short secret substring (e.g.
// the base36 id `…sw7kshhf0` contains "shh"), which would fail a naive
// `JSON.stringify(entry).not.toContain(secret)` even though redaction worked.
// The `id` is generated independently of any secret and can never legitimately
// carry one, so excluding it keeps the leak check meaningful and deterministic
// while every other (deterministic) field is still checked.
function serializedWithoutId(entry: FetchRequestEntryBase): string {
  // Overwriting `id` with `undefined` drops it from the JSON (stringify omits
  // undefined-valued keys) without an unused destructured binding.
  return JSON.stringify({ ...entry, id: undefined });
}

describe("createFetchTracker", () => {
  it("tracks a successful GET request and emits the response body asynchronously", async () => {
    const baseFetch = vi.fn(
      async () =>
        new Response("hello", {
          status: 200,
          statusText: "OK",
          headers: { "content-type": "text/plain" },
        }),
    );
    const tracked: FetchRequestEntryBase[] = [];
    const bodies: Array<{ id: string; body: string }> = [];
    const fetcher = createFetchTracker(baseFetch as typeof fetch, {
      trackRequest: (entry) => tracked.push(entry),
      updateResponseBody: (id, body) => bodies.push({ id, body }),
    });

    const res = await fetcher("https://example.com/data");
    expect(res.status).toBe(200);
    expect(tracked).toHaveLength(1);
    expect(tracked[0]?.method).toBe("GET");
    expect(tracked[0]?.url).toBe("https://example.com/data");
    expect(tracked[0]?.responseBody).toBeUndefined();
    expect(tracked[0]?.responseStatus).toBe(200);

    await flush();
    expect(bodies).toEqual([{ id: tracked[0]!.id, body: "hello" }]);
  });

  it("accepts URL objects and Request instances as input", async () => {
    const baseFetch = vi.fn(async () => new Response("ok"));
    const tracked: FetchRequestEntryBase[] = [];
    const fetcher = createFetchTracker(baseFetch as typeof fetch, {
      trackRequest: (entry) => tracked.push(entry),
    });

    await fetcher(new URL("https://example.com/foo"));
    await fetcher(
      new Request("https://example.com/bar", {
        method: "POST",
        body: "hello",
        headers: { "x-custom": "yes" },
      }),
    );
    expect(tracked).toHaveLength(2);
    expect(tracked[0]?.url).toBe("https://example.com/foo");
    expect(tracked[1]?.url).toBe("https://example.com/bar");
    expect(tracked[1]?.requestHeaders["x-custom"]).toBe("yes");
    expect(tracked[1]?.requestBody).toBe("hello");
  });

  it("falls back to String() for non-string init bodies and yields undefined when conversion throws", async () => {
    const baseFetch = vi.fn(async () => new Response("ok"));
    const tracked: FetchRequestEntryBase[] = [];
    const fetcher = createFetchTracker(baseFetch as typeof fetch, {
      trackRequest: (entry) => tracked.push(entry),
    });

    const throwingBody = {
      toString() {
        throw new Error("not coercible");
      },
    };
    await fetcher("https://example.com/x", {
      method: "POST",
      body: malformed<BodyInit>(throwingBody),
    });
    expect(tracked[0]?.requestBody).toBeUndefined();
  });

  it("captures the error path when baseFetch throws", async () => {
    const baseFetch = vi.fn(async () => {
      throw new Error("network down");
    });
    const tracked: FetchRequestEntryBase[] = [];
    const fetcher = createFetchTracker(baseFetch as typeof fetch, {
      trackRequest: (entry) => tracked.push(entry),
    });

    await expect(
      fetcher("https://example.com/fail", { method: "POST" }),
    ).rejects.toThrow("network down");
    expect(tracked).toHaveLength(1);
    expect(tracked[0]?.error).toBe("network down");
    expect(tracked[0]?.responseStatus).toBeUndefined();
  });

  it("captures the error path when baseFetch throws a non-Error", async () => {
    const baseFetch = vi.fn(async () => {
      throw "stringly-typed";
    });
    const tracked: FetchRequestEntryBase[] = [];
    const fetcher = createFetchTracker(baseFetch as typeof fetch, {
      trackRequest: (entry) => tracked.push(entry),
    });

    await expect(fetcher("https://example.com/fail")).rejects.toBe(
      "stringly-typed",
    );
    expect(tracked[0]?.error).toBe("stringly-typed");
  });

  it("skips body reading on GET event-stream responses (long-lived stream)", async () => {
    const baseFetch = vi.fn(
      async () =>
        new Response("ignored", {
          headers: { "content-type": "text/event-stream" },
        }),
    );
    const tracked: FetchRequestEntryBase[] = [];
    const bodies: Array<{ id: string; body: string }> = [];
    const fetcher = createFetchTracker(baseFetch as typeof fetch, {
      trackRequest: (entry) => tracked.push(entry),
      updateResponseBody: (id, body) => bodies.push({ id, body }),
    });
    await fetcher("https://example.com/events", { method: "GET" });
    await flush();
    expect(tracked[0]?.responseBody).toBeUndefined();
    expect(bodies).toHaveLength(0);
  });

  it("skips body reading on GET application/x-ndjson responses", async () => {
    const baseFetch = vi.fn(
      async () =>
        new Response("ignored", {
          headers: { "content-type": "application/x-ndjson" },
        }),
    );
    const tracked: FetchRequestEntryBase[] = [];
    const bodies: Array<{ id: string; body: string }> = [];
    const fetcher = createFetchTracker(baseFetch as typeof fetch, {
      trackRequest: (entry) => tracked.push(entry),
      updateResponseBody: (id, body) => bodies.push({ id, body }),
    });
    await fetcher("https://example.com/events", { method: "GET" });
    await flush();
    expect(bodies).toHaveLength(0);
  });

  it("emits the body for a POST event-stream response after the stream closes (bounded)", async () => {
    // Streamable HTTP POST /mcp answers with SSE that closes after the
    // reply. The tracker must NOT block on this read — the transport
    // needs to consume the stream first to drive progress notifications.
    // Body therefore arrives asynchronously via updateResponseBody.
    const sse =
      'event: message\ndata: {"jsonrpc":"2.0","id":1,"result":{"tools":[]}}\n\n';
    const baseFetch = vi.fn(
      async () =>
        new Response(sse, {
          headers: { "content-type": "text/event-stream" },
        }),
    );
    const tracked: FetchRequestEntryBase[] = [];
    const bodies: Array<{ id: string; body: string }> = [];
    const fetcher = createFetchTracker(baseFetch as typeof fetch, {
      trackRequest: (entry) => tracked.push(entry),
      updateResponseBody: (id, body) => bodies.push({ id, body }),
    });
    await fetcher("https://example.com/mcp", { method: "POST" });
    expect(tracked[0]?.responseBody).toBeUndefined();
    await flush();
    expect(bodies).toEqual([{ id: tracked[0]!.id, body: sse }]);
  });

  it("emits the body for a POST /mcp JSON response asynchronously", async () => {
    const baseFetch = vi.fn(
      async () =>
        new Response('{"jsonrpc":"2.0","id":1,"result":{"tools":[]}}', {
          status: 200,
          statusText: "OK",
          headers: { "content-type": "application/json" },
        }),
    );
    const tracked: FetchRequestEntryBase[] = [];
    const bodies: Array<{ id: string; body: string }> = [];
    const fetcher = createFetchTracker(baseFetch as typeof fetch, {
      trackRequest: (entry) => tracked.push(entry),
      updateResponseBody: (id, body) => bodies.push({ id, body }),
    });
    await fetcher("https://example.com/mcp", { method: "POST" });
    expect(tracked[0]?.responseBody).toBeUndefined();
    await flush();
    expect(bodies).toEqual([
      {
        id: tracked[0]!.id,
        body: '{"jsonrpc":"2.0","id":1,"result":{"tools":[]}}',
      },
    ]);
  });

  it("does not block the caller awaiting the response body", async () => {
    // If the body promise hangs forever (simulating a long-lived stream
    // mid-flight), the tracker still has to resolve the outer fetcher
    // promise immediately. Otherwise the transport blocks waiting on us.
    const neverEnding = new ReadableStream({
      start() {
        // Never enqueue, never close — `.text()` on a clone of this would hang.
      },
    });
    const baseFetch = vi.fn(
      async () => new Response(neverEnding, { status: 200 }),
    );
    const tracked: FetchRequestEntryBase[] = [];
    const fetcher = createFetchTracker(baseFetch as typeof fetch, {
      trackRequest: (entry) => tracked.push(entry),
    });
    const res = await fetcher("https://example.com/slow", { method: "POST" });
    expect(res.status).toBe(200);
    expect(tracked).toHaveLength(1);
    expect(tracked[0]?.responseBody).toBeUndefined();
  });

  it("survives a Request whose body cannot be cloned/read", async () => {
    const baseFetch = vi.fn(async () => new Response("ok"));
    const tracked: FetchRequestEntryBase[] = [];
    const fetcher = createFetchTracker(baseFetch as typeof fetch, {
      trackRequest: (entry) => tracked.push(entry),
    });

    const req = new Request("https://example.com/post", {
      method: "POST",
      body: "payload",
    });
    // Force clone() to throw, exercising the inner catch
    Object.defineProperty(req, "clone", {
      value: () => {
        throw new Error("clone failed");
      },
    });
    await fetcher(req);
    expect(tracked[0]?.requestBody).toBeUndefined();
  });

  it("does not call updateResponseBody when response.clone() throws", async () => {
    const tracked: FetchRequestEntryBase[] = [];
    const bodies: Array<{ id: string; body: string }> = [];
    const baseFetch = vi.fn(async () => {
      const r = new Response("body");
      Object.defineProperty(r, "clone", {
        value: () => {
          throw new Error("nope");
        },
      });
      return r;
    });
    const fetcher = createFetchTracker(baseFetch as typeof fetch, {
      trackRequest: (entry) => tracked.push(entry),
      updateResponseBody: (id, body) => bodies.push({ id, body }),
    });
    await fetcher("https://example.com/data");
    await flush();
    expect(tracked[0]?.responseBody).toBeUndefined();
    expect(bodies).toHaveLength(0);
  });

  it("records request headers as sent; the sink copy redacts Authorization and Cookie (#3023)", async () => {
    let outboundInit: RequestInit | undefined;
    const baseFetch = vi.fn(
      async (_input: RequestInfo | URL, init?: RequestInit) => {
        outboundInit = init;
        return new Response("ok");
      },
    );
    const tracked: FetchRequestEntryBase[] = [];
    const fetcher = createFetchTracker(baseFetch as typeof fetch, {
      trackRequest: (entry) => tracked.push(entry),
    });
    await fetcher("https://example.com/mcp", {
      method: "POST",
      headers: {
        Authorization: "Bearer live-access-token",
        cookie: "session=secret",
        "X-Api-Key": "sk-123",
        "x-mcp-remote-auth": "Bearer inspector-backend-token",
        "X-Custom": "kept",
      },
    });
    // The live log keeps the value so the Network tab can reveal it (#3023)…
    expect(lowerKeys(tracked[0]!.requestHeaders)["authorization"]).toBe(
      "Bearer live-access-token",
    );
    // …and the copy every sink writes has it redacted.
    const redacted = redactFetchRequestEntry(tracked[0]!);
    const headers = lowerKeys(redacted.requestHeaders);
    expect(headers["authorization"]).toBe(REDACTED_HEADER_VALUE);
    expect(headers["cookie"]).toBe(REDACTED_HEADER_VALUE);
    expect(headers["x-api-key"]).toBe(REDACTED_HEADER_VALUE);
    expect(headers["x-mcp-remote-auth"]).toBe(REDACTED_HEADER_VALUE);
    expect(headers["x-custom"]).toBe("kept");
    expect(serializedWithoutId(redacted)).not.toContain("live-access-token");
    expect(serializedWithoutId(redacted)).not.toContain("session=secret");
    expect(serializedWithoutId(redacted)).not.toContain(
      "inspector-backend-token",
    );
    // The actual outbound request still carries the live token — redaction is
    // only for the recorded entry.
    expect(new Headers(outboundInit?.headers).get("authorization")).toBe(
      "Bearer live-access-token",
    );
  });

  it("records Authorization on the error path too, redacted in the sink copy", async () => {
    const baseFetch = vi.fn(async () => {
      throw new Error("network down");
    });
    const tracked: FetchRequestEntryBase[] = [];
    const fetcher = createFetchTracker(baseFetch as typeof fetch, {
      trackRequest: (entry) => tracked.push(entry),
    });
    await expect(
      fetcher("https://example.com/fail", {
        headers: { Authorization: "Bearer leaked-on-error" },
      }),
    ).rejects.toThrow("network down");
    expect(lowerKeys(tracked[0]!.requestHeaders)["authorization"]).toBe(
      "Bearer leaked-on-error",
    );
    const redacted = redactFetchRequestEntry(tracked[0]!);
    expect(lowerKeys(redacted.requestHeaders)["authorization"]).toBe(
      REDACTED_HEADER_VALUE,
    );
    expect(serializedWithoutId(redacted)).not.toContain("leaked-on-error");
  });

  it("records response headers as received, redacted in the sink copy", async () => {
    // Set-Cookie is a forbidden response-header name in the Fetch API (the
    // browser strips it from a constructed Response), so exercise the
    // response-side redaction with x-api-key instead — it proves the same
    // wiring without fighting the test environment.
    const baseFetch = vi.fn(
      async () =>
        new Response("ok", {
          headers: {
            "x-api-key": "issued-secret",
            "content-type": "text/plain",
          },
        }),
    );
    const tracked: FetchRequestEntryBase[] = [];
    const fetcher = createFetchTracker(baseFetch as typeof fetch, {
      trackRequest: (entry) => tracked.push(entry),
    });
    await fetcher("https://example.com/login");
    expect(lowerKeys(tracked[0]!.responseHeaders)["x-api-key"]).toBe(
      "issued-secret",
    );
    const redacted = redactFetchRequestEntry(tracked[0]!);
    const responseHeaders = lowerKeys(redacted.responseHeaders);
    expect(responseHeaders["x-api-key"]).toBe(REDACTED_HEADER_VALUE);
    expect(responseHeaders["content-type"]).toBe("text/plain");
    expect(serializedWithoutId(redacted)).not.toContain("issued-secret");
  });

  it("records a form-encoded OAuth token request body whole; the sink copy redacts it", async () => {
    let outboundInit: RequestInit | undefined;
    const baseFetch = vi.fn(
      async (_input: RequestInfo | URL, init?: RequestInit) => {
        outboundInit = init;
        return new Response("ok");
      },
    );
    const tracked: FetchRequestEntryBase[] = [];
    const fetcher = createFetchTracker(baseFetch as typeof fetch, {
      trackRequest: (entry) => tracked.push(entry),
    });
    const liveBody =
      "grant_type=authorization_code&code=secret-auth-code&client_secret=shh&code_verifier=pkce123&client_id=public";
    await fetcher("https://auth.example.com/token", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: liveBody,
    });
    expect(tracked[0]!.requestBody).toBe(liveBody);
    const redacted = redactFetchRequestEntry(tracked[0]!);
    const recorded = new URLSearchParams(redacted.requestBody);
    expect(recorded.get("code")).toBe(REDACTED_VALUE);
    expect(recorded.get("client_secret")).toBe(REDACTED_VALUE);
    expect(recorded.get("code_verifier")).toBe(REDACTED_VALUE);
    expect(recorded.get("grant_type")).toBe("authorization_code");
    expect(recorded.get("client_id")).toBe("public");
    expect(serializedWithoutId(redacted)).not.toContain("secret-auth-code");
    expect(serializedWithoutId(redacted)).not.toContain("shh");
    expect(serializedWithoutId(redacted)).not.toContain("pkce123");
    // The live outbound request body is byte-identical.
    expect(outboundInit?.body).toBe(liveBody);
  });

  it("records a JSON token response body whole; the sink copy redacts it", async () => {
    const baseFetch = vi.fn(
      async () =>
        new Response(
          JSON.stringify({
            access_token: "live-access",
            refresh_token: "live-refresh",
            token_type: "Bearer",
            expires_in: 3600,
          }),
          { headers: { "content-type": "application/json" } },
        ),
    );
    const tracked: FetchRequestEntryBase[] = [];
    const bodies: Array<{ id: string; body: string }> = [];
    const fetcher = createFetchTracker(baseFetch as typeof fetch, {
      trackRequest: (entry) => tracked.push(entry),
      updateResponseBody: (id, body) => bodies.push({ id, body }),
    });
    await fetcher("https://auth.example.com/token", { method: "POST" });
    await flush();
    expect(bodies).toHaveLength(1);
    expect(bodies[0]!.body).toContain("live-access");
    const redacted = redactFetchRequestEntry({
      ...tracked[0]!,
      responseBody: bodies[0]!.body,
    });
    const parsed = JSON.parse(redacted.responseBody!) as Record<
      string,
      unknown
    >;
    expect(parsed.access_token).toBe(REDACTED_VALUE);
    expect(parsed.refresh_token).toBe(REDACTED_VALUE);
    expect(parsed.token_type).toBe("Bearer");
    expect(parsed.expires_in).toBe(3600);
    expect(redacted.responseBody).not.toContain("live-access");
    expect(redacted.responseBody).not.toContain("live-refresh");
  });

  it("redacts a recorded URL's sensitive value that is itself a URL (#2907)", async () => {
    // The Network log redacts the request URL whole (redactUrlQuery), not
    // through the free-text matcher, so a nested scheme never split it.
    const tracked: FetchRequestEntryBase[] = [];
    const fetcher = createFetchTracker(
      vi.fn(async () => new Response("ok")) as typeof fetch,
      { trackRequest: (entry) => tracked.push(entry) },
    );
    await fetcher(
      "https://as.example/token?state=xyz&client_secret=https://secret.example/private",
    );
    expect(tracked[0]!.url).toBe(
      `https://as.example/token?state=xyz&client_secret=${encodeURIComponent(REDACTED_VALUE)}`,
    );
  });

  it("redacts sensitive query params in the recorded URL (success + error paths)", async () => {
    const baseFetch = vi.fn(async () => new Response("ok"));
    const tracked: FetchRequestEntryBase[] = [];
    const fetcher = createFetchTracker(baseFetch as typeof fetch, {
      trackRequest: (entry) => tracked.push(entry),
    });
    await fetcher(
      "https://auth.example.com/callback?state=xyz&code=secret-code&access_token=leaky",
    );
    expect(tracked[0]!.url).toContain("state=xyz");
    expect(tracked[0]!.url).toContain(
      `code=${encodeURIComponent(REDACTED_VALUE)}`,
    );
    expect(tracked[0]!.url).not.toContain("secret-code");
    expect(tracked[0]!.url).not.toContain("leaky");

    const failing = createFetchTracker(
      vi.fn(async () => {
        throw new Error("boom");
      }) as typeof fetch,
      { trackRequest: (entry) => tracked.push(entry) },
    );
    await expect(
      failing("https://auth.example.com/token?refresh_token=leaked-on-error"),
    ).rejects.toThrow("boom");
    expect(tracked[1]!.url).not.toContain("leaked-on-error");
  });

  it("leaves non-sensitive bodies and URLs untouched", async () => {
    const baseFetch = vi.fn(
      async () =>
        new Response('{"tools":[]}', {
          headers: { "content-type": "application/json" },
        }),
    );
    const tracked: FetchRequestEntryBase[] = [];
    const bodies: Array<{ id: string; body: string }> = [];
    const fetcher = createFetchTracker(baseFetch as typeof fetch, {
      trackRequest: (entry) => tracked.push(entry),
      updateResponseBody: (id, body) => bodies.push({ id, body }),
    });
    await fetcher("https://example.com/mcp?page=2", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: '{"method":"tools/list"}',
    });
    await flush();
    expect(tracked[0]!.url).toBe("https://example.com/mcp?page=2");
    expect(tracked[0]!.requestBody).toBe('{"method":"tools/list"}');
    expect(bodies[0]!.body).toBe('{"tools":[]}');
  });

  it("redacts a nested sensitive key in a JSON request body in the sink copy", async () => {
    let outboundInit: RequestInit | undefined;
    const baseFetch = vi.fn(
      async (_input: RequestInfo | URL, init?: RequestInit) => {
        outboundInit = init;
        return new Response("ok");
      },
    );
    const tracked: FetchRequestEntryBase[] = [];
    const fetcher = createFetchTracker(baseFetch as typeof fetch, {
      trackRequest: (entry) => tracked.push(entry),
    });
    const liveBody = JSON.stringify({
      params: { arguments: { access_token: "sekret", page: 2 } },
    });
    await fetcher("https://example.com/mcp", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: liveBody,
    });
    expect(tracked[0]!.requestBody).toBe(liveBody);
    // The sink copy has the nested secret masked; non-sensitive siblings kept.
    const redacted = redactFetchRequestEntry(tracked[0]!);
    expect(JSON.parse(redacted.requestBody!)).toEqual({
      params: { arguments: { access_token: REDACTED_VALUE, page: 2 } },
    });
    expect(serializedWithoutId(redacted)).not.toContain("sekret");
    // The live outbound request body is byte-identical (unredacted).
    expect(outboundInit?.body).toBe(liveBody);
  });

  it("does not throw on a malformed body — logs it as-is", async () => {
    const baseFetch = vi.fn(async () => new Response("ok"));
    const tracked: FetchRequestEntryBase[] = [];
    const fetcher = createFetchTracker(baseFetch as typeof fetch, {
      trackRequest: (entry) => tracked.push(entry),
    });
    const malformed = "{ this is not: valid json ]]";
    await fetcher("https://example.com/x", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: malformed,
    });
    expect(tracked[0]!.requestBody).toBe(malformed);
  });
});

describe("createFetchTracker — 401/403 challenge bodies (#2297)", () => {
  function track(response: Response) {
    const tracked: FetchRequestEntryBase[] = [];
    const updateResponseBody = vi.fn();
    const fetcher = createFetchTracker((async () => response) as typeof fetch, {
      trackRequest: (entry) => tracked.push(entry),
      updateResponseBody,
    });
    return { fetcher, tracked, updateResponseBody };
  }

  it("records the body on the entry itself, before returning", async () => {
    const body = JSON.stringify({ error: "invalid_token" });
    const { fetcher, tracked, updateResponseBody } = track(
      new Response(body, {
        status: 401,
        headers: { "content-type": "application/json" },
      }),
    );

    const res = await fetcher("https://mcp.example/mcp", { method: "POST" });

    expect(tracked).toHaveLength(1);
    expect(tracked[0]?.responseStatus).toBe(401);
    expect(tracked[0]?.responseBody).toBe(body);
    expect(updateResponseBody).not.toHaveBeenCalled();
    // The caller still gets an unread body.
    expect(await res.text()).toBe(body);
  });

  it("does the same for a 403", async () => {
    const { fetcher, tracked } = track(
      new Response("insufficient_scope", { status: 403 }),
    );
    await fetcher("https://mcp.example/mcp", { method: "POST" });
    expect(tracked[0]?.responseBody).toBe("insufficient_scope");
  });

  it("stops at the byte cap and marks the body truncated", async () => {
    const chunk = new Uint8Array(CHALLENGE_BODY_MAX_BYTES / 2).fill(97);
    let pulls = 0;
    const cancel = vi.fn();
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        pulls += 1;
        controller.enqueue(chunk);
      },
      cancel,
    });
    const { fetcher, tracked } = track(new Response(stream, { status: 401 }));

    const res = await fetcher("https://mcp.example/mcp", { method: "POST" });

    const recorded = tracked[0]?.responseBody ?? "";
    expect(recorded.endsWith(TRUNCATED_BODY_SUFFIX)).toBe(true);
    expect(recorded.length - TRUNCATED_BODY_SUFFIX.length).toBe(
      CHALLENGE_BODY_MAX_BYTES,
    );
    // With the clone released, cancelling the caller's branch reaches the source.
    await res.body?.cancel();
    expect(cancel).toHaveBeenCalled();
    expect(pulls).toBeLessThan(10);
  });

  it("gives up on a stalled body at the deadline and releases the source", async () => {
    vi.useFakeTimers();
    try {
      const cancel = vi.fn();
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(new TextEncoder().encode("partial"));
        },
        cancel,
      });
      const { fetcher, tracked } = track(new Response(stream, { status: 401 }));

      const pending = fetcher("https://mcp.example/mcp", { method: "POST" });
      await vi.advanceTimersByTimeAsync(CHALLENGE_BODY_READ_MS);
      const res = await pending;

      expect(tracked[0]?.responseBody).toBe(`partial${TRUNCATED_BODY_SUFFIX}`);
      await res.body?.cancel();
      expect(cancel).toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it("records the entry with no body when the clone cannot be made", async () => {
    const response = new Response("nope", { status: 401 });
    vi.spyOn(response, "clone").mockImplementation(() => {
      throw new Error("clone failed");
    });
    const { fetcher, tracked } = track(response);

    await fetcher("https://mcp.example/mcp", { method: "POST" });

    expect(tracked).toHaveLength(1);
    expect(tracked[0]?.responseStatus).toBe(401);
    expect(tracked[0]?.responseBody).toBeUndefined();
  });

  it("records the entry with no body when the read errors", async () => {
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        controller.error(new Error("socket reset"));
      },
    });
    const { fetcher, tracked } = track(new Response(stream, { status: 401 }));

    await fetcher("https://mcp.example/mcp", { method: "POST" });

    expect(tracked[0]?.responseStatus).toBe(401);
    expect(tracked[0]?.responseBody).toBeUndefined();
  });
});

describe("createFetchTracker — challenge body bounds and redaction (#2297)", () => {
  function trackOne(response: Response) {
    const tracked: FetchRequestEntryBase[] = [];
    const fetcher = createFetchTracker((async () => response) as typeof fetch, {
      trackRequest: (entry) => tracked.push(entry),
    });
    return { fetcher, tracked };
  }

  /** A body that delivers `prefix` and then never ends. */
  function stalledBody(prefix: string): ReadableStream<Uint8Array> {
    return new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode(prefix));
      },
    });
  }

  async function withDeadlineElapsed<T>(run: () => Promise<T>): Promise<T> {
    vi.useFakeTimers();
    try {
      const pending = run();
      await vi.advanceTimersByTimeAsync(CHALLENGE_BODY_READ_MS);
      return await pending;
    } finally {
      vi.useRealTimers();
    }
  }

  it("caps a single chunk larger than the budget at the byte limit", async () => {
    const oversized = new Uint8Array(1024 * 1024).fill(97);
    const { fetcher, tracked } = trackOne(
      new Response(
        new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(oversized);
            controller.close();
          },
        }),
        { status: 401 },
      ),
    );

    await fetcher("https://mcp.example/mcp", { method: "POST" });

    const recorded = tracked[0]?.responseBody ?? "";
    expect(recorded.endsWith(TRUNCATED_BODY_SUFFIX)).toBe(true);
    expect(recorded.length - TRUNCATED_BODY_SUFFIX.length).toBe(
      CHALLENGE_BODY_MAX_BYTES,
    );
  });

  it("records the body of a 401 to a long-lived-stream GET", async () => {
    const { fetcher, tracked } = trackOne(
      new Response("unauthorized", {
        status: 401,
        headers: { "content-type": "text/event-stream" },
      }),
    );

    await fetcher("https://mcp.example/mcp", { method: "GET" });

    expect(tracked[0]?.responseBody).toBe("unauthorized");
  });

  it("withholds a cut-off JSON body rather than logging an unredacted prefix", async () => {
    const { fetcher, tracked } = trackOne(
      new Response(stalledBody('{"access_token":"live-access","token_type'), {
        status: 401,
        headers: { "content-type": "application/json" },
      }),
    );

    await withDeadlineElapsed(() =>
      fetcher("https://mcp.example/token", { method: "POST" }),
    );

    expect(tracked[0]?.responseBody).toBe(WITHHELD_TRUNCATED_JSON_BODY);
    expect(serializedWithoutId(tracked[0]!)).not.toContain("live-access");
  });

  it("withholds a cut-off body that sniffs as JSON with no content-type", async () => {
    const { fetcher, tracked } = trackOne(
      new Response(stalledBody('  [{"refresh_token":"live-refresh"'), {
        status: 403,
      }),
    );

    await withDeadlineElapsed(() =>
      fetcher("https://mcp.example/token", { method: "POST" }),
    );

    expect(tracked[0]?.responseBody).toBe(WITHHELD_TRUNCATED_JSON_BODY);
  });

  it("records a complete JSON challenge body whole, redacted in the sink copy", async () => {
    const { fetcher, tracked } = trackOne(
      new Response(JSON.stringify({ error: "x", access_token: "live" }), {
        status: 401,
        headers: { "content-type": "application/json" },
      }),
    );

    await fetcher("https://mcp.example/token", { method: "POST" });

    expect(tracked[0]?.responseBody).toBe(
      JSON.stringify({ error: "x", access_token: "live" }),
    );
    expect(redactFetchRequestEntry(tracked[0]!).responseBody).toBe(
      JSON.stringify({ error: "x", access_token: REDACTED_VALUE }),
    );
  });

  it("keeps a cut-off form body, which the sink copy still redacts field by field", async () => {
    const { fetcher, tracked } = trackOne(
      new Response(stalledBody("error=invalid&access_token=live&scope=re"), {
        status: 401,
        headers: { "content-type": "application/x-www-form-urlencoded" },
      }),
    );

    await withDeadlineElapsed(() =>
      fetcher("https://mcp.example/token", { method: "POST" }),
    );

    expect(tracked[0]?.responseBody).toContain("access_token=live");
    const recorded = redactFetchRequestEntry(tracked[0]!).responseBody ?? "";
    expect(recorded).not.toContain("live");
    expect(recorded.endsWith(TRUNCATED_BODY_SUFFIX)).toBe(true);
  });
});

describe("createFetchTracker — challenge body cancel rejection (#2297)", () => {
  it("swallows the source's cancel() rejection after stopping early", async () => {
    const chunk = new Uint8Array(CHALLENGE_BODY_MAX_BYTES).fill(97);
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        controller.enqueue(chunk);
      },
      cancel() {
        throw new Error("cancel failed");
      },
    });
    const tracked: FetchRequestEntryBase[] = [];
    const fetcher = createFetchTracker(
      (async () => new Response(stream, { status: 401 })) as typeof fetch,
      { trackRequest: (entry) => tracked.push(entry) },
    );

    const res = await fetcher("https://mcp.example/mcp", { method: "POST" });
    // Cancelling the caller's branch cancels the source, whose rejection then
    // reaches the tracker's own cancel of its clone — which must swallow it.
    await res.body?.cancel().catch(() => undefined);
    await flush();

    expect(tracked[0]?.responseStatus).toBe(401);
    expect(tracked[0]?.responseBody?.endsWith(TRUNCATED_BODY_SUFFIX)).toBe(
      true,
    );
  });
});

describe("createFetchTracker — recorded body cap", () => {
  // An endless body: every pull hands back one 64 KiB chunk of `x`.
  function endlessStream(counter: { pulls: number }) {
    const chunk = new Uint8Array(64 * 1024).fill(120);
    return new ReadableStream<Uint8Array>({
      pull(controller) {
        counter.pulls += 1;
        controller.enqueue(chunk);
      },
    });
  }

  function track(response: Response) {
    const tracked: FetchRequestEntryBase[] = [];
    const bodies: string[] = [];
    const fetcher = createFetchTracker((async () => response) as typeof fetch, {
      trackRequest: (entry) => tracked.push(entry),
      updateResponseBody: (_id, body) => bodies.push(body),
    });
    return { fetcher, tracked, bodies };
  }

  async function settle(bodies: string[]) {
    for (let i = 0; i < 200 && bodies.length === 0; i++) await flush();
  }

  it("records a bounded prefix of an endless POST event stream, marked truncated", async () => {
    const counter = { pulls: 0 };
    const { fetcher, tracked, bodies } = track(
      new Response(endlessStream(counter), {
        headers: { "content-type": "text/event-stream" },
      }),
    );

    const res = await fetcher("https://mcp.example/mcp", { method: "POST" });
    await settle(bodies);

    expect(tracked[0]?.responseBody).toBeUndefined();
    expect(bodies).toHaveLength(1);
    const recorded = bodies[0]!;
    expect(recorded.endsWith(TRUNCATED_BODY_SUFFIX)).toBe(true);
    expect(recorded.length - TRUNCATED_BODY_SUFFIX.length).toBe(
      TRACKED_BODY_MAX_BYTES,
    );

    // Past the cap only the clone is cancelled: with nobody reading the
    // original, the source is no longer pulled, so nothing keeps buffering.
    const pullsAtCap = counter.pulls;
    for (let i = 0; i < 10; i++) await flush();
    expect(counter.pulls - pullsAtCap).toBeLessThanOrEqual(1);

    // …and the caller's stream still flows past the cap.
    const reader = res.body!.getReader();
    let read = 0;
    while (read < TRACKED_BODY_MAX_BYTES * 2) {
      const next = await reader.read();
      expect(next.done).toBe(false);
      read += next.value!.byteLength;
    }
    await reader.cancel();
  });

  it("records a body that ends at the cap intact, without the truncation mark", async () => {
    const body = "x".repeat(TRACKED_BODY_MAX_BYTES);
    const { fetcher, bodies } = track(
      new Response(body, { headers: { "content-type": "text/event-stream" } }),
    );

    const res = await fetcher("https://mcp.example/mcp", { method: "POST" });
    await settle(bodies);

    expect(bodies).toEqual([body]);
    expect(await res.text()).toBe(body);
  });

  it("withholds an over-cap JSON body rather than recording an unredacted prefix", async () => {
    const body = `{"access_token":"live","pad":"${"x".repeat(TRACKED_BODY_MAX_BYTES)}"}`;
    const { fetcher, bodies } = track(
      new Response(body, { headers: { "content-type": "application/json" } }),
    );

    const res = await fetcher("https://mcp.example/token", { method: "POST" });
    await settle(bodies);

    expect(bodies).toEqual([WITHHELD_TRUNCATED_JSON_BODY]);
    expect(await res.text()).toBe(body);
  });

  it("skips an empty chunk rather than counting it", async () => {
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new Uint8Array(0));
        controller.enqueue(new TextEncoder().encode("ok"));
        controller.close();
      },
    });
    const { fetcher, bodies } = track(new Response(stream));

    await fetcher("https://mcp.example/mcp", { method: "POST" });
    await settle(bodies);

    expect(bodies).toEqual(["ok"]);
  });

  it("records nothing when the body errors mid-read", async () => {
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode("partial"));
        controller.error(new Error("reset"));
      },
    });
    const { fetcher, tracked, bodies } = track(
      new Response(stream, {
        headers: { "content-type": "text/event-stream" },
      }),
    );

    const res = await fetcher("https://mcp.example/mcp", { method: "POST" });
    for (let i = 0; i < 10; i++) await flush();

    expect(tracked).toHaveLength(1);
    expect(bodies).toHaveLength(0);
    await res.body?.cancel().catch(() => undefined);
  });

  it("survives an updateResponseBody listener that throws", async () => {
    const updateResponseBody = vi.fn(() => {
      throw new Error("sink closed");
    });
    const fetcher = createFetchTracker(
      (async () => new Response("ok")) as typeof fetch,
      { updateResponseBody },
    );

    const res = await fetcher("https://mcp.example/mcp", { method: "POST" });
    for (let i = 0; i < 10; i++) await flush();

    expect(updateResponseBody).toHaveBeenCalledWith(expect.any(String), "ok");
    expect(await res.text()).toBe("ok");
  });
});

describe("redactUrlQuery", () => {
  it("redacts sensitive params and keeps the path + other params", () => {
    expect(
      redactUrlQuery("https://x.example/cb?state=ok&code=abc&client_secret=s"),
    ).toBe(
      `https://x.example/cb?state=ok&code=${encodeURIComponent(
        REDACTED_VALUE,
      )}&client_secret=${encodeURIComponent(REDACTED_VALUE)}`,
    );
  });

  it("returns URLs without a query string unchanged", () => {
    expect(redactUrlQuery("https://x.example/path")).toBe(
      "https://x.example/path",
    );
  });

  it("returns URLs with only non-sensitive params unchanged", () => {
    expect(redactUrlQuery("https://x.example/p?a=1&b=2")).toBe(
      "https://x.example/p?a=1&b=2",
    );
  });

  it("matches param names case-insensitively", () => {
    const out = redactUrlQuery("https://x.example/cb?CODE=abc");
    expect(out).toContain(encodeURIComponent(REDACTED_VALUE));
    expect(out).not.toContain("abc");
  });

  it("preserves a trailing fragment", () => {
    expect(redactUrlQuery("https://x.example/p?token=t#section")).toBe(
      `https://x.example/p?token=${encodeURIComponent(REDACTED_VALUE)}#section`,
    );
  });

  it("collapses repeated sensitive params to a single redacted value", () => {
    expect(redactUrlQuery("https://x.example/p?code=a&code=b")).toBe(
      `https://x.example/p?code=${encodeURIComponent(REDACTED_VALUE)}`,
    );
  });
});

describe("redactUrlsInText", () => {
  const R = encodeURIComponent(REDACTED_VALUE);

  it("redacts a URL embedded in prose, keeping trailing punctuation", () => {
    expect(
      redactUrlsInText(
        "Request to https://srv.example/mcp?code=abc&tenant=acme. Retry later",
      ),
    ).toBe(
      `Request to https://srv.example/mcp?code=${R}&tenant=acme. Retry later`,
    );
  });

  it("keeps a punctuation run inside the URL and splits only the trailing one", () => {
    // A long run that does not end the match was quadratic under an unanchored
    // /[…]+$/ (#2540); the backward scan must still stop at `x`.
    const run = "!".repeat(50_000);
    const out = redactUrlsInText(
      `see https://srv.example/cb?note=${run}x&code=abc123!?`,
    );
    expect(out).toMatch(new RegExp(`x&code=${R}!\\?$`));
    expect(out).not.toContain("abc123");
  });

  it("redacts a URL whose scheme is upper- or mixed-case", () => {
    expect(
      redactUrlsInText(
        "a HTTP://s.example/cb?access_token=t b HttpS://s.example/cb?code=c",
      ),
    ).toBe(
      `a HTTP://s.example/cb?access_token=${R} b HttpS://s.example/cb?code=${R}`,
    );
  });

  it("redacts each of two comma-joined URLs separately", () => {
    expect(
      redactUrlsInText(
        "https://one.example/cb?state=ok,https://two.example/cb?code=secret",
      ),
    ).toBe(`https://one.example/cb?state=ok,https://two.example/cb?code=${R}`);
  });

  it("redacts all of a sensitive value that is itself an http(s) URL (#2907)", () => {
    expect(
      redactUrlsInText(
        "https://as.example/token?client_secret=https://secret.example/private",
      ),
    ).toBe(`https://as.example/token?client_secret=${R}`);
    // Case-insensitive on both the key and the nested scheme, and the nested
    // URL's own `&`-joined params are read as the outer URL's.
    const out = redactUrlsInText(
      "see https://as.example/t?Token=HTTPS://s.example/p?a=1&code=zzz&foo=bar.",
    );
    expect(out).toBe(`see https://as.example/t?Token=${R}&code=${R}&foo=bar.`);
    expect(out).not.toContain("//s.example");
  });

  it("still splits a nested URL that does not open a sensitive value (#2907)", () => {
    // After a comma inside a sensitive value: a separate URL, as before.
    expect(
      redactUrlsInText(
        "https://one.example/cb?code=abc,https://two.example/cb?code=def",
      ),
    ).toBe(`https://one.example/cb?code=${R},https://two.example/cb?code=${R}`);
    // Opening a NON-sensitive value: joining it would hide the nested `code`
    // inside a value nobody masks, so it is matched on its own.
    expect(
      redactUrlsInText(
        "https://as.example/a?redirect_uri=https://app.example/cb?code=xyz",
      ),
    ).toBe(
      `https://as.example/a?redirect_uri=https://app.example/cb?code=${R}`,
    );
  });

  it("joins only at a sensitive parameter the redactor masks (#2907)", () => {
    // A key-like run inside another parameter's value, or in the fragment, is
    // not a parameter: the nested URL stays separate and is redacted itself.
    expect(
      redactUrlsInText(
        "https://as.example/t?note=?token=https://app.example/cb?code=SECRET",
      ),
    ).toBe(`https://as.example/t?note=?token=https://app.example/cb?code=${R}`);
    expect(
      redactUrlsInText(
        "https://as.example/t?state=ok#?token=https://app.example/cb?code=SECRET",
      ),
    ).toBe(
      `https://as.example/t?state=ok#?token=https://app.example/cb?code=${R}`,
    );
    // A `&` in the path is not a parameter delimiter either.
    expect(
      redactUrlsInText(
        "https://as.example/a&token=https://app.example/?code=S",
      ),
    ).toBe(`https://as.example/a&token=https://app.example/?code=${R}`);
    // A second scheme still inside a joined sensitive value joins too, and a
    // percent-encoded sensitive key is decoded as the redactor decodes it.
    expect(
      redactUrlsInText(
        "https://as.example/t?%74oken=https://s.example/p?code=https://x.example/q",
      ),
    ).toBe(`https://as.example/t?token=${R}`);
  });

  it("keeps a literal `?` in a parameter name, so `&?token=` does not join (#2907)", () => {
    expect(
      redactUrlsInText(
        "https://as.example/t?state=ok&?token=https://app.example/cb?code=SECRET",
      ),
    ).toBe(
      `https://as.example/t?state=ok&?token=https://app.example/cb?code=${R}`,
    );
  });

  it("scans a long run of joins once, not once per join (#2907)", () => {
    // Every match joins the one before it; re-reading the growing URL per
    // join was quadratic on server-controlled text.
    const run = "https://b.example/?token=".repeat(20_000);
    const out = redactUrlsInText(`see https://a.example/?token=${run} end`);
    expect(out).toBe(`see https://a.example/?token=${R} end`);
  });

  it("falls back to each match when the redactor cannot redact the join (#2907)", () => {
    // A redactor that leaves the joined URL unchanged (oauthDebug's
    // `redactUrl` on an unparseable URL) must not hide the nested URL.
    const seen: string[] = [];
    const out = mapUrlsInText(
      "at https://a.example/?token=https://b.example/?code=x.",
      (url) => {
        seen.push(url);
        return url.startsWith("https://b.") ? "<b>" : url;
      },
    );
    expect(out).toBe("at https://a.example/?token=<b>.");
    expect(seen).toEqual([
      "https://a.example/?token=https://b.example/?code=x",
      "https://a.example/?token=",
      "https://b.example/?code=x",
    ]);
  });

  it("joins a nested URL on the caller's own sensitive names (#2907)", () => {
    const seen: string[] = [];
    const text = "x https://a.example/?custom=https://b.example/p y";
    const mark = (url: string) => {
      seen.push(url);
      return "<url>";
    };
    expect(mapUrlsInText(text, mark, new Set(["custom"]))).toBe("x <url> y");
    expect(seen).toEqual(["https://a.example/?custom=https://b.example/p"]);
    seen.length = 0;
    // The default set does not name `custom`, so the two split.
    expect(mapUrlsInText(text, mark)).toBe("x <url><url> y");
    expect(seen).toEqual(["https://a.example/?custom=", "https://b.example/p"]);
    seen.length = 0;
    // An empty set joins nothing — not even after a bare `?=`.
    expect(
      mapUrlsInText("https://a.example/?=https://b.example/p", mark, new Set()),
    ).toBe("<url><url>");
  });

  it("redacts through an apostrophe and keeps a closing quote", () => {
    expect(redactUrlsInText("at https://s.example/cb?code=abc'def now")).toBe(
      `at https://s.example/cb?code=${R} now`,
    );
    expect(redactUrlsInText("at 'https://s.example/cb?code=abc123'.")).toBe(
      `at 'https://s.example/cb?code=${R}'.`,
    );
  });

  it("stops at a double quote, so a URL inside serialized JSON is redacted", () => {
    expect(
      redactUrlsInText(JSON.stringify({ url: "https://s.example/?token=t" })),
    ).toBe(`{"url":"https://s.example/?token=${R}"}`);
  });

  it("leaves text without a sensitive URL untouched", () => {
    const text = "Failed at https://srv.example/mcp?tenant=acme and nowhere";
    expect(redactUrlsInText(text)).toBe(text);
    expect(redactUrlsInText("no url here")).toBe("no url here");
  });
});

describe("redactBody", () => {
  it("masks a webhook signing secret by its whsec_ shape (#3031)", () => {
    const secret = `whsec_${btoa("k".repeat(32))}`;
    const json = redactBody(
      JSON.stringify({
        method: "events/subscribe",
        params: { delivery: { url: "https://x.example", secret } },
      }),
      "application/json",
    );
    expect(json).not.toContain(secret);
    expect(JSON.parse(json).params.delivery).toEqual({
      url: "https://x.example",
      secret: "whsec_[REDACTED]",
    });
    // Unparseable text is masked too.
    expect(redactBody(`secret=${secret} trailing`, "text/plain")).toBe(
      "secret=whsec_[REDACTED] trailing",
    );
  });

  it("returns undefined / empty bodies unchanged", () => {
    expect(redactBody(undefined, "application/json")).toBeUndefined();
    expect(redactBody("", "application/json")).toBe("");
  });

  it("redacts form-encoded fields (with a charset in the content-type)", () => {
    const out = redactBody(
      "client_secret=s&grant_type=client_credentials",
      "application/x-www-form-urlencoded; charset=utf-8",
    );
    const params = new URLSearchParams(out);
    expect(params.get("client_secret")).toBe(REDACTED_VALUE);
    expect(params.get("grant_type")).toBe("client_credentials");
  });

  it("redacts a sensitive value's raw-& tail with it (#2532)", () => {
    const out = redactBody(
      "access_token=SECRETabc&SECRETdef&SECRETghi&token_type=bearer",
      "application/x-www-form-urlencoded",
    );
    expect(out).not.toMatch(/SECRET/);
    expect([...new URLSearchParams(out)]).toEqual([
      ["access_token", REDACTED_VALUE],
      ["token_type", "bearer"],
    ]);
  });

  it("folds a tail across an empty segment into the secret (#2532)", () => {
    const out = redactBody(
      "access_token=SECRETabc&&SECRETtail&token_type=bearer",
      "application/x-www-form-urlencoded",
    );
    expect(out).not.toMatch(/SECRET/);
    expect([...new URLSearchParams(out)]).toEqual([
      ["access_token", REDACTED_VALUE],
      ["token_type", "bearer"],
    ]);
  });

  it("keeps a no-= segment that follows a non-sensitive or empty value", () => {
    const out = redactBody(
      "scope=read&flag&access_token=&bare&refresh_token=r&&grant_type=x",
      "application/x-www-form-urlencoded",
    );
    expect([...new URLSearchParams(out)]).toEqual([
      ["scope", "read"],
      ["flag", ""],
      ["access_token", REDACTED_VALUE],
      ["bare", ""],
      ["refresh_token", REDACTED_VALUE],
      ["grant_type", "x"],
    ]);
  });

  it("leaves a form body with no sensitive fields byte-identical", () => {
    const body = "grant_type=client_credentials&scope=read";
    expect(redactBody(body, "application/x-www-form-urlencoded")).toBe(body);
  });

  it("redacts nested JSON objects and arrays", () => {
    const out = redactBody(
      JSON.stringify({
        outer: { password: "p", keep: "v" },
        list: [{ token: "t1" }, { token: "t2" }],
      }),
      "application/json",
    );
    const parsed = JSON.parse(out!) as {
      outer: { password: string; keep: string };
      list: Array<{ token: string }>;
    };
    expect(parsed.outer.password).toBe(REDACTED_VALUE);
    expect(parsed.outer.keep).toBe("v");
    expect(parsed.list.map((e) => e.token)).toEqual([
      REDACTED_VALUE,
      REDACTED_VALUE,
    ]);
  });

  it("sniffs JSON when the content-type is missing", () => {
    const out = redactBody('{"access_token":"x"}', undefined);
    expect(JSON.parse(out!)).toEqual({ access_token: REDACTED_VALUE });
  });

  it("does NOT redact a numeric JSON-RPC error `code` (only string secrets)", () => {
    // The OAuth `code` name collides with a JSON-RPC error `code`, but the
    // latter is a number and never a secret — masking it would break the
    // Network tab's modern spec-error classification (-32020/-32021/…).
    const out = redactBody(
      JSON.stringify({
        jsonrpc: "2.0",
        id: 7,
        error: { code: -32020, message: "header mismatch" },
      }),
      "application/json",
    );
    const parsed = JSON.parse(out!) as {
      error: { code: number; message: string };
    };
    expect(parsed.error.code).toBe(-32020);
    expect(parsed.error.message).toBe("header mismatch");
  });

  it("still redacts a string-valued OAuth `code`", () => {
    const out = redactBody(
      JSON.stringify({ grant_type: "authorization_code", code: "SECRET" }),
      "application/json",
    );
    expect(JSON.parse(out!)).toEqual({
      grant_type: "authorization_code",
      code: REDACTED_VALUE,
    });
  });

  it("leaves a JSON scalar (no field names) unchanged", () => {
    expect(redactBody('"just a string"', "application/json")).toBe(
      '"just a string"',
    );
  });

  it("returns a non-JSON, non-form body unchanged", () => {
    expect(redactBody("plain text log line", "text/plain")).toBe(
      "plain text log line",
    );
  });

  it("does not throw on malformed JSON", () => {
    const bad = "{not json";
    expect(redactBody(bad, "application/json")).toBe(bad);
  });
});

describe("redactSensitiveHeaders", () => {
  it("redacts case-insensitively while preserving the original key casing", () => {
    const out = redactSensitiveHeaders({
      Authorization: "Bearer x",
      "PROXY-AUTHORIZATION": "Basic y",
      "X-Trace": "abc",
    });
    expect(out).toEqual({
      Authorization: REDACTED_HEADER_VALUE,
      "PROXY-AUTHORIZATION": REDACTED_HEADER_VALUE,
      "X-Trace": "abc",
    });
  });

  it("returns a new object and never mutates the input", () => {
    const input = { authorization: "Bearer x" };
    const out = redactSensitiveHeaders(input);
    expect(out).not.toBe(input);
    expect(input.authorization).toBe("Bearer x");
  });
});

describe("redactSensitiveHeaders — the shared header rule (#3023, #3076)", () => {
  it("redacts the custom credential headers #3076 reported, keeps the challenge", () => {
    const out = redactSensitiveHeaders({
      "X-Auth-Token": "t1",
      "Api-Key": "t2",
      "X-Goog-Api-Key": "t3",
      "Ocp-Apim-Subscription-Key": "t4",
      "PRIVATE-TOKEN": "t5",
      "X-Secret": "t6",
      DPoP: "t7",
      "WWW-Authenticate": 'Bearer resource_metadata="https://x/.well-known"',
    });
    expect(
      Object.values(out).filter((v) => v === REDACTED_HEADER_VALUE),
    ).toHaveLength(7);
    expect(out["WWW-Authenticate"]).toContain("resource_metadata");
  });
});

describe("redactFetchRequestEntry (#3023)", () => {
  const entry: FetchRequestEntryBase = {
    id: "1",
    timestamp: new Date(0),
    method: "POST",
    url: "https://as.example/token?code=live-code",
    requestHeaders: {
      Authorization: "Bearer live",
      "Content-Type": "application/x-www-form-urlencoded",
    },
    requestBody: "grant_type=authorization_code&code=live-code",
  };

  it("redacts the URL, headers and body, and never mutates the entry", () => {
    const out = redactFetchRequestEntry(entry);
    expect(out).not.toBe(entry);
    expect(JSON.stringify(out)).not.toContain("live");
    expect(entry.requestHeaders.Authorization).toBe("Bearer live");
    expect(out).not.toHaveProperty("responseHeaders");
    expect(out.responseBody).toBeUndefined();
  });

  it("redacts response headers and a JSON response body by its content type", () => {
    const out = redactFetchRequestEntry({
      ...entry,
      responseHeaders: { "content-type": "application/json", "x-api-key": "k" },
      responseBody: JSON.stringify({
        access_token: "live",
        token_type: "Bearer",
      }),
    });
    expect(out.responseHeaders?.["x-api-key"]).toBe(REDACTED_HEADER_VALUE);
    expect(JSON.parse(out.responseBody!)).toEqual({
      access_token: REDACTED_VALUE,
      token_type: "Bearer",
    });
  });
});

describe("createFetchTracker — what capture still masks (#3023)", () => {
  it("masks a webhook signing secret in a recorded request body", async () => {
    const tracked: FetchRequestEntryBase[] = [];
    const fetcher = createFetchTracker(
      vi.fn(async () => new Response("ok")) as typeof fetch,
      { trackRequest: (e) => tracked.push(e) },
    );
    const secret = `whsec_${btoa("k".repeat(32))}`;
    await fetcher("https://mcp.example/mcp", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ params: { delivery: { secret } } }),
    });
    expect(tracked[0]!.requestBody).not.toContain(secret);
    expect(tracked[0]!.requestBody).toContain("whsec_[REDACTED]");
  });

  it("masks a JSON-escaped webhook secret in request and response bodies", async () => {
    // `/` is base64 alphabet; a server may write it `\/`, and a `\u` escape
    // can stand for any character — both cut a raw-text match short.
    const secret = `whsec_${btoa("\xff".repeat(32))}`;
    expect(secret).toContain("/");
    const escaped = `{"delivery":{"secret":"${secret
      .replaceAll("/", "\\/")
      .replace("whsec_", "\\u0077hsec_")}"},"keep":"x"}`;
    const tracked: FetchRequestEntryBase[] = [];
    const bodies: string[] = [];
    const fetcher = createFetchTracker(
      vi.fn(
        async () =>
          new Response(escaped, {
            headers: { "content-type": "application/json" },
          }),
      ) as typeof fetch,
      {
        trackRequest: (e) => tracked.push(e),
        updateResponseBody: (_id, body) => bodies.push(body),
      },
    );
    await fetcher("https://mcp.example/mcp", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: escaped,
    });
    await flush();
    const tail = secret.slice(-12);
    for (const recorded of [tracked[0]!.requestBody!, bodies[0]!]) {
      expect(JSON.parse(recorded)).toEqual({
        delivery: { secret: "whsec_[REDACTED]" },
        keep: "x",
      });
      expect(recorded).not.toContain(tail);
    }
  });

  it("withholds a body too deeply nested to scan, and still sends the request", async () => {
    const baseFetch = vi.fn(async () => new Response("ok"));
    const tracked: FetchRequestEntryBase[] = [];
    const fetcher = createFetchTracker(baseFetch as typeof fetch, {
      trackRequest: (e) => tracked.push(e),
    });
    const depth = 200_000;
    const body = "[".repeat(depth) + "]".repeat(depth);
    await fetcher("https://mcp.example/mcp", { method: "POST", body });
    expect(baseFetch).toHaveBeenCalledOnce();
    expect(tracked[0]!.requestBody).toBe(WITHHELD_UNMASKABLE_BODY);
  });

  it("records a JSON body with no webhook secret byte for byte", async () => {
    const tracked: FetchRequestEntryBase[] = [];
    const fetcher = createFetchTracker(
      vi.fn(async () => new Response("ok")) as typeof fetch,
      { trackRequest: (e) => tracked.push(e) },
    );
    const body = '{ "a" : "x\\/y" ,\n "n": [1, null] }';
    await fetcher("https://mcp.example/mcp", { method: "POST", body });
    expect(tracked[0]!.requestBody).toBe(body);
  });
});

describe("findHeader", () => {
  it("looks a header up case-insensitively and tolerates a missing record", () => {
    expect(findHeader({ "Content-Type": "text/plain" }, "content-type")).toBe(
      "text/plain",
    );
    expect(findHeader({ "content-type": "text/plain" }, "CONTENT-TYPE")).toBe(
      "text/plain",
    );
    expect(findHeader({ accept: "*/*" }, "content-type")).toBeUndefined();
    expect(findHeader(undefined, "content-type")).toBeUndefined();
  });
});

describe("createFetchTracker long-lived stream watching (#2318)", () => {
  const encoder = new TextEncoder();

  /**
   * A server-controlled SSE body: `push` writes a chunk, `end` closes it, and
   * `fail` errors it — the three ways a real stream advances.
   */
  function controlledStream() {
    let controller!: ReadableStreamDefaultController<Uint8Array>;
    const stream = new ReadableStream<Uint8Array>({
      start(c) {
        controller = c;
      },
    });
    return {
      stream,
      push: (text: string) => controller.enqueue(encoder.encode(text)),
      end: () => controller.close(),
      fail: (err: Error) => controller.error(err),
    };
  }

  /** Track a GET whose response is the given stream, collecting stream updates. */
  async function trackStream(stream: ReadableStream<Uint8Array>) {
    const updates: Array<{ id: string; stream: FetchStreamState }> = [];
    const tracked: FetchRequestEntryBase[] = [];
    const fetcher = createFetchTracker(
      (async () =>
        new Response(stream, {
          headers: { "content-type": "text/event-stream" },
        })) as typeof fetch,
      {
        trackRequest: (entry) => tracked.push(entry),
        updateStream: (id, state) => updates.push({ id, stream: state }),
        streamUpdateIntervalMs: 0,
      },
    );
    const response = await fetcher("https://example.com/mcp", {
      method: "GET",
    });
    return { response, updates, id: tracked[0]!.id };
  }

  it("announces the stream as open with zero events as soon as it is watched", async () => {
    const server = controlledStream();
    const { updates, id } = await trackStream(server.stream);
    // Before a byte arrives — this is the state the #2187 stall shows.
    expect(updates).toEqual([{ id, stream: { eventCount: 0 } }]);
  });

  it("counts each data-carrying SSE event as it is delivered", async () => {
    const server = controlledStream();
    const { updates, id } = await trackStream(server.stream);
    server.push('event: message\ndata: {"jsonrpc":"2.0","method":"a"}\n\n');
    await flush();
    expect(updates.at(-1)).toEqual({ id, stream: { eventCount: 1 } });
    // An event split across chunks is still one event.
    server.push('data: {"jsonrpc"');
    server.push(':"2.0","method":"b"}\n');
    await flush();
    expect(updates.map((u) => u.stream.eventCount)).toEqual([0, 1]);
    server.push("\n");
    await flush();
    expect(updates.map((u) => u.stream.eventCount)).toEqual([0, 1, 2]);
  });

  it("ignores keepalive comments and blocks with no data field, and accepts a bare `data` line and CRLF framing", async () => {
    const server = controlledStream();
    const { updates } = await trackStream(server.stream);
    // A comment-only block (the keepalive shape) and an id-only block are
    // not events; a bare `data` (no colon) is; so is a CRLF-delimited block.
    server.push(": keepalive\n\n");
    server.push("id: 7\n\n");
    server.push("data\n\n");
    server.push("data: x\r\n\r\n");
    await flush();
    expect(updates.map((u) => u.stream.eventCount)).toEqual([0, 1, 2]);
  });

  it("counts every non-blank line on an NDJSON stream", async () => {
    const server = controlledStream();
    const updates: Array<{ id: string; stream: FetchStreamState }> = [];
    const fetcher = createFetchTracker(
      (async () =>
        new Response(server.stream, {
          headers: { "content-type": "application/x-ndjson" },
        })) as typeof fetch,
      {
        updateStream: (id, state) => updates.push({ id, stream: state }),
        streamUpdateIntervalMs: 0,
      },
    );
    await fetcher("https://example.com/mcp", { method: "GET" });
    server.push('{"jsonrpc":"2.0","method":"a"}\n\n');
    server.push('{"jsonrpc":"2.0","method":"b"}\r\n');
    // A partial line is not an event until its newline arrives.
    server.push('{"jsonrpc":"2.0",');
    await flush();
    expect(updates.map((u) => u.stream.eventCount)).toEqual([0, 1, 2]);
    server.push('"method":"c"}\n');
    await flush();
    expect(updates.at(-1)!.stream.eventCount).toBe(3);
  });

  it("drops a partial SSE block at end-of-stream, as the SDK's parser does", async () => {
    const server = controlledStream();
    const { updates } = await trackStream(server.stream);
    // A data line with no dispatching blank line before the stream ends.
    server.push("data: one\n\ndata: two\n");
    server.end();
    await flush();
    const last = updates.at(-1)!.stream;
    expect(last.eventCount).toBe(1);
    expect(last.closedAt).toBeInstanceOf(Date);
  });

  it("accepts bare CR line endings, and a CRLF split across chunks", async () => {
    const server = controlledStream();
    const { updates } = await trackStream(server.stream);
    server.push("data: a\r\rdata: b\r");
    await flush();
    // The trailing CR is held: it may be the first half of a CRLF.
    expect(updates.map((u) => u.stream.eventCount)).toEqual([0, 1]);
    server.push("\n\r\n");
    await flush();
    expect(updates.map((u) => u.stream.eventCount)).toEqual([0, 1, 2]);
  });

  it("counts an overlong data line without buffering it, and keeps counting after it", async () => {
    // The attack shape: `data: ` then a line that never ends in one chunk.
    const server = controlledStream();
    const { updates } = await trackStream(server.stream);
    server.push("data: ");
    for (let i = 0; i < 50; i++) server.push("a".repeat(8192));
    await flush();
    expect(updates.map((u) => u.stream.eventCount)).toEqual([0]);
    // When it does end it is still a data line, so the block is one event;
    // an overlong non-data line in the next block is not.
    server.push("a\n\n");
    server.push("id: " + "7".repeat(500) + "\n\ndata: x\n\n");
    await flush();
    expect(updates.map((u) => u.stream.eventCount)).toEqual([0, 1, 2]);
  });

  it("classifies an overlong NDJSON line by whether any of it is non-blank", async () => {
    const server = controlledStream();
    const updates: Array<{ id: string; stream: FetchStreamState }> = [];
    const fetcher = createFetchTracker(
      (async () =>
        new Response(server.stream, {
          headers: { "content-type": "application/x-ndjson" },
        })) as typeof fetch,
      {
        updateStream: (id, state) => updates.push({ id, stream: state }),
        streamUpdateIntervalMs: 0,
      },
    );
    await fetcher("https://example.com/mcp", { method: "GET" });
    // Blank throughout its head, non-blank only far past it: an event.
    server.push(" ".repeat(500));
    server.push(" ".repeat(500) + "{}\n");
    // Whitespace only, however long: not an event.
    server.push(" ".repeat(500));
    server.push(" ".repeat(500) + "\n");
    await flush();
    expect(updates.map((u) => u.stream.eventCount)).toEqual([0, 1]);
  });

  it("classifies the content type and the method case-insensitively", async () => {
    const server = controlledStream();
    const updates: unknown[] = [];
    const fetcher = createFetchTracker(
      (async () =>
        new Response(server.stream, {
          headers: { "content-type": "Text/Event-Stream" },
        })) as typeof fetch,
      {
        updateStream: (id, state) => updates.push({ id, state }),
        streamUpdateIntervalMs: 0,
      },
    );
    await fetcher("https://example.com/mcp", { method: "get" });
    expect(updates).toHaveLength(1);
  });

  it("takes the method from a Request input when init carries none", async () => {
    // A bounded POST reply must go down the body-capture path, not the
    // watcher, when the caller passed a `Request` rather than `init`.
    const bodies: string[] = [];
    const updates: unknown[] = [];
    const tracked: FetchRequestEntryBase[] = [];
    const fetcher = createFetchTracker(
      (async () =>
        new Response("data: x\n\n", {
          headers: { "content-type": "text/event-stream" },
        })) as typeof fetch,
      {
        trackRequest: (entry) => tracked.push(entry),
        updateResponseBody: (_id, body) => bodies.push(body),
        updateStream: (id, state) => updates.push({ id, state }),
        streamUpdateIntervalMs: 0,
      },
    );
    await fetcher(new Request("https://example.com/mcp", { method: "POST" }));
    await flush();
    expect(tracked[0]?.method).toBe("POST");
    expect(bodies).toEqual(["data: x\n\n"]);
    expect(updates).toEqual([]);
  });

  it("coalesces a moving count to one report per interval, and reports the close at once", async () => {
    vi.useFakeTimers();
    try {
      const server = controlledStream();
      const updates: Array<{ id: string; stream: FetchStreamState }> = [];
      const fetcher = createFetchTracker(
        (async () =>
          new Response(server.stream, {
            headers: { "content-type": "text/event-stream" },
          })) as typeof fetch,
        {
          updateStream: (id, state) => updates.push({ id, stream: state }),
          streamUpdateIntervalMs: 100,
        },
      );
      await fetcher("https://example.com/mcp", { method: "GET" });
      // The open is immediate.
      expect(updates.map((u) => u.stream.eventCount)).toEqual([0]);
      server.push("data: a\n\ndata: b\n\ndata: c\n\n");
      await vi.advanceTimersByTimeAsync(0);
      // Three events, no report yet — they are inside one window.
      expect(updates.map((u) => u.stream.eventCount)).toEqual([0]);
      await vi.advanceTimersByTimeAsync(100);
      expect(updates.map((u) => u.stream.eventCount)).toEqual([0, 3]);
      // A close cancels a pending window and reports immediately.
      server.push("data: d\n\n");
      server.end();
      await vi.advanceTimersByTimeAsync(0);
      expect(updates.map((u) => u.stream.eventCount)).toEqual([0, 3, 4]);
      expect(updates.at(-1)!.stream.closedAt).toBeInstanceOf(Date);
      await vi.advanceTimersByTimeAsync(200);
      expect(updates).toHaveLength(3);
    } finally {
      vi.useRealTimers();
    }
  });

  it("counts an event whose bare-CR terminator is the last byte of the stream", async () => {
    const server = controlledStream();
    const { updates } = await trackStream(server.stream);
    server.push("data: x\r\r");
    await flush();
    // Held while the stream is open: the CR could be half of a CRLF.
    expect(updates.map((u) => u.stream.eventCount)).toEqual([0]);
    server.end();
    await flush();
    expect(updates.at(-1)!.stream).toMatchObject({ eventCount: 1 });
    expect(updates.at(-1)!.stream.closedAt).toBeInstanceOf(Date);
  });

  it("returns the response even when the listener throws on the open report", async () => {
    // The open is reported synchronously inside the fetch wrapper; a throw
    // there must not turn a successful response into a rejected fetch.
    const server = controlledStream();
    const response = new Response(server.stream, {
      headers: { "content-type": "text/event-stream" },
    });
    const fetcher = createFetchTracker((async () => response) as typeof fetch, {
      updateStream: () => {
        throw new Error("sink closed");
      },
      streamUpdateIntervalMs: 0,
    });
    await expect(
      fetcher("https://example.com/mcp", { method: "GET" }),
    ).resolves.toBe(response);
    // ...and a throw from a coalesced count does not escape the timer either.
    server.push("data: a\n\n");
    server.end();
    await flush();
  });

  it("survives a stream-update listener that throws on the close", async () => {
    // The watcher's promise is discarded, so a throw from the final report
    // would otherwise be an unhandled rejection — which fails the whole run.
    const server = controlledStream();
    let reports = 0;
    const fetcher = createFetchTracker(
      (async () =>
        new Response(server.stream, {
          headers: { "content-type": "text/event-stream" },
        })) as typeof fetch,
      {
        updateStream: (_id, state) => {
          reports += 1;
          if (state.closedAt) throw new Error("listener exploded");
        },
        streamUpdateIntervalMs: 0,
      },
    );
    await fetcher("https://example.com/mcp", { method: "GET" });
    server.end();
    await flush();
    expect(reports).toBe(2);
  });

  it("reports the close when the server ends the stream", async () => {
    const server = controlledStream();
    const { updates, id } = await trackStream(server.stream);
    server.push("data: one\n\n");
    server.end();
    await flush();
    expect(updates).toHaveLength(3);
    expect(updates[2]!.id).toBe(id);
    expect(updates[2]!.stream.eventCount).toBe(1);
    expect(updates[2]!.stream.closedAt).toBeInstanceOf(Date);
    // Only the close carries `closedAt`.
    expect(updates[0]!.stream.closedAt).toBeUndefined();
    expect(updates[1]!.stream.closedAt).toBeUndefined();
  });

  it("reports the close when the stream errors, with the count so far", async () => {
    const server = controlledStream();
    const { updates } = await trackStream(server.stream);
    server.push("data: one\n\n");
    server.fail(new Error("connection reset"));
    await flush();
    expect(updates).toHaveLength(3);
    expect(updates[2]!.stream).toMatchObject({ eventCount: 1 });
    expect(updates[2]!.stream.closedAt).toBeInstanceOf(Date);
  });

  it("leaves the transport's own copy of the stream intact", async () => {
    const server = controlledStream();
    const { response, updates } = await trackStream(server.stream);
    server.push("data: hello\n\n");
    server.end();
    // The transport reads the original; the watcher read a tee'd clone.
    expect(await response.text()).toBe("data: hello\n\n");
    await flush();
    expect(updates.at(-1)!.stream).toMatchObject({ eventCount: 1 });
  });

  it("does not clone the response when nobody subscribed to stream updates", async () => {
    const response = new Response(controlledStream().stream, {
      headers: { "content-type": "text/event-stream" },
    });
    const clone = vi.spyOn(response, "clone");
    const fetcher = createFetchTracker((async () => response) as typeof fetch, {
      trackRequest: () => {},
    });
    await fetcher("https://example.com/mcp", { method: "GET" });
    expect(clone).not.toHaveBeenCalled();
  });

  it("does not watch a bounded response", async () => {
    const updates: unknown[] = [];
    const fetcher = createFetchTracker(
      (async () =>
        new Response("data: x\n\n", {
          headers: { "content-type": "text/event-stream" },
        })) as typeof fetch,
      {
        updateStream: (id, state) => updates.push({ id, state }),
        streamUpdateIntervalMs: 0,
      },
    );
    // A POST SSE reply is bounded and goes down the body-capture path.
    await fetcher("https://example.com/mcp", { method: "POST" });
    await flush();
    expect(updates).toEqual([]);
  });

  it("gives up quietly when the response cannot be cloned", async () => {
    const response = new Response(controlledStream().stream, {
      headers: { "content-type": "text/event-stream" },
    });
    vi.spyOn(response, "clone").mockImplementation(() => {
      throw new TypeError("already consumed");
    });
    const updates: unknown[] = [];
    const fetcher = createFetchTracker((async () => response) as typeof fetch, {
      updateStream: (id, state) => updates.push({ id, state }),
      streamUpdateIntervalMs: 0,
    });
    await expect(
      fetcher("https://example.com/mcp", { method: "GET" }),
    ).resolves.toBe(response);
    await flush();
    expect(updates).toEqual([]);
  });

  it("gives up quietly when the clone has no body", async () => {
    const response = new Response(controlledStream().stream, {
      headers: { "content-type": "text/event-stream" },
    });
    vi.spyOn(response, "clone").mockImplementation(
      () =>
        new Response(null, {
          headers: { "content-type": "text/event-stream" },
        }),
    );
    const updates: unknown[] = [];
    const fetcher = createFetchTracker((async () => response) as typeof fetch, {
      updateStream: (id, state) => updates.push({ id, state }),
      streamUpdateIntervalMs: 0,
    });
    await fetcher("https://example.com/mcp", { method: "GET" });
    await flush();
    expect(updates).toEqual([]);
  });
});

describe("createLineSplitter", () => {
  function collect(max?: number) {
    const lines: string[] = [];
    const splitter = createLineSplitter((line) => lines.push(line), max);
    return { lines, splitter };
  }

  it("holds no more than the head of an endless unterminated line", () => {
    const { lines, splitter } = collect();
    splitter.push("data: ");
    for (let i = 0; i < 200; i++) {
      splitter.push("a".repeat(8192));
      expect(splitter.buffered).toBeLessThanOrEqual(WATCHED_LINE_HEAD_CHARS);
    }
    expect(lines).toEqual([]);
    splitter.push("tail\nnext\n");
    expect(lines).toEqual([
      "data: " + "a".repeat(WATCHED_LINE_HEAD_CHARS - 6) + "x",
      "next",
    ]);
  });

  it("splits on LF, CR and CRLF, holding a trailing CR until the next chunk", () => {
    const { lines, splitter } = collect(8);
    splitter.push("a\nb\rc\r");
    expect(lines).toEqual(["a", "b"]);
    splitter.push("\nd");
    expect(lines).toEqual(["a", "b", "c"]);
    splitter.push("\r");
    splitter.end();
    expect(lines).toEqual(["a", "b", "c", "d"]);
  });

  it("bounds a held-back CR on an overlong line, and keeps its classification", () => {
    const { lines, splitter } = collect(8);
    splitter.push("data: " + "z".repeat(100) + "\r");
    expect(splitter.buffered).toBeLessThanOrEqual(10);
    splitter.push("\n");
    splitter.push(" ".repeat(100) + "\r");
    expect(splitter.buffered).toBeLessThanOrEqual(10);
    splitter.push("x");
    expect(lines).toEqual(["data: zz" + "x", " ".repeat(8)]);
  });

  it("ends an overlong line on a terminator inside a later chunk, mid-chunk", () => {
    const { lines, splitter } = collect(4);
    splitter.push("abcdefgh");
    splitter.push("   ");
    splitter.push("ij\r\nk\n");
    expect(lines).toEqual(["abcdx", "k"]);
  });

  it("drops a partial line at end-of-stream", () => {
    const { lines, splitter } = collect(4);
    splitter.push("abc\npartial");
    splitter.end();
    expect(lines).toEqual(["abc"]);
    expect(splitter.buffered).toBe(0);
  });
});
