/**
 * `fetchGuard` — the OAuth destination guard (#2749).
 *
 * The block-list, the redirect rewrite and the pinning lookup hook are driven
 * directly; the hop loop and the `typeof fetch` adapter are driven through an
 * injected `hopFetch`, so no socket is needed. The undici path — direct and
 * through `EnvHttpProxyAgent` — is covered in the integration project
 * (`src/test/integration/mcp/node/fetchGuard.test.ts`).
 */

import { describe, expect, it, vi } from "vitest";
import type { LookupAddress } from "node:dns";
import {
  FetchTargetError,
  MAX_FETCH_REDIRECTS,
  createGuardedFetch,
  createPinningLookup,
  findFetchTargetError,
  guardedFetch,
  isBlockedAddress,
  nextRedirectRequest,
  normalizeFetchHeaders,
  type FetchHopRequest,
  type GuardedFetchInit,
  type HopFetch,
  type ResolveHost,
} from "@inspector/core/mcp/node/fetchGuard.js";

describe("isBlockedAddress", () => {
  it.each([
    "169.254.169.254",
    "169.254.0.1",
    "::ffff:169.254.169.254",
    "::ffff:a9fe:a9fe",
    "fe80::1",
    "FEBF::1",
    "fd00:ec2::254",
    // Cloud metadata services outside 169.254.0.0/16, and their mapped forms.
    "100.100.100.200",
    "::ffff:100.100.100.200",
    "::ffff:6464:64c8",
    "::FFFF:6464:64C8",
    "192.0.0.192",
    "::ffff:192.0.0.192",
    "::ffff:c000:c0",
    // Non-canonical spellings `isIP` accepts are matched on their value.
    "0:0:0:0:0:ffff:a9fe:a9fe",
    "0000::FFFF:169.254.169.254",
    "fe80::1%eth0",
    // The top of fe80::/10.
    "febf::1",
    "fd00:0ec2:0:0:0:0:0:0254",
    // NAT64 (RFC 6052 well-known prefix) forms of every metadata address, in
    // the hex form WHATWG URL serializes to and the dotted form.
    "64:ff9b::a9fe:a9fe",
    "64:ff9b::169.254.169.254",
    "64:ff9b::6464:64c8",
    "64:ff9b::100.100.100.200",
    "64:ff9b::c000:c0",
    "64:ff9b::192.0.0.192",
    // ...and their non-canonical spellings.
    "64:ff9b:0:0:0:0:a9fe:a9fe",
    "0064:ff9b:0000::a9fe:a9fe",
    "64:FF9B::A9FE:A9FE",
    "64:ff9b:0:0:0:0:169.254.169.254",
    // The RFC 8215 local-use prefix, /96 layout.
    "64:ff9b:1::a9fe:a9fe",
    "64:ff9b:1:abcd::169.254.169.254",
    // The local-use prefix under each shorter RFC 6052 layout, worked from
    // the §2.2 table (byte 8 is the reserved `u` octet).
    // /48: a9.fe in bytes 6-7, a9.fe in bytes 9-10.
    "64:ff9b:1:a9fe:a9:fe00::",
    "64:ff9b:1:6464:64:c800::", // 100.100.100.200
    // /56: a9 in byte 7, fe.a9.fe in bytes 9-11 (byte 6 is prefix).
    "64:ff9b:1:a9:fe:a9fe::",
    "64:ff9b:1:12a9:fe:a9fe::",
    // /64: a9.fe.a9.fe in bytes 9-12 (bytes 6-7 are prefix).
    "64:ff9b:1:0:a9:fea9:fe00:0",
    "64:ff9b:1:beef:a9:fea9:fe00:0",
    // SIIT IPv4-translated (::ffff:0:0:0/96).
    "::ffff:0:a9fe:a9fe",
    "::ffff:0:169.254.169.254",
    "::ffff:0:6464:64c8", // 100.100.100.200
    "::ffff:0:c000:c0", // 192.0.0.192
    "0:0:0:0:FFFF:0:A9FE:A9FE",
    // 6to4 (2002::/16): the IPv4 address follows the prefix, and the rest of
    // the address does not change the verdict.
    "2002:a9fe:a9fe::",
    "2002:a9fe:a9fe::1",
    "2002:a9fe:a9fe:1:2:3:4:5",
    "2002:6464:64c8::1",
    "2002:c000:c0::1",
    // IPv4-compatible (::/96, deprecated).
    "::a9fe:a9fe",
    "::169.254.169.254",
    "::6464:64c8",
    "::c000:c0",
  ])("blocks %s", (ip) => {
    expect(isBlockedAddress(ip)).toBe(true);
  });

  it.each([
    "127.0.0.1",
    "10.0.0.1",
    "192.168.1.10",
    "172.16.0.1",
    "169.255.0.1",
    "::1",
    "::ffff:127.0.0.1",
    "::ffff:7f00:1",
    "::ffff:not-an-address",
    "fec0::1",
    "fd00:ec2::253",
    "example.com",
    // CGNAT / Tailscale space stays reachable; only the exact metadata
    // addresses inside it are blocked.
    "100.100.100.100",
    "100.100.100.201",
    "100.64.0.1",
    "::ffff:100.100.100.100",
    "::ffff:6464:6464",
    "192.0.0.193",
    // NAT64 of a public address is an ordinary destination.
    "64:ff9b::808:808",
    "64:ff9b::8.8.8.8",
    "64:ff9b:1::808:808",
    // Not a NAT64 prefix: the IPv4-looking tail means nothing here.
    "64:ff9c::a9fe:a9fe",
    "64:ff9b:2::a9fe:a9fe",
    "64:ff9b:0:0:1::a9fe:a9fe",
    "2001:db8::a9fe:a9fe",
    "fd00:ec2::",
    // The same three forms of a public, loopback or private address.
    "::ffff:0:808:808",
    "::ffff:0:7f00:1",
    "::ffff:0:a00:1",
    "2002:808:808::1",
    "2002:7f00:1::1",
    "2002:a00:1::1",
    "::808:808",
    "::7f00:1",
    "::a00:1",
    "::",
    // 6to4 embeds its address after the prefix, not in the low 32 bits.
    "2002:808:808::a9fe:a9fe",
    // Neighbours of the mapped, SIIT, compatible and 6to4 prefixes: one
    // stray bit in any leading group means no embedded address.
    "0:1::a9fe:a9fe",
    "0:0:1::a9fe:a9fe",
    "::1:ffff:a9fe:a9fe",
    "::1:0:a9fe:a9fe",
    "::1:a9fe:a9fe",
    "::1:ffff:0:a9fe:a9fe",
    "::ffff:1:a9fe:a9fe",
    "2003:a9fe:a9fe::1",
    // fe8::1 is group 0x0fe8, below fe80::/10.
    "fe8::1",
  ])("allows %s", (ip) => {
    expect(isBlockedAddress(ip)).toBe(false);
  });

  // 8.8.8.8 under the /48 layout. Its decodings under every layout the guard
  // reads (/48, /56, /64, /96) are all public, so it stays reachable.
  it("allows a public address under the local-use /48 layout", () => {
    expect(isBlockedAddress("64:ff9b:1:808:8:800::")).toBe(false);
    for (const decoded of ["8.8.8.8", "8.8.8.0", "8.8.0.0", "0.0.0.0"]) {
      expect(isBlockedAddress(decoded)).toBe(false);
    }
  });
});

