/**
 * Splits mcpdo's `tools/call` and `events/*` positionals (one inline JSON
 * object, or `key:=value` pairs) and the `--tool-arg` / `--tool-args-json`
 * flags into arguments for the daemon, refusing any value that cannot survive
 * the NDJSON trip. Pair values stay raw text for the daemon to type by the
 * tool's `inputSchema`; see the comment on each export below.
 */

import type { JsonValue } from "@inspector/core/mcp/index.js";
import type { ToolArgValueParser } from "@inspector/core/cli/utils/tool-arg-types.js";
import { UsageError } from "@inspector/core/cli/exit-codes.js";
import {
  ImpreciseJsonIntegerError,
  parseJsonExact,
  parseJsonOrString,
} from "@inspector/core/cli/utils/exact-json.js";

/**
 * `JSON.parse` accepts numbers JSON cannot represent (`1e999` → `Infinity`);
 * the NDJSON serialization to the daemon would then silently send `null`,
 * invoking the tool with a different value than the user typed. Reject
 * anything that cannot round-trip instead.
 */
export function assertJsonRoundTrips(value: unknown, context: string): void {
  if (typeof value === "number" && !Number.isFinite(value)) {
    throw new UsageError(
      `Invalid ${context}: ${value} has no JSON representation ` +
        `(it would silently reach the tool as null).`,
    );
  }
  if (Array.isArray(value)) {
    for (const item of value) assertJsonRoundTrips(item, context);
  } else if (value !== null && typeof value === "object") {
    for (const item of Object.values(value)) {
      assertJsonRoundTrips(item, context);
    }
  }
}

/**
 * Connection `tools/call` positionals after the tool name, split but not yet
 * typed: either a single inline JSON object (`{"message":"Foo"}`) — `json`,
 * parsed and sent verbatim — or `key:=value` pairs — `text`, each value
 * exactly as typed.
 *
 * `:=` is mcpdo's only positional key/value spelling, not an httpie-style
 * "this one is JSON" marker beside a string `=`: it has always fallen back to
 * the text when the value is not JSON (`message:=hello`). So it takes the same
 * schema typing as `--tool-arg` (#3075): `tools/call` hands `text` to the
 * daemon, which types each value by the tool's `inputSchema`.
 *
 * `subject` names what the arguments belong to in error messages — `tool` by
 * default, `event` for `events/poll` / `events/stream` (#3032), which take
 * their subscription arguments in the same two shapes.
 */
export function splitToolCallPositionals(
  args: string[],
  subject: "tool" | "event" = "tool",
): { json: Record<string, JsonValue> } | { text: Record<string, string> } {
  const first = args[0];
  if (first !== undefined && (first.startsWith("{") || first.startsWith("["))) {
    if (args.length > 1) {
      throw new UsageError(
        `When using inline JSON, only one argument is allowed after the ${subject} name.`,
      );
    }
    let parsed: unknown;
    try {
      parsed = parseJsonExact(first);
    } catch (e) {
      rethrowImprecise(e, `inline JSON ${subject} arguments`);
      throw new UsageError(
        `Invalid JSON ${subject} arguments: ${e instanceof Error ? e.message : String(e)}`,
        { cause: e },
      );
    }
    if (
      parsed === null ||
      typeof parsed !== "object" ||
      Array.isArray(parsed)
    ) {
      throw new UsageError(
        `Inline JSON ${subject} arguments must be a JSON object.`,
      );
    }
    assertJsonRoundTrips(parsed, `inline JSON ${subject} arguments`);
    return { json: parsed as Record<string, JsonValue> };
  }

  // Null prototype: a "__proto__" key must become an ordinary own property
  // (as the inline-JSON path preserves it), not hit the {} prototype setter
  // and vanish while remapping the accumulator's prototype.
  const text: Record<string, string> = Object.create(null);
  for (const pair of args) {
    const sep = pair.indexOf(":=");
    if (sep === -1) {
      throw new UsageError(
        `Invalid ${subject} argument "${pair}". Use key:=value pairs or a JSON object.\n` +
          `Examples: message:=hello count:=10 '{"message":"hello"}'`,
      );
    }
    const key = pair.slice(0, sep);
    if (!key) {
      throw new UsageError(
        `Invalid ${subject} argument "${pair}" — missing key before :=`,
      );
    }
    text[key] = pair.slice(sep + 2);
  }
  return { text };
}

/**
 * Parse connection positionals into typed arguments with no schema to type
 * them by: {@link splitToolCallPositionals}, then each `key:=value` JSON-typed
 * when the value parses as JSON, else kept as the string. What `events/poll` /
 * `events/stream` send; `tools/call` types its pairs by the tool's schema
 * instead.
 */
export function parseToolCallPositionals(
  args: string[],
  subject: "tool" | "event" = "tool",
): Record<string, JsonValue> {
  const split = splitToolCallPositionals(args, subject);
  if ("json" in split) return split.json;
  const out: Record<string, JsonValue> = Object.create(null);
  for (const [key, raw] of Object.entries(split.text)) {
    out[key] = autoParseValue(raw, `${subject} argument "${key}:=${raw}"`, key);
  }
  return out;
}

/**
 * Turn {@link ImpreciseJsonIntegerError} (#3068) into the usage error for
 * `context`, naming the key but never the value; any other error is left for
 * the caller to handle. Valid JSON whose integer a double would round is
 * refused rather than sent changed — or sent as the raw string, which is not
 * what was typed either.
 */
