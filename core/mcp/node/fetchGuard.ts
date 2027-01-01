/**
 * Destination guard for the OAuth requests every Node client makes (#2749).
 *
 * OAuth discovery, protected-resource metadata, token, DCR/CIMD and revocation
 * URLs come partly from the server under test. Without a guard, a hostile
 * server can point that traffic at the host's cloud instance-metadata endpoint
 * and read the answer back — through the web client's Network log, or a CLI's
 * error output. This is v1's `/fetch` guard (`server/src/proxy-security.ts`
 * and `proxy-redirect.ts` on `v1/main`, #1717 / #1732), ported:
 *
 *  - **Scheme:** `http:` and `https:` only, on every hop.
 *  - **Destinations:** link-local and metadata addresses only —
 *    `169.254.0.0/16`, the cloud metadata services that sit outside it
 *    (`100.100.100.200`, `192.0.0.192`), the IPv6 forms that embed
 *    any of those (IPv4-mapped, IPv4-compatible, SIIT, 6to4 and NAT64),
 *    `fe80::/10` and `fd00:ec2::254`
 *    ({@link isBlockedAddress}).
 *    Loopback, RFC 1918 and CGNAT space stay reachable on purpose: local and
 *    LAN MCP servers and authorization servers are legitimate targets.
 *  - **Redirects:** followed here, with `redirect: "manual"`, so each hop is
 *    re-validated. The per-hop rewrite the fetch library used to do moves here
 *    with it ({@link nextRedirectRequest}).
 *    A caller that asks for `redirect: "manual"` gets the redirect response
 *    back instead, as from `fetch`: the SDK's token, registration and
 *    discovery requests do, and they follow only same-origin redirects
 *    themselves, each hop calling back into this guard.
 *
 * ## Where it applies
 *
 * To OAuth traffic only, never to the MCP endpoint a user configured.
 *
 *  - The web backend's `POST /api/fetch` ({@link guardedFetch}), which carries
 *    every OAuth request the browser makes.
 *  - `InspectorClientEnvironment.oauthFetch` ({@link createGuardedFetch}),
 *    which the CLI, TUI and mcpdo fill. `InspectorClient` routes the
 *    transport chain's non-MCP requests there too (`routeOAuthRequests`), so
 *    the discovery the SDK runs from inside a transport on a 401 or a refresh
 *    is covered as well.
 *  - The web backend's own transport (`createTransportNode`), routed the same
 *    way, since the SDK refreshes there with the tokens the browser handed it.
 *
 * ## DNS: checked and pinned in one step
 *
 * v1 resolved the name, validated the result, and then pinned an agent to it.
 * Here the check lives *inside* the connection's own `lookup` hook (undici's
 * `connect.lookup`, handed to `net.connect`): the addresses that hook validates
 * are the addresses the socket connects to, so there is no second resolution
 * for a rebinding name to answer differently. An IP literal never reaches the
 * hook — `net.connect` skips lookup for one — so it is checked before the
 * request instead.
 *
 * ## What the guard can promise behind a proxy
 *
 * When `HTTPS_PROXY` / `HTTP_PROXY` is set the request goes through undici's
 * `EnvHttpProxyAgent`, built with the same pinning lookup. That agent hands
 * `connect` to its `NO_PROXY` agent only — `ProxyAgent` builds its connectors
 * from `proxyTls` / `requestTls` — so a host that bypasses the proxy is pinned
 * exactly as on the direct path, and the proxy's own address is not checked.
 *
 * A proxied host is resolved by the **proxy**, not by us. Scheme, redirect
 * re-validation and IP literals are enforced as above, and the hostname is
 * resolved locally as a best-effort check — refused if it resolves to a
 * blocked address here, allowed if it does not resolve here at all (behind a
 * corporate proxy local DNS often cannot see external names) — but the proxy
 * is free to resolve it differently. For that traffic the proxy is the network
 * boundary, and keeping the metadata service out of reach is its job.
 */