describe("normalizeFetchHeaders", () => {
  it("keeps string-valued entries only", () => {
    expect(normalizeFetchHeaders({ a: "1", b: 2, c: null })).toEqual({
      a: "1",
    });
  });

  it.each([null, "x", ["a"], undefined])("returns {} for %j", (raw) => {
    expect(normalizeFetchHeaders(raw)).toEqual({});
  });
});

function hop(overrides: Partial<FetchHopRequest> = {}): FetchHopRequest {
  return {
    url: new URL("https://as.example/token"),
    method: "POST",
    body: "grant_type=refresh_token",
    headers: {
      Authorization: "Bearer x",
      Cookie: "c=1",
      "Content-Type": "application/x-www-form-urlencoded",
      Accept: "application/json",
    },
    ...overrides,
  };
}

describe("nextRedirectRequest", () => {
  it("rewrites a 302 POST into a bodyless GET and drops body headers", () => {
    const next = nextRedirectRequest(hop(), 302, "/elsewhere");
    expect(next.url.href).toBe("https://as.example/elsewhere");
    expect(next.method).toBe("GET");
    expect(next.body).toBeUndefined();
    expect(next.headers).toEqual({
      Authorization: "Bearer x",
      Cookie: "c=1",
      Accept: "application/json",
    });
  });

  it("keeps a 301 GET as-is", () => {
    const next = nextRedirectRequest(
      hop({ method: "GET", body: undefined }),
      301,
      "/moved",
    );
    expect(next.method).toBe("GET");
    expect(next.headers["Content-Type"]).toBe(
      "application/x-www-form-urlencoded",
    );
  });

  it("rewrites a 303 PUT but not a 303 HEAD", () => {
    expect(nextRedirectRequest(hop({ method: "PUT" }), 303, "/x").method).toBe(
      "GET",
    );
    expect(
      nextRedirectRequest(hop({ method: "HEAD", body: undefined }), 303, "/x")
        .method,
    ).toBe("HEAD");
  });

  it("keeps method and body on a same-origin 307", () => {
    const next = nextRedirectRequest(hop(), 307, "/again");
    expect(next.method).toBe("POST");
    expect(next.body).toBe("grant_type=refresh_token");
  });

  it("keeps only negotiation headers on a cross-origin hop", () => {
    const next = nextRedirectRequest(
      hop({
        method: "GET",
        body: undefined,
        headers: {
          Authorization: "Bearer x",
          Cookie: "c=1",
          // #2985: a server's custom header, sent to its own origin — a
          // credential under a name no fixed list could anticipate.
          "X-API-Key": "secret",
          Accept: "application/json",
          "MCP-Protocol-Version": "2025-06-18",
        },
      }),
      302,
      "https://other.example/",
    );
    expect(next.headers).toEqual({
      Accept: "application/json",
      "MCP-Protocol-Version": "2025-06-18",
    });
  });

  it("keeps a custom header on a same-origin hop", () => {
    const next = nextRedirectRequest(
      hop({
        method: "GET",
        body: undefined,
        headers: { "X-API-Key": "secret" },
      }),
      302,
      "/moved",
    );
    expect(next.headers).toEqual({ "X-API-Key": "secret" });
  });

  it("refuses a cross-origin hop that would still carry a body", () => {
    expect(() =>
      nextRedirectRequest(hop(), 307, "https://other.example/"),
    ).toThrow(FetchTargetError);
  });

  it("does not mutate the current request's headers", () => {
    const current = hop();
    nextRedirectRequest(current, 302, "https://other.example/");
    expect(current.headers.Authorization).toBe("Bearer x");
  });
});

