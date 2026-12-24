/**
 * The CLI's exit-code map, its error envelope, and the error that carries an
 * exit code, split out of `error-handler.ts` (#2911) so the `--load` engine
 * can import them without dragging that module's Node-only imports (the
 * secret store, the OAuth state file) into the web client, which runs the
 * same engine in the browser. `error-handler.ts` re-exports all three.
 */

/**
 * Exit-code map. Non-zero codes let an automated caller (CI, an agent) branch
 * on the failure class without regex-scraping stderr:
 *
 *  - 0: success
 *  - 1: the command line was refused (envelope `code: "usage"`, see
 *       {@link UsageError}), or an unexpected error (`error`, the catch-all)
 *  - 2: `--app-info` probe found no MCP App on the tool
 *  - 3: authentication failed or is required (401 / WWW-Authenticate, an
 *       OAuth protocol error, an OAuth callback timeout, a declined or
 *       insufficient step-up)
 *  - 4: server unreachable (DNS, connect refused, timeout, fetch failure)
 *  - 5: the server said no: a tool error (`tools/call` returned
 *       `isError:true`, or tool not found) or a JSON-RPC error response
 *       (`server_error`)
 *  - 6: `--strict` found an error-severity tool-schema portability finding
 *  - 7: `--verify` found a SEP-2640 violation
 *  - 8: `--verify` could not check the whole catalog within the read bounds
 *  - 9: `--verify --require-digests` found a skill that advertised no digests
 *  - 10: a `--load` run breached a `--load-max-*` threshold
 *  - 11: the server rate limited the request (HTTP 429)
 *  - 12: the OAuth destination guard refused to fetch a URL
 *  - 13: `--verify` had nothing to verify: `skills/list` returned no skills
 *  - 14: the stdio server process could not be started, or exited before
 *        answering (`server_exited`)
 *  - 15: `server-card/check` found a failing Server Card hosting check
 *        (`server_card_check_failed`)
 *  - 130: a `--load` run was interrupted by Ctrl+C / SIGTERM
 *
 * Note 6 is `SCHEMA_UNPORTABLE`, not "invalid": the whole premise of the lint
 * is that these schemas ARE valid JSON Schema and are merely refused by some
 * clients. Calling the outcome "invalid" would misreport it to the automated
 * callers this map exists for.
 */
