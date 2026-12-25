/**
 * SSRF-prevention helpers for the /fetch reverse proxy.
 *
 * Extracted from index.ts so they can be unit-tested independently.
 *
 * ## DNS-rebinding / TOCTOU threat model
 *
 * `assertSafeProxyTarget` resolves the target hostname and validates every
 * returned IP against the block-list.  The resolved IPs are returned to the
 * caller so they can be passed to `createPinnedAgent`, which builds an
 * http/https.Agent whose `lookup` callback unconditionally returns the
 * pre-validated IP.  The agent is then passed to `node-fetch`, which calls the
 * lookup hook instead of doing its own DNS query.
 *
 * Without this pinning there is a TOCTOU race: an attacker who controls the
 * target domain can flip its DNS record to 169.254.169.254 (AWS/GCP/Azure
 * instance-metadata) in the window between `assertSafeProxyTarget` returning
 * and `fetch` performing its own resolution.  Pinning eliminates that window.
 */

import http from "node:http";
import https from "node:https";
import { isIP } from "node:net";
import type dns from "node:dns";
import { lookup as dnsLookup } from "node:dns/promises";

// ---------------------------------------------------------------------------
// Block-list
// ---------------------------------------------------------------------------

/**
 * Cloud instance-metadata services reachable at a fixed IPv4 address outside
 * 169.254.0.0/16. Matched exactly, against the dotted-quad form `isIP`
 * accepts (which has no leading zeros, so each address has one spelling).
 *
 *  - 100.100.100.200  (Alibaba Cloud ECS metadata service)
 *  - 192.0.0.192  (Oracle Cloud Infrastructure Classic metadata service)
 */
const METADATA_IPV4_ADDRESSES: ReadonlySet<string> = new Set([
  "100.100.100.200",
  "192.0.0.192",
]);

/**
 * Returns true if `ip` is a link-local or cloud-metadata address that must
 * never be reachable through the proxy.
 *
 * Blocked:
 *  - 169.254.0.0/16  (IPv4 link-local; includes the 169.254.169.254 metadata
 *    service of AWS, GCP, Azure, Oracle Cloud and most others)
 *  - METADATA_IPV4_ADDRESSES  (metadata services at a fixed address outside
 *    link-local, which the range above misses)
 *  - ::ffff: IPv4-mapped IPv6 variants of every IPv4 address above, in both
 *    the dotted and the hex serialization
 *  - the SIIT (::ffff:0:0:0/96), 6to4 (2002::/16) and IPv4-compatible (::/96)
 *    variants of the same addresses (see `embeddedIpv4`)
 *  - NAT64 variants of the same addresses, under the RFC 6052 well-known
 *    prefix 64:ff9b::/96 and the RFC 8215 local-use prefix 64:ff9b:1::/48
 *    (see `nat64EmbeddedIpv4s`): on a host with NAT64 egress,
 *    64:ff9b::a9fe:a9fe *is* 169.254.169.254
 *  - fe80::/10  (IPv6 link-local)
 *  - fd00:ec2::254  (AWS IPv6 instance-metadata)
 *
 * Every IPv6 form is matched on its parsed value (`ipv6Groups`), not its
 * spelling, so the non-canonical spellings `isIP` accepts (leading zeros, an
 * uncompressed run of zero groups, uppercase, a dotted tail) are caught as
 * well as the canonical one.
 *
 * The out-of-range metadata addresses are blocked exactly, never by their
 * enclosing range: 100.100.100.200 sits in 100.64.0.0/10, the CGNAT block
 * Tailscale also uses (its MagicDNS resolver is 100.100.100.100), and a
 * tailnet MCP server is as legitimate a target as a LAN one.
 */
