import { describe, it, expect } from "vitest";
import {
  cardWebhookIdentity,
  checkEd25519Jwk,
  isCidr,
  MAX_SIGNING_KEYS,
  parseEventsWebhooksInfo,
  trustedSigningKeys,
} from "@inspector/core/extension/events/serverIdentity.js";
import type { FoundServerCard } from "@inspector/core/extension/server-card/serverCardDocument.js";
import { SERVER_CARD_SCHEMA_URL } from "@inspector/core/extension/server-card/constants.js";
import type { ServerCardRemote } from "@inspector/core/extension/server-card/sdkShim.js";

/**
 * Events webhook server identity from a Server Card (#3370): the permissive
 * JWK / CIDR checks, and reading the entry only through the trusted use path.
 */

const EVENTS = "io.modelcontextprotocol/events";
// RFC 8032 test vector 1's public key, as the test-server fixture card uses.
const X = "11qYAYKxCrfVS_7TyWQHOg7hcvPapiMlrwIaaPcHURo";
const KEY = { kty: "OKP", crv: "Ed25519", kid: "k1", x: X } as const;
const MCP_URL = "https://weather.example.com/mcp";

describe("checkEd25519Jwk", () => {
  it("accepts an ed25519 public key, with or without a kid", () => {
    expect(checkEd25519Jwk(KEY)).toEqual({ key: KEY });
    expect(checkEd25519Jwk({ kty: "OKP", crv: "Ed25519", x: X })).toEqual({
      key: { kty: "OKP", crv: "Ed25519", x: X },
    });
  });

  it.each([
    ["a non-object", "k", /not a JWK object/],
    ["an RSA key", { kty: "RSA", n: "x", e: "AQAB" }, /not an ed25519 key/],
    ["an X25519 key", { kty: "OKP", crv: "X25519", x: X }, /not an ed25519/],
    ["a private key", { ...KEY, d: X }, /private key/],
    ["a missing x", { kty: "OKP", crv: "Ed25519" }, /32-byte/],
    ["a short x", { ...KEY, x: "AAAA" }, /32-byte/],
    ["a non-base64url x", { ...KEY, x: `${X.slice(0, -1)}+` }, /32-byte/],
    ["an impossible length", { ...KEY, x: "A" }, /32-byte/],
    ["a numeric kid", { ...KEY, kid: 7 }, /kid/],
  ])("refuses %s", (_name, value, problem) => {
    const checked = checkEd25519Jwk(value);
    expect("problem" in checked && checked.problem).toMatch(problem);
  });
});

describe("isCidr", () => {
  it.each(["203.0.113.0/24", "0.0.0.0/0", "2001:db8::/32", "::/0"])(
    "accepts %s",
    (value) => expect(isCidr(value)).toBe(true),
  );
  it.each([
    7,
    "203.0.113.0",
    "203.0.113.0/33",
    "256.0.0.0/8",
    "203.0.113.0/2/4",
    "203.0.113.0/x",
    "2001:db8::/129",
    "fe80::1%en0/64",
    "::1]?[not-an-ip/64",
    "::1]#[not-an-ip/64",
    "not-an-ip/8",
    "2001:db8:::1/64",
  ])("refuses %s", (value) => expect(isCidr(value)).toBe(false));
});

describe("parseEventsWebhooksInfo", () => {
  it("is undefined without a webhooks member", () => {
    expect(parseEventsWebhooksInfo(undefined)).toBeUndefined();
    expect(parseEventsWebhooksInfo({ other: 1 })).toBeUndefined();
  });

  it("keeps the good entries and names the bad ones", () => {
    expect(
      parseEventsWebhooksInfo({
        webhooks: {
          signingKeys: { keys: [KEY, { kty: "RSA" }] },
          egressIpRanges: ["203.0.113.0/24", "nope"],
        },
      }),
    ).toEqual({
      signingKeys: [KEY],
      egressIpRanges: ["203.0.113.0/24"],
      problems: [
        'signingKeys.keys[1] is not an ed25519 key (kty "OKP", crv "Ed25519")',
        "egressIpRanges[1] is not a CIDR",
      ],
    });
  });

  it("reports a malformed webhooks member, key set and range list", () => {
    expect(parseEventsWebhooksInfo({ webhooks: [] })?.problems).toEqual([
      "webhooks is not an object",
    ]);
    expect(
      parseEventsWebhooksInfo({
        webhooks: { signingKeys: [KEY], egressIpRanges: "203.0.113.0/24" },
      })?.problems,
    ).toEqual([
      "signingKeys is not a JWK set ({ keys: [...] })",
      "egressIpRanges is not an array",
    ]);
  });

  it("accepts an empty webhooks member", () => {
    expect(parseEventsWebhooksInfo({ webhooks: {} })).toEqual({
      signingKeys: [],
      egressIpRanges: [],
      problems: [],
    });
  });

  it(`uses at most ${MAX_SIGNING_KEYS} keys and reports the rest`, () => {
    const keys = Array.from({ length: MAX_SIGNING_KEYS + 1 }, (_, i) => ({
      ...KEY,
      kid: `k${i}`,
    }));
    const info = parseEventsWebhooksInfo({
      webhooks: { signingKeys: { keys } },
    });
    expect(info?.signingKeys).toHaveLength(MAX_SIGNING_KEYS);
    expect(info?.problems).toEqual([
      `signingKeys.keys[${MAX_SIGNING_KEYS}] is past the first ${MAX_SIGNING_KEYS} keys`,
    ]);
  });
});