export const EXIT_CODES = {
  OK: 0,
  USAGE: 1,
  NO_APP: 2,
  AUTH_REQUIRED: 3,
  UNREACHABLE: 4,
  /**
   * The server answered, and the answer was no (#3070): a `tools/call` result
   * carrying `isError:true` or a tool that does not exist (`tool_error` /
   * `tool_not_found`), or any JSON-RPC error response — an unknown prompt
   * (`-32602`), a method the server lacks (`-32601`) — whose envelope `code`
   * is `server_error` and carries the JSON-RPC `jsonRpcCode` / `jsonRpcData`.
   *
   * One exit for all of them because the caller's question is the same: the
   * command line was understood and the server was up, so neither a fix to the
   * flags (1) nor a retry (4) is the remedy. The envelope `code` tells the
   * kinds apart. The constant keeps its original name for its importers.
   */
  TOOL_ERROR: 5,
  SCHEMA_UNPORTABLE: 6,
  /**
   * `--verify` found a SEP-2640 violation: a conformance error, a digest or
   * size mismatch, or a manifest file that could not be read (#2248).
   *
   * Its own code rather than reusing `SCHEMA_UNPORTABLE`, for the reason that
   * one exists at all: a CI job that fails on an unportable tool schema and a
   * CI job that fails on a tampered skill digest are different jobs, and
   * collapsing them would make `if [ $? -eq 6 ]` ambiguous.
   */
  SKILL_NONCONFORMANT: 7,
  /**
   * `--verify` could not check the whole catalog: the read bounds stopped the
   * walk before it finished (#2248).
   *
   * Distinct from `SKILL_NONCONFORMANT` because the server has broken no
   * **MUST** — SEP-2640 states the 512-entry and 16 MiB limits as SHOULD NOT,
   * with hosts free to support more — so exiting 7 would call a conforming
   * server nonconformant. It is still non-zero, because reporting success for
   * a manifest whose unread entries were never fetched is a false pass. A CI
   * job that wants to tolerate oversized catalogs can allow 8 and still fail
   * on 7.
   */
  SKILL_INCOMPLETE: 8,
  /**
   * `--verify --require-digests` found a skill whose `resources` is
   * `"dynamic"`, so no digest was advertised and nothing was hashed (#2405).
   *
   * Only ever produced under `--require-digests`: `"dynamic"` is a conforming
   * wire form, and SEP-2640 leaves declining such skills to the host ("Hosts
   * MAY decline to load such skills"). The flag is how a CI job standing in for
   * a host that declines them says so; without it the run exits 0 and reports
   * `outcome: "unverifiable"`. Its own code, like 8, so a job can tell "no
   * digests to check" apart from "a digest was wrong" and "the walk was cut
   * short".
   */
  SKILL_UNVERIFIABLE: 9,
  /**
   * A `--load` run completed and breached a threshold set with
   * `--load-max-error-rate` or `--load-max-p99` (#2745). The summary has
   * already been printed; the envelope `code` names the threshold
   * (`load_error_rate_exceeded` / `load_p99_exceeded`).
   *
   * Not `TOOL_ERROR` (5): a load run's failed calls are measurements, and
   * without a threshold the same run exits 0. Exit 5 from `--load` keeps
   * meaning "the tool was not found", so a CI job can tell "the server missed
   * its SLO" apart from "the job is pointed at the wrong tool".
   */
  LOAD_THRESHOLD_EXCEEDED: 10,
  /**
   * The server answered `429 Too Many Requests` (#2772).
   *
   * Its own code rather than the catch-all, because it is the one failure
   * whose right response is "wait, then run the same command again" — and the
   * envelope says how long, in `retryAfterMs`. Folding it into `1` would leave
   * a script to scrape the prose message to tell throttling from a real error.
   */
  RATE_LIMITED: 11,
  /**
   * The destination guard (`core/mcp/node/fetchGuard.ts`) refused an OAuth
   * request's URL — a link-local or cloud-metadata address, a non-http(s)
   * scheme, a cross-origin redirect carrying a body, or a redirect chain too
   * long (#2842). The envelope `code` is `fetch_refused`.
   *
   * Not `USAGE` (1): the command line is fine; the server under test pointed
   * the OAuth flow somewhere the Inspector will not go. Not `UNREACHABLE` (4)
   * either, although the refusal used to land there whenever undici wrapped
   * it as `fetch failed`: 4 tells a caller the network failed and a retry or
   * a proxy may help, while a refusal is a deterministic policy decision that
   * every retry repeats. Its own code, for the reason 11 has one — the right
   * response differs from every neighbour's.
   */
  FETCH_REFUSED: 12,
  /**
   * `--method skills/list --verify` was handed an empty catalog, so no skill
   * was checked (#2986). The envelope `code` is `skills_empty`.
   *
   * Non-zero for the reason 8 is: "every skill verified" is vacuously true of
   * no skills, and a catalog whose skills a server skipped at load (malformed
   * frontmatter, say) arrives here as an empty listing — exiting 0 would turn
   * that loss into a green CI gate. Its own code, also like 8, because the
   * server broke no **MUST** by serving none: a job pointed at a server that
   * legitimately has no skills can allow `13` and still fail on `7`.
   */
  SKILL_CATALOG_EMPTY: 13,
  /**
   * A stdio server never came up (#3070): its command could not be spawned
   * (`ENOENT`, `EACCES`), or the process exited — closing the connection —
   * before it answered. The envelope `code` is `server_exited`.
   *
   * Not `USAGE` (1), which is what both used to exit with: the command line
   * parsed fine, and a CI job has to tell "the job is misconfigured" apart
   * from "the server under test crashed". Not `UNREACHABLE` (4) either: that
   * says the network failed and a retry or a proxy may help, while a missing
   * binary or a server that exits on startup fails the same way every time.
   * The server's own stderr is the diagnosis; it is inherited by default, so
   * it is already on the terminal above the envelope (`--quiet` discards it).
   */
  SERVER_EXITED: 14,
  /**
   * `--method server-card/check` found at least one failing hosting check
   * (#3369): an unreachable card, a schema error, missing CORS headers. The
   * report is printed on stdout first. Warnings (a wrong media type, plain
   * HTTP, a `Cache-Control` other than `public, max-age=3600`) do not fail it,
   * so a job can gate on 15 without failing on advice. Its own code, like
   * `--strict`'s 6, because the host broke a rule rather than the CLI or the
   * network failing; the envelope `code` is `server_card_check_failed`.
   */
  SERVER_CARD_CHECK_FAILED: 15,
  /**
   * A `--load` run was interrupted by SIGINT or SIGTERM (#2834). The partial
   * summary has already been printed, marked `stoppedEarly.reason:
   * "interrupted"`; the envelope `code` is `interrupted`. 130 is the shell's
   * own status for a process ended by SIGINT (128 + 2), so a script sees the
   * same value whether or not the summary got out.
   */
  INTERRUPTED: 130,
} as const;

