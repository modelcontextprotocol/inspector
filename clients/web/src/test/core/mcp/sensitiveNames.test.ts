import { describe, it, expect } from "vitest";
import {
  SENSITIVE_FIELD_NAMES,
  isSensitiveFieldName,
  isSensitiveHeaderName,
} from "@inspector/core/mcp/sensitiveNames.js";

describe("isSensitiveFieldName", () => {
  it("matches every protocol credential field, in any casing", () => {
    for (const name of SENSITIVE_FIELD_NAMES) {
      expect(isSensitiveFieldName(name)).toBe(true);
      expect(isSensitiveFieldName(name.toUpperCase())).toBe(true);
    }
  });

  it("matches exactly, so OAuth metadata's non-secret *token* names stay readable", () => {
    for (const name of [
      "token_endpoint",
      "token_type",
      "token_endpoint_auth_methods_supported",
      "expires_in",
      "client_id",
    ]) {
      expect(isSensitiveFieldName(name)).toBe(false);
    }
  });
});

describe("isSensitiveHeaderName", () => {
  it("matches the credential headers #3076 found unmasked", () => {
    for (const name of [
      "Authorization",
      "Proxy-Authorization",
      "Cookie",
      "Set-Cookie",
      "X-API-Key",
      "x-mcp-remote-auth",
      "X-Auth-Token",
      "Api-Key",
      "X-Goog-Api-Key",
      "Ocp-Apim-Subscription-Key",
      "PRIVATE-TOKEN",
      "X-Secret",
      "DPoP",
      "X-Password",
    ]) {
      expect(isSensitiveHeaderName(name)).toBe(true);
    }
  });

  it("leaves the challenge and ordinary headers readable", () => {
    for (const name of [
      "WWW-Authenticate",
      "Content-Type",
      "Mcp-Session-Id",
      "MCP-Protocol-Version",
      "Retry-After",
    ]) {
      expect(isSensitiveHeaderName(name)).toBe(false);
    }
  });
});