import type { LookupAddress } from "node:dns";
import { lookup as dnsLookup } from "node:dns/promises";
import { isIP, type LookupFunction } from "node:net";
import type { Dispatcher } from "undici";
import {
  callerSignalOf,
  requestHeadersOf,
  requestUrlOf,
} from "../../auth/requestTimeout.js";
import {
  FetchTargetError,
  findFetchTargetError,
} from "../../auth/fetchRefusal.js";
import { BYTES_PER_MB } from "../responseSize.js";
import { asUndiciInit, readProxyEnv, toGlobalResponse } from "./proxyFetch.js";
import { limitWholeBody } from "./responseSizeCap.js";

// The error and its finder are browser-safe and live in `core/auth`, so the web
// client can rebuild a refusal relayed by `/api/fetch` into the same class
// (#2846). Re-exported here for the Node callers that import them from the guard.
export { FetchTargetError, findFetchTargetError };

/** Hops followed after the first request before giving up, as in v1. */
export const MAX_FETCH_REDIRECTS = 5;

/**
 * The statuses the Fetch standard follows. Any other 3xx — a 300 Multiple
 * Choices, a 304 Not Modified — is a response, Location or not, and is
 * relayed as one, as the fetch this guard replaced did.
 */
const REDIRECT_STATUSES: ReadonlySet<number> = new Set([
  301, 302, 303, 307, 308,
]);

/**
 * The most of one response {@link createGuardedFetch} hands its caller, 4 MB:
 * the same bound `/api/fetch` applies for the browser
 * (`MAX_PROXIED_RESPONSE_BYTES`). Not configurable, because what travels here
 * is OAuth and Server Card documents, which measure in kilobytes and never
 * grow with the server's data.
 */
const MAX_GUARDED_RESPONSE_BYTES = 4 * BYTES_PER_MB;

/** The one fetch shape this module calls: a string URL and a full init. */
export type HopFetch = (url: string, init: RequestInit) => Promise<Response>;

/** Resolves a hostname to every address it currently has. */
export type ResolveHost = (hostname: string) => Promise<string[]>;

const resolveWithSystemDns: ResolveHost = async (hostname) =>
  (await dnsLookup(hostname, { all: true })).map((r) => r.address);

// ---------------------------------------------------------------------------
// Block-list
// ---------------------------------------------------------------------------

/**
 * Cloud instance-metadata services reachable at a fixed IPv4 address outside
 * `169.254.0.0/16`. Matched exactly, against the dotted-quad form `isIP`
 * accepts (which has no leading zeros, so each address has one spelling).
 *
 *  - `100.100.100.200`: Alibaba Cloud ECS metadata service
 *  - `192.0.0.192`: Oracle Cloud Infrastructure Classic metadata service
 */
const METADATA_IPV4_ADDRESSES: ReadonlySet<string> = new Set([
  "100.100.100.200",
  "192.0.0.192",
]);

/**
 * Whether `ip` is a link-local or cloud-metadata address that a guarded fetch
 * must never reach.
 *
 *  - `169.254.0.0/16` (IPv4 link-local; includes the `169.254.169.254`
 *    metadata service of AWS, GCP, Azure, Oracle Cloud and most others)
 *  - {@link METADATA_IPV4_ADDRESSES}: the metadata services that live at a
 *    fixed address *outside* link-local, so the range above misses them
 *  - `::ffff:` IPv4-mapped forms of every IPv4 address above, in both the
 *    dotted and the hex serialization
 *  - the SIIT (`::ffff:0:0:0/96`), 6to4 (`2002::/16`) and IPv4-compatible
 *    (`::/96`) forms of the same addresses ({@link embeddedIpv4})
 *  - NAT64 forms of the same addresses, under the RFC 6052 well-known prefix
 *    `64:ff9b::/96` and the RFC 8215 local-use prefix `64:ff9b:1::/48`
 *    ({@link nat64EmbeddedIpv4s}): on a host with NAT64 egress,
 *    `64:ff9b::a9fe:a9fe` *is* `169.254.169.254`
 *  - `fe80::/10` (IPv6 link-local)
 *  - `fd00:ec2::254` (the AWS IPv6 IMDS)
 *
 * The out-of-range metadata addresses are blocked exactly, never by their
 * enclosing range: `100.100.100.200` sits in `100.64.0.0/10`, the CGNAT block
 * Tailscale also uses (its MagicDNS resolver is `100.100.100.100`), and a
 * tailnet MCP or authorization server is as legitimate a target as a LAN one.
 *
 * Every IPv6 form is matched on its parsed value ({@link ipv6Groups}), not
 * its spelling, so the non-canonical spellings `isIP` accepts — leading
 * zeros, an uncompressed run of zero groups, uppercase, a dotted tail — are
 * caught as well as the canonical one.
 *
 * Anything that is not an IP address returns `false`; names are resolved
 * before they are checked.
 */
