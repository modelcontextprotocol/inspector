import { describe, it, expect, vi, afterEach } from "vitest";
import {
  attachTextMask,
  CliExitCodeError,
  EXIT_CODES,
  classifyError,
  formatErrorOutput,
  handleError,
  mapJsonStrings,
} from "@inspector/core/cli/error-handler.js";
import {
  OAuthError,
  ProtocolError,
  ResourceNotFoundError,
  SdkError,
  SdkErrorCode,
  SdkHttpError,
  UnauthorizedError,
} from "@modelcontextprotocol/client";
import {
  OAuthCallbackError,
  OAuthCallbackTimeoutError,
} from "@inspector/core/auth/node/runner-interactive-oauth.js";
import { AccessTokenRejectedError } from "@inspector/core/auth/challenge.js";
import { prefixedFailure } from "@inspector/core/mcp/prefixedFailure.js";
import { FetchTargetError } from "@inspector/core/auth/fetchRefusal.js";
import {
  MissingStdioCommandError,
  UnsupportedServerUrlSchemeError,
} from "@inspector/core/mcp/config.js";
import { ToolOutputValidationError } from "@inspector/core/mcp/toolOutputValidation.js";
import { annotateRateLimit } from "@inspector/core/mcp/rateLimit.js";
import {
  SecretFileLockHeldError,
  SecretStoreUnavailableError,
} from "@inspector/core/auth/node/secret-store.js";
import { OAuthStateFileUnrecognizedError } from "@inspector/core/auth/node/oauth-persist-file.js";

/**
 * `handleError` is the binary's last-resort error sink (wired up in
 * `src/index.ts`). It is exercised in-process here — rather than only through
 * the spawned binary — so its source is measured under the CLI coverage gate
 * (#1484). `process.exit` is stubbed so asserting on it doesn't tear down the
 * test worker.
 */
describe("handleError", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("emits a JSON error envelope on stderr and exits with the classified code", async () => {
    const writeSpy = vi.spyOn(process.stderr, "write").mockImplementation(((
      _chunk: unknown,
      cb?: () => void,
    ) => {
      cb?.();
      return true;
    }) as never);
    const exitSpy = vi
      .spyOn(process, "exit")
      .mockImplementation((() => undefined) as never);

    await handleError(new Error("boom"));

    expect(exitSpy).toHaveBeenCalledWith(EXIT_CODES.USAGE);
    const written = writeSpy.mock.calls[0]![0] as string;
    const parsed = JSON.parse(written) as {
      error: { code: string; message: string };
    };
    expect(parsed.error.code).toBe("error");
    expect(parsed.error.message).toBe("boom");
  });

  it("uses a CliExitCodeError's exitCode and envelope code", async () => {
    vi.spyOn(process.stderr, "write").mockImplementation(((
      _chunk: unknown,
      cb?: () => void,
    ) => {
      cb?.();
      return true;
    }) as never);
    const exitSpy = vi
      .spyOn(process, "exit")
      .mockImplementation((() => undefined) as never);

    await handleError(
      new CliExitCodeError(EXIT_CODES.NO_APP, "no app", { code: "no_app" }),
    );

    expect(exitSpy).toHaveBeenCalledWith(EXIT_CODES.NO_APP);
  });

  it("exits only after stderr has taken the envelope", async () => {
    // The whole point of the await: a pipe defers the write, and
    // `process.exit()` discards anything still queued. A spy that called back
    // synchronously would pass with or without it, so this one defers.
    let flushed = false;
    vi.spyOn(process.stderr, "write").mockImplementation(((
      _chunk: unknown,
      cb?: () => void,
    ) => {
      setTimeout(() => {
        flushed = true;
        cb?.();
      }, 0);
      return false;
    }) as never);
    const exitSpy = vi
      .spyOn(process, "exit")
      .mockImplementation((() => undefined) as never);

    await handleError(new Error("boom"));

    expect(flushed).toBe(true);
    expect(exitSpy).toHaveBeenCalledWith(EXIT_CODES.USAGE);
  });
});