describe("findFetchTargetError", () => {
  it("finds the error itself or one in its cause chain", () => {
    const refused = new FetchTargetError("no");
    expect(findFetchTargetError(refused)).toBe(refused);
    expect(
      findFetchTargetError(new TypeError("fetch failed", { cause: refused })),
    ).toBe(refused);
  });

  it("returns undefined for anything else", () => {
    expect(findFetchTargetError(new Error("x"))).toBeUndefined();
    expect(findFetchTargetError("x")).toBeUndefined();
    const cyclic = new Error("a");
    cyclic.cause = cyclic;
    expect(findFetchTargetError(cyclic)).toBeUndefined();
  });
});

type LookupResult = {
  err: NodeJS.ErrnoException | null;
  address: string | LookupAddress[];
  family?: number;
};

function runLookup(
  resolveHost: ResolveHost,
  all: boolean,
): Promise<LookupResult> {
  const lookup = createPinningLookup(resolveHost);
  return new Promise((resolve) => {
    lookup(
      "host.test",
      { all },
      (
        err: NodeJS.ErrnoException | null,
        address: string | LookupAddress[],
        family?: number,
      ) => resolve({ err, address, family }),
    );
  });
}

describe("createPinningLookup", () => {
  it("hands back every validated address when asked for all", async () => {
    const result = await runLookup(async () => ["127.0.0.1", "::1"], true);
    expect(result.err).toBeNull();
    expect(result.address).toEqual([
      { address: "127.0.0.1", family: 4 },
      { address: "::1", family: 6 },
    ]);
  });

  it("hands back the first address in the scalar form", async () => {
    const result = await runLookup(async () => ["::1", "127.0.0.1"], false);
    expect(result).toEqual({ err: null, address: "::1", family: 6 });
  });

  it("refuses if any resolved address is blocked", async () => {
    const result = await runLookup(
      async () => ["127.0.0.1", "169.254.169.254"],
      true,
    );
    expect(result.err).toBeInstanceOf(FetchTargetError);
    expect(result.err?.message).toContain("169.254.169.254");
  });

  it.each(["100.100.100.200", "::ffff:6464:64c8", "192.0.0.192"])(
    "refuses a name that resolves to the metadata address %s",
    async (address) => {
      const result = await runLookup(async () => [address], true);
      expect(result.err).toBeInstanceOf(FetchTargetError);
      expect(result.err?.message).toContain(address);
    },
  );

  it("passes a name that resolves to a Tailscale address", async () => {
    const result = await runLookup(async () => ["100.100.100.100"], false);
    expect(result).toEqual({
      err: null,
      address: "100.100.100.100",
      family: 4,
    });
  });

  it("refuses an empty answer", async () => {
    const result = await runLookup(async () => [], true);
    expect(result.err).toBeInstanceOf(FetchTargetError);
  });

  it("passes a resolver failure through", async () => {
    const failure = Object.assign(new Error("ENOTFOUND"), {
      code: "ENOTFOUND",
    });
    const result = await runLookup(() => Promise.reject(failure), true);
    expect(result.err).toBe(failure);
  });
});

