/**
 * Hosting-check reports shared by the modal's stories and tests: one card
 * report shaped like the spec's wireframe (a wrong media type, a missing
 * Expose-Headers, a hidden ETag) and one catalog report with an entry of each
 * carriage.
 */

import type {
  HostingCheck,
  HostingCheckReport,
} from "@inspector/core/extension/server-card/checks.js";

const CARD_URL = "https://weather.example.com/mcp/server-card";

const cardChecks: HostingCheck[] = [
  {
    group: "document",
    id: "reachable",
    label: "Reachable",
    status: "pass",
    detail: "200 on a plain GET",
    source: "discovery",
  },
  {
    group: "document",
    id: "schema",
    label: "Schema",
    status: "pass",
    detail: "Valid against the v1 Server Card schema",
    source: "discovery",
  },
  {
    group: "document",
    id: "mediaType",
    label: "Media type",
    status: "warn",
    detail:
      "Content-Type is application/json; expected application/mcp-server-card+json",
    source: "discovery",
  },
  {
    group: "document",
    id: "https",
    label: "HTTPS",
    status: "pass",
    detail: "Served over HTTPS",
    source: "discovery",
  },
  {
    group: "corsPreflight",
    id: "status",
    label: "Status",
    status: "pass",
    detail: "204",
    source: "discovery",
  },
  {
    group: "corsPreflight",
    id: "allowOrigin",
    label: "Allow-Origin",
    status: "pass",
    detail: "*",
    source: "discovery",
  },
  {
    group: "corsPreflight",
    id: "allowMethods",
    label: "Allow-Methods",
    status: "pass",
    detail: "GET",
    source: "discovery",
  },
  {
    group: "corsPreflight",
    id: "allowHeaders",
    label: "Allow-Headers",
    status: "pass",
    detail: "Content-Type, If-None-Match (both requested)",
    source: "conformance-605",
  },
  {
    group: "corsGet",
    id: "allowOrigin",
    label: "Allow-Origin",
    status: "pass",
    detail: "*",
    source: "discovery",
  },
  {
    group: "corsGet",
    id: "exposeHeaders",
    label: "Expose-Headers",
    status: "fail",
    detail: "Missing ETag, so browser clients can't revalidate",
    source: "conformance-605",
  },
  {
    group: "corsBrowser",
    id: "readable",
    label: "Readable",
    status: "pass",
    detail: "The document is readable from http://localhost:6274",
    source: "discovery",
  },
  {
    group: "corsBrowser",
    id: "etagVisible",
    label: "ETag visible",
    status: "fail",
    detail: "The server sent an ETag, but this page can't read it",
    source: "discovery",
  },
  {
    group: "caching",
    id: "cacheControl",
    label: "Cache-Control",
    status: "pass",
    detail: "public, max-age=3600",
    source: "conformance-605",
  },
  {
    group: "caching",
    id: "etag",
    label: "ETag",
    status: "pass",
    detail: '"a1b2c3"',
    source: "discovery",
  },
  {
    group: "caching",
    id: "notModified",
    label: "304 on revalidate",
    status: "pass",
    detail: 'If-None-Match: "a1b2c3" → 304 Not Modified',
    source: "discovery",
  },
  {
    group: "consistency",
    id: "compare",
    label: "Live connection",
    status: "skip",
    detail: "Connect to compare the card with the live server",
    source: "discovery",
  },
];

export const CARD_REPORT: HostingCheckReport = {
  kind: "card",
  url: CARD_URL,
  checks: cardChecks,
  requests: [
    { purpose: "Plain GET", method: "GET", url: CARD_URL, status: 200 },
    {
      purpose: "CORS preflight",
      method: "OPTIONS",
      url: CARD_URL,
      status: 204,
    },
    { purpose: "GET with Origin", method: "GET", url: CARD_URL, status: 200 },
    { purpose: "Revalidate", method: "GET", url: CARD_URL, status: 304 },
  ],
  summary: { pass: 12, warn: 1, fail: 2, skip: 1 },
};

const CATALOG_URL = "https://example.com/.well-known/ai-catalog.json";

export const CATALOG_REPORT: HostingCheckReport = {
  kind: "catalog",
  url: CATALOG_URL,
  checks: cardChecks
    .filter((c) => c.group !== "consistency")
    .map((c) => {
      if (c.id === "schema") {
        return { ...c, detail: "Valid AI Catalog with 2 entries" };
      }
      if (c.id === "mediaType") {
        return {
          ...c,
          status: "pass" as const,
          detail: "application/ai-catalog+json",
        };
      }
      return c;
    }),
  requests: [
    { purpose: "Plain GET", method: "GET", url: CATALOG_URL, status: 200 },
    {
      purpose: "CORS preflight",
      method: "OPTIONS",
      url: CATALOG_URL,
      error: "connect ECONNREFUSED",
    },
  ],
  entries: [
    {
      identifier: "weather",
      displayName: "Weather",
      carriage: "url",
      report: {
        ...CARD_REPORT,
        checks: cardChecks.filter((c) => c.group !== "consistency"),
      },
    },
    {
      identifier: "inline",
      carriage: "inline",
      report: {
        kind: "card",
        url: `${CATALOG_URL}#inline`,
        checks: [
          {
            group: "document",
            id: "schema",
            label: "Schema",
            status: "fail",
            detail: "name: Invalid string",
            source: "discovery",
          },
        ],
        requests: [],
        summary: { pass: 0, warn: 0, fail: 1, skip: 0 },
      },
    },
  ],
  summary: { pass: 24, warn: 1, fail: 5, skip: 0 },
};
