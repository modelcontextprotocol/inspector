import { describe, it, expect } from "vitest";
import {
  AuthChallengeError,
  challengeResourceMetadataUrl,
  AuthRecoveryRequiredError,
  AccessTokenRejectedError,
  findNestedAuthError,
  isAuthChallengeError,
  isConnectAuthRecoveryError,
  parseAuthChallengeFromError,
  parseAuthChallengeFromResponse,
  parseScopeString,
  parseWwwAuthenticateBearer,
  unionAuthorizationScopes,
} from "@inspector/core/auth/challenge.js";

describe("parseWwwAuthenticateBearer", () => {
  it("parses insufficient_scope and scope parameters", () => {
    expect(
      parseWwwAuthenticateBearer(
        'Bearer error="insufficient_scope", scope="weather:read admin:write"',
      ),
    ).toEqual({
      error: "insufficient_scope",
      scope: "weather:read admin:write",
      resourceMetadata: undefined,
      errorDescription: undefined,
    });
  });

  it("parses invalid_token and error_description", () => {
    expect(
      parseWwwAuthenticateBearer(
        'Bearer error="invalid_token", error_description="Token expired"',
      ),
    ).toEqual({
      error: "invalid_token",
      scope: undefined,
      resourceMetadata: undefined,
      errorDescription: "Token expired",
    });
  });

  it("parses unquoted RFC 6750 parameters", () => {
    expect(
      parseWwwAuthenticateBearer(
        "Bearer error=insufficient_scope, scope=weather:read",
      ),
    ).toEqual({
      error: "insufficient_scope",
      scope: "weather:read",
      resourceMetadata: undefined,
      errorDescription: undefined,
    });
  });

  it("returns empty object for non-Bearer challenges", () => {
    expect(parseWwwAuthenticateBearer('Basic realm="test"')).toEqual({});
  });

  // #3195: RFC 9449 §7.1 — a DPoP-bound token is challenged under `DPoP`.
  it("parses a DPoP-scheme challenge's auth-params like a Bearer one", () => {
    expect(
      parseWwwAuthenticateBearer(
        'DPoP error="insufficient_scope", scope="weather:read", ' +
          'resource_metadata="https://rs.example/.well-known/oauth-protected-resource", ' +
          'error_description="Needs weather", algs="ES256"',
      ),
    ).toEqual({
      error: "insufficient_scope",
      scope: "weather:read",
      resourceMetadata:
        "https://rs.example/.well-known/oauth-protected-resource",
      errorDescription: "Needs weather",
    });
  });

  it("matches the scheme case-insensitively", () => {
    expect(parseWwwAuthenticateBearer("dpop error=invalid_token").error).toBe(
      "invalid_token",
    );
  });

  it("takes the challenge carrying the error when both schemes are sent", () => {
    expect(
      parseWwwAuthenticateBearer(
        'Bearer resource_metadata="https://rs.example/prm", ' +
          'DPoP error="insufficient_scope", scope="a b", algs="ES256 PS256"',
      ),
    ).toEqual({
      error: "insufficient_scope",
      scope: "a b",
      // Advertised on the Bearer challenge only: still the resource's.
      resourceMetadata: "https://rs.example/prm",
      errorDescription: undefined,
    });
    expect(
      parseWwwAuthenticateBearer(
        'Bearer error="invalid_token", DPoP algs="ES256"',
      ).error,
    ).toBe("invalid_token");
  });

  it("falls back to the first OAuth challenge when none carries an error", () => {
    expect(
      parseWwwAuthenticateBearer('Bearer scope="x", DPoP scope="y"').scope,
    ).toBe("x");
  });

  it("does not read params from a challenge of another scheme", () => {
    expect(
      parseWwwAuthenticateBearer(
        'Basic dXNlcjpwYXNz==, Newauth error="nope", Bearer realm="api"',
      ),
    ).toEqual({
      error: undefined,
      scope: undefined,
      resourceMetadata: undefined,
      errorDescription: undefined,
    });
  });

  it("unescapes quoted-pair characters and keeps the first repeated param", () => {
    expect(
      parseWwwAuthenticateBearer(
        'Bearer error_description="say \\"hi\\"", error=a, error=b',
      ),
    ).toMatchObject({ error: "a", errorDescription: 'say "hi"' });
  });

  it("skips malformed input rather than hanging on it", () => {
    expect(
      parseWwwAuthenticateBearer(
        '=stray, x="y", "q" Bearer error = invalid_token',
      ),
    ).toMatchObject({ error: "invalid_token" });
    expect(parseWwwAuthenticateBearer("Bearer")).toEqual({
      error: undefined,
      scope: undefined,
      resourceMetadata: undefined,
      errorDescription: undefined,
    });
    expect(parseWwwAuthenticateBearer("")).toEqual({});
  });
});