export function isBlockedAddress(ip: string): boolean {
  const kind = isIP(ip);
  if (kind === 4) {
    const [a, b] = ip.split(".").map(Number);
    return (a === 169 && b === 254) || METADATA_IPV4_ADDRESSES.has(ip);
  }
  if (kind !== 6) return false;

  const groups = ipv6Groups(ip);
  const [g0, g1, g2, g3, g4, g5, g6, g7] = groups;
  // An address that carries an IPv4 address takes that address's verdict.
  const ipv4 = embeddedIpv4(groups);
  if (ipv4 !== undefined) return isBlockedAddress(ipv4);
  // A NAT64 address is blocked if any IPv4 address it may embed is.
  const nat64Ipv4s = nat64EmbeddedIpv4s(groups);
  if (nat64Ipv4s !== undefined) return nat64Ipv4s.some(isBlockedAddress);
  if ((g0 & 0xffc0) === 0xfe80) return true; // fe80::/10
  // fd00:ec2::254
  return (
    g0 === 0xfd00 &&
    g1 === 0xec2 &&
    g2 === 0 &&
    g3 === 0 &&
    g4 === 0 &&
    g5 === 0 &&
    g6 === 0 &&
    g7 === 0x254
  );
}

/**
 * The IPv4 address an IPv6 address (as {@link ipv6Groups}) carries at a fixed
 * position, or `undefined` when it has none of these forms. NAT64 is separate
 * ({@link nat64EmbeddedIpv4s}) because its position can be ambiguous.
 *
 *  - `::ffff:0:0/96` (IPv4-mapped), `::ffff:0:0:0/96` (SIIT IPv4-translated,
 *    RFC 2765) and `::/96` (IPv4-compatible, deprecated by RFC 4291): the low
 *    32 bits
 *  - `2002::/16` (6to4, RFC 3056): the 32 bits after the prefix
 */
function embeddedIpv4(groups: readonly number[]): string | undefined {
  const [g0, g1, g2, g3, g4, g5, g6, g7] = groups;
  const dotted = (high: number, low: number): string =>
    `${high >> 8}.${high & 0xff}.${low >> 8}.${low & 0xff}`;
  if (g0 === 0x2002) return dotted(g1, g2);
  if (g0 !== 0 || g1 !== 0 || g2 !== 0 || g3 !== 0) return undefined;
  const mapped = g4 === 0 && g5 === 0xffff;
  const translated = g4 === 0xffff && g5 === 0;
  const compatible = g4 === 0 && g5 === 0;
  return mapped || translated || compatible ? dotted(g6, g7) : undefined;
}

/**
 * Where RFC 6052 §2.2 puts the embedded IPv4 address, as byte offsets into
 * the IPv6 address, for a NAT64 prefix of each length. Byte 8 (bits 64-71)
 * is the reserved `u` octet, which every layout skips.
 */
