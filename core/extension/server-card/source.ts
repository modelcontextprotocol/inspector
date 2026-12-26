/**
 * Where a server's Server Card came from, saved on the server's settings when
 * it is imported from a card (#3367) and read back when the connected server's
 * card is shown (#3368).
 *
 * Two shapes, because a card reached through an AI Catalog may have no URL of
 * its own:
 * - `url`: the card was fetched from `cardUrl`, directly or through a
 *   catalog's `url` entry. Re-fetching it is one GET.
 * - `inline`: the card was embedded as `data` in the catalog at `catalogUrl`,
 *   in the entry whose `identifier` is given. Re-reading it means fetching the
 *   catalog again and picking that entry. Such a card is never a trusted source
 *   of `extensionsInfo`, whatever origin the catalog came from.
 *
 * Not a cache and not the card itself: a card is advisory metadata the server
 * may change, so only the pointer is persisted, and it is re-fetched (through
 * the card cache in `fetchCard.ts`) when needed. A server with no saved source
 * falls back to `<connected-url>/server-card` at the point of use.
 *
 * Pure: a type, its guard and URL arithmetic, safe everywhere.
 */

import { isRecord } from "../../json/isRecord.js";
import { SERVER_CARD_PATH_SUFFIX } from "./constants.js";

/** The saved origin of a server's card. */
export type ServerCardSource =
  | { kind: "url"; cardUrl: string }
  | { kind: "inline"; catalogUrl: string; identifier: string };

function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value !== "";
}

/**
 * Whether `value` is a well-formed {@link ServerCardSource}. Used on every
 * path a source enters from outside — a hand-edited `mcp.json`, the settings
 * route — so a malformed one is dropped rather than carried.
 */
export function isServerCardSource(value: unknown): value is ServerCardSource {
  if (!isRecord(value)) return false;
  if (value.kind === "url") return isNonEmptyString(value.cardUrl);
  if (value.kind === "inline") {
    return (
      isNonEmptyString(value.catalogUrl) && isNonEmptyString(value.identifier)
    );
  }
  return false;
}

/**
 * A copy carrying only the fields of its kind, so a stray key on a validated
 * source never reaches disk.
 */
export function normalizeServerCardSource(
  source: ServerCardSource,
): ServerCardSource {
  return source.kind === "url"
    ? { kind: "url", cardUrl: source.cardUrl }
    : {
        kind: "inline",
        catalogUrl: source.catalogUrl,
        identifier: source.identifier,
      };
}

/**
 * The reserved card location for an MCP endpoint, `<endpoint>/server-card`:
 * where a server with no saved source is looked up, and the one fallback the
 * import flow probes after an MCP URL that is not itself a card.
 *
 * The suffix goes on the endpoint's path, never the domain root, and a
 * trailing slash is not doubled. The query and fragment are dropped: a card is
 * public metadata, so a credential the endpoint URL carries in its query has no
 * business on the card request.
 *
 * @throws TypeError when `endpointUrl` is not a URL
 */
export function reservedServerCardUrl(endpointUrl: string): string {
  const url = new URL(endpointUrl);
  url.pathname = `${url.pathname.replace(/\/+$/, "")}${SERVER_CARD_PATH_SUFFIX}`;
  url.search = "";
  url.hash = "";
  return url.href;
}
