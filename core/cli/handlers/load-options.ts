/**
 * The `--load-*` commander option table, shared by the one-shot CLI
 * (`inspector-cli --load`) and mcpdo (`mcpdo tools/call --load`) so a new load
 * flag is defined once rather than once per client (#3216).
 *
 * Each entry holds the flag spelling, its help text and its parser. Where the
 * two clients' help texts differ, the entry carries one text per client, and
 * every such difference is deliberate:
 *
 * - the CLI names its own flags (`--tool-name`, `--tool-arg`,
 *   `--method tools/call`), where mcpdo takes the tool name and arguments as
 *   positionals;
 * - an mcpdo run happens inside the daemon against an existing connection, so
 *   its texts describe that connection ("later commands on this connection
 *   wait", "the connection's HTTP or SSE server") and the stored credentials
 *   that any extra session it opens has to use, since the daemon cannot run an
 *   interactive login mid-run;
 * - `--load-progress` names the off switch each client has (`--quiet` in the
 *   CLI, `--format json` in mcpdo).
 *
 * `--load-workers` is CLI-only. It forks generator processes from the CLI's
 * own entry point and merges their results, which a daemon serving many
 * commands over one connection has no equivalent of, so mcpdo leaves it out
 * rather than accepting a flag it cannot honour.
 *
 * The registration order is per client, because `--help` lists options in
 * the order they are added and the two clients' orders differ (mcpdo lists
 * `--load-churn` after the `--load-subscribe` group). Each order list must
 * name every option its client registers exactly once; the tests check it.
 *
 * Commander is only a type import here, so this module adds no runtime
 * dependency to `core/`.
 */

import type { Command } from "commander";
import { positiveIntegerParser, positiveNumberParser } from "./load-parsers.js";
import {
  loadRampParser,
  loadStepByParser,
  loadStepsParser,
} from "./load-stages.js";
import {
  fractionParser,
  maxP50Parser,
  maxP95Parser,
  maxP99Parser,
  minThroughputParser,
} from "./load-thresholds.js";
import { maxRegressionParser } from "./load-baseline.js";

/** The clients that register the `--load-*` options. */
export type LoadOptionsClient = "cli" | "mcpdo";

interface LoadOptionSpec {
  /** Commander flag spelling, e.g. `--load-rate <n>`. */
  flags: string;
  /** One help text for both clients, or one per client where they differ. */
  description: string | Record<LoadOptionsClient, string>;
  /** Commander argument parser; absent for a boolean flag or a raw string. */
  parse?: (value: string) => unknown;
}

/**
 * Keyed by commander's attribute name for the flag, so a key is also the
 * property the parsed options object carries (`loadRate` for `--load-rate`).
 */
