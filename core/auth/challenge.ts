/**
 * Auth challenge model: normalizes a 401/403 — from a `WWW-Authenticate` header
 * or a nested SDK error — into one serializable `AuthChallenge`, and owns the
 * step-up scope arithmetic (SEP-2350) and the typed errors that signal a
 * recovery is needed. Kept JSON-safe because challenges cross the web client's
 * remote-backend boundary.
 */

import { isUnauthorizedError } from "./utils.js";

/** Why authorization failed for this MCP interaction. */
export type AuthChallengeReason =
  | "unauthorized"
  | "token_expired"
  | "insufficient_scope"
  | "invalid_token";

/** Normalized challenge for handleAuthChallenge(). */
export interface AuthChallenge {
  reason: AuthChallengeReason;

  /** Scopes from the current challenge (step-up). */
  requiredScopes?: string[];

  /**
   * For step-up (SEP-2350): union of previously requested scopes and requiredScopes.
   * Set by handleAuthChallenge before re-authorization; not sent on the wire.
   */
  authorizationScopes?: string[];

  /** Resource indicator / MCP resource URL when known (EMA RFC 8707). */
  resource?: string;

  /** Resource authorization server audience when known. */
  audience?: string;

  /**
   * RFC 9728 `resource_metadata` advertised by the `WWW-Authenticate` challenge.
   *
   * Kept as a string so the challenge stays serializable — it crosses the web
   * client's remote-backend boundary as JSON. Converted to a `URL` (and
   * discarded if malformed) at the OAuth boundary, where it is handed to the
   * SDK as `resourceMetadataUrl` so protected-resource discovery targets the
   * advertised document instead of a location derived from the MCP server URL.
   */
  resourceMetadataUrl?: string;

  /** Optional human-readable detail from server or SDK (for UI, not parsing). */
  message?: string;

  /** Optional UX hints when known (not used for ambient RPC replay). */
  context?: {
    method?: string;
    toolName?: string;
  };

  /** Opaque raw hints for logging and forward-compatible parsers. */
  raw?: {
    httpStatus?: number;
    wwwAuthenticate?: string;
  };
}

export type AuthChallengeOutcome =
  | { kind: "satisfied" }
  | { kind: "interactive"; authorizationUrl: URL; challenge: AuthChallenge }
  | { kind: "step_up_confirm"; challenge: AuthChallenge }
  | { kind: "failed"; error: Error };

/** Placeholder URL when EMA step-up awaits in-app confirmation (no redirect yet). */
export const EMA_STEP_UP_PENDING_URL = new URL("mcp-inspector:ema-step-up");

export interface HandleAuthChallengeOptions {
  /** User confirmed step-up in Inspector UI — run silent EMA re-mint / IdP redirect. */
  confirmedStepUp?: boolean;
}

export interface CheckAuthChallengeSatisfiedOptions {
  /**
   * `insufficient_scope` only: test scope coverage and skip the liveness test.
   * For a caller that has just completed a grant — the grant is the evidence
   * the token is live, and a freshly issued *opaque* token has no readable
   * `exp` to prove it (#2724).
   */
  scopeOnly?: boolean;
}

export interface ParseAuthChallengeContext {
  method?: string;
  toolName?: string;
}

export class AuthChallengeError extends Error {
  readonly authChallenge: AuthChallenge;
  readonly status: number;
  /**
   * HTTP method of the challenged request, when the thrower knows it. A POST's
   * challenge rejects to whoever sent the message; a GET's (the standalone SSE
   * stream) has no caller to reject to (#3259).
   */
  readonly httpMethod?: string;

  constructor(
    authChallenge: AuthChallenge,
    status: number,
    message?: string,
    httpMethod?: string,
  ) {
    super(message ?? `Auth challenge: ${authChallenge.reason}`);
    this.name = "AuthChallengeError";
    this.authChallenge = authChallenge;
    this.status = status;
    this.httpMethod = httpMethod;
  }
}

/**
 * Whether `error` is a server's 403 `insufficient_scope` answer to a message we
 * POSTed: a step-up challenge. The session and its token are still good; only
 * that request needed a wider scope, and its sender gets the rejection (#3259).
 * A 401 refuses the token itself, whatever error it names.
 */