function init(overrides: Partial<GuardedFetchInit> = {}): GuardedFetchInit {
  return {
    method: "GET",
    headers: {},
    body: undefined,
    ...overrides,
  };
}

function redirect(status: number, location: string | null): Response {
  return new Response(status === 304 ? null : "moved", {
    status,
    headers: location === null ? {} : { location },
  });
}

/** A hopFetch answering each call from `responses`, in order. */
function scripted(...responses: Response[]) {
  const hopFetch = vi.fn<HopFetch>();
  for (const res of responses) hopFetch.mockResolvedValueOnce(res);
  return hopFetch;
}

const resolvesNowhere: ResolveHost = () =>
  Promise.reject(new Error("ENOTFOUND"));

describe("guardedFetch hop loop", () => {
  it("passes a non-redirect response straight through", async () => {
    const hopFetch = scripted(new Response("ok"));
    const res = await guardedFetch("http://as.example/x", init(), {
      hopFetch,
    });
    expect(await res.text()).toBe("ok");
    expect(hopFetch).toHaveBeenCalledWith(
      "http://as.example/x",
      expect.objectContaining({ redirect: "manual", method: "GET" }),
    );
  });

  it("follows a redirect and re-checks the new hop", async () => {
    const hopFetch = scripted(
      redirect(302, "http://169.254.169.254/latest/meta-data/"),
    );
    await expect(
      guardedFetch("http://as.example/x", init(), { hopFetch }),
    ).rejects.toThrow(FetchTargetError);
    expect(hopFetch).toHaveBeenCalledTimes(1);
  });

  it.each([301, 302, 303, 307, 308])(
    "follows a %i to its end",
    async (status) => {
      const hopFetch = scripted(
        redirect(status, "/next"),
        new Response("landed"),
      );
      const res = await guardedFetch("http://as.example/x", init(), {
        hopFetch,
      });
      expect(await res.text()).toBe("landed");
      expect(hopFetch.mock.calls[1]?.[0]).toBe("http://as.example/next");
    },
  );

  // Copilot: only the Fetch-defined redirect statuses are followed.
  it.each([300, 304, 305, 306])(
    "relays a %i as the response even with a Location",
    async (status) => {
      const hopFetch = scripted(redirect(status, "/elsewhere"));
      const res = await guardedFetch(
        "http://as.example/x",
        init({ method: "POST", body: "a=b" }),
        { hopFetch },
      );
      expect(res.status).toBe(status);
      expect(hopFetch).toHaveBeenCalledTimes(1);
    },
  );

  it("returns a redirect status with no Location as the response", async () => {
    const hopFetch = scripted(redirect(302, null));
    const res = await guardedFetch("http://as.example/x", init(), {
      hopFetch,
    });
    expect(res.status).toBe(302);
  });

  it("gives up after the redirect limit", async () => {
    const hopFetch = vi
      .fn<HopFetch>()
      .mockImplementation(async () => redirect(302, "/loop"));
    await expect(
      guardedFetch("http://as.example/x", init(), { hopFetch }),
    ).rejects.toThrow(/more than 5 redirects/);
    expect(hopFetch).toHaveBeenCalledTimes(MAX_FETCH_REDIRECTS + 1);
  });

  it.each(["file:///etc/passwd", "ftp://as.example/", "data:text/plain,x"])(
    "refuses the %s scheme before any request",
    async (url) => {
      const hopFetch = scripted();
      await expect(guardedFetch(url, init(), { hopFetch })).rejects.toThrow(
        /only http and https/,
      );
      expect(hopFetch).not.toHaveBeenCalled();
    },
  );

  it.each([
    "http://169.254.169.254/",
    "http://[fe80::1]/",
    "http://[::ffff:169.254.169.254]/",
    "http://2852039166/",
    "http://100.100.100.200/latest/meta-data/",
    "http://[::ffff:100.100.100.200]/",
    "http://[::ffff:6464:64c8]/",
    "http://1684301000/",
    "http://192.0.0.192/",
  ])("refuses the IP literal in %s", async (url) => {
    const hopFetch = scripted();
    await expect(guardedFetch(url, init(), { hopFetch })).rejects.toThrow(
      FetchTargetError,
    );
    expect(hopFetch).not.toHaveBeenCalled();
  });

  it("allows loopback and private literals", async () => {
    const hopFetch = scripted(new Response("a"), new Response("b"));
    await guardedFetch("http://127.0.0.1:6274/", init(), { hopFetch });
    await guardedFetch("http://192.168.1.10/", init(), { hopFetch });
    expect(hopFetch).toHaveBeenCalledTimes(2);
  });

  it("allows a CGNAT / Tailscale literal next to a blocked metadata address", async () => {
    const hopFetch = scripted(new Response("a"));
    await guardedFetch("http://100.100.100.100/", init(), { hopFetch });
    expect(hopFetch).toHaveBeenCalledTimes(1);
  });

  it("refuses a redirect to an out-of-range metadata address", async () => {
    const hopFetch = scripted(
      redirect(302, "http://100.100.100.200/latest/meta-data/"),
    );
    await expect(
      guardedFetch("http://as.example/x", init(), { hopFetch }),
    ).rejects.toThrow(FetchTargetError);
    expect(hopFetch).toHaveBeenCalledTimes(1);
  });

  it("does not resolve a hostname itself when no proxy is in play", async () => {
    const resolveHost = vi.fn<ResolveHost>();
    const hopFetch = scripted(new Response("ok"));
    await guardedFetch("http://as.example/", init(), {
      hopFetch,
      resolveHost,
      viaProxy: false,
    });
    expect(resolveHost).not.toHaveBeenCalled();
  });

  it("forwards method, headers, body and signal on each hop", async () => {
    const hopFetch = scripted(new Response("ok"));
    const controller = new AbortController();
    await guardedFetch(
      "http://as.example/token",
      init({
        method: "POST",
        headers: { "x-probe": "1" },
        body: "a=b",
        signal: controller.signal,
      }),
      { hopFetch },
    );
    const sent = hopFetch.mock.calls[0]?.[1];
    expect(sent?.method).toBe("POST");
    expect(sent?.body).toBe("a=b");
    expect(sent?.signal).toBe(controller.signal);
    expect(new Headers(sent?.headers).get("x-probe")).toBe("1");
  });
  it("returns a redirect unfollowed when the caller asked for manual", async () => {
    const hopFetch = scripted(redirect(302, "http://other.example/token"));
    const res = await guardedFetch(
      "http://as.example/token",
      init({ method: "POST", body: "a=1", redirect: "manual" }),
      { hopFetch },
    );
    expect(res.status).toBe(302);
    expect(res.headers.get("location")).toBe("http://other.example/token");
    expect(hopFetch).toHaveBeenCalledTimes(1);
  });
});