describe("classifyError", () => {
  it("classifies a 401 status as AUTH_REQUIRED", () => {
    const err = Object.assign(new Error("Unauthorized"), { status: 401 });
    const { exitCode, envelope } = classifyError(err, {
      url: "https://x.example/mcp",
    });
    expect(exitCode).toBe(EXIT_CODES.AUTH_REQUIRED);
    expect(envelope.code).toBe("auth_required");
    expect(envelope.status).toBe(401);
    expect(envelope.url).toBe("https://x.example/mcp");
  });

  it("derives schema_unportable from the exit code when no envelope is given", () => {
    // `CliExitCodeError` lets a caller omit the envelope, in which case the
    // machine code comes from `codeForExit`. A new exit code that is missing
    // there degrades to the generic `error`, which is exactly the kind of
    // silent mislabelling the code map exists to prevent (#1005).
    const { exitCode, envelope } = classifyError(
      new CliExitCodeError(EXIT_CODES.SCHEMA_UNPORTABLE, "1 finding"),
    );
    expect(exitCode).toBe(EXIT_CODES.SCHEMA_UNPORTABLE);
    expect(envelope.code).toBe("schema_unportable");
  });

  it("classifies a typed UnauthorizedError as AUTH_REQUIRED without a status", () => {
    // Every genuine auth-required condition in the SDK throws typed
    // `UnauthorizedError` (or carries a structured 401) — classification is
    // by type via isUnauthorizedError, not by sniffing message keywords.
    const { exitCode, envelope } = classifyError(
      new UnauthorizedError("Failed to authorize"),
    );
    expect(exitCode).toBe(EXIT_CODES.AUTH_REQUIRED);
    expect(envelope.code).toBe("auth_required");
  });

  it("classifies a structured 401 buried in the cause chain as AUTH_REQUIRED", () => {
    // protocolEra negotiation can wrap the real 401 as a nested cause;
    // isUnauthorizedError walks the chain.
    const err = new Error("negotiation failed", {
      cause: Object.assign(new Error("upstream"), { status: 401 }),
    });
    const { exitCode } = classifyError(err);
    expect(exitCode).toBe(EXIT_CODES.AUTH_REQUIRED);
  });

  it("does not classify prose mentioning OAuth as AUTH_REQUIRED", () => {
    // The retired keyword heuristic (/…|OAuth/i) reported errors like this
    // one — a programming/usage failure — as "re-authorize", exit 3. It is
    // a plain error: exit 1, and the caller reads the message.
    const { exitCode, envelope } = classifyError(
      new Error("OAuth storage is required for this operation."),
    );
    expect(exitCode).toBe(EXIT_CODES.USAGE);
    expect(envelope.code).toBe("error");
  });

  it("classifies SecretStoreUnavailableError as store_unavailable, exit 1", () => {
    const { exitCode, envelope } = classifyError(
      new SecretStoreUnavailableError("keychain probe failed"),
      { url: "https://x.example/mcp" },
    );
    expect(exitCode).toBe(EXIT_CODES.USAGE);
    expect(envelope.code).toBe("store_unavailable");
    expect(envelope.url).toBe("https://x.example/mcp");
  });

  it("does not let OAuth wording in a lock-held store error read as auth_required", () => {
    // SecretFileLockHeldError messages mention the OAuth state file. The
    // typed operational branch classifies it as store_unavailable — telling
    // the user the store is busy, not to re-authorize.
    const { exitCode, envelope } = classifyError(
      new SecretFileLockHeldError(
        "Could not lock the OAuth state file: held by another process",
      ),
    );
    expect(exitCode).toBe(EXIT_CODES.USAGE);
    expect(envelope.code).toBe("store_unavailable");
  });

  it("classifies an unrecognized OAuth state file as oauth_state_unrecognized", () => {
    // Repair-the-file advice, not re-authorize (auth_required) and not
    // retry-later (store_unavailable): the error message tells the user
    // exactly what to do, and the code lets a script branch on it.
    const { exitCode, envelope } = classifyError(
      new OAuthStateFileUnrecognizedError("/tmp/oauth.json", "save"),
    );
    expect(exitCode).toBe(EXIT_CODES.USAGE);
    expect(envelope.code).toBe("oauth_state_unrecognized");
  });

  it("classifies ENOTFOUND / fetch failed as UNREACHABLE", () => {
    const err = new Error("fetch failed");
    (err as { cause?: unknown }).cause = new Error(
      "getaddrinfo ENOTFOUND no.such.host",
    );
    const { exitCode, envelope } = classifyError(err);
    expect(exitCode).toBe(EXIT_CODES.UNREACHABLE);
    expect(envelope.cause).toContain("ENOTFOUND");
  });

  it("classifies a connection-refused cause as UNREACHABLE", () => {
    const err = new Error("connect ECONNREFUSED 127.0.0.1:1");
    expect(classifyError(err).exitCode).toBe(EXIT_CODES.UNREACHABLE);
  });

  it("classifies InspectorClient's connect-time timeout as UNREACHABLE (#2320)", () => {
    // The core's Promise.race rejection reads "Connection timed out after …",
    // which the older `connect timed out` alternation never matched — so the
    // one timeout the Inspector itself owns fell through to the generic exit
    // code. Now that it fires by default (30 s), it has to classify with the
    // rest of the network-layer failures.
    const err = new Error(
      "Connection timed out after 30000 ms. To accommodate a slower server, " +
        "pass a larger --connect-timeout <ms>, or set connectionTimeout on " +
        "the server's catalog or config entry.",
    );
    const { exitCode, envelope } = classifyError(err);
    expect(exitCode).toBe(EXIT_CODES.UNREACHABLE);
    expect(envelope.code).toBe("unreachable");
  });

  it("falls back to USAGE for an unrecognized Error", () => {
    expect(classifyError(new Error("something else")).exitCode).toBe(
      EXIT_CODES.USAGE,
    );
  });

  it("handles a string error", () => {
    const { exitCode, envelope } = classifyError("plain failure");
    expect(exitCode).toBe(EXIT_CODES.USAGE);
    expect(envelope.message).toBe("plain failure");
  });

  it("handles a non-Error, non-string value", () => {
    const { envelope } = classifyError({ unexpected: true });
    expect(envelope.message).toBe("Unknown error");
  });

  it("reads an HTTP status from a nested response object", () => {
    const err = { response: { status: 401 } };
    const { exitCode, envelope } = classifyError(err);
    expect(exitCode).toBe(EXIT_CODES.AUTH_REQUIRED);
    expect(envelope.status).toBe(401);
  });

  it("preserves a CliExitCodeError's explicit envelope code over the default", () => {
    const { envelope } = classifyError(
      new CliExitCodeError(EXIT_CODES.TOOL_ERROR, "x", {
        code: "tool_not_found",
      }),
    );
    expect(envelope.code).toBe("tool_not_found");
  });

  it("carries a CliExitCodeError's explicit status and url onto the envelope", () => {
    const { envelope } = classifyError(
      new CliExitCodeError(EXIT_CODES.AUTH_REQUIRED, "denied", {
        status: 401,
        url: "https://api.example/mcp",
      }),
    );
    expect(envelope.status).toBe(401);
    expect(envelope.url).toBe("https://api.example/mcp");
  });

  it("falls back to the context url for a CliExitCodeError without its own url", () => {
    const { envelope } = classifyError(
      new CliExitCodeError(EXIT_CODES.UNREACHABLE, "down"),
      { url: "https://ctx.example/mcp" },
    );
    expect(envelope.url).toBe("https://ctx.example/mcp");
  });

  it("derives a default envelope code for a bare CliExitCodeError", () => {
    expect(
      classifyError(new CliExitCodeError(EXIT_CODES.UNREACHABLE, "x")).envelope
        .code,
    ).toBe("unreachable");
    expect(
      classifyError(new CliExitCodeError(EXIT_CODES.NO_APP, "x")).envelope.code,
    ).toBe("no_app");
    expect(
      classifyError(new CliExitCodeError(EXIT_CODES.AUTH_REQUIRED, "x"))
        .envelope.code,
    ).toBe("auth_required");
    expect(
      classifyError(new CliExitCodeError(EXIT_CODES.TOOL_ERROR, "x")).envelope
        .code,
    ).toBe("tool_error");
    expect(
      classifyError(new CliExitCodeError(EXIT_CODES.RATE_LIMITED, "x")).envelope
        .code,
    ).toBe("rate_limited");
    expect(
      classifyError(new CliExitCodeError(EXIT_CODES.FETCH_REFUSED, "x"))
        .envelope.code,
    ).toBe("fetch_refused");
    expect(
      classifyError(new CliExitCodeError(EXIT_CODES.USAGE, "x")).envelope.code,
    ).toBe("error");
  });

  it("carries a CliExitCodeError's relayed OAuth fields onto the envelope", () => {
    // mcpdo rebuilds a daemon-side OAuth failure this way (#2842).
    const { envelope } = classifyError(
      new CliExitCodeError(EXIT_CODES.AUTH_REQUIRED, "revoked", {
        code: "oauth_error",
        oauthError: "invalid_grant",
        oauthErrorDescription: "revoked",
      }),
    );
    expect(envelope).toEqual({
      code: "oauth_error",
      message: "revoked",
      oauthError: "invalid_grant",
      oauthErrorDescription: "revoked",
    });
  });

  it("carries a CliExitCodeError's relayed rate-limit fields onto the envelope", () => {
    // mcpdo rebuilds a daemon-side rate-limit failure as a pre-classified
    // error with these fields on its envelope (#2772).
    const { exitCode, envelope } = classifyError(
      new CliExitCodeError(EXIT_CODES.RATE_LIMITED, "throttled", {
        code: "rate_limited",
        status: 429,
        method: "tools/list",
        retryAfter: "30",
        retryAfterMs: 30_000,
      }),
    );
    expect(exitCode).toBe(EXIT_CODES.RATE_LIMITED);
    expect(envelope).toEqual({
      code: "rate_limited",
      message: "throttled",
      status: 429,
      method: "tools/list",
      retryAfter: "30",
      retryAfterMs: 30_000,
    });
  });

  it("terminates on a self-referential cause chain without recursing infinitely", () => {
    // A cyclic `error.cause` must not hang the classifier; the depth cap bounds
    // the walk and returns a finite string.
    const err = new Error("looping");
    (err as { cause?: unknown }).cause = err;
    const { envelope } = classifyError(err);
    expect(envelope.message).toBe("looping");
    // Bounded by the depth cap: a finite string, not an infinite loop.
    expect(typeof envelope.cause).toBe("string");
    expect(envelope.cause).toContain("looping");
  });

  it("captures a non-Error cause as a string", () => {
    const err = new Error("outer");
    (err as { cause?: unknown }).cause = { reason: "blocked" };
    const { envelope } = classifyError(err);
    expect(envelope.cause).toBe("[object Object]");
  });

  it("flattens a nested Error cause chain into one string", () => {
    const inner = new Error("getaddrinfo ENOTFOUND host");
    const middle = Object.assign(new Error("connect failed"), { cause: inner });
    const outer = Object.assign(new Error("fetch failed"), { cause: middle });
    const { envelope } = classifyError(outer);
    expect(envelope.cause).toBe("connect failed: getaddrinfo ENOTFOUND host");
  });

  it("reads a numeric SDK-style .code as an HTTP status", () => {
    const err = Object.assign(new Error("forbidden"), { code: 403 });
    const { exitCode, envelope } = classifyError(err);
    expect(exitCode).toBe(EXIT_CODES.AUTH_REQUIRED);
    expect(envelope.status).toBe(403);
  });

  it("ignores a JSON-RPC ProtocolError numeric .code (outside the HTTP range) as a status", () => {
    // MCP SDK's ProtocolError carries a numeric `.code` that is a JSON-RPC error
    // code (e.g. -32601 MethodNotFound), NOT an HTTP status. It must not leak
    // into `status`, nor get misclassified as AUTH_REQUIRED.
    const err = Object.assign(new Error("Method not found"), { code: -32601 });
    const { exitCode, envelope } = classifyError(err);
    expect(exitCode).toBe(EXIT_CODES.USAGE);
    expect(envelope.status).toBeUndefined();
  });

  it("ignores a non-numeric node error code when reading the status", () => {
    const err = Object.assign(new Error("getaddrinfo ENOTFOUND host"), {
      code: "ENOTFOUND",
    });
    const { exitCode, envelope } = classifyError(err);
    // The message matches the UNREACHABLE pattern, and the string node code
    // must NOT be treated as an HTTP status.
    expect(exitCode).toBe(EXIT_CODES.UNREACHABLE);
    expect(envelope.status).toBeUndefined();
  });
});

