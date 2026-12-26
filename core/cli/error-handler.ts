/**
 * Error classification for the one-shot CLI and mcpdo: maps any thrown error to
 * an exit code and a redacted JSON error envelope, and is the binary's
 * last-resort sink. Centralized so every failure path reports the same machine-
 * readable shape; see the comment on `handleError` below for why the final
 * write is awaited before exiting.
 */

import { redactUrlQuery, redactUrlsInText } from "../mcp/fetchTracking.js";
import { awaitableError } from "./utils/awaitable-log.js";
import { stringifySafe } from "./sanitize.js";
import { isUnauthorizedError } from "../auth/index.js";
import { carriesAccessTokenRejection } from "../auth/utils.js";
import { SecretStoreUnavailableError } from "../auth/node/secret-store.js";
import { OAuthStateFileUnrecognizedError } from "../auth/node/oauth-persist-file.js";
import { HTTP_TOO_MANY_REQUESTS } from "../mcp/rateLimit.js";
import { findFetchTargetError } from "../auth/fetchRefusal.js";
import {
  MissingStdioCommandError,
  UnsupportedServerUrlSchemeError,
} from "../mcp/config.js";
import { isToolOutputValidationError } from "../mcp/toolOutputValidation.js";
import {
  OAuthCallbackError,
  OAuthCallbackTimeoutError,
} from "../auth/node/runner-interactive-oauth.js";
import {
  OAuthError,
  ProtocolError,
  SdkError,
  SdkErrorCode,
} from "@modelcontextprotocol/client";

import {
  CliExitCodeError,
  EXIT_CODES,
  mapJsonStrings,
  UsageError,
  USAGE_ERROR_CODE,
  type ErrorEnvelope,
} from "./exit-codes.js";

// Moved to `exit-codes.ts` (#2911); re-exported so every existing importer
// keeps working.
export {
  CliExitCodeError,
  EXIT_CODES,
  mapJsonStrings,
  UsageError,
  USAGE_ERROR_CODE,
  type ErrorEnvelope,
};

/** The envelope fields that only a rate-limited failure carries. */
type RateLimitFields = Pick<
  ErrorEnvelope,
  "method" | "retryAfter" | "retryAfterMs"
>;

/**
 * Read the rate-limit fields off an error's `data`, where `annotateRateLimit`
 * (core/mcp/rateLimit.ts) puts them. Each is type-checked rather than trusted,
 * since `data` is an open record on the SDK's error and an unannotated 429
 * carries none of them — a missing field is omitted, never emitted as `null`,
 * matching every other optional envelope field.
 */
function rateLimitFieldsOf(error: unknown): RateLimitFields {
  // Optional chaining covers null/undefined; any other primitive simply has
  // no `data` property.
  const data = (error as { data?: unknown } | null | undefined)?.data;
  if (data == null || typeof data !== "object") return {};
  const { method, retryAfter, retryAfterMs } = data as Record<string, unknown>;
  return {
    ...(typeof method === "string" && { method }),
    ...(typeof retryAfter === "string" && { retryAfter }),
    // Finite only: a delta-seconds header too long for a double parses to
    // `Infinity`, which JSON serializes as `null`. The raw header stays.
    ...(typeof retryAfterMs === "number" &&
      Number.isFinite(retryAfterMs) && { retryAfterMs }),
  };
}

/** The envelope fields that only an OAuth protocol failure carries. */
type OAuthErrorFields = Pick<
  ErrorEnvelope,
  "oauthError" | "oauthErrorDescription"
>;

/**
 * The authorization server's own `error` / `error_description`, when `error`
 * is an OAuth protocol failure (#2842): a `?error=` redirect the loopback
 * listener reported, or the SDK's `OAuthError` from the token endpoint. Fields
 * the server did not send are omitted, never emitted empty.
 */
function oauthProtocolFieldsOf(error: unknown): OAuthErrorFields | undefined {
  if (error instanceof OAuthCallbackError) {
    return {
      ...(error.oauthError !== undefined && { oauthError: error.oauthError }),
      ...(error.oauthErrorDescription !== undefined && {
        oauthErrorDescription: error.oauthErrorDescription,
      }),
    };
  }
  if (OAuthError.isInstance(error)) {
    // `OAuthError.fromResponse` uses `error_description ?? error` as the
    // message, so a message equal to the code means no description was sent.
    return {
      ...(error.code !== "" && { oauthError: error.code }),
      ...(error.message !== "" &&
        error.message !== error.code && {
          oauthErrorDescription: error.message,
        }),
    };
  }
  return undefined;
}

