/**
 * Which `--method` each method-specific flag applies to, and the check that
 * rejects a flag given to any other method (#3073).
 *
 * Commander has no notion of "this option belongs to that method", so before
 * this check `--cursor abc --method tools/list` exited 0 with the first page —
 * a paging script looked like it worked and fetched the same page forever.
 * The CLI already refuses `--strict`, `--verify` and `--advertise-apps` where
 * they would be ignored ("cannot accept the flag and ignore it"); this applies
 * the same rule to the per-method inputs.
 *
 * The table is read off what `runMethod` (core/cli/handlers/run-method.ts)
 * actually consumes for the one-shot methods the CLI accepts, not off the
 * help text:
 *
 * - `--cursor` is read by `resources/directory/read` (the SEP-2640 page
 *   cursor) and `events/poll` (the poll cursor). The `tools`, `resources`,
 *   `prompts` and `skills` list methods walk every page themselves and take
 *   no cursor, so it is rejected there.
 * - `--uri` is read by `resources/read`, `resources/directory/read` and
 *   `skills/get`.
 * - `--load` always runs `tools/call`, so every `--tool-*` flag a load run
 *   reads is already on a method that accepts it; `--load-scenario`'s own
 *   refusal of those flags runs separately and is unaffected.
 *
 * The streaming methods that also read some of these (`events/stream`,
 * `resources/subscribe`) are not `--cli` methods — they are rejected as
 * unsupported before a flag could matter — so they are not listed.
 *
 * Kept in its own module, apart from the option definitions, so the table can
 * be read (and tested) on its own.
 */

import { UsageError } from "@inspector/core/cli/exit-codes.js";

/** Flag → the methods that read it. Order is the order the error names them. */
export const METHOD_FLAG_METHODS = {
  "--tool-name": ["tools/call"],
  "--tool-arg": ["tools/call"],
  "--tool-args-json": ["tools/call"],
  "--tool-metadata": ["tools/call"],
  "--prompt-name": ["prompts/get"],
  "--prompt-args": ["prompts/get"],
  "--uri": ["resources/read", "resources/directory/read", "skills/get"],
  "--cursor": ["resources/directory/read", "events/poll"],
  "--event-name": ["events/poll"],
  "--event-arg": ["events/poll"],
  "--log-level": ["logging/setLevel"],
} as const satisfies Record<string, readonly string[]>;

export type MethodFlag = keyof typeof METHOD_FLAG_METHODS;

/** The parsed options this check reads — a subset of the CLI's own. */
export interface MethodFlagOptions {
  method?: string;
  toolName?: string;
  toolArg?: Record<string, unknown>;
  toolArgsJson?: string;
  toolMetadata?: Record<string, unknown>;
  promptName?: string;
  promptArgs?: Record<string, unknown>;
  uri?: string;
  cursor?: string;
  eventName?: string;
  eventArg?: Record<string, unknown>;
  logLevel?: string;
  listStoredAuth?: boolean;
  printHandoff?: boolean;
}

/**
 * The variadic key=value flags default to `{}`, so "given" for them means at
 * least one pair; every other flag is given when it has a value at all.
 */
function hasPairs(value: Record<string, unknown> | undefined): boolean {
  return value !== undefined && Object.keys(value).length > 0;
}

/** The method-specific flags present on this command line, in table order. */
export function givenMethodFlags(options: MethodFlagOptions): MethodFlag[] {
  const given: Record<MethodFlag, boolean> = {
    "--tool-name": options.toolName !== undefined,
    "--tool-arg": hasPairs(options.toolArg),
    "--tool-args-json": options.toolArgsJson !== undefined,
    "--tool-metadata": hasPairs(options.toolMetadata),
    "--prompt-name": options.promptName !== undefined,
    "--prompt-args": hasPairs(options.promptArgs),
    "--uri": options.uri !== undefined,
    "--cursor": options.cursor !== undefined,
    "--event-name": options.eventName !== undefined,
    "--event-arg": hasPairs(options.eventArg),
    "--log-level": options.logLevel !== undefined,
  };
  return (Object.keys(METHOD_FLAG_METHODS) as MethodFlag[]).filter(
    (flag) => given[flag],
  );
}

/** "a", "a or b", "a, b or c" — each prefixed with `--method`. */
function describeMethods(methods: readonly string[]): string {
  const named = methods.map((m) => `--method ${m}`);
  if (named.length === 1) return named[0]!;
  return `${named.slice(0, -1).join(", ")} or ${named[named.length - 1]}`;
}

/**
 * Throw a usage error for the first method-specific flag the selected
 * `--method` does not read. Run ahead of the short-circuit returns, as
 * `--strict` is, so a `servers/*` command (or no method at all) cannot accept
 * one and ignore it. `--list-stored-auth` and `--print-handoff` run no method
 * at all, so with either one every method-specific flag is refused.
 */
export function assertMethodFlagsApply(options: MethodFlagOptions): void {
  // `--list-stored-auth` and `--print-handoff` return before any method runs,
  // whatever `--method` says, so every method-specific flag is ignored there.
  const shortCircuit = options.listStoredAuth
    ? "--list-stored-auth"
    : options.printHandoff
      ? "--print-handoff"
      : undefined;
  for (const flag of givenMethodFlags(options)) {
    if (shortCircuit !== undefined) {
      throw new UsageError(
        `${flag} cannot be combined with ${shortCircuit}, which runs no method.`,
      );
    }
    const methods: readonly string[] = METHOD_FLAG_METHODS[flag];
    if (options.method !== undefined && methods.includes(options.method)) {
      continue;
    }
    const used =
      options.method === undefined
        ? "no --method was given"
        : `it has no effect with --method ${options.method}`;
    throw new UsageError(
      `${flag} applies only to ${describeMethods(methods)}; ${used}.`,
    );
  }
}