// #2846: a refusal names the URL that was refused, so a report of one a
// caller recovered from points at the right server.
describe("guardedFetch refusal URL", () => {
  async function refusalOf(promise: Promise<unknown>) {
    const err = await promise.then(
      () => undefined,
      (e: unknown) => e,
    );
    const refused = findFetchTargetError(err);
    if (!refused) throw new Error("expected a FetchTargetError");
    return refused;
  }

  it("names the redirect hop that was refused, not the starting URL", async () => {
    const hopFetch = scripted(
      redirect(302, "http://169.254.169.254/latest/meta-data/"),
    );
    const refused = await refusalOf(
      guardedFetch("http://as.example/x", init(), { hopFetch }),
    );
    expect(refused.url).toBe("http://169.254.169.254/latest/meta-data/");
  });

  it("names the URL whose connection the lookup refused", async () => {
    const hopFetch = vi.fn<HopFetch>().mockRejectedValue(
      new TypeError("fetch failed", {
        cause: new FetchTargetError("refused in lookup"),
      }),
    );
    const refused = await refusalOf(
      guardedFetch("http://as.example/x", init(), { hopFetch }),
    );
    expect(refused.url).toBe("http://as.example/x");
  });

  it("keeps a URL the refusal already carries", async () => {
    const hopFetch = vi
      .fn<HopFetch>()
      .mockRejectedValue(new FetchTargetError("no", "http://already/"));
    const refused = await refusalOf(
      guardedFetch("http://as.example/x", init(), { hopFetch }),
    );
    expect(refused.url).toBe("http://already/");
  });

  it("leaves a failure that is not a refusal alone", async () => {
    const failure = new TypeError("fetch failed");
    const hopFetch = vi.fn<HopFetch>().mockRejectedValue(failure);
    await expect(
      guardedFetch("http://as.example/x", init(), { hopFetch }),
    ).rejects.toBe(failure);
  });

  it("names the URL that issued a refused cross-origin redirect", async () => {
    const hopFetch = scripted(redirect(307, "http://other.example/y"));
    const refused = await refusalOf(
      guardedFetch("http://as.example/x", init({ method: "POST", body: "a" }), {
        hopFetch,
      }),
    );
    expect(refused.message).toMatch(/cross-origin redirect/);
    expect(refused.url).toBe("http://as.example/x");
  });

  it("passes a malformed redirect through unstamped", async () => {
    const hopFetch = scripted(redirect(302, "http://[bad"));
    await expect(
      guardedFetch("http://as.example/x", init(), { hopFetch }),
    ).rejects.toThrow(TypeError);
  });

  it("names the last hop when the redirect limit is hit", async () => {
    const hopFetch = vi
      .fn<HopFetch>()
      .mockImplementation(async () => redirect(302, "/loop"));
    const refused = await refusalOf(
      guardedFetch("http://as.example/x", init(), { hopFetch }),
    );
    expect(refused.url).toBe("http://as.example/loop");
  });
});