describe("rate-limited classification (#2772)", () => {
  const NOW = Date.parse("2026-10-24T00:00:00Z");

  function throttled(retryAfter?: string): SdkHttpError {
    const err = new SdkHttpError(
      SdkErrorCode.ClientHttpNotImplemented,
      "Error POSTing to endpoint: slow down",
      { status: 429, ...(retryAfter !== undefined && { retryAfter }) },
    );
    return annotateRateLimit(err, "tools/list", NOW) as SdkHttpError;
  }

  it("classifies an annotated 429 as RATE_LIMITED with its structured fields", () => {
    const { exitCode, envelope } = classifyError(throttled("30"));
    expect(exitCode).toBe(EXIT_CODES.RATE_LIMITED);
    expect(envelope).toMatchObject({
      code: "rate_limited",
      status: 429,
      method: "tools/list",
      retryAfter: "30",
      retryAfterMs: 30_000,
    });
  });

  it("keeps a malformed Retry-After verbatim and omits retryAfterMs", () => {
    const { envelope } = classifyError(throttled("soon"));
    expect(envelope.retryAfter).toBe("soon");
    expect(envelope).not.toHaveProperty("retryAfterMs");
  });

  it("omits both retry fields when no header was sent", () => {
    const { envelope } = classifyError(throttled());
    expect(envelope.method).toBe("tools/list");
    expect(envelope).not.toHaveProperty("retryAfter");
    expect(envelope).not.toHaveProperty("retryAfterMs");
  });

  it("classifies an unannotated 429 as RATE_LIMITED with no structured fields", () => {
    const { exitCode, envelope } = classifyError({ status: 429 });
    expect(exitCode).toBe(EXIT_CODES.RATE_LIMITED);
    expect(envelope).toEqual({
      code: "rate_limited",
      message: "Unknown error",
      status: 429,
    });
  });

  it("ignores non-object data and fields of the wrong type", () => {
    expect(
      classifyError({ status: 429, data: "nope" }).envelope,
    ).not.toHaveProperty("method");
    const { envelope } = classifyError({
      status: 429,
      data: { method: 1, retryAfter: 30, retryAfterMs: "30000" },
    });
    expect(envelope).not.toHaveProperty("method");
    expect(envelope).not.toHaveProperty("retryAfter");
    expect(envelope).not.toHaveProperty("retryAfterMs");
  });

  it("wins over the unreachable pattern a response body could match", () => {
    const err = new SdkHttpError(
      SdkErrorCode.ClientHttpNotImplemented,
      "Error POSTing to endpoint: upstream ETIMEDOUT, slow down",
      { status: 429 },
    );
    expect(classifyError(err).exitCode).toBe(EXIT_CODES.RATE_LIMITED);
  });

  it("threads the context url onto the envelope", () => {
    expect(
      classifyError(throttled("30"), { url: "https://api.example/mcp" })
        .envelope.url,
    ).toBe("https://api.example/mcp");
  });

  it("omits retryAfterMs when an overflowing header parses to Infinity", () => {
    const header = "9".repeat(400);
    const { exitCode, stderr } = formatErrorOutput(throttled(header));
    expect(exitCode).toBe(EXIT_CODES.RATE_LIMITED);
    const { error } = JSON.parse(stderr) as { error: Record<string, unknown> };
    expect(error.retryAfter).toBe(header);
    expect(error).not.toHaveProperty("retryAfterMs");
  });

  it("redacts a secret-bearing URL in a malformed retryAfter", () => {
    const header = "https://srv.example/mcp?access_token=secret";
    expect(classifyError(throttled(header)).envelope.retryAfter).not.toContain(
      "secret",
    );
    expect(
      classifyError(
        new CliExitCodeError(EXIT_CODES.RATE_LIMITED, "throttled", {
          retryAfter: header,
        }),
      ).envelope.retryAfter,
    ).not.toContain("secret");
  });
});

