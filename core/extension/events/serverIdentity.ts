/**
 * Events webhook server identity from a Server Card (SEP-3415, "Webhook
 * security", #3370): the `signingKeys` and `egressIpRanges` a server publishes
 * at `remotes[].extensionsInfo["io.modelcontextprotocol/events"].webhooks`, read
 * and checked so the Inspector's webhook receiver can verify the optional
 * `v1a,` (ed25519) signature next to the `v1,` HMAC.
 *
 * **Trust comes from the card's origin, never from the delivery.** The spec
 * says the verifying key MUST come from an origin the client already
 * authenticates, and a gateway MUST NOT use keys from a card hosted on another
 * origin or reached through a cross-origin redirect. So {@link
 * cardWebhookIdentity} reads the entry **only** through the card module's use
 * path (`usableExtensionsInfo`, which wraps the SDK's `trustedExtensionsInfo`),
 * on the remote the live connection matched: the spec puts the keys "on the
 * remote entry for the MCP endpoint". An entry the use path withholds is still
 * reported, with its reason, so it can be shown; it is never verified against.
 *
 * **HMAC stays the authority.** `v1a,` is additional: a failed or missing one
 * does not refuse a delivery. Endpoints that do not enforce server identity
 * ignore `v1a,` (spec), and an inspector reports rather than enforces, so the
 * receiver records a {@link ServerIdentityStatus} per delivery instead.
 *
 * **Egress ranges are shown, not enforced.** The spec calls source-IP
 * allowlisting defence in depth and not the security boundary, and the
 * Inspector's receiver usually sits behind a tunnel that rewrites the source
 * address, so filtering on it would refuse legitimate deliveries.
 *
 * **Permissive parsing.** A malformed key or range is dropped and named in
 * {@link EventsWebhooksInfo.problems}, so one bad entry neither hides the good
 * ones nor goes unnoticed. Presence or absence of the entry says nothing about
 * whether the server supports Events: that stays the negotiated capability.
 *
 * Pure and browser-safe (`atob`, `URL`): the receiver's ed25519 check runs in
 * the Node backend, on keys this module has already validated.
 */

import { isRecord } from "../../json/isRecord.js";
import type { ServerCardDocumentState } from "../server-card/serverCardDocument.js";
import {
  usableExtensionsInfo,
  type ExtensionsInfoUntrustedReason,
} from "../server-card/extensionsInfo.js";
import { EVENTS_EXTENSION_KEY } from "./constants.js";

/** The member of the Events `extensionsInfo` entry this module reads. */
const WEBHOOKS_MEMBER = "webhooks";
/** An ed25519 public key is 32 bytes (RFC 8037). */
const ED25519_PUBLIC_KEY_BYTES = 32;
/**
 * Keys accepted from one card. Rotation publishes the new key beside the old,
 * so a handful is normal; past this the rest are reported, not used, which
 * bounds the work one delivery's verification can cost.
 */
export const MAX_SIGNING_KEYS = 16;

/** One ed25519 public key, as a JWK (RFC 8037 `OKP`). */
export interface Ed25519Jwk {
  kty: "OKP";
  crv: "Ed25519";
  /** The public key, base64url. */
  x: string;
  kid?: string;
}

/** The checked `webhooks` member of a card's Events entry. */
export interface EventsWebhooksInfo {
  /** The usable keys, at most {@link MAX_SIGNING_KEYS}. */
  signingKeys: Ed25519Jwk[];
  /** Valid CIDR strings, as published. */
  egressIpRanges: string[];
  /** Each entry that was dropped, and why. Empty when everything parsed. */
  problems: string[];
}

/** The result of checking one delivery's `v1a,` signature. */
export type ServerIdentityStatus =
  /** A `v1a,` signature verified against a trusted card key. */
  | "verified"
  /** `v1a,` signatures were present and none verified. */
  | "failed"
  /** Trusted keys exist but the delivery carried no `v1a,` signature. */
  | "absent"
  /** No trusted card keys for this subscription, so nothing was checked. */
  | "no-keys";

/** What the connected server's card says about webhook server identity. */
export type CardWebhookIdentity =
  /** The card has not been looked up yet, or the lookup is in flight. */
  | { kind: "pending" }
  /** No card, no Events entry, or no `webhooks` member in it. */
  | { kind: "none" }
  /** An entry exists, but no card remote matches the live connection. */
  | { kind: "unmatched"; info: EventsWebhooksInfo }
  /** The entry is on the matched remote, but the card is not trusted. */
  | {
      kind: "untrusted";
      reason: ExtensionsInfoUntrustedReason;
      info: EventsWebhooksInfo;
    }
  /** Usable: keys from this entry verify `v1a,` signatures. */
  | { kind: "trusted"; info: EventsWebhooksInfo };

const BASE64URL = /^[A-Za-z0-9_-]+$/;

/** The byte length `x` decodes to, or undefined when it is not base64url. */
function base64urlLength(x: string): number | undefined {
  if (!BASE64URL.test(x) || x.length % 4 === 1) return undefined;
  const padded = x.replace(/-/g, "+").replace(/_/g, "/");
  try {
    return atob(padded + "=".repeat((4 - (padded.length % 4)) % 4)).length;
  } catch {
    /* v8 ignore next -- the alphabet and length checks above leave nothing atob rejects */
    return undefined;
  }
}

/**
 * `value` as an ed25519 public JWK, or why it is not one. A key carrying a
 * private part (`d`) is refused: publishing one is a server mistake worth
 * naming, and nothing here should hold a private key.
 */
