/**
 * Where a server's Server Card disagrees with the live connection (#3368).
 *
 * A card is advisory: the spec says the runtime value wins whenever the two
 * differ. Showing the differences is the Inspector's job applied to a new
 * document, so this module turns the SDK's {@link reconcileServerCard} plus
 * the comparisons it leaves to the caller into one list a surface can render:
 *
 * - **From `serverInfo`** (the SDK's part): `name`, `version`, `title`,
 *   `websiteUrl`, and here also `description` and `icons`. A modern server may
 *   omit `serverInfo`; the Inspector then shows a catalog fallback name, which
 *   is not live data, so every `serverInfo` comparison is **skipped** and
 *   listed as not reported rather than graded against the fallback.
 * - **Protocol versions.** On a modern connection the card's
 *   `supportedProtocolVersions` is compared with `server/discover`'s
 *   `supportedVersions` as a set; on a legacy one, the negotiated version must
 *   appear in the card's list (the SDK's check).
 * - **The remote.** The card remote this connection matches is the one whose
 *   URL, with its `{var}` templates filled, equals the connected URL. Its
 *   `type` is compared with the connected transport; no match at all is a
 *   difference of its own.
 *
 * Pure: no I/O, safe in the browser bundle and the Node clients alike.
 */

import type { Implementation } from "@modelcontextprotocol/client";
import {
  reconcileServerCard,
  type ServerCard,
  type ServerCardRemote,
} from "./sdkShim.js";

/** What the live connection reports, as the comparison needs it. */
export interface LiveConnectionFacts {
  /** The server's `serverInfo`, or undefined when it reported none. */
  serverInfo: Implementation | undefined;
  /** The connected endpoint URL. */
  url: string;
  /** The connected transport. */
  transport: "streamable-http" | "sse";
  /** The negotiated protocol version (legacy) or the one in use (modern). */
  protocolVersion?: string;
  /** `server/discover`'s `supportedVersions`, on a modern connection only. */
  discoverSupportedVersions?: readonly string[];
}

/** A field the comparison covers. */
export type ServerCardDifferenceField =
  | "name"
  | "version"
  | "title"
  | "websiteUrl"
  | "description"
  | "icons"
  | "protocolVersion"
  | "remote"
  | "transport";

/** One disagreement. `liveValue` is authoritative. */
export interface ServerCardDifference {
  field: ServerCardDifferenceField;
  cardValue: string;
  liveValue: string;
}

/** The comparison's result. */
export interface ServerCardReconciliation {
  differences: ServerCardDifference[];
  /** The card remote this connection matches, if any. */
  matchedRemote?: ServerCardRemote;
  /**
   * Fields not compared because the server did not report them: every
   * `serverInfo` field when `serverInfo` is absent.
   */
  notReported: ServerCardDifferenceField[];
}

const SERVER_INFO_FIELDS: ServerCardDifferenceField[] = [
  "name",
  "version",
  "title",
  "websiteUrl",
  "description",
  "icons",
];

/** Shown for a value one side does not carry. */
const ABSENT = "—";

// The spec's template grammar, `{var}`. A filled variable is one URL segment
// fragment: it never spans a `/`, `?` or `#`.
const TEMPLATE_VAR = /\{[a-zA-Z_][a-zA-Z0-9_]*\}/;

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** `href` of a URL, or the input when it does not parse. */
function normalizeUrl(url: string): string {
  try {
    return new URL(url).href;
  } catch {
    return url;
  }
}

/**
 * Whether `remote`'s URL template, with every `{var}` filled somehow, can be
 * `connectedUrl`. Values the user typed at import are not stored, so the match
 * is on the template's shape rather than on a resolved URL.
 */
function remoteMatches(
  remote: ServerCardRemote,
  connectedUrl: string,
): boolean {
  const target = normalizeUrl(connectedUrl);
  if (!TEMPLATE_VAR.test(remote.url)) {
    return normalizeUrl(remote.url) === target;
  }
  const [head = "", ...rest] = remote.url.split(TEMPLATE_VAR).map(escapeRegExp);
  // A variable that opens the template is a whole base URL (`{base_url}/mcp`),
  // so it may span the scheme and host; any later one is a segment fragment.
  const pattern =
    head === "" ? `.+${rest.join("[^/?#]+")}` : [head, ...rest].join("[^/?#]+");
  // Compared against both spellings: a template whose host is a variable does
  // not normalize, so the connected URL is tried as typed too.
  const regex = new RegExp(`^${pattern}$`);
  return regex.test(target) || regex.test(connectedUrl);
}