describe("OAuth and fetch-guard classification (#2842)", () => {
  it("classifies a declined-consent redirect as oauth_error, exit 3, with the server's fields", () => {
    const err = new OAuthCallbackError({
      error: "access_denied",
      error_description: "The user said no",
      source: "redirect",
    });
    const { exitCode, envelope } = classifyError(err, {
      url: "http://127.0.0.1:8083/mcp",
    });
    expect(exitCode).toBe(EXIT_CODES.AUTH_REQUIRED);
    expect(envelope).toEqual({
      code: "oauth_error",
      message:
        "OAuth authorization failed. The authorization server said: The user said no (access_denied)",
      url: "http://127.0.0.1:8083/mcp",
      oauthError: "access_denied",
      oauthErrorDescription: "The user said no",
    });
  });

  it("omits the description a redirect did not send", () => {
    const { envelope } = classifyError(
      new OAuthCallbackError({ error: "access_denied", source: "redirect" }),
    );
    expect(envelope.oauthError).toBe("access_denied");
    expect(envelope).not.toHaveProperty("oauthErrorDescription");
  });

  it("classifies a failed token exchange after the callback as oauth_error without server fields", () => {
    // `callback_error` is the listener's own label, not anything a server said.
    const { exitCode, envelope } = classifyError(
      new OAuthCallbackError({
        error: "callback_error",
        error_description: "exchange failed",
        source: "callback",
      }),
    );
    expect(exitCode).toBe(EXIT_CODES.AUTH_REQUIRED);
    expect(envelope).toEqual({
      code: "oauth_error",
      message: "exchange failed",
    });
  });

  it("classifies the SDK's token-endpoint OAuthError as oauth_error", () => {
    const { exitCode, envelope } = classifyError(
      new OAuthError("invalid_grant", "Authorization code expired"),
    );
    expect(exitCode).toBe(EXIT_CODES.AUTH_REQUIRED);
    expect(envelope).toMatchObject({
      code: "oauth_error",
      oauthError: "invalid_grant",
      oauthErrorDescription: "Authorization code expired",
    });
  });

  it("omits the description when an OAuthError's message is only its code", () => {
    // OAuthError.fromResponse uses `error_description ?? error` as the message.
    const { envelope } = classifyError(
      OAuthError.fromResponse({ error: "invalid_client" }),
    );
    expect(envelope.oauthError).toBe("invalid_client");
    expect(envelope).not.toHaveProperty("oauthErrorDescription");
  });

  it("omits both fields for an OAuthError with an empty code and message", () => {
    const { envelope } = classifyError(new OAuthError("", ""));
    expect(envelope.code).toBe("oauth_error");
    expect(envelope).not.toHaveProperty("oauthError");
    expect(envelope).not.toHaveProperty("oauthErrorDescription");
  });

  it("redacts a URL in the server's description", () => {
    const { envelope } = classifyError(
      new OAuthError(
        "invalid_request",
        "see https://as.example/cb?code=SECRET123",
      ),
    );
    expect(envelope.oauthErrorDescription).not.toContain("SECRET123");
  });

  it("classifies the OAuth callback timeout as oauth_timeout, exit 3", () => {
    const { exitCode, envelope } = classifyError(
      new OAuthCallbackTimeoutError(900_000),
      { url: "http://127.0.0.1:8083/mcp" },
    );
    expect(exitCode).toBe(EXIT_CODES.AUTH_REQUIRED);
    expect(envelope).toEqual({
      code: "oauth_timeout",
      message: "OAuth callback timed out after 900s",
      url: "http://127.0.0.1:8083/mcp",
    });
  });

  it("classifies a refused fresh EMA token as token_rejected, exit 3 (#3256)", () => {
    const { exitCode, envelope } = classifyError(
      new AccessTokenRejectedError({
        reason: "invalid_token",
        raw: {
          httpStatus: 401,
          wwwAuthenticate: 'DPoP error="invalid_token", algs="ES256"',
        },
      }),
      { url: "http://127.0.0.1:8083/mcp" },
    );
    expect(exitCode).toBe(EXIT_CODES.AUTH_REQUIRED);
    // Not `auth_required`, which mcpdo and scripts answer with a sign-in.
    expect(envelope).toEqual({
      code: "token_rejected",
      message: expect.stringContaining("(invalid_token)"),
      url: "http://127.0.0.1:8083/mcp",
    });
  });

  it("classifies a refused fresh EMA token under a prefix as token_rejected (#3256)", () => {
    const rejected = new AccessTokenRejectedError({
      reason: "invalid_token",
      message: "Token validation failed (401): untrusted issuer",
    });
    const { exitCode, envelope } = classifyError(
      prefixedFailure(
        `Failed to get completions: ${rejected.message}`,
        rejected,
      ),
    );
    expect(exitCode).toBe(EXIT_CODES.AUTH_REQUIRED);
    expect(envelope.code).toBe("token_rejected");
  });

  it("classifies a thrown FetchTargetError as fetch_refused, exit 12", () => {
    const { exitCode, envelope } = classifyError(
      new FetchTargetError(
        "Refusing to fetch from a link-local or metadata address (169.254.169.254)",
        "http://169.254.169.254/latest",
      ),
    );
    expect(exitCode).toBe(EXIT_CODES.FETCH_REFUSED);
    expect(envelope.code).toBe("fetch_refused");
    expect(envelope.url).toBe("http://169.254.169.254/latest");
  });

  it("classifies undici's `fetch failed` wrapping a refusal as fetch_refused, not unreachable", () => {
    const err = new TypeError("fetch failed", {
      cause: new FetchTargetError("Refusing to fetch a file: URL"),
    });
    const { exitCode, envelope } = classifyError(err, {
      url: "https://api.example/mcp",
    });
    expect(exitCode).toBe(EXIT_CODES.FETCH_REFUSED);
    expect(envelope).toEqual({
      code: "fetch_refused",
      message: "fetch failed",
      cause: "Refusing to fetch a file: URL",
      url: "https://api.example/mcp",
    });
  });

  it("omits url for a refusal with no URL known anywhere", () => {
    const { envelope } = classifyError(new FetchTargetError("refused"));
    expect(envelope).not.toHaveProperty("url");
  });
});