const NAT64_LAYOUT_96: readonly number[] = [12, 13, 14, 15];
const NAT64_LOCAL_USE_LAYOUTS: readonly (readonly number[])[] = [
  [6, 7, 9, 10], // /48: two octets before `u`, two after
  [7, 9, 10, 11], // /56: one octet before `u`, three after
  [9, 10, 11, 12], // /64: all four after `u`
  NAT64_LAYOUT_96, // /96: the low 32 bits
];

/**
 * The IPv4 addresses a NAT64 address (as {@link ipv6Groups}) may embed, or
 * `undefined` when it is not a NAT64 address.
 *
 *  - `64:ff9b::/96`, the RFC 6052 well-known prefix, is a /96 by definition,
 *    so it embeds one address, in the low 32 bits.
 *  - `64:ff9b:1::/48`, the RFC 8215 local-use prefix, exists for exactly this
 *    translation and has no other use. An operator carves a NAT64 prefix of
 *    any RFC 6052 length from /48 to /96 out of it, and which one it chose is
 *    not recoverable from the address, so every layout is decoded and the
 *    caller blocks the address if any decoding is blocked. That fails closed
 *    on the ambiguity without blocking the whole /48, which would cut off
 *    every destination behind such a translator. The cost is a rare false
 *    refusal, where another layout's decoding of a public destination lands
 *    in a blocked range (`a.169.254.d` under /48 reads as `169.254.d.0`
 *    under /56).
 */
function nat64EmbeddedIpv4s(groups: readonly number[]): string[] | undefined {
  const [g0, g1, g2, g3, g4, g5] = groups;
  if (g0 !== 0x64 || g1 !== 0xff9b) return undefined;
  const bytes = groups.flatMap((g) => [g >> 8, g & 0xff]);
  const decode = (offsets: readonly number[]): string =>
    offsets.map((offset) => bytes[offset]).join(".");
  if (g2 === 1) return NAT64_LOCAL_USE_LAYOUTS.map(decode);
  if (g2 === 0 && g3 === 0 && g4 === 0 && g5 === 0) {
    return [decode(NAT64_LAYOUT_96)];
  }
  return undefined;
}

/**
 * The eight 16-bit groups of an address `isIP` has already accepted as IPv6,
 * whatever its spelling: a zone index is dropped, a dotted IPv4 tail becomes
 * the last two groups, and a `::` expands to the zero groups it stands for.
 */
function ipv6Groups(ip: string): number[] {
  let addr = ip.replace(/%.*$/, "");
  const lastColon = addr.lastIndexOf(":");
  const tail = addr.slice(lastColon + 1);
  if (tail.includes(".")) {
    const [a, b, c, d] = tail.split(".").map(Number);
    const high = ((a << 8) | b).toString(16);
    const low = ((c << 8) | d).toString(16);
    addr = `${addr.slice(0, lastColon + 1)}${high}:${low}`;
  }
  const toGroups = (part: string): number[] =>
    part === "" ? [] : part.split(":").map((g) => parseInt(g, 16));
  const halves = addr.split("::");
  if (halves.length === 1) return toGroups(addr);
  const head = toGroups(halves[0]);
  const rest = toGroups(halves[1]);
  const zeros = new Array<number>(8 - head.length - rest.length).fill(0);
  return [...head, ...zeros, ...rest];
}

/** Throws a {@link FetchTargetError} naming the first blocked address. */
function assertNoneBlocked(addresses: readonly string[]): void {
  const blocked = addresses.find(isBlockedAddress);
  if (blocked !== undefined) {
    throw new FetchTargetError(
      `Refusing to fetch from a link-local or metadata address (${blocked})`,
    );
  }
}

/** `URL.hostname` keeps the brackets around an IPv6 literal. */
function bareHost(url: URL): string {
  return url.hostname.replace(/^\[|\]$/g, "");
}

// ---------------------------------------------------------------------------
// The pinning lookup hook
// ---------------------------------------------------------------------------