/** The envelope fields that only a JSON-RPC error response carries. */
type JsonRpcErrorFields = Pick<ErrorEnvelope, "jsonRpcCode" | "jsonRpcData">;

/**
 * The JSON-RPC `code` / `data` of a server's error response (#3070), when
 * `error` is one: the SDK raises every JSON-RPC error the server answers with
 * as a `ProtocolError` (or a branded subclass, such as `ResourceNotFoundError`).
 * Its local failures — a timeout, a closed connection, an unsupported
 * capability — are `SdkError`s instead, so they never land here.
 *
 * Top level only: a `ProtocolError` buried in another error's cause chain (an
 * era-negotiation probe's, say) is that error's detail, not the run's outcome.
 */
function jsonRpcFieldsOf(error: unknown): JsonRpcErrorFields | undefined {
  // A result that failed its outputSchema is raised locally as a
  // `ProtocolError`, but the server sent a result and no error code, so it
  // must not be reported as one (Copilot, #3086). It keeps its earlier
  // classification.
  if (!ProtocolError.isInstance(error) || isToolOutputValidationError(error)) {
    return undefined;
  }
  return {
    jsonRpcCode: error.code,
    ...(error.data !== undefined && { jsonRpcData: error.data }),
  };
}

/** Node's own failed-`spawn` error: `syscall` is `spawn <cmd>`, `code` the errno. */
function isSpawnFailure(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  const { syscall, code } = error as NodeJS.ErrnoException;
  return (
    typeof syscall === "string" &&
    syscall.startsWith("spawn") &&
    typeof code === "string"
  );
}

/** Whether a spawn failure is `error` or anywhere in its cause chain. */
function hasSpawnFailure(error: unknown, depth = 0): boolean {
  if (depth >= MAX_CAUSE_DEPTH || !(error instanceof Error)) return false;
  if (isSpawnFailure(error)) return true;
  return hasSpawnFailure((error as { cause?: unknown }).cause, depth + 1);
}

/**
 * Whether `error` says a stdio server never came up, or went away (#3070):
 * Node's spawn failure (`ENOENT` for a missing binary, `EACCES` for one that
 * is not executable), found anywhere in the cause chain since only a stdio
 * transport spawns; or the SDK's `ConnectionClosed`, which is how a child that
 * exits before answering reaches the caller.
 *
 * `ConnectionClosed` counts only at the **top level**. The SDK raises it for
 * other closes too — an HTTP `subscriptions/listen` stream that ends before
 * its acknowledgement (`core/mcp/subscriptionAck.ts`) — and the Inspector
 * wraps those (`Failed to subscribe to resource: …`, the closure as `cause`),
 * so a buried one is that operation's detail and not a server exit. The one
 * that reaches the CLI unwrapped is the handshake's or a request's own
 * rejection, and the HTTP transports close only when the client closes them,
 * so it means the process at the other end of the pipe went away.
 */
function isServerExit(error: unknown): boolean {
  if (
    SdkError.isInstance(error) &&
    error.code === SdkErrorCode.ConnectionClosed
  ) {
    return true;
  }
  return hasSpawnFailure(error);
}

/** Depth cap for {@link causeOf} — bounds a pathological/self-referential
 * `error.cause` chain so a cycle can never recurse infinitely. */
const MAX_CAUSE_DEPTH = 16;

/** Read an `Error.cause` chain into a single readable string, if present. */
function causeOf(error: unknown, depth = 0): string | undefined {
  if (depth >= MAX_CAUSE_DEPTH) return undefined;
  if (!(error instanceof Error)) return undefined;
  const cause = (error as { cause?: unknown }).cause;
  if (cause === undefined || cause === null) return undefined;
  if (cause instanceof Error) {
    const nested = causeOf(cause, depth + 1);
    return nested ? `${cause.message}: ${nested}` : cause.message;
  }
  return String(cause);
}

/** Best-effort HTTP status from common error shapes (undici, MCP SDK, fetch). */
function statusOf(error: unknown): number | undefined {
  if (error == null || typeof error !== "object") return undefined;
  const e = error as {
    status?: unknown;
    code?: unknown;
    response?: { status?: unknown };
  };
  if (typeof e.status === "number") return e.status;
  if (typeof e.response?.status === "number") return e.response.status;
  // SDK SseError / StreamableHTTPError expose `.code` as the HTTP status. Guard
  // to the HTTP range (100-599) so a JSON-RPC ProtocolError code (e.g. -32601
  // MethodNotFound) is not mistaken for an HTTP status and leaked into the
  // envelope or misclassified as AUTH_REQUIRED. String node codes like
  // "ENOTFOUND" are already excluded by the numeric check.
  if (typeof e.code === "number" && e.code >= 100 && e.code <= 599) {
    return e.code;
  }
  return undefined;
}