/** Node's own shape for a failed `child_process.spawn`. */
function spawnError(code: string, command: string): NodeJS.ErrnoException {
  const err: NodeJS.ErrnoException = new Error(`spawn ${command} ${code}`);
  err.code = code;
  err.syscall = `spawn ${command}`;
  return err;
}

describe("server_error classification (#3070)", () => {
  it("classifies a JSON-RPC error response as server_error, exit 5, with its code", () => {
    const { exitCode, envelope } = classifyError(
      new ProtocolError(-32602, "Prompt nope not found"),
    );
    expect(exitCode).toBe(EXIT_CODES.TOOL_ERROR);
    expect(envelope).toEqual({
      code: "server_error",
      message: "Prompt nope not found",
      jsonRpcCode: -32602,
    });
  });

  it("carries the error's data and the context url", () => {
    const { envelope } = classifyError(
      new ProtocolError(-32601, "Method not found", { method: "x/y" }),
      { url: "https://api.example/mcp" },
    );
    expect(envelope).toEqual({
      code: "server_error",
      message: "Method not found",
      url: "https://api.example/mcp",
      jsonRpcCode: -32601,
      jsonRpcData: { method: "x/y" },
    });
  });

  it("classifies a branded ProtocolError subclass the same way", () => {
    const { exitCode, envelope } = classifyError(
      new ResourceNotFoundError("x://nope"),
    );
    expect(exitCode).toBe(EXIT_CODES.TOOL_ERROR);
    expect(envelope.code).toBe("server_error");
    expect(envelope.jsonRpcData).toEqual({ uri: "x://nope" });
  });

  it("wins over the unreachable pattern the server's message could match", () => {
    expect(
      classifyError(new ProtocolError(-32603, "upstream fetch failed")).envelope
        .code,
    ).toBe("server_error");
  });

  it("wins over the HTTP-status reading of an application-defined 401 or 429 code", () => {
    for (const code of [401, 403, 429]) {
      const { exitCode, envelope } = classifyError(
        new ProtocolError(code, "app said no"),
      );
      expect(exitCode).toBe(EXIT_CODES.TOOL_ERROR);
      expect(envelope).toEqual({
        code: "server_error",
        message: "app said no",
        jsonRpcCode: code,
      });
    }
  });

  it("does not report a local outputSchema failure as the server's error", () => {
    // The server returned a result; the Inspector raised -32602 itself.
    const { exitCode, envelope } = classifyError(
      new ToolOutputValidationError("Structured content does not match"),
    );
    expect(exitCode).toBe(EXIT_CODES.USAGE);
    expect(envelope.code).toBe("error");
    expect(envelope.jsonRpcCode).toBeUndefined();
  });

  it("wins over auth wording in the server's message", () => {
    expect(
      classifyError(new ProtocolError(-32603, "failed upstream (401)"))
        .exitCode,
    ).toBe(EXIT_CODES.TOOL_ERROR);
  });

  it("redacts a secret-bearing URL anywhere in the data", () => {
    const { envelope } = classifyError(
      new ProtocolError(-32603, "boom", {
        link: "https://as.example/cb?code=SECRET",
        nested: [{ at: "see https://as.example/x?access_token=SECRET" }],
      }),
    );
    expect(JSON.stringify(envelope)).not.toContain("SECRET");
  });

  it("carries a CliExitCodeError's relayed JSON-RPC fields onto the envelope", () => {
    const { exitCode, envelope } = classifyError(
      new CliExitCodeError(EXIT_CODES.TOOL_ERROR, "Method not found", {
        code: "server_error",
        jsonRpcCode: -32601,
        jsonRpcData: { a: 1 },
      }),
    );
    expect(exitCode).toBe(EXIT_CODES.TOOL_ERROR);
    expect(envelope).toEqual({
      code: "server_error",
      message: "Method not found",
      jsonRpcCode: -32601,
      jsonRpcData: { a: 1 },
    });
  });
});