/**
 * A `net.connect` `lookup` hook that resolves with `resolveHost`, refuses the
 * connection if any address is blocked, and otherwise connects to exactly the
 * addresses it just validated.
 *
 * Every address is refused if one is, as in v1, rather than filtering the bad
 * ones out: a name answering with a metadata address is hostile, and handing
 * the socket the rest would only make that harder to notice.
 *
 * Both callback shapes are served. Node's `net.connect` runs with
 * `autoSelectFamily` on by default, which calls the hook with `{ all: true }`
 * and expects an array; the scalar form is the path without it.
 */
export function createPinningLookup(resolveHost: ResolveHost): LookupFunction {
  return (hostname, options, callback) => {
    resolveHost(hostname).then(
      (addresses) => {
        try {
          assertNoneBlocked(addresses);
        } catch (err) {
          callback(err as FetchTargetError, "");
          return;
        }
        const resolved: LookupAddress[] = addresses.map((address) => ({
          address,
          family: isIP(address) === 6 ? 6 : 4,
        }));
        const [first] = resolved;
        if (first === undefined) {
          callback(new FetchTargetError(`Could not resolve ${hostname}`), "");
        } else if (options.all) {
          callback(null, resolved);
        } else {
          callback(null, first.address, first.family);
        }
      },
      (err: NodeJS.ErrnoException) => callback(err, ""),
    );
  };
}

/**
 * One undici `fetch` per resolver and proxy setting, each over a dispatcher
 * built with the pinning lookup, so every request with the system resolver
 * shares one connection pool. Keyed weakly on the resolver so one a test
 * injects is collected with it; keyed on the proxy URL because
 * `EnvHttpProxyAgent` captures it at construction.
 */
const hopFetches = new WeakMap<ResolveHost, Map<string, Promise<HopFetch>>>();

/** undici is loaded lazily, as `proxyFetch.ts` does, on the first request. */
async function loadHopFetch(
  resolveHost: ResolveHost,
  proxied: boolean,
): Promise<HopFetch> {
  const undici = await import("undici");
  const connect = { lookup: createPinningLookup(resolveHost) };
  const dispatcher: Dispatcher = proxied
    ? new undici.EnvHttpProxyAgent({ connect })
    : new undici.Agent({ connect });
  return async (url, init) =>
    toGlobalResponse(
      await undici.fetch(url, { ...asUndiciInit(init), dispatcher }),
    );
}

function hopFetchFor(
  resolveHost: ResolveHost,
  proxyUrl: string | undefined,
): Promise<HopFetch> {
  let byProxy = hopFetches.get(resolveHost);
  if (byProxy === undefined) {
    byProxy = new Map();
    hopFetches.set(resolveHost, byProxy);
  }
  const key = proxyUrl ?? "";
  let loaded = byProxy.get(key);
  if (loaded === undefined) {
    loaded = loadHopFetch(resolveHost, proxyUrl !== undefined);
    byProxy.set(key, loaded);
  }
  return loaded;
}

// ---------------------------------------------------------------------------
// Redirect hops
// ---------------------------------------------------------------------------

/**
 * The only headers a hop to another origin keeps: content negotiation and
 * protocol identification, none of which says anything about the user.
 *
 * An allowlist rather than a list of credential names, because a credential
 * has no fixed name. `Authorization` and `Cookie` are the standard ones, but
 * a server's custom headers ride OAuth requests to that server's own origin
 * (#2985) and routinely hold one under a name of the user's choosing
 * (`X-API-Key`). A redirect off that origin is a destination the server
 * chose, so everything not on this list stays behind.
 */
export const CROSS_ORIGIN_HEADERS: ReadonlySet<string> = new Set([
  "accept",
  "accept-encoding",
  "accept-language",
  "mcp-protocol-version",
  "user-agent",
]);

/**
 * Headers that describe the request body, dropped with it so a rewritten GET
 * does not announce a body it no longer has (a stale `Content-Length` would
 * leave the upstream waiting for bytes never sent).
 */