const UNREACHABLE_PATTERN =
  /ENOTFOUND|ECONNREFUSED|ECONNRESET|EAI_AGAIN|ETIMEDOUT|fetch failed|getaddrinfo|connect(?:ion)? timed out|aborted/i;

/**
 * Scrub query-string secrets out of every envelope field that can carry a URL
 * (#2423). The envelope is written verbatim to stderr — a terminal, a CI log,
 * a pipe into another tool — so it gets the same {@link redactUrlQuery}
 * guarantee the web client's Network log and `OAuthRequestTimeoutError`
 * already have: an OAuth `code`, `access_token` or `client_secret` in a server
 * URL is replaced, while the path and non-sensitive parameters stay readable.
 *
 * Applied to the finished envelope rather than to the inputs, so
 * classification still reads the error's own text: redaction rewrites
 * parameter values, and a pattern test run on the rewritten copy could land a
 * different exit code.
 */
function redactEnvelope(
  envelope: ErrorEnvelope,
  maskText: ((text: string) => string) | undefined,
): ErrorEnvelope {
  const redacted = redactEnvelopeQueries(envelope);
  // Run-specific values last: masked first, a secret equal to a parameter
  // name (`code`) would hide the name the query redaction keys on, and leave
  // that parameter's credential in clear text.
  return maskText === undefined ? redacted : maskEnvelope(redacted, maskText);
}

function redactEnvelopeQueries(envelope: ErrorEnvelope): ErrorEnvelope {
  return {
    ...envelope,
    message: redactUrlsInText(envelope.message),
    ...(envelope.cause !== undefined && {
      cause: redactUrlsInText(envelope.cause),
    }),
    ...(envelope.url !== undefined && { url: redactUrlQuery(envelope.url) }),
    // Kept verbatim when malformed, so it is server text like `message` and
    // can carry a URL just the same (#2772).
    ...(envelope.retryAfter !== undefined && {
      retryAfter: redactUrlsInText(envelope.retryAfter),
    }),
    // Authorization-server text, like `message` (#2842).
    ...(envelope.oauthError !== undefined && {
      oauthError: redactUrlsInText(envelope.oauthError),
    }),
    ...(envelope.oauthErrorDescription !== undefined && {
      oauthErrorDescription: redactUrlsInText(envelope.oauthErrorDescription),
    }),
    // Server-chosen JSON, so every string in it, like `message` (#3070).
    ...(envelope.jsonRpcData !== undefined && {
      jsonRpcData: mapJsonStrings(envelope.jsonRpcData, redactUrlsInText),
    }),
  };
}

/**
 * The envelope fields that carry diagnostic or server text, and so a value
 * the run sent. `code` and `method` are left alone: callers branch on the
 * code, and a secret that happened to spell part of one would break that.
 */
const MASKED_FIELDS = [
  "message",
  "cause",
  "url",
  "retryAfter",
  "oauthError",
  "oauthErrorDescription",
] as const;

/** `envelope` with `maskText` applied to its text fields and `jsonRpcData`. */
function maskEnvelope(
  envelope: ErrorEnvelope,
  maskText: (text: string) => string,
): ErrorEnvelope {
  const masked: ErrorEnvelope = { ...envelope };
  for (const field of MASKED_FIELDS) {
    const value = masked[field];
    if (typeof value === "string") masked[field] = maskText(value);
  }
  if (masked.jsonRpcData !== undefined) {
    masked.jsonRpcData = mapJsonStrings(masked.jsonRpcData, maskText);
  }
  return masked;
}

/**
 * Classify an arbitrary error into an exit code and envelope. Used both by the
 * binary's {@link handleError} and by callers that want to throw a
 * {@link CliExitCodeError} with the right code up front. Every URL in the
 * returned envelope is query-redacted (see {@link redactEnvelope}).
 */
export function classifyError(
  error: unknown,
  context?: { url?: string },
): { exitCode: number; envelope: ErrorEnvelope } {
  const { exitCode, envelope } = classifyUnredacted(error, context);
  const maskText =
    typeof error === "object" && error !== null
      ? errorMasks.get(error)
      : undefined;
  return { exitCode, envelope: redactEnvelope(envelope, maskText) };
}