describe("parseScopeString", () => {
  it("splits space-separated scopes", () => {
    expect(parseScopeString("mcp tools:read")).toEqual(["mcp", "tools:read"]);
  });

  it("returns empty array for blank input", () => {
    expect(parseScopeString(undefined)).toEqual([]);
    expect(parseScopeString("   ")).toEqual([]);
  });
});

describe("unionAuthorizationScopes", () => {
  it("unions previous and required scopes without duplicates", () => {
    expect(
      unionAuthorizationScopes("mcp tools:read", [
        "tools:read",
        "weather:read",
      ]),
    ).toEqual(["mcp", "tools:read", "weather:read"]);
  });

  it("returns required scopes when no previous scope exists", () => {
    expect(unionAuthorizationScopes(undefined, ["weather:read"])).toEqual([
      "weather:read",
    ]);
  });
});

describe("parseAuthChallengeFromResponse", () => {
  it("builds a step-up challenge from a DPoP-scheme 403 (#3195)", () => {
    const wwwAuthenticate =
      'DPoP error="insufficient_scope", scope="weather:read admin", ' +
      'resource_metadata="https://rs.example/prm", ' +
      'error_description="More scope needed", algs="ES256"';
    const challenge = parseAuthChallengeFromResponse(
      new Response(null, {
        status: 403,
        headers: { "WWW-Authenticate": wwwAuthenticate },
      }),
    );
    expect(challenge).toEqual({
      reason: "insufficient_scope",
      requiredScopes: ["weather:read", "admin"],
      resourceMetadataUrl: "https://rs.example/prm",
      message: "More scope needed",
      raw: { httpStatus: 403, wwwAuthenticate },
    });
  });

  it("maps 401 invalid_token to invalid_token reason", () => {
    const response = new Response(null, {
      status: 401,
      headers: {
        "WWW-Authenticate": 'Bearer error="invalid_token"',
      },
    });

    expect(parseAuthChallengeFromResponse(response)).toEqual({
      reason: "invalid_token",
      raw: {
        httpStatus: 401,
        wwwAuthenticate: 'Bearer error="invalid_token"',
      },
    });
  });

  it("maps 401 without error to token_expired", () => {
    const response = new Response(null, { status: 401 });
    expect(parseAuthChallengeFromResponse(response)?.reason).toBe(
      "token_expired",
    );
  });

  it("maps 401 insufficient_scope to insufficient_scope", () => {
    const response = new Response(null, {
      status: 401,
      headers: {
        "WWW-Authenticate":
          'Bearer error="insufficient_scope", scope="weather:read"',
      },
    });

    expect(parseAuthChallengeFromResponse(response)).toMatchObject({
      reason: "insufficient_scope",
      requiredScopes: ["weather:read"],
    });
  });

  it("maps 403 insufficient_scope with required scopes", () => {
    const response = new Response(null, {
      status: 403,
      headers: {
        "WWW-Authenticate":
          'Bearer error="insufficient_scope", scope="weather:read"',
      },
    });

    expect(
      parseAuthChallengeFromResponse(response, { toolName: "get_temp" }),
    ).toMatchObject({
      reason: "insufficient_scope",
      requiredScopes: ["weather:read"],
      context: { toolName: "get_temp" },
    });
  });

  it("returns undefined for non-auth statuses", () => {
    const response = new Response(null, { status: 500 });
    expect(parseAuthChallengeFromResponse(response)).toBeUndefined();
  });

  it("carries error_description into the challenge message", () => {
    const response = new Response(null, {
      status: 401,
      headers: {
        "WWW-Authenticate":
          'Bearer error="invalid_token", error_description="Token expired"',
      },
    });

    expect(parseAuthChallengeFromResponse(response)).toEqual({
      reason: "invalid_token",
      message: "Token expired",
      raw: {
        httpStatus: 401,
        wwwAuthenticate:
          'Bearer error="invalid_token", error_description="Token expired"',
      },
    });
  });

  it("maps 403 with a non-scope error to unauthorized", () => {
    const response = new Response(null, {
      status: 403,
      headers: {
        "WWW-Authenticate": 'Bearer error="invalid_token"',
      },
    });

    expect(parseAuthChallengeFromResponse(response)?.reason).toBe(
      "unauthorized",
    );
  });

  // #2515: a 403 without WWW-Authenticate is an ordinary denial of the
  // operation, not an OAuth challenge.
  it("returns undefined for a 403 without WWW-Authenticate", () => {
    const response = new Response(null, { status: 403 });
    expect(parseAuthChallengeFromResponse(response)).toBeUndefined();
  });

  it("returns undefined for a 403 with an empty WWW-Authenticate", () => {
    const response = new Response(null, {
      status: 403,
      headers: { "WWW-Authenticate": "" },
    });
    expect(parseAuthChallengeFromResponse(response)).toBeUndefined();
  });

  it("still treats a 401 without WWW-Authenticate as a challenge", () => {
    const response = new Response(null, { status: 401 });
    expect(parseAuthChallengeFromResponse(response)).toEqual({
      reason: "token_expired",
      raw: { httpStatus: 401 },
    });
  });
});