const BODY_HEADERS: ReadonlySet<string> = new Set([
  "content-type",
  "content-length",
  "content-encoding",
  "content-language",
  "content-location",
]);

/** One hop's request. */
export interface FetchHopRequest {
  url: URL;
  method: string;
  body: string | undefined;
  headers: Record<string, string>;
}

/**
 * Copies the route's JSON `headers` into a plain string record, ignoring
 * anything that is not a string-valued entry of a plain object.
 */
export function normalizeFetchHeaders(raw: unknown): Record<string, string> {
  const headers: Record<string, string> = {};
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) {
    return headers;
  }
  for (const [name, value] of Object.entries(raw)) {
    if (typeof value === "string") headers[name] = value;
  }
  return headers;
}

/** `headers` restricted to (`keep`) or stripped of (`!keep`) `names`. */
function filterHeaders(
  headers: Record<string, string>,
  names: ReadonlySet<string>,
  keep: boolean,
): Record<string, string> {
  const kept: Record<string, string> = {};
  for (const [name, value] of Object.entries(headers)) {
    if (names.has(name.toLowerCase()) === keep) kept[name] = value;
  }
  return kept;
}

/**
 * Whether the Fetch standard rewrites this redirect into a bodyless GET:
 * 301/302 do so for POST only, 303 for every method except GET and HEAD.
 */
function rewritesToGet(status: number, method: string): boolean {
  const upper = method.toUpperCase();
  if (status === 301 || status === 302) return upper === "POST";
  if (status === 303) return upper !== "GET" && upper !== "HEAD";
  return false;
}

/**
 * The request for the hop after a redirect, following the Fetch standard's
 * "HTTP-redirect fetch" rewrite that taking redirects away from the fetch
 * library also took away:
 *
 *  - **Credentials stay with their origin.** A hop that changes scheme, host
 *    or port keeps only {@link CROSS_ORIGIN_HEADERS}, compared
 *    case-insensitively.
 *  - **Method and body** follow {@link rewritesToGet}; a dropped body takes
 *    {@link BODY_HEADERS} with it.
 *  - **A body never crosses an origin.** A cross-origin hop still carrying a
 *    body after that rewrite — a 307/308 of a POST — is refused, since a
 *    request body here is typically an OAuth form holding a refresh token or
 *    client secret.
 *
 * Returns a fresh headers object every hop, so the caller's input is never
 * mutated and a header dropped on one hop cannot reappear on a later one. The
 * returned URL has still to pass the guard before it is fetched.
 */
export function nextRedirectRequest(
  current: FetchHopRequest,
  status: number,
  location: string,
): FetchHopRequest {
  const url = new URL(location, current.url);
  let { method, body } = current;
  let headers = { ...current.headers };
  const crossOrigin = url.origin !== current.url.origin;

  if (crossOrigin) headers = filterHeaders(headers, CROSS_ORIGIN_HEADERS, true);
  if (rewritesToGet(status, method)) {
    method = "GET";
    body = undefined;
    headers = filterHeaders(headers, BODY_HEADERS, false);
  }
  // `!= null`: the body arrives as JSON, so "no body" can be null as well as
  // undefined. An empty string is still a body the caller chose to send.
  if (crossOrigin && body != null) {
    throw new FetchTargetError(
      "Refusing to follow a cross-origin redirect for a request with a body",
    );
  }
  return { url, method, body, headers };
}

// ---------------------------------------------------------------------------
// The guarded fetch
// ---------------------------------------------------------------------------

/** The request a guarded fetch was asked to make. */
export interface GuardedFetchInit {
  method: string;
  headers: Record<string, string>;
  body: string | undefined;
  signal?: AbortSignal;
  /**
   * `"manual"` returns a redirect response to the caller instead of following
   * it, as `fetch` does. The SDK's token, registration and discovery requests
   * ask for this so they can apply their own same-origin redirect policy; the
   * guard following the hop itself would hide the redirect from that policy.
   * Absent, redirects are followed here, hop by hop.
   */
  redirect?: "manual";
}

