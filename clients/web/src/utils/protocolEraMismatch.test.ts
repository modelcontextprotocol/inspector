import { describe, expect, it } from "vitest";
import {
  ProtocolError,
  SdkErrorCode,
  SdkHttpError,
  UnsupportedProtocolVersionError,
} from "@modelcontextprotocol/client";
import type { ServerProtocolEra } from "@inspector/core/mcp/types.js";
import {
  describeProtocolEraMismatch,
  isProtocolVersionRefusal,
  protocolEraMismatchOf,
  suggestedEraNames,
} from "./protocolEraMismatch";

function refusal(supported: string[]): UnsupportedProtocolVersionError {
  return new UnsupportedProtocolVersionError({
    supported,
    requested: "2025-11-25",
  });
}

function httpError(text: string): SdkHttpError {
  return new SdkHttpError(
    SdkErrorCode.ClientHttpNotImplemented,
    `Error POSTing to endpoint: ${text}`,
    { status: 400, text },
  );
}

describe("isProtocolVersionRefusal", () => {
  it("is true for a -32022 even when no era would help", () => {
    const err = refusal(["2099-01-01"]);
    expect(protocolEraMismatchOf(err, "legacy")).toBeUndefined();
    expect(isProtocolVersionRefusal(err)).toBe(true);
  });

  it("is false for anything else", () => {
    expect(isProtocolVersionRefusal(new ProtocolError(-32600, "no"))).toBe(
      false,
    );
    expect(isProtocolVersionRefusal("boom")).toBe(false);
  });
});

describe("protocolEraMismatchOf", () => {
  it("reads a thrown -32022 protocol error", () => {
    expect(protocolEraMismatchOf(refusal(["2026-07-28"]), "legacy")).toEqual({
      configuredEra: "legacy",
      supported: ["2026-07-28"],
      suggestedEras: ["modern", "auto"],
    });
  });

  it("reads a -32022 out of the body of a failed HTTP POST", () => {
    const body = JSON.stringify({
      jsonrpc: "2.0",
      id: 0,
      error: {
        code: -32022,
        message: "Unsupported protocol version 2025-11-25",
        data: { supported: ["2026-07-28"], requested: "2025-11-25" },
      },
    });
    expect(protocolEraMismatchOf(httpError(body), "legacy")).toEqual({
      configuredEra: "legacy",
      supported: ["2026-07-28"],
      suggestedEras: ["modern", "auto"],
    });
  });

  it.each<[string, unknown]>([
    ["a plain error", new Error("ECONNREFUSED")],
    ["a non-object", "boom"],
    ["another spec error", new ProtocolError(-32021, "Missing capability")],
    ["an unrecognized code", new ProtocolError(-32000, "Server error")],
    ["an HTTP error with no JSON-RPC body", httpError("Bad Request")],
  ])("is undefined for %s", (_label, err) => {
    expect(protocolEraMismatchOf(err, "legacy")).toBeUndefined();
  });

  it.each<[ServerProtocolEra, string[], ServerProtocolEra[] | undefined]>([
    ["modern", ["2025-11-25"], ["legacy", "auto"]],
    // The probe ends on a server listing only modern versions we do not speak,
    // so Auto would fail the same way and only Legacy is offered.
    ["modern", ["2025-11-25", "2099-01-01"], ["legacy"]],
    ["auto", ["2025-11-25", "2099-01-01"], ["legacy"]],
    // Auto has already tried the modern version, and has already fallen back
    // to the handshake when the server lists no modern version.
    ["auto", ["2026-07-28"], undefined],
    ["auto", ["2025-11-25"], undefined],
    // No other era would help, so there is nothing to advise.
    ["legacy", ["2025-06-18"], undefined],
    ["legacy", ["2099-01-01"], undefined],
    // Dated before the modern revision, but not one the handshake accepts.
    ["modern", ["2026-01-01"], undefined],
  ])("configured %s against %j suggests %j", (era, supported, expected) => {
    expect(
      protocolEraMismatchOf(refusal(supported), era)?.suggestedEras,
    ).toEqual(expected);
  });

  it.each<[ServerProtocolEra, ServerProtocolEra[]]>([
    ["legacy", ["modern", "auto"]],
    ["modern", ["legacy", "auto"]],
  ])(
    "offers the eras other than %s when the server lists no versions",
    (configuredEra, suggestedEras) => {
      const err = new ProtocolError(-32022, "Unsupported protocol version");
      expect(protocolEraMismatchOf(err, configuredEra)).toEqual({
        configuredEra,
        suggestedEras,
      });
    },
  );
});

describe("wording", () => {
  it("names the configured era and the supported versions", () => {
    expect(
      describeProtocolEraMismatch({
        configuredEra: "modern",
        supported: ["2025-06-18", "2025-11-25"],
        suggestedEras: ["legacy"],
      }),
    ).toBe(
      "The server does not support the protocol version used by the Modern protocol era. It supports 2025-06-18, 2025-11-25.",
    );
  });

  it("leaves the versions out when the server listed none", () => {
    expect(
      describeProtocolEraMismatch({
        configuredEra: "legacy",
        suggestedEras: ["modern", "auto"],
      }),
    ).toBe(
      "The server does not support the protocol version used by the Legacy protocol era.",
    );
  });

  it("joins the suggested eras", () => {
    expect(
      suggestedEraNames({
        configuredEra: "legacy",
        suggestedEras: ["modern", "auto"],
      }),
    ).toBe("Modern or Auto");
  });
});