export function isRequestStepUpChallenge(error: unknown): boolean {
  return (
    error instanceof AuthChallengeError &&
    error.authChallenge.reason === "insufficient_scope" &&
    error.status === 403 &&
    error.httpMethod === "POST"
  );
}

/**
 * Whether `error` is a server's 401 to a message we POSTed. It refuses the
 * token, so the whole session is in question, but a silent refresh may settle
 * it without the session noticing (#3317).
 */
export function isRequestTokenRefusal(
  error: unknown,
): error is AuthChallengeError {
  return (
    error instanceof AuthChallengeError &&
    error.status === 401 &&
    error.httpMethod === "POST"
  );
}

/**
 * The MCP server refused an access token that had just been minted in answer to
 * its previous refusal (#3256).
 *
 * Enterprise-managed authorization can always mint another token while the IdP
 * session lives, so this is where it stops: a server that refuses a fresh token
 * refuses it for a reason minting cannot change — an issuer, audience or signing
 * key it does not trust. Deliberately carries no `401` (nor the
 * {@link AuthChallengeError} as its `cause`), because callers read one as
 * "authorize again", which under EMA is another mint.
 */
export class AccessTokenRejectedError extends Error {
  constructor(challenge: AuthChallenge) {
    const { error } = parseWwwAuthenticateBearer(
      challenge.raw?.wwwAuthenticate ?? "",
    );
    const rejection = [
      error ?? `HTTP ${challenge.raw?.httpStatus ?? 401}`,
      ...(challenge.message ? [challenge.message] : []),
    ].join(": ");
    super(
      `The MCP server rejected a newly issued access token (${rejection}). ` +
        "Requesting another token will not help: check that the server trusts " +
        "the authorization server that issued it (issuer, audience, signing keys).",
    );
    this.name = "AccessTokenRejectedError";
  }
}

/** Thrown when interactive auth recovery was started and the caller should wait for callback. */
export class AuthRecoveryRequiredError extends Error {
  readonly authorizationUrl: URL;
  readonly authChallenge: AuthChallenge;
  /** EMA insufficient_scope awaiting user confirmation in Inspector (no redirect yet). */
  readonly emaStepUpConfirm?: boolean;

  constructor(
    authorizationUrl: URL,
    authChallenge: AuthChallenge,
    options?: { emaStepUpConfirm?: boolean },
  ) {
    super("Interactive auth recovery required");
    this.name = "AuthRecoveryRequiredError";
    this.authorizationUrl = authorizationUrl;
    this.authChallenge = authChallenge;
    this.emaStepUpConfirm = options?.emaStepUpConfirm;
  }
}

/**
 * Connect-time failures the app can recover via OAuth redirect. These are not
 * terminal connection errors — the UI should stay on "connecting" until the
 * redirect or an explicit recovery failure.
 */
export function isConnectAuthRecoveryError(err: unknown): boolean {
  if (err instanceof AuthRecoveryRequiredError) return true;
  return isUnauthorizedError(err);
}

type NestedAuthError =
  | AuthRecoveryRequiredError
  | AuthChallengeError
  | AccessTokenRejectedError;

/**
 * Recover a typed auth error that another error is carrying in its cause chain.
 *
 * Under `protocolEra: auto|modern` the SDK sends a `server/discover` negotiation
 * probe before anything else, and its classifier reports whatever the transport
 * threw as `SdkError(ERA_NEGOTIATION_FAILED)` with the original error moved to
 * `data.cause`. That buries the two connect-time auth signals recovery keys off
 * — {@link AuthRecoveryRequiredError} on the remote path (it carries the
 * authorization URL and is matched with `instanceof`), and
 * {@link AuthChallengeError} on a direct transport — so a modern-era connect
 * against an OAuth server reported "Version negotiation probe failed" instead of
 * starting authorization (#1805). {@link AccessTokenRejectedError} is buried the
 * same way and recovered too, so the probe's wrapper does not hide why the
 * server refused the connection (#3256).
 *
 * Walks `cause` and `data.cause` (the same two links {@link isUnauthorizedError}
 * follows for a nested 401) and returns the first such error. Deliberately not
 * gated on the SDK's error code or message: any wrapper that keeps the cause
 * chain intact should surface the same signal, so this survives SDK rewording.
 */
export function findNestedAuthError(err: unknown): NestedAuthError | undefined {
  return findNestedAuthErrorDeep(err, new Set());
}

