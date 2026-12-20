/**
 * The duration syntax of `connect --idle-timeout` (#3329): a whole number and
 * a unit, such as `10m`. The unit is required because the neighbouring flags
 * disagree on what a bare number means (`--connect-timeout` takes
 * milliseconds, `--load-duration` seconds).
 */

import { UsageError } from "@inspector/core/cli/error-handler.js";
import { MAX_CONNECTION_TIMEOUT_MS } from "@inspector/core/mcp/types.js";

const UNIT_MS = { h: 3_600_000, m: 60_000, s: 1_000 } as const;

/** Parse an `--idle-timeout` value to milliseconds. */
export function parseIdleTimeout(value: string): number {
  const match = /^(\d+)([hms])$/.exec(value.trim());
  const ms = match
    ? Number(match[1]) * UNIT_MS[match[2] as keyof typeof UNIT_MS]
    : 0;
  if (ms === 0) {
    throw new UsageError(
      "--idle-timeout must be a whole number above zero with a unit: s, m or h (for example 90s, 10m or 2h).",
    );
  }
  // The same ceiling for the same reason: a longer `setTimeout` fires at once.
  if (ms > MAX_CONNECTION_TIMEOUT_MS) {
    throw new UsageError("--idle-timeout must be at most 596h (24.8 days).");
  }
  return ms;
}

/** Milliseconds back to the flag's own syntax, in the largest whole unit. */
export function formatIdleTimeout(ms: number): string {
  if (ms % UNIT_MS.h === 0) return `${ms / UNIT_MS.h}h`;
  if (ms % UNIT_MS.m === 0) return `${ms / UNIT_MS.m}m`;
  return `${ms / UNIT_MS.s}s`;
}