export interface GuardedFetchOptions {
  /** Overrides the system resolver. For tests. */
  resolveHost?: ResolveHost;
  /**
   * Overrides the fetch each hop is made with, which otherwise is undici over
   * the pinning lookup. For tests of the hop loop, which then needs no socket.
   */
  hopFetch?: HopFetch;
  /**
   * Whether a proxy is in play, which switches hostnames to the best-effort
   * local check described in the module header. Read from the environment
   * when absent; set only by tests.
   */
  viaProxy?: boolean;
}

/**
 * `resolveHost(host)`, rejecting with the signal's reason as soon as it
 * aborts. A local resolver that stalls must not hold a cancelled or timed-out
 * request open — the signal otherwise only reaches the fetch after it.
 */
function resolveUnlessAborted(
  resolveHost: ResolveHost,
  host: string,
  signal: AbortSignal | undefined,
): Promise<string[]> {
  if (signal === undefined) return resolveHost(host);
  signal.throwIfAborted();
  return new Promise((resolve, reject) => {
    const onAbort = () => reject(signal.reason);
    signal.addEventListener("abort", onAbort, { once: true });
    resolveHost(host).then(
      (addresses) => {
        signal.removeEventListener("abort", onAbort);
        resolve(addresses);
      },
      (err: unknown) => {
        signal.removeEventListener("abort", onAbort);
        reject(err);
      },
    );
  });
}

/**
 * Checks `url` before it is requested. The scheme and an IP literal are
 * checked on every path; a hostname is checked here only behind a proxy, since
 * otherwise the pinning lookup checks it as the socket connects.
 */
async function assertAllowedTarget(
  url: URL,
  resolveHost: ResolveHost,
  viaProxy: boolean,
  signal: AbortSignal | undefined,
): Promise<void> {
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new FetchTargetError(
      `Refusing to fetch a ${url.protocol} URL; only http and https are allowed`,
    );
  }
  const host = bareHost(url);
  if (isIP(host)) {
    assertNoneBlocked([host]);
    return;
  }
  if (!viaProxy) return;
  let addresses: string[];
  try {
    addresses = await resolveUnlessAborted(resolveHost, host, signal);
  } catch (err) {
    // An abort is the caller giving up, and propagates as one.
    if (signal?.aborted) throw err;
    // Not resolvable here is normal behind a proxy; the proxy resolves it.
    return;
  }
  assertNoneBlocked(addresses);
}

/**
 * `fetch(url, init)` with every hop checked against the destination guard.
 *
 * Rejects with a {@link FetchTargetError} — directly, or as the `cause` of the
 * fetch library's own `TypeError` when the pinning lookup refused the
 * connection; {@link findFetchTargetError} finds it either way.
 */
export async function guardedFetch(
  url: string,
  init: GuardedFetchInit,
  options: GuardedFetchOptions = {},
): Promise<Response> {
  const resolveHost = options.resolveHost ?? resolveWithSystemDns;
  const proxyUrl = readProxyEnv();
  const viaProxy = options.viaProxy ?? proxyUrl !== undefined;
  const fetchFn: HopFetch =
    options.hopFetch ?? (await hopFetchFor(resolveHost, proxyUrl));

  let request: FetchHopRequest = {
    url: new URL(url),
    method: init.method,
    body: init.body,
    headers: init.headers,
  };
  for (let hop = 0; hop <= MAX_FETCH_REDIRECTS; hop++) {
    let res: Response;
    try {
      await assertAllowedTarget(
        request.url,
        resolveHost,
        viaProxy,
        init.signal,
      );
      res = await fetchFn(request.url.href, {
        method: request.method,
        headers: new Headers(request.headers),
        body: request.body,
        signal: init.signal,
        redirect: "manual",
      });
    } catch (err) {
      // Name the hop that was refused (#2846): after a redirect it is not the
      // URL the caller asked for, and a report naming that one would point the
      // user at the wrong server.
      stampRefusedUrl(err, request.url);
      throw err;
    }
    const location = res.headers.get("location");
    if (
      init.redirect === "manual" ||
      !REDIRECT_STATUSES.has(res.status) ||
      location === null
    ) {
      return res;
    }
    // Nobody reads a redirect's body. Not awaited, for the reason the route
    // gives on its own stream cancel: `cancel()` may never settle.
    void res.body?.cancel().catch(() => {});
    try {
      request = nextRedirectRequest(request, res.status, location);
    } catch (err) {
      // A refused redirect is refused at the URL that issued it.
      stampRefusedUrl(err, request.url);
      throw err;
    }
  }
  throw new FetchTargetError(
    `Refusing to follow more than ${MAX_FETCH_REDIRECTS} redirects`,
    request.url.href,
  );
}