describe("server_exited classification (#3070)", () => {
  it("classifies a missing stdio binary as server_exited, exit 14", () => {
    const { exitCode, envelope } = classifyError(
      spawnError("ENOENT", "no-such-binary"),
    );
    expect(exitCode).toBe(EXIT_CODES.SERVER_EXITED);
    expect(envelope).toEqual({
      code: "server_exited",
      message: "spawn no-such-binary ENOENT",
    });
  });

  it("classifies a non-executable stdio command as server_exited", () => {
    expect(classifyError(spawnError("EACCES", "./server")).exitCode).toBe(
      EXIT_CODES.SERVER_EXITED,
    );
  });

  it("classifies a server that exited before answering as server_exited", () => {
    const { exitCode, envelope } = classifyError(
      new SdkError(SdkErrorCode.ConnectionClosed, "Connection closed"),
      { url: "https://api.example/mcp" },
    );
    expect(exitCode).toBe(EXIT_CODES.SERVER_EXITED);
    expect(envelope).toEqual({
      code: "server_exited",
      message: "Connection closed",
      url: "https://api.example/mcp",
    });
  });

  it("does not read a wrapped closed connection as a server exit", () => {
    // An HTTP subscription stream that closes before its acknowledgement is
    // also ConnectionClosed, and the Inspector wraps it with the closure as
    // the cause (Copilot, #3086).
    const err = new Error("Failed to subscribe to resource: closed", {
      cause: new SdkError(SdkErrorCode.ConnectionClosed, "Connection closed"),
    });
    expect(classifyError(err).exitCode).toBe(EXIT_CODES.USAGE);
  });

  it("finds a spawn failure in the cause chain", () => {
    const err = new Error("connect failed", {
      cause: spawnError("ENOENT", "no-such-binary"),
    });
    const { exitCode, envelope } = classifyError(err);
    expect(exitCode).toBe(EXIT_CODES.SERVER_EXITED);
    expect(envelope.cause).toBe("spawn no-such-binary ENOENT");
  });

  it("leaves another SdkError to the rest of the classifier", () => {
    expect(
      classifyError(
        new SdkError(SdkErrorCode.CapabilityNotSupported, "not supported"),
      ).exitCode,
    ).toBe(EXIT_CODES.USAGE);
  });

  it("keeps a non-spawn errno a network fault", () => {
    const err: NodeJS.ErrnoException = new Error("connect ECONNREFUSED");
    err.code = "ECONNREFUSED";
    err.syscall = "connect";
    expect(classifyError(err).exitCode).toBe(EXIT_CODES.UNREACHABLE);
  });

  it("ignores a spawn syscall without an errno code", () => {
    const err: NodeJS.ErrnoException = new Error("odd");
    err.syscall = "spawn x";
    expect(classifyError(err).exitCode).toBe(EXIT_CODES.USAGE);
  });

  it("terminates on a self-referential cause chain", () => {
    const err = new Error("loop");
    (err as { cause?: unknown }).cause = err;
    expect(classifyError(err).exitCode).toBe(EXIT_CODES.USAGE);
  });

  it("derives server_exited from the exit code when no envelope is given", () => {
    expect(
      classifyError(new CliExitCodeError(EXIT_CODES.SERVER_EXITED, "gone"))
        .envelope.code,
    ).toBe("server_exited");
  });
});

