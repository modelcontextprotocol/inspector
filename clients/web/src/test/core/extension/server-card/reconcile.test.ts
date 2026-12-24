import { describe, it, expect } from "vitest";
import {
  matchServerCardRemote,
  reconcileWithConnection,
  type LiveConnectionFacts,
} from "@inspector/core/extension/server-card/reconcile.js";
import { SERVER_CARD_SCHEMA_URL } from "@inspector/core/extension/server-card/constants.js";
import type { ServerCard } from "@inspector/core/extension/server-card/sdkShim.js";

const URL_A = "https://weather.example.com/mcp";

function card(overrides: Partial<ServerCard> = {}): ServerCard {
  return {
    $schema: SERVER_CARD_SCHEMA_URL,
    name: "com.example/weather",
    version: "1.0.0",
    description: "Weather data.",
    remotes: [
      {
        type: "streamable-http",
        url: URL_A,
        supportedProtocolVersions: ["2026-07-28", "2025-11-25"],
      },
    ],
    ...overrides,
  };
}

function live(
  overrides: Partial<LiveConnectionFacts> = {},
): LiveConnectionFacts {
  return {
    serverInfo: { name: "com.example/weather", version: "1.0.0" },
    url: URL_A,
    transport: "streamable-http",
    protocolVersion: "2025-11-25",
    ...overrides,
  };
}