/** The card remote the connection at `connectedUrl` matches, if any. */
export function matchServerCardRemote(
  card: ServerCard,
  connectedUrl: string,
): ServerCardRemote | undefined {
  return card.remotes?.find((remote) => remoteMatches(remote, connectedUrl));
}

function iconsKey(icons: readonly { src: string }[] | undefined): string {
  return icons === undefined || icons.length === 0
    ? ABSENT
    : icons.map((icon) => icon.src).join(", ");
}

function sameVersionSet(a: readonly string[], b: readonly string[]): boolean {
  const left = new Set(a);
  const right = new Set(b);
  return left.size === right.size && [...left].every((v) => right.has(v));
}

/** Differences from the server's `serverInfo`, the SDK's check included. */
function serverInfoDifferences(
  card: ServerCard,
  serverInfo: Implementation,
): ServerCardDifference[] {
  const differences: ServerCardDifference[] = reconcileServerCard(
    card,
    serverInfo,
  ).map((mismatch) => ({
    field: mismatch.field,
    cardValue: mismatch.cardValue ?? ABSENT,
    liveValue: mismatch.runtimeValue ?? ABSENT,
  }));
  // Compared only where the server reports a value: a server that omits its
  // description says nothing the card could contradict.
  if (
    serverInfo.description !== undefined &&
    card.description !== serverInfo.description
  ) {
    differences.push({
      field: "description",
      cardValue: card.description,
      liveValue: serverInfo.description,
    });
  }
  if (
    serverInfo.icons !== undefined &&
    card.icons !== undefined &&
    iconsKey(card.icons) !== iconsKey(serverInfo.icons)
  ) {
    differences.push({
      field: "icons",
      cardValue: iconsKey(card.icons),
      liveValue: iconsKey(serverInfo.icons),
    });
  }
  return differences;
}

/** The protocol-version difference for the matched remote, if any. */
function protocolDifference(
  remote: ServerCardRemote,
  live: LiveConnectionFacts,
): ServerCardDifference | undefined {
  const supported = remote.supportedProtocolVersions;
  if (supported === undefined) return undefined;
  if (live.discoverSupportedVersions !== undefined) {
    if (sameVersionSet(supported, live.discoverSupportedVersions)) {
      return undefined;
    }
    return {
      field: "protocolVersion",
      cardValue: supported.join(", "),
      liveValue: `supports ${live.discoverSupportedVersions.join(", ") || ABSENT}`,
    };
  }
  if (
    live.protocolVersion === undefined ||
    supported.includes(live.protocolVersion)
  ) {
    return undefined;
  }
  return {
    field: "protocolVersion",
    cardValue: supported.join(", "),
    liveValue: `negotiated ${live.protocolVersion}, not in the card's list`,
  };
}

/**
 * Every difference between `card` and the live connection, with the remote it
 * matched and the fields skipped as not reported.
 */
export function reconcileWithConnection(
  card: ServerCard,
  live: LiveConnectionFacts,
): ServerCardReconciliation {
  const differences: ServerCardDifference[] =
    live.serverInfo === undefined
      ? []
      : serverInfoDifferences(card, live.serverInfo);
  const notReported = live.serverInfo === undefined ? SERVER_INFO_FIELDS : [];

  const matchedRemote = matchServerCardRemote(card, live.url);
  if (matchedRemote === undefined) {
    differences.push({
      field: "remote",
      cardValue:
        card.remotes === undefined || card.remotes.length === 0
          ? "no remotes"
          : card.remotes.map((remote) => remote.url).join(", "),
      liveValue: `connected to ${live.url}`,
    });
    return { differences, notReported };
  }

  if (matchedRemote.type !== live.transport) {
    differences.push({
      field: "transport",
      cardValue: matchedRemote.type,
      liveValue: live.transport,
    });
  }
  const protocol = protocolDifference(matchedRemote, live);
  if (protocol !== undefined) differences.push(protocol);
  return { differences, matchedRemote, notReported };
}