describe("unsupported URL scheme classification (#3070)", () => {
  it("is a usage error even when the scheme matches the unreachable pattern", () => {
    const { exitCode, envelope } = classifyError(
      new UnsupportedServerUrlSchemeError("aborted:"),
      { url: "aborted://x/mcp" },
    );
    expect(exitCode).toBe(EXIT_CODES.USAGE);
    expect(envelope).toEqual({
      code: "usage",
      message:
        "Unsupported server URL scheme: aborted:. Use an http:// or https:// URL.",
      url: "aborted://x/mcp",
    });
  });
});

describe("stdio entry with no command classification (#3273)", () => {
  it("is a usage error", () => {
    const { exitCode, envelope } = classifyError(
      new MissingStdioCommandError(false),
    );
    expect(exitCode).toBe(EXIT_CODES.USAGE);
    expect(envelope).toEqual({
      code: "usage",
      message:
        'Server entry is configured as stdio but has no "command" to run.',
    });
  });
});

describe("mapJsonStrings (#3070)", () => {
  const upper = (text: string) => text.toUpperCase();

  it("keeps an own __proto__ key as a field", () => {
    const mapped = mapJsonStrings(JSON.parse('{"__proto__":"x"}'), upper);
    expect(Object.keys(mapped as object)).toEqual(["__PROTO__"]);
    const own = mapJsonStrings(JSON.parse('{"__proto__":{"a":1}}'), (t) => t);
    expect(JSON.stringify(own)).toBe('{"__proto__":{"a":1}}');
  });

  it("maps every string, keys included, and keeps other JSON values", () => {
    expect(
      mapJsonStrings({ a: "x", b: [1, true, null, "y"], c: { d: "z" } }, upper),
    ).toEqual({ A: "X", B: [1, true, null, "Y"], C: { D: "Z" } });
  });

  it("drops what JSON cannot carry, as JSON.stringify would", () => {
    expect(
      mapJsonStrings(
        { big: 1n, fn: () => 1, nan: Number.NaN, keep: 1, list: [1n] },
        upper,
      ),
    ).toEqual({ KEEP: 1, LIST: [null] });
    expect(mapJsonStrings(Symbol("s"), upper)).toBeUndefined();
  });

  it("stops at the depth cap, so a self-referential value still serializes", () => {
    const cyclic: Record<string, unknown> = {};
    cyclic.self = cyclic;
    expect(() => JSON.stringify(mapJsonStrings(cyclic, upper))).not.toThrow();
  });
});

describe("formatErrorOutput", () => {
  it("emits one JSON line on stderr ending in a newline", () => {
    const { stderr, exitCode } = formatErrorOutput(new Error("nope"));
    expect(stderr.endsWith("\n")).toBe(true);
    expect(stderr.split("\n").length).toBe(2);
    const parsed = JSON.parse(stderr) as { error: { message: string } };
    expect(parsed.error.message).toBe("nope");
    expect(exitCode).toBe(EXIT_CODES.USAGE);
  });

  it("threads the context url into the envelope", () => {
    const { stderr } = formatErrorOutput(new Error("nope"), {
      url: "https://ctx.example/mcp",
    });
    const parsed = JSON.parse(stderr) as { error: { url?: string } };
    expect(parsed.error.url).toBe("https://ctx.example/mcp");
  });
});

/**
 * #2423: the envelope is written verbatim to stderr, so every field that can
 * carry a URL gets the same query redaction the web client's Network log does.
 */
