import { describe, it, expect } from "vitest";
import {
  DIFFERENCE_FIELD_LABELS,
  describeDifferenceCount,
  describeLookup,
  describeNoCard,
  describeNotReported,
  describeProvenance,
} from "@inspector/core/extension/server-card/display.js";
import type { FoundServerCard } from "@inspector/core/extension/server-card/serverCardDocument.js";
import { SERVER_CARD_SCHEMA_URL } from "@inspector/core/extension/server-card/constants.js";

function found(overrides: Partial<FoundServerCard> = {}): FoundServerCard {
  return {
    status: "found",
    lookup: { kind: "reserved", url: "https://x.test/mcp/server-card" },
    card: {
      $schema: SERVER_CARD_SCHEMA_URL,
      name: "com.example/weather",
      version: "1.0.0",
      description: "Weather.",
    },
    cardUrl: "https://x.test/mcp/server-card",
    provenance: {
      kind: "fetched",
      url: "https://x.test/mcp/server-card",
      trustedOrigin: "https://x.test",
    },
    originPath: "same",
    originChain: ["https://x.test"],
    fetchedAt: 1_000_000,
    reconciliation: { differences: [], notReported: [] },
    extensionsInfo: [],
    ...overrides,
  };
}

describe("describeLookup", () => {
  it("names each source", () => {
    expect(describeLookup({ kind: "saved-url", url: "u" })).toBe(
      "Card URL saved at import",
    );
    expect(
      describeLookup({ kind: "saved-inline", url: "u", identifier: "wx" }),
    ).toBe('Inline entry "wx" in the AI Catalog saved at import');
    expect(describeLookup({ kind: "reserved", url: "u" })).toBe(
      "Reserved location (<server URL>/server-card)",
    );
  });
});

describe("describeProvenance", () => {
  it("describes a same-origin HTTPS fetch with its age and ETag", () => {
    expect(
      describeProvenance(found({ etag: '"a1b2"' }), 1_000_000 + 120_000),
    ).toBe('Same origin · HTTPS · fetched 2m00s ago · ETag "a1b2"');
  });

  it("says an HTTP fetch stayed on its origin when every hop did", () => {
    expect(
      describeProvenance(
        found({
          originChain: ["http://x.test"],
          provenance: { kind: "fetched", url: "http://x.test/card" },
        }),
        1_000_500,
      ),
    ).toBe("Same origin · HTTP · fetched 500ms ago");
  });

  it("names every origin a redirected HTTP fetch passed through", () => {
    expect(
      describeProvenance(
        found({
          originPath: "redirected",
          originChain: ["http://x.test", "http://cards.test", "http://x.test"],
          provenance: { kind: "fetched", url: "http://x.test/card" },
        }),
        1_000_500,
      ),
    ).toBe(
      "Redirected: http://x.test → http://cards.test → http://x.test · HTTP · fetched 500ms ago",
    );
  });

  it("describes an inline card", () => {
    expect(
      describeProvenance(found({ provenance: { kind: "inline" } }), 1_005_000),
    ).toBe("Inline in an AI Catalog · fetched 5s ago");
  });
});

describe("describeNoCard", () => {
  it("names the card URL, or the catalog for an inline source", () => {
    expect(
      describeNoCard({ kind: "reserved", url: "https://x.test/c" }, 404),
    ).toBe(
      "This server doesn't publish a Server Card at https://x.test/c (404).",
    );
    expect(
      describeNoCard(
        { kind: "saved-inline", url: "https://x.test/cat", identifier: "wx" },
        410,
      ),
    ).toBe("The AI Catalog at https://x.test/cat is not available (410).");
  });
});

describe("describeNotReported", () => {
  it("lists skipped fields, or nothing", () => {
    expect(describeNotReported([])).toBeUndefined();
    expect(describeNotReported(["name", "websiteUrl"])).toBe(
      "Not compared, not reported by the server: name, website URL",
    );
  });
});

describe("describeDifferenceCount", () => {
  it("counts differences", () => {
    expect(describeDifferenceCount(0)).toBe("Card matches the live connection");
    expect(describeDifferenceCount(1)).toBe(
      "1 difference from the live connection (the live value is authoritative)",
    );
    expect(describeDifferenceCount(2)).toMatch(/^2 differences/);
  });
});

describe("DIFFERENCE_FIELD_LABELS", () => {
  it("labels protocolVersion for reading", () => {
    expect(DIFFERENCE_FIELD_LABELS.protocolVersion).toBe("protocol version");
  });
});