describe("reconcileWithConnection", () => {
  it("reports no differences when the card matches", () => {
    const result = reconcileWithConnection(card(), live());
    expect(result.differences).toEqual([]);
    // The default live serverInfo omits description and icons.
    expect(result.notReported).toEqual(["description", "icons"]);
    expect(result.matchedRemote?.url).toBe(URL_A);
  });

  it("reports serverInfo differences with the live value", () => {
    const result = reconcileWithConnection(
      card({ title: "Weather", websiteUrl: "https://example.com" }),
      live({
        serverInfo: {
          name: "com.example/other",
          version: "1.2.0",
          title: "Weather Live",
          websiteUrl: "https://example.org",
        },
      }),
    );
    expect(result.differences).toEqual([
      {
        field: "name",
        cardValue: "com.example/weather",
        liveValue: "com.example/other",
      },
      { field: "version", cardValue: "1.0.0", liveValue: "1.2.0" },
      { field: "title", cardValue: "Weather", liveValue: "Weather Live" },
      {
        field: "websiteUrl",
        cardValue: "https://example.com",
        liveValue: "https://example.org",
      },
    ]);
  });

  it("shows an absent live title as a dash", () => {
    const result = reconcileWithConnection(card({ title: "Weather" }), live());
    expect(result.differences).toEqual([
      { field: "title", cardValue: "Weather", liveValue: "—" },
    ]);
  });

  it("compares description and icons only where the server reports them", () => {
    const withIcons = card({ icons: [{ src: "https://x.test/a.png" }] });
    expect(reconcileWithConnection(withIcons, live()).differences).toEqual([]);
    const result = reconcileWithConnection(
      withIcons,
      live({
        serverInfo: {
          name: "com.example/weather",
          version: "1.0.0",
          description: "Live weather.",
          icons: [{ src: "https://x.test/b.png" }],
        },
      }),
    );
    expect(result.differences).toEqual([
      {
        field: "description",
        cardValue: "Weather data.",
        liveValue: "Live weather.",
      },
      {
        field: "icons",
        cardValue: "https://x.test/a.png",
        liveValue: "https://x.test/b.png",
      },
    ]);
    expect(result.notReported).toEqual([]);
  });

  it("compares icon metadata, not only the src", () => {
    const result = reconcileWithConnection(
      card({
        icons: [
          {
            src: "https://x.test/a.png",
            mimeType: "image/png",
            sizes: ["48x48"],
            theme: "light",
          },
        ],
      }),
      live({
        serverInfo: {
          name: "com.example/weather",
          version: "1.0.0",
          icons: [{ src: "https://x.test/a.png", theme: "dark" }],
        },
      }),
    );
    expect(result.differences).toEqual([
      {
        field: "icons",
        cardValue: "https://x.test/a.png (image/png, 48x48, light theme)",
        liveValue: "https://x.test/a.png (dark theme)",
      },
    ]);
  });

  it("does not compare icons when the card has none", () => {
    const result = reconcileWithConnection(
      card(),
      live({
        serverInfo: {
          name: "com.example/weather",
          version: "1.0.0",
          icons: [],
        },
      }),
    );
    expect(result.differences).toEqual([]);
  });

  it("treats an empty live icon list as absent", () => {
    const result = reconcileWithConnection(
      card({ icons: [{ src: "https://x.test/a.png" }] }),
      live({
        serverInfo: {
          name: "com.example/weather",
          version: "1.0.0",
          icons: [],
        },
      }),
    );
    expect(result.differences).toEqual([
      { field: "icons", cardValue: "https://x.test/a.png", liveValue: "—" },
    ]);
  });

  it("skips every serverInfo comparison when the server reported none", () => {
    const result = reconcileWithConnection(
      card({ version: "9.9.9" }),
      live({ serverInfo: undefined }),
    );
    expect(result.differences).toEqual([]);
    expect(result.notReported).toEqual([
      "name",
      "version",
      "title",
      "websiteUrl",
      "description",
      "icons",
    ]);
  });

  it("flags a legacy negotiated version missing from the card's list", () => {
    const result = reconcileWithConnection(
      card(),
      live({ protocolVersion: "2025-06-18" }),
    );
    expect(result.differences).toEqual([
      {
        field: "protocolVersion",
        cardValue: "2026-07-28, 2025-11-25",
        liveValue: "negotiated 2025-06-18, not in the card's list",
      },
    ]);
  });

  it("skips the legacy check with no negotiated version", () => {
    const result = reconcileWithConnection(
      card(),
      live({ protocolVersion: undefined }),
    );
    expect(result.differences).toEqual([]);
  });

  it("compares a modern server's supported versions as a set", () => {
    expect(
      reconcileWithConnection(
        card(),
        live({ discoverSupportedVersions: ["2025-11-25", "2026-07-28"] }),
      ).differences,
    ).toEqual([]);
    expect(
      reconcileWithConnection(
        card(),
        live({ discoverSupportedVersions: ["2026-07-28"] }),
      ).differences,
    ).toEqual([
      {
        field: "protocolVersion",
        cardValue: "2026-07-28, 2025-11-25",
        liveValue: "supports 2026-07-28",
      },
    ]);
    expect(
      reconcileWithConnection(card(), live({ discoverSupportedVersions: [] }))
        .differences[0]?.liveValue,
    ).toBe("supports —");
  });

  it("skips the protocol check when the remote lists no versions", () => {
    const result = reconcileWithConnection(
      card({ remotes: [{ type: "streamable-http", url: URL_A }] }),
      live({ protocolVersion: "2020-01-01" }),
    );
    expect(result.differences).toEqual([]);
  });

  it("flags a transport mismatch on the matched remote", () => {
    const result = reconcileWithConnection(card(), live({ transport: "sse" }));
    expect(result.differences).toEqual([
      { field: "transport", cardValue: "streamable-http", liveValue: "sse" },
    ]);
  });

  it("reports no matching remote as its own difference", () => {
    const result = reconcileWithConnection(
      card(),
      live({ url: "https://other.example.com/mcp" }),
    );
    expect(result.matchedRemote).toBeUndefined();
    expect(result.differences).toEqual([
      {
        field: "remote",
        cardValue: URL_A,
        liveValue: "connected to https://other.example.com/mcp",
      },
    ]);
  });

  it("redacts a credential in the connected URL's query", () => {
    const result = reconcileWithConnection(
      card(),
      live({ url: "https://other.example.com/mcp?token=secret" }),
    );
    const remote = result.differences.find((d) => d.field === "remote");
    expect(remote?.liveValue).not.toContain("secret");
    expect(remote?.liveValue).toContain("https://other.example.com/mcp?");
  });

  it("prefers the remote whose transport matches at a shared URL", () => {
    const shared = card({
      remotes: [
        { type: "sse", url: URL_A, supportedProtocolVersions: ["2024-11-05"] },
        {
          type: "streamable-http",
          url: URL_A,
          supportedProtocolVersions: ["2025-11-25"],
        },
      ],
    });
    const result = reconcileWithConnection(shared, live());
    expect(result.matchedRemote?.type).toBe("streamable-http");
    expect(result.differences).toEqual([]);
    // With no transport match, the URL match still reports the disagreement.
    const sseOnly = card({ remotes: [{ type: "sse", url: URL_A }] });
    expect(reconcileWithConnection(sseOnly, live()).differences).toEqual([
      { field: "transport", cardValue: "sse", liveValue: "streamable-http" },
    ]);
  });

  it("reports a card with no remotes", () => {
    const result = reconcileWithConnection(card({ remotes: [] }), live());
    expect(result.differences[0]).toEqual({
      field: "remote",
      cardValue: "no remotes",
      liveValue: `connected to ${URL_A}`,
    });
    expect(
      reconcileWithConnection(card({ remotes: undefined }), live())
        .differences[0]?.cardValue,
    ).toBe("no remotes");
  });
});