/** Masks a run attached to the errors it throws; see {@link attachTextMask}. */
const errorMasks = new WeakMap<object, (text: string) => string>();

/**
 * Have `error`'s envelope pass every string through `maskText` before it is
 * written. For values that only the run knows are secret and that can reach
 * any field once connected, such as a Server Card secret placed in the server
 * URL's path, which query redaction cannot see (#3394). A thrown primitive
 * carries no envelope fields of its own to mask, so it is left as is.
 */
export function attachTextMask(
  error: unknown,
  maskText: (text: string) => string,
): void {
  if (typeof error === "object" && error !== null) {
    errorMasks.set(error, maskText);
  }
}

function classifyUnredacted(
  error: unknown,
  context?: { url?: string },
): { exitCode: number; envelope: ErrorEnvelope } {
  const message =
    error instanceof Error
      ? error.message
      : typeof error === "string"
        ? error
        : "Unknown error";
  const cause = causeOf(error);
  const status = statusOf(error);
  const url = context?.url;

  // A pre-classified error carries its own exit code; fill in any envelope
  // fields the thrower didn't supply.
  if (error instanceof CliExitCodeError) {
    return {
      exitCode: error.exitCode,
      envelope: {
        code: error.envelope?.code ?? codeForExit(error.exitCode),
        message,
        ...(cause !== undefined && { cause }),
        ...(error.envelope?.status !== undefined && {
          status: error.envelope.status,
        }),
        ...((error.envelope?.url ?? url) !== undefined && {
          url: error.envelope?.url ?? url,
        }),
        // A rate-limited failure relayed across mcpdo's daemon socket arrives
        // pre-classified, carrying its structured fields on the envelope.
        ...(error.envelope?.method !== undefined && {
          method: error.envelope.method,
        }),
        ...(error.envelope?.retryAfter !== undefined && {
          retryAfter: error.envelope.retryAfter,
        }),
        ...(error.envelope?.retryAfterMs !== undefined && {
          retryAfterMs: error.envelope.retryAfterMs,
        }),
        // Likewise an OAuth protocol failure's server fields (#2842).
        ...(error.envelope?.oauthError !== undefined && {
          oauthError: error.envelope.oauthError,
        }),
        ...(error.envelope?.oauthErrorDescription !== undefined && {
          oauthErrorDescription: error.envelope.oauthErrorDescription,
        }),
        // And a JSON-RPC error response's (#3070).
        ...(error.envelope?.jsonRpcCode !== undefined && {
          jsonRpcCode: error.envelope.jsonRpcCode,
        }),
        ...(error.envelope?.jsonRpcData !== undefined && {
          jsonRpcData: error.envelope.jsonRpcData,
        }),
      },
    };
  }

  // An unsupported server URL scheme (#3070) is a usage error: a bad flag
  // value, so `usage` like every other refusal of the command line (#3138).
  // Checked before the unreachable pattern, which the scheme itself could
  // match (`aborted://`) and turn into the retryable exit 4 this check exists
  // to avoid. A stdio entry with no command (#3273) is refused the same way.
  if (
    error instanceof UnsupportedServerUrlSchemeError ||
    error instanceof MissingStdioCommandError
  ) {
    return {
      exitCode: EXIT_CODES.USAGE,
      envelope: {
        code: USAGE_ERROR_CODE,
        message,
        ...(url !== undefined && { url }),
      },
    };
  }

  // Secret-store / OAuth-state-lock failures are operational, not auth: the
  // credentials may well exist but could not be read (keychain unreachable,
  // state file locked by another Inspector process, unreadable secrets
  // file). Reporting them as auth_required would say "re-authorize" for a
  // failure re-authorizing cannot fix. The web path preserves the same
  // distinction as a 503.
  if (error instanceof SecretStoreUnavailableError) {
    return {
      exitCode: EXIT_CODES.USAGE,
      envelope: {
        code: "store_unavailable",
        message,
        ...(cause !== undefined && { cause }),
        ...(url !== undefined && { url }),
      },
    };
  }

  // A present-but-unrecognized OAuth state file also is not an auth
  // failure — the file must be repaired (or deleted), so it gets a code of
  // its own: unlike store_unavailable, retrying will not help.
  if (error instanceof OAuthStateFileUnrecognizedError) {
    return {
      exitCode: EXIT_CODES.USAGE,
      envelope: {
        code: "oauth_state_unrecognized",
        message,
        ...(cause !== undefined && { cause }),
        ...(url !== undefined && { url }),
      },
    };
  }

  // The server answered the request with a JSON-RPC error (#3070) — exit 5,
  // the server said no, with its code and data lifted out of `message`.
  // Checked before every HTTP, auth and network test below: a JSON-RPC code
  // is the server's own choice, so an application-defined `401` or `429`
  // would otherwise read as an HTTP status, and the message is the server's
  // own text, which could match the auth wording or the unreachable pattern.
  const jsonRpcFields = jsonRpcFieldsOf(error);
  if (jsonRpcFields !== undefined) {
    return {
      exitCode: EXIT_CODES.TOOL_ERROR,
      envelope: {
        code: "server_error",
        message,
        ...(cause !== undefined && { cause }),
        ...(url !== undefined && { url }),
        ...jsonRpcFields,
      },
    };
  }

  // The authorization server answered with an OAuth error — a declined
  // consent redirect (`access_denied`), a token-endpoint `invalid_grant` — or
  // the token exchange after a matching callback failed (#2842). Exit 3, like
  // `auth_required`: authorization is what failed, and re-running it is what
  // can fix it. Its own code, with the server's fields lifted out of
  // `message`, because "the server said no" is not "you need to log in".
  // Checked before the 401 test so a typed protocol error is never reduced to
  // a bare `auth_required`.
  const oauthFields = oauthProtocolFieldsOf(error);
  if (oauthFields !== undefined) {
    return {
      exitCode: EXIT_CODES.AUTH_REQUIRED,
      envelope: {
        code: "oauth_error",
        message,
        ...(cause !== undefined && { cause }),
        ...(status !== undefined && { status }),
        ...(url !== undefined && { url }),
        ...oauthFields,
      },
    };
  }

  // Nobody finished the authorization in the browser before the loopback
  // listener's deadline (#2842). Exit 3 — the run is still unauthorized — but
  // a code of its own, since the remedy is "complete it in time" (or use
  // --stored-auth-only), not anything about the server.
  if (error instanceof OAuthCallbackTimeoutError) {
    return {
      exitCode: EXIT_CODES.AUTH_REQUIRED,
      envelope: {
        code: "oauth_timeout",
        message,
        ...(url !== undefined && { url }),
      },
    };
  }

  // The MCP server refused an enterprise-managed token fresh from the
  // authorization server (#3256). Exit 3, since the run is unauthorized, but a
  // code of its own: `auth_required` tells a caller to sign in, and no sign-in
  // makes this server accept the token.
  // Looked for through the cause chain, since a caller may prefix the failure
  // (`getCompletions` does).
  if (carriesAccessTokenRejection(error)) {
    return {
      exitCode: EXIT_CODES.AUTH_REQUIRED,
      envelope: {
        code: "token_rejected",
        message,
        ...(url !== undefined && { url }),
      },
    };
  }

  // 401/403 or a typed SDK auth error → AUTH_REQUIRED so the caller can kick
  // the auth flow. `isUnauthorizedError` is the same detector cliOAuth.ts
  // uses: `UnauthorizedError.isInstance`, a structured 401 status/code
  // anywhere in the cause chain, and the remote transport's "failed …(401)"
  // wording. Every genuine auth-required condition in the SDK throws typed
  // `UnauthorizedError` or carries a structured 401 — this replaced a
  // keyword sniff (/WWW-Authenticate|Unauthorized|invalid_token|OAuth/i)
  // whose terms matched no real thrower while "OAuth" misclassified
  // ordinary operational errors ("OAuth storage is required…", "HTTP 500
  // trying to load well-known OAuth metadata") as "re-authorize".
  if (status === 401 || status === 403 || isUnauthorizedError(error)) {
    return {
      exitCode: EXIT_CODES.AUTH_REQUIRED,
      envelope: {
        code: "auth_required",
        message,
        ...(cause !== undefined && { cause }),
        ...(status !== undefined && { status }),
        ...(url !== undefined && { url }),
      },
    };
  }

  // 429 → RATE_LIMITED, with the server's retry timing lifted off the
  // annotated error's data so a caller can schedule the retry (#2772).
  // Checked before the unreachable pattern: a throttled request's message
  // embeds the server's response body, which could match it by accident.
  if (status === HTTP_TOO_MANY_REQUESTS) {
    return {
      exitCode: EXIT_CODES.RATE_LIMITED,
      envelope: {
        code: "rate_limited",
        message,
        ...(cause !== undefined && { cause }),
        status,
        ...(url !== undefined && { url }),
        ...rateLimitFieldsOf(error),
      },
    };
  }

  // The OAuth destination guard refused a URL (#2842). Checked before the
  // unreachable pattern because undici reports the refusal as
  // `TypeError("fetch failed")` with the guard's error as its cause, which
  // that pattern would otherwise claim — telling the caller to retry a
  // refusal every retry repeats. See EXIT_CODES.FETCH_REFUSED.
  const refused = findFetchTargetError(error);
  if (refused !== undefined) {
    const refusedUrl = url ?? refused.url;
    return {
      exitCode: EXIT_CODES.FETCH_REFUSED,
      envelope: {
        code: "fetch_refused",
        message,
        ...(cause !== undefined && { cause }),
        ...(refusedUrl !== undefined && { url: refusedUrl }),
      },
    };
  }

  // The stdio server never came up, or went away (#3070). Checked before the
  // unreachable pattern so a spawn failure can never read as a network fault:
  // a missing binary fails identically on every retry.
  if (isServerExit(error)) {
    return {
      exitCode: EXIT_CODES.SERVER_EXITED,
      envelope: {
        code: "server_exited",
        message,
        ...(cause !== undefined && { cause }),
        ...(url !== undefined && { url }),
      },
    };
  }

  // Network-layer failure → UNREACHABLE so the caller can retry via a proxy.
  if (UNREACHABLE_PATTERN.test(message + " " + (cause ?? ""))) {
    return {
      exitCode: EXIT_CODES.UNREACHABLE,
      envelope: {
        code: "unreachable",
        message,
        ...(cause !== undefined && { cause }),
        ...(status !== undefined && { status }),
        ...(url !== undefined && { url }),
      },
    };
  }

  return {
    exitCode: EXIT_CODES.USAGE,
    envelope: {
      code: "error",
      message,
      ...(cause !== undefined && { cause }),
      ...(status !== undefined && { status }),
      ...(url !== undefined && { url }),
    },
  };
}