/** Records `url` on the refusal behind `err`, unless one is recorded already. */
function stampRefusedUrl(err: unknown, url: URL): void {
  const refused = findFetchTargetError(err);
  if (refused && refused.url === undefined) refused.url = url.href;
}

/**
 * A request body as the guard's string form. OAuth sends a string (JSON for
 * DCR) or a `URLSearchParams` form (token, revocation), and both are
 * replayable across a redirect hop, which a stream is not. Anything else is
 * refused loudly rather than silently mangled.
 */
async function bodyText(
  input: RequestInfo | URL,
  init: RequestInit | undefined,
): Promise<string | undefined> {
  const body =
    init?.body !== undefined
      ? init.body
      : input instanceof Request && input.body !== null
        ? await input.clone().text()
        : undefined;
  if (body === undefined || body === null) return undefined;
  if (typeof body === "string") return body;
  if (body instanceof URLSearchParams) return body.toString();
  throw new TypeError(
    "A guarded fetch takes a string or URLSearchParams body only",
  );
}

/**
 * The guard as an ordinary `fetch`, for `InspectorClientEnvironment.oauthFetch`
 * and the Node clients' standalone OAuth calls.
 *
 * It replaces `createProxyFetch()` on those paths rather than wrapping it: it
 * reads the same proxy variables and routes through the same `EnvHttpProxyAgent`
 * class, built with the pinning lookup (see the module header).
 *
 * A refusal rejects with the {@link FetchTargetError} itself rather than
 * undici's generic `fetch failed`, so a CLI prints why.
 *
 * Its callers read the body whole, so it is limited to
 * {@link MAX_GUARDED_RESPONSE_BYTES}. {@link guardedFetch} itself is not: its
 * one other caller, `/api/fetch`, bounds the body as it relays it.
 */
export function createGuardedFetch(
  options: GuardedFetchOptions = {},
): typeof fetch {
  return async (input, init) => {
    const headers = Object.fromEntries(requestHeadersOf(input, init));
    const body = await bodyText(input, init);
    // `fetch` sets this itself for a `URLSearchParams` body; a string does not.
    if (
      init?.body instanceof URLSearchParams &&
      !Object.keys(headers).some((h) => h.toLowerCase() === "content-type")
    ) {
      headers["content-type"] =
        "application/x-www-form-urlencoded;charset=UTF-8";
    }
    const method =
      init?.method ?? (input instanceof Request ? input.method : "GET");
    const redirect =
      init?.redirect ?? (input instanceof Request ? input.redirect : undefined);
    try {
      const response = await guardedFetch(
        requestUrlOf(input),
        {
          method,
          headers,
          body,
          signal: callerSignalOf(input, init),
          // Only "manual" changes anything; every other mode keeps the guard's
          // own hop-by-hop following.
          ...(redirect === "manual" && { redirect }),
        },
        options,
      );
      return limitWholeBody(
        response,
        MAX_GUARDED_RESPONSE_BYTES,
        "This limit applies to authorization and Server Card requests and cannot be changed.",
      );
    } catch (err) {
      throw findFetchTargetError(err) ?? err;
    }
  };
}