describe("parseAuthChallengeFromError", () => {
  it("extracts embedded authChallenge objects", () => {
    const challenge = {
      reason: "token_expired" as const,
    };
    expect(parseAuthChallengeFromError({ authChallenge: challenge })).toEqual(
      challenge,
    );
  });

  it("builds a challenge from status and WWW-Authenticate on errors", () => {
    expect(
      parseAuthChallengeFromError({
        status: 403,
        wwwAuthenticate:
          'Bearer error="insufficient_scope", scope="admin:write"',
      }),
    ).toMatchObject({
      reason: "insufficient_scope",
      requiredScopes: ["admin:write"],
    });
  });

  it("returns undefined for bare 401 without auth markers", () => {
    expect(parseAuthChallengeFromError({ status: 401 })).toBeUndefined();
  });

  it("returns the challenge directly for AuthChallengeError instances", () => {
    const err = new AuthChallengeError({ reason: "invalid_token" }, 401);
    expect(parseAuthChallengeFromError(err)).toEqual({
      reason: "invalid_token",
    });
  });

  it("returns undefined for non-object and null errors", () => {
    expect(parseAuthChallengeFromError("boom")).toBeUndefined();
    expect(parseAuthChallengeFromError(null)).toBeUndefined();
  });

  it("merges context into an embedded authChallenge", () => {
    expect(
      parseAuthChallengeFromError(
        {
          authChallenge: { reason: "token_expired", context: { method: "x" } },
        },
        { toolName: "get_temp" },
      ),
    ).toEqual({
      reason: "token_expired",
      context: { method: "x", toolName: "get_temp" },
    });
  });

  it("falls back to the numeric code when status is absent", () => {
    expect(
      parseAuthChallengeFromError({
        code: 403,
        wwwAuthenticate: 'Bearer error="insufficient_scope", scope="admin"',
      }),
    ).toMatchObject({
      reason: "insufficient_scope",
      requiredScopes: ["admin"],
      raw: { httpStatus: 403 },
    });
  });

  it("returns undefined when the status is neither 401 nor 403", () => {
    expect(parseAuthChallengeFromError({ status: 500 })).toBeUndefined();
  });

  it("reads WWW-Authenticate from a headers.get accessor", () => {
    expect(
      parseAuthChallengeFromError({
        status: 401,
        headers: {
          get: (name: string) =>
            name === "WWW-Authenticate" ? 'Bearer error="invalid_token"' : null,
        },
      }),
    ).toMatchObject({
      reason: "invalid_token",
      raw: { httpStatus: 401, wwwAuthenticate: 'Bearer error="invalid_token"' },
    });
  });

  it("reads WWW-Authenticate from an embedded raw challenge", () => {
    expect(
      parseAuthChallengeFromError({
        status: 401,
        authChallenge: { raw: { wwwAuthenticate: "Bearer realm=mcp" } },
      }),
    ).toMatchObject({
      reason: "token_expired",
      raw: { httpStatus: 401, wwwAuthenticate: "Bearer realm=mcp" },
    });
  });

  it("returns undefined for an empty WWW-Authenticate header", () => {
    expect(
      parseAuthChallengeFromError({ status: 401, wwwAuthenticate: "" }),
    ).toBeUndefined();
  });
});

