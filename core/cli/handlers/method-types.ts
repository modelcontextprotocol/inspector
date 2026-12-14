/**
 * Shared types for running one MCP method from the one-shot CLI and mcpdo: the
 * method arguments, the outcome shapes, and the lists of which methods each
 * binary accepts. Types and constants only, so both front ends and the handlers
 * agree on one contract without importing each other.
 */

import type { JsonValue } from "../../mcp/index.js";
import type { RequestMetadata } from "../../mcp/types.js";
import type { AppInfo } from "../../mcp/apps.js";
import type { LoggingLevel } from "@modelcontextprotocol/client";
import type { OutputFormat } from "./format-output.js";
import type { OutputFileFormat } from "./output-file.js";

export type { OutputFormat };

/**
 * {@link AppInfo} plus a CLI-only `resourceError` so a `resources/read` failure
 * during the probe is reported instead of being silently swallowed.
 */
export type CliAppInfo = AppInfo & { resourceError?: string };

/** Arguments for a single MCP method invocation via {@link runMethod}. */
export type MethodArgs = {
  method?: string;
  promptName?: string;
  promptArgs?: Record<string, JsonValue>;
  uri?: string;
  logLevel?: LoggingLevel;
  toolName?: string;
  toolArg?: Record<string, JsonValue>;
  /**
   * `key=value` tool arguments still as raw text (`--tool-arg`, mcpdo's
   * `key:=value`), typed against the tool's `inputSchema` once `tools/call`
   * (or `--load`) has looked the tool up, and merged over `toolArg` (#3075).
   * See `core/cli/utils/tool-arg-types.ts`.
   */
  toolArgText?: Record<string, string>;
  toolMeta?: RequestMetadata;
  metadata?: RequestMetadata;
  appInfo?: boolean;
  /**
   * `--advertise-apps`: advertise the MCP Apps UI extension
   * (`io.modelcontextprotocol/ui`) at `initialize`. The CLI cannot render an
   * App, so it does not claim the extension by default; this opts in for a
   * server that only exposes its App tools to a client that does (#2403).
   */
  advertiseApps?: boolean;
  /**
   * `--strict`: report tool-schema portability findings in full and exit
   * non-zero when any is error-severity (#1005). `tools/list` only.
   */
  strict?: boolean;
  format?: OutputFormat;
  /**
   * `--quiet` / `-q`: write only the result payload (or the error envelope).
   * Advisory stderr lines — the schema-portability hint, the `--verify`
   * summary, OAuth status lines — are dropped (#2435). Anything a human has to
   * act on (an OAuth authorization URL, a step-up [y/N]) and anything the
   * caller explicitly asked for (`--strict`'s report) still prints.
   */
  quiet?: boolean;
  /**
   * `--output <path>`: write the result to this file instead of stdout
   * (#2431). Only consulted on the single-result path (`emitResult`).
   */
  output?: string;
  /** `--output-format`: how the `--output` file is encoded (default `json`). */
  outputFormat?: OutputFileFormat;
  /** Task id for tasks/get, tasks/cancel, tasks/result, tasks/update. */
  taskId?: string;
  /**
   * When true, tools/call uses callToolStream (task-augmented). A tool whose
   * `execution.taskSupport` is `"required"` takes that path regardless.
   */
  task?: boolean;
  /**
   * `--verify`: run the SEP-2640 conformance and digest checks over the skills
   * a `skills/list` / `skills/get` returned, emit one NDJSON report per skill,
   * and exit non-zero when any fails (#2248).
   */
  verify?: boolean;
  /**
   * `--require-digests` (with `--verify`): treat a skill whose `resources` is
   * `"dynamic"` — one that advertised no digests — as a non-zero exit (`9`)
   * rather than as `0` (#2405).
   */
  requireDigests?: boolean;
  /**
   * Opaque cursor. For `resources/directory/read` it is a pagination cursor,
   * since that result pages exactly as `resources/list` does — and the caller
   * descends the tree itself, so there is no store to walk it. For
   * `events/poll` and `events/stream` it is the subscription position to
   * resume from (SEP-3415).
   */
  cursor?: string;
  /**
   * `events/poll` / `events/stream` (SEP-3415): the event type's name and its
   * subscription arguments. The poll or stream position is {@link cursor};
   * omitted, it is `null` ("start from now").
   */
  eventName?: string;
  eventArgs?: Record<string, JsonValue>;
  /** roots/set payload (JSON array of {uri, name?}). */
  rootsJson?: string;
  /**
   * tasks/update payload (JSON object keyed by the server's `inputRequests`
   * ids). Resumes a modern (SEP-2663) task paused on `input_required` —
   * modern-only, symmetric with `roots/set`'s JSON-blob convention.
   */
  inputResponsesJson?: string;
  /** prompts/complete: argument name / value / ref. */
  completeRefType?: "ref/prompt" | "ref/resource";
  completeRef?: string;
  completeArgName?: string;
  completeArgValue?: string;
};