export function isBlockedProxyAddress(ip: string): boolean {
  const kind = isIP(ip);
  if (kind === 4) {
    const parts = ip.split(".").map(Number);
    return (
      (parts[0] === 169 && parts[1] === 254) || METADATA_IPV4_ADDRESSES.has(ip)
    );
  }
  if (kind === 6) {
    const groups = ipv6Groups(ip);
    const [g0, g1, g2, g3, g4, g5, g6, g7] = groups;

    // An address that carries an IPv4 address takes that address's verdict.
    const ipv4 = embeddedIpv4(groups);
    if (ipv4 !== undefined) return isBlockedProxyAddress(ipv4);

    // A NAT64 address is blocked if any IPv4 address it may embed is.
    const nat64Ipv4s = nat64EmbeddedIpv4s(groups);
    if (nat64Ipv4s !== undefined) return nat64Ipv4s.some(isBlockedProxyAddress);

    if ((g0 & 0xffc0) === 0xfe80) return true; // fe80::/10
    // fd00:ec2::254 (AWS IPv6 IMDS)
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
  return false;
}

/**
 * The IPv4 address an IPv6 address (as `ipv6Groups`) carries at a fixed
 * position, or `undefined` when it has none of these forms. NAT64 is separate
 * (see `nat64EmbeddedIpv4s`) because its position can be ambiguous.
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
 * The IPv4 addresses a NAT64 address (as `ipv6Groups`) may embed, or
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

// ---------------------------------------------------------------------------
// DNS validation
// ---------------------------------------------------------------------------

/** Raised when the /fetch proxy is asked to reach a disallowed target. */
export class ProxyTargetError extends Error {}

/**
 * Resolves `parsedUrl`'s hostname and asserts that every returned IP is
 * outside the block-list.
 *
 * Returns the list of validated IP strings so the caller can pin one of them
 * into an HTTP agent (see `createPinnedAgent`), eliminating the TOCTOU window
 * between this check and the actual `fetch()` call.
 *
 * @throws {ProxyTargetError} if the host cannot be resolved or any resolved
 *   address falls inside the block-list.
 */
export async function assertSafeProxyTarget(parsedUrl: URL): Promise<string[]> {
  const host = parsedUrl.hostname.replace(/^\[|\]$/g, ""); // strip IPv6 brackets

  let addresses: string[];
  if (isIP(host)) {
    addresses = [host];
  } else {
    try {
      addresses = (await dnsLookup(host, { all: true })).map((r) => r.address);
    } catch {
      throw new ProxyTargetError(`Could not resolve host: ${host}`);
    }
  }

  if (addresses.length === 0) {
    throw new ProxyTargetError(`Could not resolve host: ${host}`);
  }

  for (const address of addresses) {
    if (isBlockedProxyAddress(address)) {
      throw new ProxyTargetError(
        `Refusing to proxy request to blocked address (${address})`,
      );
    }
  }

  return addresses;
}

// ---------------------------------------------------------------------------
// IP-pinned agent factory
// ---------------------------------------------------------------------------

/**
 * Creates an `http.Agent` or `https.Agent` whose internal `lookup` hook always
 * returns `pinnedIps`, bypassing the OS resolver entirely.
 *
 * Pass this agent to `node-fetch` on every hop of `safeProxyFetch` so the TCP
 * connection always goes to an IP that was validated by `assertSafeProxyTarget`
 * — even if the domain's DNS record changes mid-flight.
 *
 * Every address `assertSafeProxyTarget` returned is handed to the hook, not
 * just the first, so Node keeps its normal address-family fallback: a
 * dual-stack host whose first address is unreachable (IPv6 on an IPv4-only
 * network, say) still connects via a later one. The set it may choose from is
 * exactly the prevalidated set, so the TOCTOU guarantee is unchanged.
 *
 * @param protocol - `"http:"` or `"https:"` (from `URL.protocol`)
 * @param pinnedIps - Validated IPv4/IPv6 address strings, in preference order
 */
export function createPinnedAgent(
  protocol: string,
  pinnedIps: string[],
): http.Agent | https.Agent {
  if (pinnedIps.length === 0) {
    throw new ProxyTargetError("No validated address to connect to");
  }

  const resolved: dns.LookupAddress[] = pinnedIps.map((address) => ({
    address,
    family: isIP(address) === 6 ? 6 : 4,
  }));

  // Node.js lookup signature: (hostname, options, callback).
  //
  // The callback shape depends on `options.all`. Node's `net.connect` runs with
  // `autoSelectFamily` enabled by default (Node >= 20), so it calls the hook
  // with `{ all: true }` and expects an ARRAY of `{ address, family }` — handing
  // it the scalar form there fails the connection with ERR_INVALID_IP_ADDRESS.
  // Both shapes are supported so the agent works on either call path.
  const lookup = (
    _hostname: string,
    opts: dns.LookupOptions | undefined,
    callback: (
      err: NodeJS.ErrnoException | null,
      address: string | dns.LookupAddress[],
      family?: number,
    ) => void,
  ): void => {
    if (opts?.all) {
      callback(null, resolved);
      return;
    }
    callback(null, resolved[0].address, resolved[0].family);
  };

  if (protocol === "https:") {
    return new https.Agent({ lookup } as https.AgentOptions);
  }
  return new http.Agent({ lookup } as http.AgentOptions);
}