describe("resource_metadata (RFC 9728) preservation — #2071", () => {
  const METADATA_URL = "http://127.0.0.1:3001/custom/protected-resource";
  const HEADER = `Bearer resource_metadata="${METADATA_URL}"`;

  it("keeps the advertised URL when parsing a response challenge", () => {
    const response = new Response(null, {
      status: 401,
      headers: { "WWW-Authenticate": HEADER },
    });

    expect(parseAuthChallengeFromResponse(response)).toEqual({
      reason: "token_expired",
      resourceMetadataUrl: METADATA_URL,
      raw: { httpStatus: 401, wwwAuthenticate: HEADER },
    });
  });

  it("keeps the advertised URL when parsing an error challenge", () => {
    expect(
      parseAuthChallengeFromError({ status: 401, wwwAuthenticate: HEADER }),
    ).toMatchObject({ resourceMetadataUrl: METADATA_URL });
  });

  it("omits the field entirely when the challenge does not advertise one", () => {
    const response = new Response(null, {
      status: 401,
      headers: { "WWW-Authenticate": "Bearer" },
    });

    expect(parseAuthChallengeFromResponse(response)).not.toHaveProperty(
      "resourceMetadataUrl",
    );
  });

  it("converts the stored string to a URL at the OAuth boundary", () => {
    expect(
      challengeResourceMetadataUrl({ resourceMetadataUrl: METADATA_URL })?.href,
    ).toBe(METADATA_URL);
  });

  it.each([
    ["absent", undefined],
    ["empty", ""],
    ["whitespace", "   "],
    ["not a URL", "not-a-url"],
  ])("ignores a %s resource_metadata value", (_label, value) => {
    expect(
      challengeResourceMetadataUrl({ resourceMetadataUrl: value }),
    ).toBeUndefined();
  });
});

describe("isAuthChallengeError", () => {
  it("detects AuthChallengeError instances", () => {
    const err = new AuthChallengeError({ reason: "token_expired" }, 401);
    expect(isAuthChallengeError(err)).toBe(true);
  });

  it("detects 401 and 403 with WWW-Authenticate as auth challenges", () => {
    expect(
      isAuthChallengeError({
        status: 401,
        wwwAuthenticate: 'Bearer error="invalid_token"',
      }),
    ).toBe(true);
    expect(
      isAuthChallengeError({
        status: 403,
        wwwAuthenticate: 'Bearer error="insufficient_scope"',
      }),
    ).toBe(true);
    expect(isAuthChallengeError({ status: 500 })).toBe(false);
  });

  it("does not treat bare 401/403 status without auth markers as auth challenge", () => {
    expect(isAuthChallengeError({ status: 401 })).toBe(false);
    expect(isAuthChallengeError({ status: 403 })).toBe(false);
  });

  it("does not treat connect-time unauthorized wording as auth challenge", () => {
    expect(isAuthChallengeError(new Error("network failed"))).toBe(false);
  });

  it("returns false for non-object and null errors", () => {
    expect(isAuthChallengeError("boom")).toBe(false);
    expect(isAuthChallengeError(null)).toBe(false);
  });

  it("detects an embedded authChallenge with a reason", () => {
    expect(
      isAuthChallengeError({ authChallenge: { reason: "token_expired" } }),
    ).toBe(true);
  });

  it("uses the numeric code when status is absent", () => {
    expect(
      isAuthChallengeError({
        code: 403,
        wwwAuthenticate: 'Bearer error="insufficient_scope"',
      }),
    ).toBe(true);
  });

  it("reads WWW-Authenticate from a headers.get accessor", () => {
    expect(
      isAuthChallengeError({
        status: 401,
        headers: {
          get: (name: string) =>
            name === "WWW-Authenticate" ? "Bearer realm=mcp" : null,
        },
      }),
    ).toBe(true);
  });

  it("reads WWW-Authenticate from an embedded raw challenge", () => {
    expect(
      isAuthChallengeError({
        status: 401,
        authChallenge: { raw: { wwwAuthenticate: "Bearer realm=mcp" } },
      }),
    ).toBe(true);
  });

  it("returns false for an empty WWW-Authenticate header", () => {
    expect(isAuthChallengeError({ status: 401, wwwAuthenticate: "" })).toBe(
      false,
    );
  });
});

describe("isConnectAuthRecoveryError", () => {
  it("treats AuthRecoveryRequiredError and 401 connect failures as recoverable", () => {
    expect(
      isConnectAuthRecoveryError(
        new AuthRecoveryRequiredError(new URL("https://as.example/authorize"), {
          reason: "unauthorized",
        }),
      ),
    ).toBe(true);
    const unauthorized = new Error("Unauthorized") as Error & {
      status?: number;
    };
    unauthorized.status = 401;
    expect(isConnectAuthRecoveryError(unauthorized)).toBe(true);
  });

  it("does not treat other handshake failures as recoverable", () => {
    expect(isConnectAuthRecoveryError(new Error("Connection timed out"))).toBe(
      false,
    );
    expect(
      isConnectAuthRecoveryError(
        new AuthChallengeError({ reason: "token_expired" }, 403),
      ),
    ).toBe(false);
  });
});

/**
 * The SDK's era-negotiation probe (protocolEra "auto"/"modern") reports a failed
 * `server/discover` as `SdkError(ERA_NEGOTIATION_FAILED)` and moves the real
 * error to `data.cause`, hiding the auth signal connect-time recovery matches on
 * (#1805). These cover the recovery walk over both link names.
 */