function rethrowImprecise(e: unknown, context: string): void {
  if (e instanceof ImpreciseJsonIntegerError) {
    throw new UsageError(`Invalid ${context}: ${e.message}`, { cause: e });
  }
}

function autoParseValue(raw: string, context: string, key: string): JsonValue {
  const parsed = parseJsonOrString(raw, `value for "${key}"`);
  assertJsonRoundTrips(parsed, context);
  return parsed as JsonValue;
}

/**
 * mcpdo's JSON parse for a `key:=value` / `--tool-arg` value the tool's
 * `inputSchema` does not declare a string (#3075) — the daemon passes it to
 * `runMethod` and the load engine, so those values parse exactly as before.
 */
export const parseToolArgValue: ToolArgValueParser = (key, raw) =>
  autoParseValue(raw, `tool argument "${key}"`, key);

export type ResolveToolCallArgsInput = {
  toolNameFlag?: string;
  toolNamePos?: string;
  /** Remaining positionals after the tool-name slot. */
  toolArgsPos?: string[];
  /** `--tool-arg` pairs, still raw text (#3075). */
  toolArgFlag?: Record<string, string>;
  toolArgsJson?: string;
};

/**
 * Resolve tool name + arguments from positionals and/or legacy flags.
 * Styles are mutually exclusive: positionals, `--tool-arg`, or `--tool-args-json`.
 */
export function resolveToolCallArgs(input: ResolveToolCallArgsInput): {
  toolName: string | undefined;
  /** JSON arguments, sent verbatim: `--tool-args-json` or inline JSON. */
  toolArg: Record<string, JsonValue>;
  /**
   * `key:=value` / `--tool-arg` values as typed, for the daemon to type by
   * the tool's `inputSchema` (#3075). Absent when there are none.
   */
  toolArgText?: Record<string, string>;
} {
  const flagArgs = input.toolArgFlag ?? {};
  const hasFlagArgs = Object.keys(flagArgs).length > 0;
  const hasJson = input.toolArgsJson !== undefined;

  let toolName = input.toolNameFlag ?? input.toolNamePos;
  let positionals = [...(input.toolArgsPos ?? [])];

  // `tools/call --tool-name echo message:=Foo` — commander puts message:=Foo
  // in the toolName slot when the name came from the flag.
  if (input.toolNameFlag && input.toolNamePos) {
    positionals = [input.toolNamePos, ...positionals];
    toolName = input.toolNameFlag;
  }

  const hasPositionals = positionals.length > 0;
  const styles = [hasPositionals, hasFlagArgs, hasJson].filter(Boolean).length;
  if (styles > 1) {
    throw new UsageError(
      "Tool arguments must use one style: key:=value / JSON positionals, " +
        "--tool-arg, or --tool-args-json.",
    );
  }

  if (hasJson) {
    return {
      toolName,
      toolArg: parseJsonObject(input.toolArgsJson!, "--tool-args-json"),
    };
  }
  if (hasPositionals) {
    const split = splitToolCallPositionals(positionals);
    return "json" in split
      ? { toolName, toolArg: split.json }
      : { toolName, toolArg: {}, toolArgText: split.text };
  }
  return hasFlagArgs
    ? { toolName, toolArg: {}, toolArgText: flagArgs }
    : { toolName, toolArg: {} };
}

function parseJsonObject(raw: string, flag: string): Record<string, JsonValue> {
  let parsed: unknown;
  try {
    parsed = parseJsonExact(raw);
  } catch (e) {
    rethrowImprecise(e, flag);
    throw new UsageError(
      `${flag} is not valid JSON: ${e instanceof Error ? e.message : String(e)}`,
      { cause: e },
    );
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new UsageError(`${flag} must be a JSON object.`);
  }
  assertJsonRoundTrips(parsed, flag);
  return parsed as Record<string, JsonValue>;
}

export type ResolveEventArgsInput = {
  eventNameFlag?: string;
  eventNamePos?: string;
  /** Remaining positionals after the event-name slot. */
  eventArgsPos?: string[];
  eventArgFlag?: Record<string, JsonValue>;
};

/**
 * Resolve the event type name and subscription arguments of `events/poll` /
 * `events/stream` (#3032), the way {@link resolveToolCallArgs} does for a tool:
 * a positional name or `--event-name`, and either `key:=value` / JSON
 * positionals or `--event-arg` pairs — one style, not both.
 */
export function resolveEventArgs(input: ResolveEventArgsInput): {
  eventName: string | undefined;
  eventArgs: Record<string, JsonValue>;
} {
  const flagArgs = input.eventArgFlag ?? {};
  let eventName = input.eventNameFlag ?? input.eventNamePos;
  let positionals = [...(input.eventArgsPos ?? [])];
  // `events/poll --event-name x region:=us` — commander puts the first
  // argument in the name slot when the name came from the flag.
  if (input.eventNameFlag && input.eventNamePos) {
    positionals = [input.eventNamePos, ...positionals];
    eventName = input.eventNameFlag;
  }
  if (positionals.length > 0 && Object.keys(flagArgs).length > 0) {
    throw new UsageError(
      "Event arguments must use one style: key:=value / JSON positionals, or --event-arg.",
    );
  }
  if (positionals.length > 0) {
    return {
      eventName,
      eventArgs: parseToolCallPositionals(positionals, "event"),
    };
  }
  return { eventName, eventArgs: flagArgs };
}