describe("guardedFetch behind a proxy (best-effort hostname check)", () => {
  const viaProxy = true;

  it("refuses a hostname that resolves locally to a blocked address", async () => {
    const hopFetch = scripted();
    await expect(
      guardedFetch("http://metadata.test/", init(), {
        hopFetch,
        viaProxy,
        resolveHost: async () => ["169.254.169.254"],
      }),
    ).rejects.toThrow(FetchTargetError);
    expect(hopFetch).not.toHaveBeenCalled();
  });

  it("refuses a hostname that resolves locally to an out-of-range metadata address", async () => {
    const hopFetch = scripted();
    await expect(
      guardedFetch("http://metadata.test/", init(), {
        hopFetch,
        viaProxy,
        resolveHost: async () => ["100.100.100.200"],
      }),
    ).rejects.toThrow(FetchTargetError);
    expect(hopFetch).not.toHaveBeenCalled();
  });

  it("allows a hostname that resolves locally to a permitted address", async () => {
    const hopFetch = scripted(new Response("ok"));
    await guardedFetch("http://as.example/", init(), {
      hopFetch,
      viaProxy,
      resolveHost: async () => ["10.1.2.3"],
    });
    expect(hopFetch).toHaveBeenCalledTimes(1);
  });

  it("allows a hostname that does not resolve locally", async () => {
    const hopFetch = scripted(new Response("ok"));
    await guardedFetch("http://as.example/", init(), {
      hopFetch,
      viaProxy,
      resolveHost: resolvesNowhere,
    });
    expect(hopFetch).toHaveBeenCalledTimes(1);
  });

  // Copilot: a stalled local resolver must not outlive the caller's abort.
  it("rejects promptly when the request aborts mid-lookup", async () => {
    const controller = new AbortController();
    const hopFetch = scripted();
    const pending = guardedFetch(
      "http://as.example/",
      init({ signal: controller.signal }),
      { hopFetch, viaProxy, resolveHost: () => new Promise(() => {}) },
    );
    const reason = new Error("deadline");
    controller.abort(reason);
    await expect(pending).rejects.toBe(reason);
    expect(hopFetch).not.toHaveBeenCalled();
  });

  it("rejects at once on an already-aborted signal", async () => {
    const resolveHost = vi.fn<ResolveHost>();
    await expect(
      guardedFetch(
        "http://as.example/",
        init({ signal: AbortSignal.abort(new Error("gone")) }),
        { hopFetch: scripted(), viaProxy, resolveHost },
      ),
    ).rejects.toThrow("gone");
    expect(resolveHost).not.toHaveBeenCalled();
  });

  it("applies a refusal from a lookup that settles on a live signal", async () => {
    const controller = new AbortController();
    await expect(
      guardedFetch(
        "http://metadata.test/",
        init({ signal: controller.signal }),
        {
          hopFetch: scripted(),
          viaProxy,
          resolveHost: async () => ["169.254.169.254"],
        },
      ),
    ).rejects.toThrow(FetchTargetError);
  });

  it("treats a failed lookup on a live signal as unresolvable", async () => {
    const controller = new AbortController();
    const hopFetch = scripted(new Response("ok"));
    await guardedFetch(
      "http://as.example/",
      init({ signal: controller.signal }),
      { hopFetch, viaProxy, resolveHost: resolvesNowhere },
    );
    expect(hopFetch).toHaveBeenCalledTimes(1);
  });
});