describe("AccessTokenRejectedError (#3256)", () => {
  it("names the server's error code and description", () => {
    const error = new AccessTokenRejectedError({
      reason: "invalid_token",
      message: "untrusted issuer",
      raw: {
        httpStatus: 401,
        wwwAuthenticate:
          'Bearer error="invalid_token", error_description="untrusted issuer"',
      },
    });
    expect(error.message).toContain("(invalid_token: untrusted issuer)");
  });

  it("names the HTTP status when the challenge carried no error code", () => {
    expect(
      new AccessTokenRejectedError({
        reason: "unauthorized",
        raw: { httpStatus: 403, wwwAuthenticate: "Bearer" },
      }).message,
    ).toContain("(HTTP 403)");
    expect(
      new AccessTokenRejectedError({ reason: "token_expired" }).message,
    ).toContain("(HTTP 401)");
  });

  it("does not read as an auth failure that signing in again would fix", () => {
    const error = new AccessTokenRejectedError({
      reason: "token_expired",
      raw: { httpStatus: 401 },
    });
    expect(isConnectAuthRecoveryError(error)).toBe(false);
    expect(isAuthChallengeError(error)).toBe(false);
  });
});

describe("findNestedAuthError", () => {
  const authorizationUrl = new URL("https://as.example/authorize");
  const recoveryRequired = () =>
    new AuthRecoveryRequiredError(authorizationUrl, { reason: "unauthorized" });

  it("recovers an AuthRecoveryRequiredError from `data.cause` (the SDK probe wrapper)", () => {
    const nested = recoveryRequired();
    const wrapper = new Error(
      "Version negotiation probe failed: Interactive auth recovery required",
    ) as Error & { data?: { cause?: unknown } };
    wrapper.data = { cause: nested };

    expect(findNestedAuthError(wrapper)).toBe(nested);
  });

  it("recovers an AuthChallengeError from `data.cause` (direct transport, intercepted 401)", () => {
    const nested = new AuthChallengeError({ reason: "token_expired" }, 401);
    const wrapper = new Error("Version negotiation probe failed") as Error & {
      data?: { cause?: unknown };
    };
    wrapper.data = { cause: nested };

    expect(findNestedAuthError(wrapper)).toBe(nested);
  });

  it("recovers an AccessTokenRejectedError from `data.cause` (#3256)", () => {
    const nested = new AccessTokenRejectedError({ reason: "invalid_token" });
    const wrapper = Object.assign(new Error("Version negotiation failed"), {
      data: { cause: nested },
    });

    expect(findNestedAuthError(wrapper)).toBe(nested);
  });

  it("follows the native `cause` link", () => {
    const nested = recoveryRequired();
    expect(findNestedAuthError(new Error("outer", { cause: nested }))).toBe(
      nested,
    );
  });

  it("walks more than one level and prefers the native `cause` branch", () => {
    const nested = recoveryRequired();
    const middle = new Error("middle") as Error & {
      data?: { cause?: unknown };
    };
    middle.data = { cause: nested };

    expect(findNestedAuthError(new Error("outer", { cause: middle }))).toBe(
      nested,
    );
  });

  it("returns the error itself when it is already a typed auth error", () => {
    const err = recoveryRequired();
    expect(findNestedAuthError(err)).toBe(err);
  });

  it("returns undefined when no auth error is in the chain", () => {
    const plain = new Error("outer", { cause: new Error("inner") }) as Error & {
      data?: { cause?: unknown };
    };
    plain.data = { cause: new Error("also not auth") };

    expect(findNestedAuthError(plain)).toBeUndefined();
  });

  it("returns undefined for non-object errors and a non-object `data`", () => {
    expect(findNestedAuthError(undefined)).toBeUndefined();
    expect(findNestedAuthError(null)).toBeUndefined();
    expect(findNestedAuthError("failed (401)")).toBeUndefined();
    const stringData = new Error("outer") as Error & { data?: unknown };
    stringData.data = "not an object";
    expect(findNestedAuthError(stringData)).toBeUndefined();
    const nullData = new Error("outer") as Error & { data?: unknown };
    nullData.data = null;
    expect(findNestedAuthError(nullData)).toBeUndefined();
  });

  it("terminates on a cyclic cause chain", () => {
    const a = new Error("a") as Error & { cause?: unknown };
    const b = new Error("b") as Error & { cause?: unknown };
    a.cause = b;
    b.cause = a;

    expect(findNestedAuthError(a)).toBeUndefined();
  });
});