function findNestedAuthErrorDeep(
  err: unknown,
  seen: Set<unknown>,
): NestedAuthError | undefined {
  if (err === null || typeof err !== "object" || seen.has(err)) {
    return undefined;
  }
  seen.add(err);

  if (
    err instanceof AuthRecoveryRequiredError ||
    err instanceof AuthChallengeError ||
    err instanceof AccessTokenRejectedError
  ) {
    return err;
  }

  const nested = findNestedAuthErrorDeep(
    (err as { cause?: unknown }).cause,
    seen,
  );
  if (nested) {
    return nested;
  }

  const data = (err as { data?: unknown }).data;
  if (data !== null && typeof data === "object") {
    return findNestedAuthErrorDeep((data as { cause?: unknown }).cause, seen);
  }

  return undefined;
}

export interface WwwAuthenticateBearerParams {
  error?: string;
  scope?: string;
  resourceMetadata?: string;
  errorDescription?: string;
}

/** One challenge from a `WWW-Authenticate` header: its scheme and auth-params. */
interface ParsedChallenge {
  /** Lowercased auth-scheme (`bearer`, `dpop`, `basic`, …). */
  scheme: string;
  /** Auth-params by lowercased name; a quoted-string value is unescaped. */
  params: Map<string, string>;
}

/** RFC 9110 §5.6.2 `token` characters. */
const TOKEN = /[!#$%&'*+.^_`|~\w-]+/y;
/** RFC 9110 §5.6.4 `quoted-string`, with backslash escapes. */
const QUOTED_STRING = /"((?:[^"\\]|\\.)*)"/y;
/**
 * An unquoted auth-param value. Wider than `token`: servers send unquoted
 * scopes such as `scope=weather:read`, which the parser has always accepted.
 */