describe("matchServerCardRemote", () => {
  it("matches a templated remote by shape", () => {
    const templated = card({
      remotes: [
        { type: "sse", url: "https://other.test/sse" },
        {
          type: "streamable-http",
          url: "https://{region}.example.com/mcp/{tenant}",
        },
      ],
    });
    expect(
      matchServerCardRemote(templated, "https://eu.example.com/mcp/acme")?.type,
    ).toBe("streamable-http");
    // The SDK substitutes a value as written, so it may contain a slash.
    expect(
      matchServerCardRemote(templated, "https://eu.example.com/mcp/a/b")?.type,
    ).toBe("streamable-http");
    // A variable never spans the query string.
    expect(
      matchServerCardRemote(templated, "https://eu.example.com/mcp/a?x=1"),
    ).toBeUndefined();
  });

  it("gives up on a template built to backtrack", () => {
    const adversarial = card({
      remotes: [
        {
          type: "streamable-http",
          url: "https://x.test/{a}{b}{c}{d}{e}{f}{g}{h}/mcp",
        },
      ],
    });
    const longPath = `https://x.test/${"a".repeat(2_000)}/nope`;
    // Unbounded, this runs for hours; the step budget ends it, and the
    // project's test timeout is what would report a regression.
    expect(matchServerCardRemote(adversarial, longPath)).toBeUndefined();
    // The same template still matches a URL it can produce.
    expect(
      matchServerCardRemote(adversarial, "https://x.test/abcdefgh/mcp"),
    ).toBeDefined();
  });

  it("binds a repeated variable to one value", () => {
    const templated = card({
      remotes: [
        {
          type: "streamable-http",
          url: "https://{tenant}.example.com/{tenant}/mcp",
        },
      ],
    });
    expect(
      matchServerCardRemote(templated, "https://acme.example.com/acme/mcp"),
    ).toBeDefined();
    expect(
      matchServerCardRemote(templated, "https://acme.example.com/other/mcp"),
    ).toBeUndefined();
  });

  it("matches a template whose host is a variable", () => {
    const templated = card({
      remotes: [{ type: "streamable-http", url: "{base_url}/mcp" }],
    });
    expect(matchServerCardRemote(templated, "https://x.test/mcp")?.url).toBe(
      "{base_url}/mcp",
    );
  });

  it("normalizes both URLs before an exact match", () => {
    const bare = card({
      remotes: [{ type: "streamable-http", url: "https://X.test" }],
    });
    expect(matchServerCardRemote(bare, "https://x.test/")).toBeDefined();
    expect(matchServerCardRemote(bare, "not a url")).toBeUndefined();
  });

  it("compares unparseable URLs as written", () => {
    const odd = card({
      remotes: [{ type: "streamable-http", url: "https://[bad/mcp" }],
    });
    expect(matchServerCardRemote(odd, "https://[bad/mcp")).toBeDefined();
  });
});