export type McpResponse = Record<string, unknown>;

/**
 * Discriminated outcome from {@link runMethod}. Most methods return a `result`
 * for formatting; `tools/list --app-info` returns `ndjson` lines for the
 * caller to write. Stream methods return `stream` for a long-lived consumer.
 */
export type MethodOutcome =
  | { kind: "result"; result: McpResponse; appInfo?: CliAppInfo }
  /** One JSON object per line (e.g. tools/list --app-info). Caller writes stdout. */
  | {
      kind: "ndjson";
      lines: unknown[];
      /**
       * A line for **stderr**, written after the NDJSON. `--verify` uses it for
       * its one-line summary, so a reader who piped stdout into `jq` still sees
       * the verdict; `--app-info` sets nothing and behaves as before.
       */
      summary?: string;
      /** Non-zero when the emitted report is itself a failure (`--verify`). */
      exitCode?: number;
    }
  | {
      kind: "stream";
      /** Human label for errors. */
      label: string;
      /**
       * Set by a stream that ends itself, with a line saying so, when the server
       * challenges its request for authorization (#3293): whether that request
       * is still unanswered. A refused token also puts the client in `error`,
       * before the line can be written, so while this is true the consumer must
       * not end the stream on that status alone. Once the server has accepted
       * the request, an auth failure on the client is some other request's.
       */
      isAwaitingServer?: () => boolean;
      /**
       * Subscribe and push NDJSON object lines; return an unsubscribe.
       * `end`, when the consumer supplies it, lets the stream finish on its
       * own — `events/stream` calls it after a server termination, so the
       * caller sees EOF instead of a stream that can never deliver again.
       * The consumer still calls the returned unsubscribe afterwards.
       */
      start: (
        writeLine: (obj: unknown) => void,
        end?: () => void,
      ) => () => void;
    };

/**
 * Full method set supported by {@link runMethod}.
 *
 * Several of these (subscribe, tasks, roots, logging/tail, …) are not exposed
 * by `mcp-inspector --cli`; they exist for the connection CLI (`mcpdo`) and
 * other Node runners that share this dispatcher.
 *
 * Deliberately excludes `"initialize"` — that's still a valid {@link
 * ONE_SHOT_METHODS} entry (scripting parity with the literal wire method
 * name), but for `mcpdo` it read as "send another initialize", which it never
 * did (it only replays cached connect-time state). `mcpdo connections/show`
 * covers the same data (server info, capabilities, negotiated era) alongside
 * daemon connection bookkeeping instead.
 */
export const CONNECTION_RPC_METHODS = [
  "tools/list",
  "tools/call",
  "resources/list",
  "resources/read",
  "resources/templates/list",
  "resources/directory/read",
  "resources/subscribe",
  "resources/unsubscribe",
  "prompts/list",
  "prompts/get",
  "prompts/complete",
  "logging/setLevel",
  "logging/tail",
  "tasks/list",
  "tasks/get",
  "tasks/cancel",
  "tasks/result",
  "tasks/update",
  "roots/list",
  "roots/set",
  "skills/list",
  "skills/get",
  "events/list",
  "events/poll",
  "events/stream",
] as const;

/**
 * Methods accepted by `mcp-inspector --cli` (plus catalog-only
 * `servers/list` / `servers/show`, handled before connect). Stream methods and
 * long-lived RPCs (`logging/tail`, `tasks/*`, …) are rejected so the CLI
 * never hangs waiting for SIGINT.
 */
export const ONE_SHOT_METHODS = [
  "initialize",
  "tools/list",
  "tools/call",
  "resources/list",
  "resources/read",
  "resources/templates/list",
  "prompts/list",
  "prompts/get",
  "logging/setLevel",
  // SEP-2640. All three are ordinary one-shot request/response calls — no
  // stream, no long-lived subscription — so they belong here alongside the
  // other list verbs rather than being reachable only from the session CLI.
  "skills/list",
  "skills/get",
  "resources/directory/read",
  // SEP-3415. Both are one request each: `events/poll` is a single poll, not
  // the poll loop, and returns the server's cursor for the caller to pass back.
  // `events/stream` stays out — it is open until stopped.
  "events/list",
  "events/poll",
] as const;

export type OneShotMethod = (typeof ONE_SHOT_METHODS)[number];

export function isOneShotMethod(method: string): method is OneShotMethod {
  return (ONE_SHOT_METHODS as readonly string[]).includes(method);
}
