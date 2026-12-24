/**
 * Copy for the connected server's Server Card (#3368), shared by the web
 * Connection Info section and the TUI Info tab so the two say the same thing:
 * where the card was looked up, how it was fetched, why there is none, and
 * the name of each compared field.
 *
 * Pure: strings from state and an explicit clock; nothing here reads the wall
 * clock, so a render stays a pure function of its inputs.
 */

import { formatDuration } from "../../mcp/connectionDiagnostics.js";
import type { ServerCardDifferenceField } from "./reconcile.js";
import type {
  FoundServerCard,
  ServerCardLookup,
} from "./serverCardDocument.js";

/** How each compared field is named in a difference row. */
export const DIFFERENCE_FIELD_LABELS: Record<
  ServerCardDifferenceField,
  string
> = {
  name: "name",
  version: "version",
  title: "title",
  websiteUrl: "website URL",
  description: "description",
  icons: "icons",
  protocolVersion: "protocol version",
  remote: "remote",
  transport: "transport",
};

/** Which source the card was looked up from. */
export function describeLookup(lookup: ServerCardLookup): string {
  switch (lookup.kind) {
    case "saved-url":
      return "Card URL saved at import";
    case "saved-inline":
      return `Inline entry "${lookup.identifier}" in the AI Catalog saved at import`;
    case "reserved":
      return "Reserved location (<server URL>/server-card)";
  }
}

/**
 * How the card arrived, as one line: origin, scheme, age and ETag for a
 * fetched card; the catalog it sits in for an inline one.
 */
const ORIGIN_PATH_LABELS: Record<FoundServerCard["originPath"], string> = {
  same: "Same origin",
  redirected: "Redirected from another origin",
  unverified: "Origin path not verified",
};

export function describeProvenance(
  found: FoundServerCard,
  now: number,
): string {
  const age = `fetched ${formatDuration(now - found.fetchedAt)} ago`;
  if (found.provenance.kind === "inline") {
    return ["Inline in an AI Catalog", age].join(" · ");
  }
  const parts = [
    ORIGIN_PATH_LABELS[found.originPath],
    new URL(found.provenance.url).protocol === "https:" ? "HTTPS" : "HTTP",
    age,
  ];
  if (found.etag !== undefined) parts.push(`ETag ${found.etag}`);
  return parts.join(" · ");
}

/** The neutral "no card offered" sentence. */
export function describeNoCard(
  lookup: ServerCardLookup,
  httpStatus: number,
): string {
  return lookup.kind === "saved-inline"
    ? `The AI Catalog at ${lookup.url} is not available (${httpStatus}).`
    : `This server doesn't publish a Server Card at ${lookup.url} (${httpStatus}).`;
}

/** The line listing fields skipped because the server did not report them. */
export function describeNotReported(
  fields: readonly ServerCardDifferenceField[],
): string | undefined {
  if (fields.length === 0) return undefined;
  const names = fields.map((field) => DIFFERENCE_FIELD_LABELS[field]);
  return `Not compared, not reported by the server: ${names.join(", ")}`;
}

/** The headline over the differences table, or the match line. */
export function describeDifferenceCount(count: number): string {
  if (count === 0) return "Card matches the live connection";
  return `${count} ${count === 1 ? "difference" : "differences"} from the live connection (the live value is authoritative)`;
}

/** Where the spec lives, for the "Learn more" link. */
export const SERVER_CARD_SPEC_URL =
  "https://github.com/modelcontextprotocol/ext-server-card";