const ENTRY = {
  webhooks: { signingKeys: { keys: [KEY] }, egressIpRanges: ["2001:db8::/32"] },
};
const REMOTE: ServerCardRemote = {
  type: "streamable-http",
  url: MCP_URL,
  extensionsInfo: { [EVENTS]: ENTRY },
};
const CARD_URL = "https://weather.example.com/mcp/server-card";
const INFO = {
  signingKeys: [KEY],
  egressIpRanges: ["2001:db8::/32"],
  problems: [],
};

function found(overrides: Partial<FoundServerCard> = {}): FoundServerCard {
  return {
    status: "found",
    lookup: { kind: "reserved", url: CARD_URL },
    card: {
      $schema: SERVER_CARD_SCHEMA_URL,
      name: "com.example/weather",
      version: "1.0.0",
      description: "Forecasts.",
      remotes: [REMOTE],
    },
    cardUrl: CARD_URL,
    provenance: {
      kind: "fetched",
      url: CARD_URL,
      trustedOrigin: "https://weather.example.com",
    },
    originPath: "same",
    originChain: ["https://weather.example.com"],
    fetchedAt: 0,
    reconciliation: {
      differences: [],
      notReported: [],
      matchedRemote: REMOTE,
    },
    extensionsInfo: [
      {
        key: EVENTS,
        remoteUrl: MCP_URL,
        value: ENTRY,
        trust: { trusted: true },
      },
    ],
    connectedUrl: MCP_URL,
    ...overrides,
  };
}

describe("cardWebhookIdentity", () => {
  it("is pending before and during the lookup", () => {
    expect(cardWebhookIdentity({ status: "idle" })).toEqual({
      kind: "pending",
    });
    expect(
      cardWebhookIdentity({
        status: "loading",
        lookup: { kind: "reserved", url: CARD_URL },
      }),
    ).toEqual({ kind: "pending" });
  });

  it("is none with no card", () => {
    expect(
      cardWebhookIdentity({
        status: "none",
        lookup: { kind: "reserved", url: CARD_URL },
        httpStatus: 404,
      }),
    ).toEqual({ kind: "none" });
  });

  it("is trusted on the matched remote of a same-origin HTTPS card", () => {
    const identity = cardWebhookIdentity(found());
    expect(identity).toEqual({ kind: "trusted", info: INFO });
    expect(trustedSigningKeys(identity)).toEqual([KEY]);
  });

  it("is none when the matched remote has no Events webhooks entry", () => {
    const bare: ServerCardRemote = { type: "streamable-http", url: MCP_URL };
    expect(
      cardWebhookIdentity(
        found({
          reconciliation: {
            differences: [],
            notReported: [],
            matchedRemote: bare,
          },
        }),
      ),
    ).toEqual({ kind: "none" });
  });

  it("is untrusted, with the display list's reason, for a redirected card", () => {
    const identity = cardWebhookIdentity(
      found({
        provenance: { kind: "fetched", url: CARD_URL },
        extensionsInfo: [
          {
            key: EVENTS,
            remoteUrl: MCP_URL,
            value: ENTRY,
            trust: { trusted: false, reason: "redirected" },
          },
        ],
      }),
    );
    expect(identity).toEqual({
      kind: "untrusted",
      reason: "redirected",
      info: INFO,
    });
    expect(trustedSigningKeys(identity)).toEqual([]);
  });

  it("is untrusted for an inline card", () => {
    expect(
      cardWebhookIdentity(
        found({
          provenance: { kind: "inline" },
          extensionsInfo: [
            {
              key: EVENTS,
              remoteUrl: MCP_URL,
              value: ENTRY,
              trust: { trusted: false, reason: "inline" },
            },
          ],
        }),
      ),
    ).toMatchObject({ kind: "untrusted", reason: "inline" });
  });

  it("falls back to other-origin when the connection's origin is not the card's", () => {
    expect(
      cardWebhookIdentity(
        found({ connectedUrl: "https://elsewhere.example/mcp" }),
      ),
    ).toMatchObject({ kind: "untrusted", reason: "other-origin" });
  });

  it("is unmatched when an entry exists but no remote matches the connection", () => {
    expect(
      cardWebhookIdentity(
        found({ reconciliation: { differences: [], notReported: [] } }),
      ),
    ).toEqual({ kind: "unmatched", info: INFO });
    expect(
      cardWebhookIdentity(
        found({
          reconciliation: { differences: [], notReported: [] },
          extensionsInfo: [],
        }),
      ),
    ).toEqual({ kind: "none" });
    expect(
      cardWebhookIdentity(
        found({
          reconciliation: { differences: [], notReported: [] },
          extensionsInfo: [
            {
              key: "other",
              remoteUrl: MCP_URL,
              value: ENTRY,
              trust: { trusted: true },
            },
            {
              key: EVENTS,
              remoteUrl: MCP_URL,
              value: {},
              trust: { trusted: true },
            },
            {
              key: EVENTS,
              remoteUrl: MCP_URL,
              value: ENTRY,
              trust: { trusted: true },
            },
          ],
        }),
      ),
    ).toEqual({ kind: "unmatched", info: INFO });
    expect(cardWebhookIdentity(found({ connectedUrl: undefined }))).toEqual({
      kind: "unmatched",
      info: INFO,
    });
  });
});