/** Machine-readable error envelope written as one JSON line on stderr. */
export interface ErrorEnvelope {
  /** Stable identifier for the failure class (e.g. "auth_required"). */
  code: string;
  /** Human-readable message. */
  message: string;
  /** The underlying error's `cause` (e.g. undici's ENOTFOUND), if any. */
  cause?: string;
  /** HTTP status when the failure was an HTTP-level response. */
  status?: number;
  /** The server URL the failure was against, when known. */
  url?: string;
  /**
   * The JSON-RPC method a rate-limited request was for (#2772). This field and
   * the two below are present only on a `rate_limited` envelope, lifted from
   * the error's `AnnotatedRateLimitData` so a caller need not parse `message`.
   */
  method?: string;
  /**
   * The server's `Retry-After` header as sent — verbatim, so a malformed value
   * is still reported. Absent when the server sent none.
   */
  retryAfter?: string;
  /** `retryAfter` as a delay in ms; absent when it did not parse. */
  retryAfterMs?: number;
  /**
   * The RFC 6749 `error` code an authorization server returned (#2842) —
   * `access_denied` from a declined consent, `invalid_grant` from the token
   * endpoint. Present only on an `oauth_error` envelope, and only when the
   * server sent one. Named for the protocol field it carries, with an `oauth`
   * prefix so it does not read as the envelope's own wrapper key
   * (`.error.oauthError`, not `.error.error`).
   */
  oauthError?: string;
  /** The server's `error_description`, beside `oauthError`, when it sent one. */
  oauthErrorDescription?: string;
  /**
   * The JSON-RPC error `code` the server answered with (#3070) — `-32602`
   * for an unknown prompt, `-32601` for a method it lacks. Present only on a
   * `server_error` envelope. Prefixed so it does not read as the envelope's
   * own `code`, which names the failure class.
   */
  jsonRpcCode?: number;
  /**
   * The JSON-RPC error's `data`, when the server sent one, as a JSON value.
   * Present only on a `server_error` envelope.
   */
  jsonRpcData?: unknown;
}

/** Depth cap for {@link mapJsonStrings}. */
const MAX_JSON_DEPTH = 16;

/**
 * Copy a JSON value with `fn` applied to every string in it (#3070), for the
 * envelope's `jsonRpcData` — the one field whose shape the server chooses —
 * so it gets the same redaction and terminal sanitizing as `message`.
 *
 * The copy is always serializable: anything that is not JSON (a function, a
 * `bigint`, a symbol) is dropped, and so is everything below
 * {@link MAX_JSON_DEPTH}, which also bounds a self-referential value. Without
 * that, one odd `data` would make `JSON.stringify` throw from inside the
 * error sink, and the envelope would be lost along with it.
 */
export function mapJsonStrings(
  value: unknown,
  fn: (text: string) => string,
  depth = 0,
): unknown {
  if (typeof value === "string") return fn(value);
  if (
    value === null ||
    typeof value === "boolean" ||
    (typeof value === "number" && Number.isFinite(value))
  ) {
    return value;
  }
  if (typeof value !== "object" || depth >= MAX_JSON_DEPTH) return undefined;
  if (Array.isArray(value)) {
    return value.map((item) => mapJsonStrings(item, fn, depth + 1) ?? null);
  }
  // Null-prototype, so an own `__proto__` key in the server's JSON is copied
  // as a field rather than handed to the inherited prototype setter.
  const out: Record<string, unknown> = Object.create(null);
  for (const [key, item] of Object.entries(value)) {
    const mapped = mapJsonStrings(item, fn, depth + 1);
    if (mapped !== undefined) out[fn(key)] = mapped;
  }
  return out;
}

/**
 * Thrown by the CLI to request a specific non-zero exit code without routing
 * through the generic error path. `formatErrorOutput` (error-handler.ts) reads `exitCode`
 * and `envelope`; the in-process test runner does the same so tests observe
 * the real code and stderr.
 */
export class CliExitCodeError extends Error {
  readonly exitCode: number;
  readonly envelope?: Partial<ErrorEnvelope>;

  constructor(
    exitCode: number,
    message: string,
    envelope?: Partial<ErrorEnvelope>,
    options?: ErrorOptions,
  ) {
    super(message, options);
    this.name = "CliExitCodeError";
    this.exitCode = exitCode;
    this.envelope = envelope;
  }
}

/** The envelope `code` every refusal of the command line itself carries. */
export const USAGE_ERROR_CODE = "usage";

/**
 * A refusal of the command line itself (#3138): a malformed or wrongly typed
 * argument, invalid JSON in a flag, a missing required flag, an unknown or
 * conflicting flag, a bad flag value. Exit 1 with envelope `code: "usage"`.
 *
 * Exit 1 is shared with the `error` catch-all, and a caller needs to tell them
 * apart: `usage` means "fix the flags", `error` means something unexpected
 * broke. So every such refusal throws this rather than a plain `Error`, which
 * the classifier can only report as `error` — and the one-shot CLI and mcpdo
 * share these paths through `core/cli/`, so both report the same code for the
 * same mistake. A refusal that already has a more specific code
 * (`load_flag_conflict`, `output_write_failed`, …) keeps it and throws a
 * {@link CliExitCodeError} directly.
 */
export class UsageError extends CliExitCodeError {
  constructor(message: string, options?: ErrorOptions) {
    super(EXIT_CODES.USAGE, message, { code: USAGE_ERROR_CODE }, options);
    this.name = "UsageError";
  }
}