export function checkEd25519Jwk(
  value: unknown,
): { key: Ed25519Jwk } | { problem: string } {
  if (!isRecord(value)) return { problem: "is not a JWK object" };
  const { kty, crv, x, kid } = value;
  if (kty !== "OKP" || crv !== "Ed25519") {
    return { problem: 'is not an ed25519 key (kty "OKP", crv "Ed25519")' };
  }
  if ("d" in value) return { problem: "carries a private key (d)" };
  if (
    typeof x !== "string" ||
    base64urlLength(x) !== ED25519_PUBLIC_KEY_BYTES
  ) {
    return { problem: "has no 32-byte base64url public key (x)" };
  }
  if (kid !== undefined && typeof kid !== "string") {
    return { problem: "has a kid that is not a string" };
  }
  return {
    key: { kty, crv, x, ...(kid !== undefined && { kid }) },
  };
}

const IPV4 =
  /^(25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)(\.(25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)){3}$/;

/** Whether `value` is an IPv4 or IPv6 CIDR (`addr/prefix`). */
export function isCidr(value: unknown): value is string {
  if (typeof value !== "string") return false;
  const slash = value.indexOf("/");
  if (slash < 0 || slash !== value.lastIndexOf("/")) return false;
  const address = value.slice(0, slash);
  const prefix = value.slice(slash + 1);
  if (!/^\d{1,3}$/.test(prefix)) return false;
  const bits = Number(prefix);
  if (IPV4.test(address)) return bits <= 32;
  // An IPv6 literal (hex, colons, an embedded IPv4's dots; no zone id), so
  // nothing can escape the brackets into a URL query or fragment; the URL
  // parser is then the strict check.
  if (!address.includes(":") || !/^[0-9A-Fa-f:.]+$/.test(address)) {
    return false;
  }
  try {
    new URL(`http://[${address}]/`);
  } catch {
    return false;
  }
  return bits <= 128;
}

/**
 * The `webhooks` member of an Events `extensionsInfo` entry, checked.
 * Undefined when the entry has no `webhooks` member at all.
 */
export function parseEventsWebhooksInfo(
  entry: unknown,
): EventsWebhooksInfo | undefined {
  if (!isRecord(entry) || !(WEBHOOKS_MEMBER in entry)) return undefined;
  const webhooks = entry[WEBHOOKS_MEMBER];
  const info: EventsWebhooksInfo = {
    signingKeys: [],
    egressIpRanges: [],
    problems: [],
  };
  if (!isRecord(webhooks)) {
    info.problems.push("webhooks is not an object");
    return info;
  }
  const { signingKeys, egressIpRanges } = webhooks;
  if (signingKeys !== undefined) {
    const keys = isRecord(signingKeys) ? signingKeys.keys : undefined;
    if (!Array.isArray(keys)) {
      info.problems.push("signingKeys is not a JWK set ({ keys: [...] })");
    } else {
      keys.forEach((value, index) => {
        const checked = checkEd25519Jwk(value);
        if ("problem" in checked) {
          info.problems.push(`signingKeys.keys[${index}] ${checked.problem}`);
        } else if (info.signingKeys.length >= MAX_SIGNING_KEYS) {
          info.problems.push(
            `signingKeys.keys[${index}] is past the first ${MAX_SIGNING_KEYS} keys`,
          );
        } else {
          info.signingKeys.push(checked.key);
        }
      });
    }
  }
  if (egressIpRanges !== undefined) {
    if (!Array.isArray(egressIpRanges)) {
      info.problems.push("egressIpRanges is not an array");
    } else {
      egressIpRanges.forEach((value, index) => {
        if (isCidr(value)) info.egressIpRanges.push(value);
        else info.problems.push(`egressIpRanges[${index}] is not a CIDR`);
      });
    }
  }
  return info;
}

/**
 * The Events webhook identity the connected server's card offers, read from
 * the remote the live connection matched (the card store records that
 * connection's URL, which the use path checks the card's origin against).
 */
export function cardWebhookIdentity(
  state: ServerCardDocumentState,
): CardWebhookIdentity {
  if (state.status === "idle" || state.status === "loading") {
    return { kind: "pending" };
  }
  if (state.status !== "found") return { kind: "none" };
  const remote = state.reconciliation.matchedRemote;
  const { connectedUrl } = state;
  if (remote === undefined || connectedUrl === undefined) {
    // Shown so a server author sees why their keys are not used: the spec
    // ties them to the remote for the MCP endpoint, and none matched.
    // The first remote's Events entry that has a `webhooks` member: another
    // remote's entry may carry only other Events metadata.
    for (const e of state.extensionsInfo) {
      if (e.key !== EVENTS_EXTENSION_KEY) continue;
      const info = parseEventsWebhooksInfo(e.value);
      if (info) return { kind: "unmatched", info };
    }
    return { kind: "none" };
  }
  const info = parseEventsWebhooksInfo(
    remote.extensionsInfo?.[EVENTS_EXTENSION_KEY],
  );
  if (info === undefined) return { kind: "none" };
  const usable = usableExtensionsInfo(remote, connectedUrl, state.provenance);
  if (usable?.[EVENTS_EXTENSION_KEY] !== undefined) {
    return { kind: "trusted", info };
  }
  const listed = state.extensionsInfo.find(
    (e) =>
      e.key === EVENTS_EXTENSION_KEY &&
      e.remoteUrl === remote.url &&
      !e.trust.trusted,
  );
  return {
    kind: "untrusted",
    // The use path withheld it, so the display list names why; the fallback
    // covers a connected URL whose origin differs from the card's.
    reason:
      listed && !listed.trust.trusted ? listed.trust.reason : "other-origin",
    info,
  };
}

/**
 * The keys a webhook subscribe should register with the receiver: the
 * trusted card's, or none. The only path from a card to the verifier.
 */
export function trustedSigningKeys(
  identity: CardWebhookIdentity,
): Ed25519Jwk[] {
  return identity.kind === "trusted" ? identity.info.signingKeys : [];
}