describe("envelope URL redaction", () => {
  const SECRET_URL =
    "https://srv.example/mcp?code=abc123&access_token=tok456&tenant=acme";
  const REDACTED_URL =
    "https://srv.example/mcp?code=%5BREDACTED%5D&access_token=%5BREDACTED%5D&tenant=acme";

  it("redacts sensitive query params in the context url", () => {
    const { envelope } = classifyError(new Error("nope"), { url: SECRET_URL });
    expect(envelope.url).toBe(REDACTED_URL);
  });

  it("redacts sensitive query params in a CliExitCodeError's own url", () => {
    const { envelope } = classifyError(
      new CliExitCodeError(EXIT_CODES.AUTH_REQUIRED, "login", {
        url: SECRET_URL,
      }),
    );
    expect(envelope.url).toBe(REDACTED_URL);
  });

  it("redacts a URL embedded in the message, keeping trailing punctuation", () => {
    const { envelope } = classifyError(
      new Error(`Request to ${SECRET_URL}. Retry later`),
    );
    expect(envelope.message).toBe(`Request to ${REDACTED_URL}. Retry later`);
    expect(envelope.message).not.toContain("abc123");
    expect(envelope.message).not.toContain("tok456");
  });

  it("redacts all of a sensitive value that is itself a URL (#2907)", () => {
    const { envelope } = classifyError(
      new Error(
        "Request to https://as.example/token?client_secret=https://secret.example/private failed",
      ),
    );
    expect(envelope.message).toBe(
      "Request to https://as.example/token?client_secret=%5BREDACTED%5D failed",
    );
    // The comma-joined control still splits.
    const joined = classifyError(
      new Error("https://a.example/x?code=abc,https://b.example/y?code=def"),
    ).envelope;
    expect(joined.message).toBe(
      "https://a.example/x?code=%5BREDACTED%5D,https://b.example/y?code=%5BREDACTED%5D",
    );
  });

  it("keeps a punctuation run inside the URL and splits only the trailing one", () => {
    // A long run that does not end the match was quadratic under the old
    // unanchored /[…]+$/ (#2540); the backward scan must still stop at `x`.
    const run = "!".repeat(50_000);
    const { envelope } = classifyError(
      new Error(`see https://srv.example/cb?note=${run}x&code=abc123!?`),
    );
    expect(envelope.message).toMatch(/x&code=%5BREDACTED%5D!\?$/);
    expect(envelope.message).not.toContain("abc123");
  });

  it("redacts a URL whose scheme is upper- or mixed-case", () => {
    const { envelope } = classifyError(
      new Error(
        "a HTTP://srv.example/cb?access_token=tok456 b HttpS://srv.example/cb?code=abc123",
      ),
    );
    expect(envelope.message).toBe(
      "a HTTP://srv.example/cb?access_token=%5BREDACTED%5D b HttpS://srv.example/cb?code=%5BREDACTED%5D",
    );
  });

  it("redacts each of two comma-joined URLs separately", () => {
    const { envelope } = classifyError(
      new Error(
        "https://one.example/cb?state=ok,https://two.example/cb?code=secret",
      ),
    );
    expect(envelope.message).toBe(
      "https://one.example/cb?state=ok,https://two.example/cb?code=%5BREDACTED%5D",
    );
  });

  it("redacts through an apostrophe inside a query value", () => {
    const { envelope } = classifyError(
      new Error("at https://srv.example/cb?code=abc'def now"),
    );
    expect(envelope.message).toBe(
      "at https://srv.example/cb?code=%5BREDACTED%5D now",
    );
  });

  it("keeps the closing quote of a single-quoted URL", () => {
    const { envelope } = classifyError(
      new Error("at 'https://srv.example/cb?code=abc123'."),
    );
    expect(envelope.message).toBe(
      "at 'https://srv.example/cb?code=%5BREDACTED%5D'.",
    );
  });

  it("redacts a URL embedded in the cause chain", () => {
    const { envelope } = classifyError(
      new Error("fetch failed", {
        cause: new Error(`connect ECONNREFUSED (${SECRET_URL})`),
      }),
    );
    expect(envelope.cause).toBe(`connect ECONNREFUSED (${REDACTED_URL})`);
  });

  it("classifies on the unredacted text", () => {
    // The only classification signal (an UNREACHABLE_PATTERN match) is
    // inside a parameter value that redaction replaces; classifying the
    // redacted copy would fall through to USAGE.
    const { exitCode, envelope } = classifyError(
      new Error("Rejected https://srv.example/cb?token=ECONNREFUSED"),
    );
    expect(exitCode).toBe(EXIT_CODES.UNREACHABLE);
    expect(envelope.message).toBe(
      "Rejected https://srv.example/cb?token=%5BREDACTED%5D",
    );
  });

  it("leaves text and URLs without sensitive params untouched", () => {
    const text = "Failed at https://srv.example/mcp?tenant=acme and nowhere";
    const { envelope } = classifyError(new Error(text), {
      url: "https://srv.example/mcp",
    });
    expect(envelope.message).toBe(text);
    expect(envelope.url).toBe("https://srv.example/mcp");
  });

  it("keeps the redaction in the serialized stderr line", () => {
    const { stderr } = formatErrorOutput(new Error(`boom ${SECRET_URL}`), {
      url: SECRET_URL,
    });
    expect(stderr).not.toContain("abc123");
    expect(stderr).not.toContain("tok456");
  });
});

describe("attachTextMask (#3394)", () => {
  const mask = (text: string) => text.split("tok123").join("********");

  it("masks the attached values in every string field and in jsonRpcData", () => {
    const error = new CliExitCodeError(
      EXIT_CODES.AUTH_REQUIRED,
      "No stored OAuth token for https://h.example/mcp/tok123",
      {
        code: "no_stored_token",
        url: "https://h.example/mcp/tok123?code=abc",
        jsonRpcData: { nested: ["tok123"] },
      },
    );
    attachTextMask(error, mask);
    const { envelope } = classifyError(error);
    expect(envelope.message).toBe(
      "No stored OAuth token for https://h.example/mcp/********",
    );
    // The query redaction still runs after the mask.
    expect(envelope.url).not.toContain("tok123");
    expect(envelope.url).not.toContain("abc");
    expect(envelope.jsonRpcData).toEqual({ nested: ["********"] });
  });

  it("redacts a query credential whose parameter name is the masked secret", () => {
    const error = new CliExitCodeError(EXIT_CODES.AUTH_REQUIRED, "failed", {
      url: "https://h.example/mcp/code?code=OAUTHSECRET",
    });
    attachTextMask(error, (text) => text.split("code").join("********"));
    const { envelope } = classifyError(error);
    expect(envelope.url).not.toContain("OAUTHSECRET");
    expect(envelope.url).not.toContain("code");
  });

  it("keeps the stable failure code even when a secret spells part of it", () => {
    const error = new CliExitCodeError(
      EXIT_CODES.AUTH_REQUIRED,
      "No stored OAuth token",
      { code: "no_stored_token", url: "https://h.example/mcp/token" },
    );
    attachTextMask(error, (text) => text.split("token").join("********"));
    const { envelope } = classifyError(error);
    expect(envelope.code).toBe("no_stored_token");
    expect(envelope.url).toBe("https://h.example/mcp/********");
  });

  it("leaves an error with no mask, and a thrown primitive, as they were", () => {
    expect(classifyError(new Error("tok123")).envelope.message).toBe("tok123");
    attachTextMask("tok123", mask);
    expect(classifyError("tok123").envelope.message).toBe("tok123");
  });
});