describe("createGuardedFetch", () => {
  it("fails a success over 4 MB with an error that offers no way to raise it", async () => {
    const chunks = vi.fn((controller: ReadableStreamDefaultController) =>
      controller.enqueue(new Uint8Array(1024 * 1024)),
    );
    const endless = new Response(new ReadableStream({ pull: chunks }));
    const res = await createGuardedFetch({ hopFetch: scripted(endless) })(
      "http://as.example/m",
    );
    const reader = res.body!.getReader();
    const readAll = async () => {
      while (!(await reader.read()).done);
    };
    await expect(readAll()).rejects.toThrow(/4 MB limit.*cannot be changed/);
    expect(chunks.mock.calls.length).toBeLessThan(8);
  });

  it("truncates an error body over 4 MB and keeps its status and headers", async () => {
    const mb = 1024 * 1024;
    let pulls = 0;
    const endless = new Response(
      new ReadableStream({
        pull(controller) {
          pulls += 1;
          controller.enqueue(new Uint8Array(mb).fill(97));
        },
      }),
      { status: 401, headers: { "www-authenticate": 'DPoP error="x"' } },
    );
    const res = await createGuardedFetch({ hopFetch: scripted(endless) })(
      "http://as.example/token",
    );
    expect(res.status).toBe(401);
    expect(res.headers.get("www-authenticate")).toBe('DPoP error="x"');
    const reader = res.body!.getReader();
    const decoder = new TextDecoder();
    let text = "";
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      text += decoder.decode(value);
    }
    const note = "\n[truncated: error body longer than 4 MB]";
    expect(text.length).toBe(4 * mb + note.length);
    expect(text.endsWith(`a${note}`)).toBe(true);
    expect(pulls).toBeLessThan(8);
  });

  it("passes a string URL, method, headers and string body through", async () => {
    const hopFetch = scripted(new Response("ok"));
    const guarded = createGuardedFetch({ hopFetch });
    await guarded("http://as.example/register", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: '{"a":1}',
    });
    const [url, sent] = hopFetch.mock.calls[0] ?? [];
    expect(url).toBe("http://as.example/register");
    expect(sent?.method).toBe("POST");
    expect(sent?.body).toBe('{"a":1}');
    expect(new Headers(sent?.headers).get("content-type")).toBe(
      "application/json",
    );
  });

  it("defaults to GET with no body for a URL input", async () => {
    const hopFetch = scripted(new Response("ok"));
    await createGuardedFetch({ hopFetch })(new URL("http://as.example/m"));
    const [url, sent] = hopFetch.mock.calls[0] ?? [];
    expect(url).toBe("http://as.example/m");
    expect(sent?.method).toBe("GET");
    expect(sent?.body).toBeUndefined();
  });

  it("serializes a URLSearchParams form and sets its media type", async () => {
    const hopFetch = scripted(new Response("ok"));
    await createGuardedFetch({ hopFetch })("http://as.example/token", {
      method: "POST",
      body: new URLSearchParams({ grant_type: "refresh_token", r: "x y" }),
    });
    const sent = hopFetch.mock.calls[0]?.[1];
    expect(sent?.body).toBe("grant_type=refresh_token&r=x+y");
    expect(new Headers(sent?.headers).get("content-type")).toBe(
      "application/x-www-form-urlencoded;charset=UTF-8",
    );
  });

  it("keeps a caller's own media type on a URLSearchParams form", async () => {
    const hopFetch = scripted(new Response("ok"));
    await createGuardedFetch({ hopFetch })("http://as.example/token", {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ a: "b" }),
    });
    expect(
      new Headers(hopFetch.mock.calls[0]?.[1]?.headers).get("content-type"),
    ).toBe("application/x-www-form-urlencoded");
  });

  it("reads a Request input's method, headers, body and signal", async () => {
    const hopFetch = scripted(new Response("ok"));
    const controller = new AbortController();
    await createGuardedFetch({ hopFetch })(
      new Request("http://as.example/token", {
        method: "POST",
        headers: { "x-probe": "1" },
        body: "a=b",
        signal: controller.signal,
      }),
    );
    const [url, sent] = hopFetch.mock.calls[0] ?? [];
    expect(url).toBe("http://as.example/token");
    expect(sent?.method).toBe("POST");
    expect(sent?.body).toBe("a=b");
    expect(new Headers(sent?.headers).get("x-probe")).toBe("1");
    expect(sent?.signal?.aborted).toBe(false);
  });

  it("reads a bodyless Request input", async () => {
    const hopFetch = scripted(new Response("ok"));
    await createGuardedFetch({ hopFetch })(
      new Request("http://as.example/meta"),
    );
    expect(hopFetch.mock.calls[0]?.[1]?.body).toBeUndefined();
  });

  it("treats a null body as no body", async () => {
    const hopFetch = scripted(new Response("ok"));
    await createGuardedFetch({ hopFetch })("http://as.example/m", {
      body: null,
    });
    expect(hopFetch.mock.calls[0]?.[1]?.body).toBeUndefined();
  });

  it("refuses a body it cannot replay across a redirect", async () => {
    await expect(
      createGuardedFetch({ hopFetch: scripted() })("http://as.example/m", {
        method: "POST",
        body: new Uint8Array([1, 2]),
      }),
    ).rejects.toThrow(/string or URLSearchParams body only/);
  });

  it("rejects with the FetchTargetError itself", async () => {
    const refused = new FetchTargetError("refused here");
    const hopFetch = vi
      .fn<HopFetch>()
      .mockRejectedValue(new TypeError("fetch failed", { cause: refused }));
    await expect(
      createGuardedFetch({ hopFetch })("http://as.example/m"),
    ).rejects.toBe(refused);
  });

  it("passes any other failure through unchanged", async () => {
    const failure = new TypeError("fetch failed");
    const hopFetch = vi.fn<HopFetch>().mockRejectedValue(failure);
    await expect(
      createGuardedFetch({ hopFetch })("http://as.example/m"),
    ).rejects.toBe(failure);
  });
  it("forwards redirect: manual from init or from a Request, and nothing else", async () => {
    const hopFetch = vi
      .fn<HopFetch>()
      .mockImplementation(async () => redirect(302, "http://other.example/"));
    const guarded = createGuardedFetch({ hopFetch });

    const fromInit = await guarded("http://as.example/a", {
      redirect: "manual",
    });
    expect(fromInit.status).toBe(302);
    const fromRequest = await guarded(
      new Request("http://as.example/b", { redirect: "manual" }),
    );
    expect(fromRequest.status).toBe(302);
    expect(hopFetch).toHaveBeenCalledTimes(2);

    // "follow" (and "error", which the guard has never distinguished) keep
    // the guard following.
    hopFetch.mockReset();
    hopFetch
      .mockResolvedValueOnce(redirect(302, "http://other.example/"))
      .mockResolvedValueOnce(new Response("ok"));
    const followed = await guarded("http://as.example/c", {
      redirect: "follow",
    });
    expect(followed.status).toBe(200);
    expect(hopFetch).toHaveBeenCalledTimes(2);
  });
});
