/**
 * Server Card document states for the Connection Info section's tests and
 * stories (#3368): one per state the section renders, built on one card so
 * the stories read as the same server in different situations.
 */

import { SERVER_CARD_SCHEMA_URL } from "@inspector/core/extension/server-card/constants.js";
import type {
  FoundServerCard,
  ServerCardDocumentState,
} from "@inspector/core/extension/server-card/serverCardDocument.js";

const CARD_URL = "https://weather.example.com/mcp/server-card";
const EVENTS = "io.modelcontextprotocol/events";

export const FOUND_MATCHING: FoundServerCard = {
  status: "found",
  lookup: { kind: "reserved", url: CARD_URL },
  card: {
    $schema: SERVER_CARD_SCHEMA_URL,
    name: "com.example/weather",
    title: "Weather",
    version: "1.0.0",
    description: "Forecasts and alerts.",
    remotes: [
      {
        type: "streamable-http",
        url: "https://weather.example.com/mcp",
        supportedProtocolVersions: ["2026-07-28", "2025-11-25"],
        extensionsInfo: { [EVENTS]: { webhooks: { jwks: { keys: [] } } } },
      },
    ],
  },
  cardUrl: CARD_URL,
  provenance: {
    kind: "fetched",
    url: CARD_URL,
    trustedOrigin: "https://weather.example.com",
  },
  originPath: "same",
  originChain: ["https://weather.example.com"],
  etag: '"a1b2"',
  fetchedAt: Date.now() - 120_000,
  reconciliation: { differences: [], notReported: [] },
  extensionsInfo: [
    {
      key: EVENTS,
      remoteUrl: "https://weather.example.com/mcp",
      value: { webhooks: { jwks: { keys: [] } } },
      trust: { trusted: true },
    },
  ],
};

export const FOUND_WITH_DIFFERENCES: FoundServerCard = {
  ...FOUND_MATCHING,
  reconciliation: {
    differences: [
      { field: "version", cardValue: "1.0.0", liveValue: "1.2.0" },
      {
        field: "protocolVersion",
        cardValue: "2026-07-28, 2025-11-25",
        liveValue: "negotiated 2025-06-18, not in the card's list",
      },
    ],
    notReported: [],
  },
};

export const FOUND_REDIRECTED_UNTRUSTED: FoundServerCard = {
  ...FOUND_MATCHING,
  cardUrl: "https://cards.example.net/weather",
  provenance: { kind: "fetched", url: "https://cards.example.net/weather" },
  originPath: "redirected",
  originChain: ["https://weather.example.com", "https://cards.example.net"],
  etag: undefined,
  reconciliation: {
    differences: [],
    notReported: [
      "name",
      "version",
      "title",
      "websiteUrl",
      "description",
      "icons",
    ],
  },
  extensionsInfo: [
    {
      ...FOUND_MATCHING.extensionsInfo[0]!,
      trust: { trusted: false, reason: "redirected" },
    },
  ],
};

const LOCAL_CARD_URL = "http://localhost:3260/mcp/server-card";

/** A plain-HTTP card that never left its origin: same origin, still untrusted. */
export const FOUND_HTTP_SAME_ORIGIN: FoundServerCard = {
  ...FOUND_MATCHING,
  lookup: { kind: "reserved", url: LOCAL_CARD_URL },
  cardUrl: LOCAL_CARD_URL,
  provenance: { kind: "fetched", url: LOCAL_CARD_URL },
  originPath: "same",
  originChain: ["http://localhost:3260"],
  extensionsInfo: [
    {
      ...FOUND_MATCHING.extensionsInfo[0]!,
      trust: { trusted: false, reason: "http" },
    },
  ],
};

/** A plain-HTTP card that left its origin and came back (#3383). */
export const FOUND_HTTP_BOUNCED: FoundServerCard = {
  ...FOUND_HTTP_SAME_ORIGIN,
  originPath: "redirected",
  originChain: [
    "http://localhost:3260",
    "http://127.0.0.1:3260",
    "http://localhost:3260",
  ],
};

export const FOUND_INLINE: FoundServerCard = {
  ...FOUND_MATCHING,
  lookup: {
    kind: "saved-inline",
    url: "https://weather.example.com/.well-known/ai-catalog.json",
    identifier: "weather",
  },
  cardUrl: undefined,
  provenance: { kind: "inline" },
  card: { ...FOUND_MATCHING.card, title: undefined, remotes: undefined },
  extensionsInfo: [],
};

export const NOT_OFFERED: ServerCardDocumentState = {
  status: "none",
  lookup: { kind: "reserved", url: CARD_URL },
  httpStatus: 404,
};

export const LOAD_ERROR: ServerCardDocumentState = {
  status: "error",
  lookup: { kind: "reserved", url: CARD_URL },
  message: `Server Card document from ${CARD_URL} failed validation`,
  code: "invalid-server-card",
};

export const LOADING: ServerCardDocumentState = {
  status: "loading",
  lookup: { kind: "reserved", url: CARD_URL },
};