function codeForExit(exitCode: number): string {
  switch (exitCode) {
    case EXIT_CODES.NO_APP:
      return "no_app";
    case EXIT_CODES.AUTH_REQUIRED:
      return "auth_required";
    case EXIT_CODES.UNREACHABLE:
      return "unreachable";
    case EXIT_CODES.TOOL_ERROR:
      return "tool_error";
    case EXIT_CODES.SCHEMA_UNPORTABLE:
      return "schema_unportable";
    case EXIT_CODES.RATE_LIMITED:
      return "rate_limited";
    case EXIT_CODES.FETCH_REFUSED:
      return "fetch_refused";
    case EXIT_CODES.SERVER_EXITED:
      return "server_exited";
    default:
      return "error";
  }
}

/**
 * Single source of truth for mapping a thrown error to the CLI's exit code and
 * stderr text. The binary entry ({@link handleError}) and the in-process test
 * runner both call this, so tests observe exactly what the binary would emit.
 *
 * stderr is one JSON line `{"error":{...}}` so a caller can `2>&1 | tail -1 |
 * jq .error`; the message is inside the envelope so nothing is lost vs. the
 * previous bare-message behaviour.
 */
export function formatErrorOutput(
  error: unknown,
  context?: { url?: string },
): { exitCode: number; stderr: string } {
  const { exitCode, envelope } = classifyError(error, context);
  return {
    exitCode,
    // The message can carry server-supplied text (a JSON-RPC error message,
    // a tool name), so C1 controls are escaped as well as C0.
    stderr: stringifySafe({ error: envelope }) + "\n",
  };
}

/**
 * The binary's last-resort error sink: write the envelope, then exit.
 *
 * **Async, and the await is load-bearing.** On a pipe or a file — as opposed
 * to a TTY — `process.stderr.write` is asynchronous, and `process.exit()`
 * discards whatever is still queued. Size is not the safeguard it looks like:
 * the envelope being small enough for the pipe buffer says nothing about
 * whether the write has been *performed* by the time the process goes away.
 * So this settles on the write callback first, exactly as the `--strict`
 * schema report does.
 */
export async function handleError(error: unknown): Promise<never> {
  const { exitCode, stderr } = formatErrorOutput(error);
  await awaitableError(stderr);
  process.exit(exitCode);
}