const LOAD_OPTIONS = {
  load: {
    flags: "--load",
    description: {
      cli: "Load-test one tool: call it repeatedly and concurrently, then print a latency and error-rate summary instead of a result. Use with --method tools/call --tool-name <name>, or --method tools/call --load-scenario <file> for a weighted mix. Bounded by --load-duration (default 10s) and/or --load-requests.",
      mcpdo:
        "Load-test the tool: call it repeatedly and concurrently, then print a latency and error-rate summary instead of a result. Bounded by --load-duration (default 10s) and/or --load-requests. Later commands on this connection wait until the run ends.",
    },
  },
  loadScenario: {
    flags: "--load-scenario <file>",
    description: {
      cli: "With --load: run the weighted mix of tools/call, resources/read and prompts/get steps in this JSON file instead of one tool, and break the summary down per step. Replaces --tool-name, --tool-arg, --tool-args-json and --tool-metadata.",
      mcpdo:
        "With --load: run the weighted mix of tools/call, resources/read and prompts/get steps in this JSON file instead of one tool, and break the summary down per step. Replaces the tool name, its arguments and --tool-metadata.",
    },
  },
  loadArgsFile: {
    flags: "--load-args-file <file>",
    description: {
      cli: "With --load: NDJSON file of argument objects, one per line; each call merges the next row over --tool-arg (row wins), cycling. Placeholders {{seq}}, {{worker}}, {{uuid}} and {{rand:<min>-<max>}} work in rows and in --tool-arg values.",
      mcpdo:
        "With --load: NDJSON file of argument objects, one per line; each call merges the next row over the tool arguments (row wins), cycling. Placeholders {{seq}}, {{worker}}, {{uuid}} and {{rand:<min>-<max>}} work in rows and in argument values.",
    },
  },
  loadArgsRandom: {
    flags: "--load-args-random",
    description:
      "With --load-args-file: pick each call's row at random instead of in turn.",
  },
  // Stepped / ramped load (#2841).
  loadSteps: {
    flags: "--load-steps <list>",
    description:
      "With --load: run consecutive stages at these levels (comma-separated, e.g. 10,25,50,100), each for --load-step-duration, with one summary row per stage. Levels are concurrency unless --load-step-by rate.",
    parse: loadStepsParser,
  },
  loadRamp: {
    flags: "--load-ramp <from:to:sec>",
    description:
      "With --load: a staircase of stages from <from> to <to> over <sec> seconds, one stage per --load-step-duration, levels spaced evenly (concurrency unless --load-step-by rate).",
    parse: loadRampParser,
  },
  loadStepBy: {
    flags: "--load-step-by <what>",
    description:
      "With --load-steps or --load-ramp: what each level sets, concurrency (default) or rate (calls per second over --load-concurrency workers).",
    parse: loadStepByParser,
  },
  loadStepDuration: {
    flags: "--load-step-duration <sec>",
    description:
      "With --load-steps or --load-ramp: how long each stage runs (default 10).",
    parse: positiveNumberParser("--load-step-duration"),
  },
  loadInterval: {
    flags: "--load-interval <sec>",
    description:
      "With --load: also report the run as a time series of buckets this many seconds long (completions, errors, latency per bucket) in an intervals array.",
    parse: positiveNumberParser("--load-interval"),
  },
  loadWarmup: {
    flags: "--load-warmup <sec>",
    description:
      "With --load: run this many seconds first at the same concurrency and rate, and leave those calls out of every statistic.",
    parse: positiveNumberParser("--load-warmup"),
  },
  loadProgress: {
    flags: "--load-progress <sec>",
    description: {
      cli: "With --load: print a progress line on stderr this often (default 5; --quiet turns it off).",
      mcpdo:
        "With --load: print a progress line on stderr this often (default 5). Shown with --format text only; --format json prints none.",
    },
    parse: positiveNumberParser("--load-progress"),
  },
  loadOpenLoop: {
    flags: "--load-open-loop",
    description:
      "With --load-rate: open-loop mode. Keep every slot of the rate grid instead of dropping the ones no worker is free for, and time each call from its scheduled start, so queueing shows in the latency.",
  },
  loadStopOnBreach: {
    flags: "--load-stop-on-breach",
    description:
      "With --load-steps or --load-ramp and a --load-max-* threshold: stop after the first stage that breaches it (the run still exits 10).",
  },
  loadChurn: {
    flags: "--load-churn",
    description: {
      cli: "With --load: session churn. Each worker connects, makes --load-churn-calls calls, disconnects, and repeats, so session setup and teardown are under load too; connect times and failures are reported apart from call latency. HTTP or SSE only; not with --load-connections.",
      mcpdo:
        "With --load: session churn. Each worker opens a session to the connection's HTTP or SSE server with stored credentials, makes --load-churn-calls calls, closes it, and repeats; connect times and failures are reported apart from call latency. Not with --load-connections.",
    },
  },
  loadChurnCalls: {
    flags: "--load-churn-calls <n>",
    description:
      "With --load-churn: calls per session before it is closed (positive integer; default 1).",
    parse: positiveIntegerParser("--load-churn-calls"),
  },
  loadSubscribe: {
    flags: "--load-subscribe <uri>",
    description: {
      cli: "With --load: notification fan-out. Subscribe --load-subscribers sessions to this resource and report how notifications/resources/updated reaches them: per-notification delivery latency, misses per session, and subscribe cost. With --tool-name (or --load-scenario) each successful call is a trigger and latency runs from its start; without one the run listens for --load-duration to the server's own updates. Triggers run one at a time.",
      mcpdo:
        "With --load: notification fan-out. Subscribe --load-subscribers sessions to this resource and report how notifications/resources/updated reaches them: per-notification delivery latency, misses per session, and subscribe cost. With a tool name (or --load-scenario) each successful call is a trigger and latency runs from its start; without one the run listens for --load-duration to the server's own updates. Triggers run one at a time.",
    },
  },
  loadSubscribers: {
    flags: "--load-subscribers <n>",
    description: {
      cli: "With --load-subscribe: sessions to subscribe, this connection included (positive integer; default 1; above 1 needs an HTTP or SSE server).",
      mcpdo:
        "With --load-subscribe: sessions to subscribe, this connection included (positive integer; default 1; above 1 needs an HTTP or SSE connection, and opens the rest with stored credentials).",
    },
    parse: positiveIntegerParser("--load-subscribers"),
  },
  loadSubscribeWait: {
    flags: "--load-subscribe-wait <sec>",
    description:
      "With --load-subscribe: how long subscribers get to catch up after the run before a notification counts as missed (default 2).",
    parse: positiveNumberParser("--load-subscribe-wait"),
  },
  loadWorkers: {
    flags: "--load-workers <n>",
    description:
      "With --load: spread the run over this many generator processes, each with its share of --load-concurrency, --load-requests and --load-rate, and merge their results into one summary (positive integer; default 1). For when the generator, not the server, is the bottleneck. HTTP or SSE only; not with --load-steps, --load-ramp, --load-interval, --load-connections, --load-churn, --load-subscribe or --output.",
    parse: positiveIntegerParser("--load-workers"),
  },
  loadConcurrency: {
    flags: "--load-concurrency <n>",
    description:
      "With --load: most calls in flight at once (positive integer; default 10).",
    parse: positiveIntegerParser("--load-concurrency"),
  },
  loadConnections: {
    flags: "--load-connections <n>",
    description: {
      cli: "With --load: spread the calls over this many independent connections (sessions) to an HTTP or SSE server, opened before timing starts (positive integer, at most --load-concurrency; default 1).",
      mcpdo:
        "With --load: spread the calls over this many independent sessions to the connection's HTTP or SSE server, opened before timing starts with stored credentials only (positive integer, at most --load-concurrency; default 1).",
    },
    parse: positiveIntegerParser("--load-connections"),
  },
  loadDuration: {
    flags: "--load-duration <sec>",
    description:
      "With --load: stop starting calls after this many seconds; in-flight calls still finish (default 10 when --load-requests is not set).",
    parse: positiveNumberParser("--load-duration"),
  },
  loadRequests: {
    flags: "--load-requests <n>",
    description:
      "With --load: stop after starting this many calls (positive integer).",
    parse: positiveIntegerParser("--load-requests"),
  },
  loadRate: {
    flags: "--load-rate <n>",
    description:
      "With --load: start at most this many calls per second, spread evenly (positive number; default unlimited).",
    parse: positiveNumberParser("--load-rate"),
  },
  // Thresholds (#2800): judged after the summary is printed (#2745).
  loadMaxErrorRate: {
    flags: "--load-max-error-rate <fraction>",
    description:
      "With --load: exit 10 (load_error_rate_exceeded) when the share of failed calls is above this value, after printing the summary (0 to 1; 0 fails on any failed call).",
    parse: fractionParser("--load-max-error-rate"),
  },
  loadMaxP99: {
    flags: "--load-max-p99 <ms>",
    description:
      "With --load: exit 10 (load_p99_exceeded) when the p99 latency of the successful calls is above this many milliseconds, or when no call succeeded, after printing the summary (positive number).",
    parse: maxP99Parser,
  },
  loadMaxP50: {
    flags: "--load-max-p50 <ms>",
    description:
      "With --load: exit 10 (load_p50_exceeded) when the p50 latency of the successful calls is above this many milliseconds, or when no call succeeded, after printing the summary (positive number).",
    parse: maxP50Parser,
  },
  loadMaxP95: {
    flags: "--load-max-p95 <ms>",
    description:
      "With --load: exit 10 (load_p95_exceeded) when the p95 latency of the successful calls is above this many milliseconds, or when no call succeeded, after printing the summary (positive number).",
    parse: maxP95Parser,
  },
  loadMinThroughput: {
    flags: "--load-min-throughput <n>",
    description:
      "With --load: exit 10 (load_throughput_below) when fewer than this many calls per second succeeded (okThroughput), after printing the summary (positive number).",
    parse: minThroughputParser,
  },
  // `--load-baseline` (#2910): judged after the summary too.
  loadBaseline: {
    flags: "--load-baseline <file>",
    description:
      "With --load: compare the run's p50, p99, error rate and ok throughput against a summary saved from an earlier run with --format json, printing the comparison on stderr. The runs must be shaped alike (same tool or scenario, concurrency, bounds, rate, connections and stages), or the run exits 1 (load_baseline_mismatch).",
  },
  loadMaxRegression: {
    flags: "--load-max-regression <pct>",
    description:
      "With --load-baseline: exit 10 (load_regression) when p50 or p99 is higher, or ok throughput lower, than the baseline by more than this percentage, or the error rate higher by more than this many percentage points (e.g. 10 or 10%).",
    parse: maxRegressionParser,
  },
} satisfies Record<string, LoadOptionSpec>;