const BARE_VALUE = /[^\s,"]+/y;
/** Separators between challenges and between auth-params. */
const SEPARATORS = /[\s,]*/y;
/** Optional whitespace around `=`. */
const OWS = /[ \t]*/y;

/** Match a sticky pattern at `at`; the matched text, or `undefined`. */
function matchAt(
  pattern: RegExp,
  input: string,
  at: number,
): RegExpExecArray | undefined {
  pattern.lastIndex = at;
  return pattern.exec(input) ?? undefined;
}

/** Index of the first character after any run of `pattern` at `at`. */
function skip(pattern: RegExp, input: string, at: number): number {
  return at + (matchAt(pattern, input, at)?.[0].length ?? 0);
}

/**
 * Split a `WWW-Authenticate` header into its challenges (RFC 9110 §11.6.1).
 *
 * A header may carry several, comma-separated — RFC 9449 §7.1 has a resource
 * server that accepts both schemes answer with `Bearer …, DPoP …` — and the
 * comma also separates auth-params, so a challenge starts at a token that is
 * not followed by `=`. A `token68` credential parses as a param with an empty
 * value, which nothing here reads. Every iteration consumes at least one
 * character, so malformed input ends the loop rather than hanging it.
 */
function splitChallenges(header: string): ParsedChallenge[] {
  const challenges: ParsedChallenge[] = [];
  let current: ParsedChallenge | undefined;
  let at = skip(SEPARATORS, header, 0);
  while (at < header.length) {
    const token = matchAt(TOKEN, header, at);
    if (!token) {
      // Not a token (a stray `=` or quote): skip one character and resync.
      at = skip(SEPARATORS, header, at + 1);
      continue;
    }
    const name = token[0].toLowerCase();
    at = skip(OWS, header, at + token[0].length);
    if (header[at] !== "=") {
      current = { scheme: name, params: new Map() };
      challenges.push(current);
      at = skip(SEPARATORS, header, at);
      continue;
    }
    at = skip(OWS, header, at + 1);
    const quoted = matchAt(QUOTED_STRING, header, at);
    const bare = quoted ? undefined : matchAt(BARE_VALUE, header, at);
    const raw = quoted ?? bare;
    at = skip(SEPARATORS, header, at + (raw?.[0].length ?? 0));
    const value = quoted
      ? quoted[1].replace(/\\(.)/g, "$1")
      : (bare?.[0] ?? "");
    // An auth-param before any scheme belongs to no challenge; a repeated
    // name is invalid (RFC 9110 §11.2), so the first occurrence stands.
    if (current && !current.params.has(name)) {
      current.params.set(name, value);
    }
  }
  return challenges;
}

/**
 * Parse the OAuth challenge in a `WWW-Authenticate` header: a `Bearer`
 * (RFC 6750 §3) or a `DPoP` (RFC 9449 §7.1) one. Both schemes carry the same
 * auth-params, so a resource server that issued a DPoP-bound token and answers
 * under the `DPoP` scheme drives step-up and metadata discovery exactly as a
 * Bearer one does (#3195).
 *
 * When the header holds more than one such challenge — a server accepting
 * both schemes sends both — the first carrying an `error` is the one that
 * describes this failure, so its params win; otherwise the first one's do.
 * `resource_metadata` describes the resource rather than the failure, so it is
 * taken from whichever challenge advertises it.
 */
export function parseWwwAuthenticateBearer(
  header: string,
): WwwAuthenticateBearerParams {
  const oauth = splitChallenges(header).filter(
    (challenge) => challenge.scheme === "bearer" || challenge.scheme === "dpop",
  );
  const primary =
    oauth.find((challenge) => challenge.params.has("error")) ?? oauth[0];
  if (!primary) {
    return {};
  }
  const { params } = primary;
  return {
    error: params.get("error"),
    scope: params.get("scope"),
    resourceMetadata:
      params.get("resource_metadata") ??
      oauth
        .find((challenge) => challenge.params.has("resource_metadata"))
        ?.params.get("resource_metadata"),
    errorDescription: params.get("error_description"),
  };
}

/**
 * Convert a challenge's advertised RFC 9728 `resource_metadata` value into the
 * `URL` the SDK's `auth()` takes as `resourceMetadataUrl`.
 *
 * A malformed value is ignored rather than surfaced, matching the SDK's own
 * `WWW-Authenticate` parser (`extractWWWAuthenticateParams`), which drops a
 * value `new URL()` rejects. Discovery then falls back to the default
 * RFC 9728 locations derived from the MCP server URL — the pre-existing
 * behavior — instead of failing the whole authorization on a bad header.
 */
export function challengeResourceMetadataUrl(
  challenge: Pick<AuthChallenge, "resourceMetadataUrl">,
): URL | undefined {
  const value = challenge.resourceMetadataUrl?.trim();
  if (!value) {
    return undefined;
  }
  try {
    return new URL(value);
  } catch {
    return undefined;
  }
}

/** Split an OAuth scope string into individual scopes (space-separated). */
export function parseScopeString(scope: string | undefined): string[] {
  if (!scope?.trim()) {
    return [];
  }
  return scope.trim().split(/\s+/).filter(Boolean);
}

/**
 * SEP-2350: union of previously requested scopes and scopes from the current challenge.
 * Preserves order: previous scopes first, then any new required scopes.
 */
export function unionAuthorizationScopes(
  previousScope: string | undefined,
  requiredScopes: string[],
): string[] {
  const seen = new Set<string>();
  const result: string[] = [];

  for (const scope of [
    ...parseScopeString(previousScope),
    ...requiredScopes.filter(Boolean),
  ]) {
    if (!seen.has(scope)) {
      seen.add(scope);
      result.push(scope);
    }
  }

  return result;
}

function reasonFromHttpResponse(
  status: number,
  bearer: WwwAuthenticateBearerParams,
): AuthChallengeReason {
  if (status === 403) {
    if (bearer.error === "insufficient_scope") {
      return "insufficient_scope";
    }
    return "unauthorized";
  }

  if (bearer.error === "insufficient_scope") {
    return "insufficient_scope";
  }

  if (bearer.error === "invalid_token") {
    return "invalid_token";
  }

  // Bare 401 without a Bearer error code — treat as expired token for silent
  // refresh / reauth UX (connect-time 401 uses isUnauthorizedError separately).
  if (status === 401) {
    return "token_expired";
  }

  return "unauthorized";
}

/**
 * Build an AuthChallenge from an MCP HTTP response (401 / 403).
 * Returns undefined when the response is not an auth challenge.
 *
 * A 403 is a challenge only when it carries `WWW-Authenticate`. A bare 403 is
 * an ordinary denial of that one operation — the server understood the
 * credentials and refuses anyway — so treating it as a challenge started OAuth
 * discovery and client registration against servers with no authorization
 * server at all (#2515). Left undefined, the 403 reaches the MCP caller as a
 * normal error. A bare 401 is still a challenge: 401 says the credentials
 * themselves were not accepted.
 */
export function parseAuthChallengeFromResponse(
  response: Response,
  context?: ParseAuthChallengeContext,
): AuthChallenge | undefined {
  const status = response.status;
  if (status !== 401 && status !== 403) {
    return undefined;
  }

  const wwwAuthenticate = response.headers.get("WWW-Authenticate") || undefined;
  if (status === 403 && !wwwAuthenticate) {
    return undefined;
  }
  const bearer = wwwAuthenticate
    ? parseWwwAuthenticateBearer(wwwAuthenticate)
    : {};
  const requiredScopes = parseScopeString(bearer.scope);

  return {
    reason: reasonFromHttpResponse(status, bearer),
    ...(requiredScopes.length > 0 ? { requiredScopes } : {}),
    ...(bearer.resourceMetadata
      ? { resourceMetadataUrl: bearer.resourceMetadata }
      : {}),
    ...(bearer.errorDescription ? { message: bearer.errorDescription } : {}),
    ...(context ? { context } : {}),
    raw: {
      httpStatus: status,
      ...(wwwAuthenticate ? { wwwAuthenticate } : {}),
    },
  };
}

/** Best-effort challenge extraction from SDK / transport errors. */
export function parseAuthChallengeFromError(
  err: unknown,
  context?: ParseAuthChallengeContext,
): AuthChallenge | undefined {
  if (err instanceof AuthChallengeError) {
    return err.authChallenge;
  }

  if (typeof err !== "object" || err === null) {
    return undefined;
  }

  const authChallenge = (err as { authChallenge?: AuthChallenge })
    .authChallenge;
  if (authChallenge?.reason) {
    return {
      ...authChallenge,
      ...(context
        ? {
            context: {
              ...authChallenge.context,
              ...context,
            },
          }
        : {}),
    };
  }

  const status =
    (err as { status?: number }).status ?? (err as { code?: number }).code;
  if (status !== 401 && status !== 403) {
    return undefined;
  }

  const wwwAuthenticate =
    authChallenge?.raw?.wwwAuthenticate ??
    (err as { wwwAuthenticate?: string }).wwwAuthenticate ??
    (
      err as { headers?: { get?: (name: string) => string | null } }
    ).headers?.get?.("WWW-Authenticate") ??
    undefined;

  if (!wwwAuthenticate?.length) {
    return undefined;
  }

  const bearer = parseWwwAuthenticateBearer(wwwAuthenticate);
  const requiredScopes = parseScopeString(bearer.scope);

  return {
    reason: reasonFromHttpResponse(status, bearer),
    ...(requiredScopes.length > 0 ? { requiredScopes } : {}),
    ...(bearer.resourceMetadata
      ? { resourceMetadataUrl: bearer.resourceMetadata }
      : {}),
    ...(context ? { context } : {}),
    raw: {
      httpStatus: status,
      wwwAuthenticate,
    },
  };
}

/**
 * True for mid-session auth failures (HTTP 401 or 403 on MCP traffic).
 * Connect-time 401 detection remains {@link isUnauthorizedError} in utils.ts.
 *
 * Bare HTTP status codes alone are not treated as auth challenges — require
 * {@link AuthChallengeError}, an embedded `authChallenge`, or `WWW-Authenticate`.
 */
export function isAuthChallengeError(err: unknown): boolean {
  if (err instanceof AuthChallengeError) {
    return true;
  }

  if (typeof err !== "object" || err === null) {
    return false;
  }

  const authChallenge = (err as { authChallenge?: AuthChallenge })
    .authChallenge;
  if (authChallenge?.reason) {
    return true;
  }

  const status =
    (err as { status?: number }).status ?? (err as { code?: number }).code;
  if (status !== 401 && status !== 403) {
    return false;
  }

  const wwwAuthenticate =
    authChallenge?.raw?.wwwAuthenticate ??
    (err as { wwwAuthenticate?: string }).wwwAuthenticate ??
    (
      err as { headers?: { get?: (name: string) => string | null } }
    ).headers?.get?.("WWW-Authenticate") ??
    undefined;

  return wwwAuthenticate !== undefined && wwwAuthenticate.length > 0;
}
