/**
 * A Server Card's `remotes[].extensionsInfo`, read two separate ways (#3368).
 *
 * **Display.** {@link listExtensionsInfo} returns every raw entry on every
 * remote, each with its trust verdict: trusted, or the reason it is not. A
 * surface lists untrusted and inline entries too, so a server author can see
 * what their card says and why the Inspector will not act on it.
 *
 * **Use.** {@link usableExtensionsInfo} is the only path for anything that
 * acts on a value (the Events webhook signing keys, `core/extension/events/serverIdentity.ts`,
 * #3370). It goes through the
 * SDK's `trustedExtensionsInfo`, which returns nothing unless the card came
 * over HTTPS from the remote URL's own origin with no cross-origin redirect.
 * Inline catalog entries never qualify: they carry no `trustedOrigin`.
 *
 * Keeping the two apart is the point: a display list that could be mistaken
 * for the usable set would let an untrusted card steer a security decision.
 *
 * Pure: no I/O, safe everywhere.
 */

import {
  resolveRemote,
  trustedExtensionsInfo,
  type ServerCardRemote,
} from "./sdkShim.js";

/** Why an entry is not trusted. */
export type ExtensionsInfoUntrustedReason =
  /** The card came over plain HTTP. */
  | "http"
  /** The card is hosted on another origin than the remote it describes. */
  | "other-origin"
  /** The card fetch was redirected through another origin. */
  | "redirected"
  /** The card was embedded in an AI Catalog entry. */
  | "inline"
  /** The remote's URL has templates with no default, so its origin is unknown. */
  | "unresolved-remote";

/** An entry's trust verdict. */
export type ExtensionsInfoTrust =
  | { trusted: true }
  | { trusted: false; reason: ExtensionsInfoUntrustedReason };

/** One `extensionsInfo` entry, for display. */
export interface ExtensionsInfoEntry {
  /** The extension identifier (the `extensionsInfo` key). */
  key: string;
  /** The remote URL the entry sits on, as the card spells it. */
  remoteUrl: string;
  /** The raw entry. Shown, never acted on: see {@link usableExtensionsInfo}. */
  value: Record<string, unknown>;
  trust: ExtensionsInfoTrust;
}

/** Where the card came from, as the trust rule needs it. */
export type ServerCardProvenance =
  | {
      kind: "fetched";
      /** Final card URL, after redirects. */
      url: string;
      /** As the card fetch reports it: set only for a trustworthy fetch. */
      trustedOrigin?: string;
    }
  | { kind: "inline" };

/** Human copy for each untrusted reason. */
export const UNTRUSTED_REASON_LABELS: Record<
  ExtensionsInfoUntrustedReason,
  string
> = {
  http: "Card fetched over HTTP",
  "other-origin": "Card hosted on another origin",
  redirected: "Redirected from another origin",
  inline: "Inline catalog entry",
  "unresolved-remote": "Remote URL has unfilled variables",
};

/**
 * The URL a remote resolves to with its declared defaults, or the connected
 * URL when the caller knows this remote is the one in use.
 */
function remoteOrigin(
  remote: ServerCardRemote,
  connectedUrl: string | undefined,
): string | undefined {
  if (connectedUrl !== undefined) {
    try {
      return new URL(connectedUrl).origin;
    } catch {
      return undefined;
    }
  }
  // Only the URL decides the origin: a required header the user has not
  // supplied is a credential gap, not an unknown origin, so headers are left
  // out of the resolution.
  try {
    return resolveRemote({ ...remote, headers: undefined }).url.origin;
  } catch {
    return undefined;
  }
}

function trustOf(
  remote: ServerCardRemote,
  provenance: ServerCardProvenance,
  connectedUrl: string | undefined,
): ExtensionsInfoTrust {
  if (provenance.kind === "inline") return { trusted: false, reason: "inline" };
  if (new URL(provenance.url).protocol === "http:") {
    return { trusted: false, reason: "http" };
  }
  // HTTPS with no trustedOrigin means a hop left the first origin.
  if (provenance.trustedOrigin === undefined) {
    return { trusted: false, reason: "redirected" };
  }
  const origin = remoteOrigin(remote, connectedUrl);
  if (origin === undefined) {
    return { trusted: false, reason: "unresolved-remote" };
  }
  return origin === provenance.trustedOrigin
    ? { trusted: true }
    : { trusted: false, reason: "other-origin" };
}

/**
 * Every `extensionsInfo` entry on every remote, with its trust verdict. For
 * display only.
 *
 * @param matchedRemote the remote the live connection uses, if known; its
 *   origin is taken from `connectedUrl` rather than from its template
 */
export function listExtensionsInfo(
  remotes: readonly ServerCardRemote[] | undefined,
  provenance: ServerCardProvenance,
  options: { matchedRemote?: ServerCardRemote; connectedUrl?: string } = {},
): ExtensionsInfoEntry[] {
  const entries: ExtensionsInfoEntry[] = [];
  for (const remote of remotes ?? []) {
    if (remote.extensionsInfo === undefined) continue;
    const trust = trustOf(
      remote,
      provenance,
      remote === options.matchedRemote ? options.connectedUrl : undefined,
    );
    for (const [key, value] of Object.entries(remote.extensionsInfo)) {
      entries.push({ key, remoteUrl: remote.url, value, trust });
    }
  }
  return entries;
}

/**
 * The `extensionsInfo` a consumer may act on, for the remote at `remoteUrl`:
 * the SDK's `trustedExtensionsInfo`, and nothing else. Undefined for an
 * untrusted or inline card.
 */
export function usableExtensionsInfo(
  remote: ServerCardRemote,
  remoteUrl: string,
  provenance: ServerCardProvenance,
): ServerCardRemote["extensionsInfo"] {
  return provenance.kind === "inline"
    ? undefined
    : trustedExtensionsInfo(remote, remoteUrl, provenance.trustedOrigin);
}
