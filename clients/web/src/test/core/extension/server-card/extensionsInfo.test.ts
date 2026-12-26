import { describe, it, expect } from "vitest";
import {
  listExtensionsInfo,
  UNTRUSTED_REASON_LABELS,
  usableExtensionsInfo,
} from "@inspector/core/extension/server-card/extensionsInfo.js";
import type { ServerCardRemote } from "@inspector/core/extension/server-card/sdkShim.js";

const EVENTS = "io.modelcontextprotocol/events";
const INFO = { [EVENTS]: { webhooks: { jwks: [] } } };

const remote: ServerCardRemote = {
  type: "streamable-http",
  url: "https://weather.example.com/mcp",
  extensionsInfo: INFO,
};

const trustedFetch = {
  kind: "fetched" as const,
  url: "https://weather.example.com/mcp/server-card",
  trustedOrigin: "https://weather.example.com",
};

describe("listExtensionsInfo", () => {
  it("trusts a same-origin HTTPS card", () => {
    expect(listExtensionsInfo([remote], trustedFetch)).toEqual([
      {
        key: EVENTS,
        remoteUrl: remote.url,
        value: INFO[EVENTS],
        trust: { trusted: true },
      },
    ]);
  });

  it("marks a card hosted on another origin", () => {
    const entries = listExtensionsInfo([remote], {
      kind: "fetched",
      url: "https://cards.example.net/weather",
      trustedOrigin: "https://cards.example.net",
    });
    expect(entries[0]?.trust).toEqual({
      trusted: false,
      reason: "other-origin",
    });
  });

  it("marks a cross-origin redirect", () => {
    const entries = listExtensionsInfo([remote], {
      kind: "fetched",
      url: "https://weather.example.com/mcp/server-card",
    });
    expect(entries[0]?.trust).toEqual({ trusted: false, reason: "redirected" });
  });

  it("never trusts plain HTTP", () => {
    const entries = listExtensionsInfo(
      [{ ...remote, url: "http://weather.example.com/mcp" }],
      { kind: "fetched", url: "http://weather.example.com/mcp/server-card" },
    );
    expect(entries[0]?.trust).toEqual({ trusted: false, reason: "http" });
  });

  it("never trusts an inline catalog entry", () => {
    const entries = listExtensionsInfo([remote], { kind: "inline" });
    expect(entries[0]?.trust).toEqual({ trusted: false, reason: "inline" });
  });

  it("marks a templated remote with no defaults as unresolved", () => {
    const entries = listExtensionsInfo(
      [{ ...remote, url: "https://{region}.example.com/mcp" }],
      trustedFetch,
    );
    expect(entries[0]?.trust).toEqual({
      trusted: false,
      reason: "unresolved-remote",
    });
  });

  it("judges the origin by the URL alone, not by missing header inputs", () => {
    const entries = listExtensionsInfo(
      [
        {
          ...remote,
          headers: [{ name: "X-Key", isRequired: true, isSecret: true }],
        },
      ],
      trustedFetch,
    );
    expect(entries[0]?.trust).toEqual({ trusted: true });
  });

  it("takes the matched remote's origin from the connected URL", () => {
    const templated = { ...remote, url: "https://{region}.example.com/mcp" };
    const entries = listExtensionsInfo(
      [templated],
      {
        kind: "fetched",
        url: "https://eu.example.com/mcp/server-card",
        trustedOrigin: "https://eu.example.com",
      },
      { matchedRemote: templated, connectedUrl: "https://eu.example.com/mcp" },
    );
    expect(entries[0]?.trust).toEqual({ trusted: true });
    expect(
      listExtensionsInfo([templated], trustedFetch, {
        matchedRemote: templated,
        connectedUrl: "not a url",
      })[0]?.trust,
    ).toEqual({ trusted: false, reason: "unresolved-remote" });
  });

  it("skips remotes with no extensionsInfo and tolerates no remotes", () => {
    expect(
      listExtensionsInfo(
        [{ type: "sse", url: "https://weather.example.com/sse" }],
        trustedFetch,
      ),
    ).toEqual([]);
    expect(listExtensionsInfo(undefined, trustedFetch)).toEqual([]);
  });

  it("labels every untrusted reason", () => {
    expect(Object.keys(UNTRUSTED_REASON_LABELS).sort()).toEqual(
      [
        "http",
        "inline",
        "other-origin",
        "redirected",
        "unresolved-remote",
      ].sort(),
    );
  });
});

describe("usableExtensionsInfo", () => {
  it("returns the entries only for a trusted card", () => {
    expect(usableExtensionsInfo(remote, remote.url, trustedFetch)).toEqual(
      INFO,
    );
    expect(
      usableExtensionsInfo(remote, remote.url, {
        kind: "fetched",
        url: trustedFetch.url,
      }),
    ).toBeUndefined();
    expect(
      usableExtensionsInfo(remote, remote.url, { kind: "inline" }),
    ).toBeUndefined();
  });
});