/** Commander attribute name of a `--load-*` option (`loadRate`). */
export type LoadOptionKey = keyof typeof LOAD_OPTIONS;

/** Thresholds and the baseline gate close every list, in the same order. */
const LOAD_GATE_ORDER = [
  "loadMaxErrorRate",
  "loadMaxP99",
  "loadMaxP50",
  "loadMaxP95",
  "loadMinThroughput",
  "loadBaseline",
  "loadMaxRegression",
] as const satisfies readonly LoadOptionKey[];

/**
 * The order each client registers its options in, which is the order
 * `--help` lists them. mcpdo has no `loadWorkers` (see the header).
 */
export const LOAD_OPTION_ORDER: Record<
  LoadOptionsClient,
  readonly LoadOptionKey[]
> = {
  cli: [
    "load",
    "loadScenario",
    "loadArgsFile",
    "loadArgsRandom",
    "loadSteps",
    "loadRamp",
    "loadStepBy",
    "loadStepDuration",
    "loadInterval",
    "loadWarmup",
    "loadProgress",
    "loadOpenLoop",
    "loadStopOnBreach",
    "loadChurn",
    "loadChurnCalls",
    "loadSubscribe",
    "loadSubscribers",
    "loadSubscribeWait",
    "loadWorkers",
    "loadConcurrency",
    "loadConnections",
    "loadDuration",
    "loadRequests",
    "loadRate",
    ...LOAD_GATE_ORDER,
  ],
  mcpdo: [
    "load",
    "loadScenario",
    "loadArgsFile",
    "loadArgsRandom",
    "loadSteps",
    "loadRamp",
    "loadStepBy",
    "loadStepDuration",
    "loadInterval",
    "loadWarmup",
    "loadProgress",
    "loadOpenLoop",
    "loadStopOnBreach",
    "loadSubscribe",
    "loadSubscribers",
    "loadSubscribeWait",
    "loadChurn",
    "loadChurnCalls",
    "loadConcurrency",
    "loadConnections",
    "loadDuration",
    "loadRequests",
    "loadRate",
    ...LOAD_GATE_ORDER,
  ],
};

/** Every option key in the table, for checking the order lists against it. */
export const LOAD_OPTION_KEYS = Object.keys(LOAD_OPTIONS) as LoadOptionKey[];

/** The help text `client` shows for the option `key`. */
export function loadOptionDescription(
  key: LoadOptionKey,
  client: LoadOptionsClient,
): string {
  const { description } = LOAD_OPTIONS[key] as LoadOptionSpec;
  return typeof description === "string" ? description : description[client];
}

/**
 * Register `client`'s `--load-*` options on `command`, in that client's
 * order, and return the command so a caller can keep chaining.
 */
export function addLoadOptions<C extends Command>(
  command: C,
  client: LoadOptionsClient,
): C {
  for (const key of LOAD_OPTION_ORDER[client]) {
    const { flags, parse } = LOAD_OPTIONS[key] as LoadOptionSpec;
    const description = loadOptionDescription(key, client);
    if (parse) command.option(flags, description, parse);
    else command.option(flags, description);
  }
  return command;
}
