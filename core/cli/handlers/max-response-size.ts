/**
 * The `--max-response-size` flag, shared by the one-shot CLI and mcpdo so both
 * accept the same values and word the refusal identically. The parsed value
 * overrides the server's stored `maxResponseSizeMb` through
 * `loadServerEntries`, like `--protocol-era` and `--dpop`.
 */

import {
  DEFAULT_MAX_RESPONSE_SIZE_MB,
  MAX_RESPONSE_SIZE_MB_CEILING,
  MAX_RESPONSE_SIZE_MB_EXPECTED,
  isMaxResponseSizeMb,
} from "../../mcp/responseSize.js";
import { UsageError } from "../exit-codes.js";

/** The option's help text. */
export const MAX_RESPONSE_SIZE_DESCRIPTION =
  `Largest response to accept from an HTTP server, in MB: a JSON reply, or one ` +
  `event of a stream (whole number, 1-${MAX_RESPONSE_SIZE_MB_CEILING}; default ` +
  `${DEFAULT_MAX_RESPONSE_SIZE_MB}). Overrides the server's maxResponseSizeMb. ` +
  `Large values can exhaust memory.`;

/**
 * Commander's coerce for `--max-response-size`. Plain decimal digits only, so a
 * blank value (an unset shell variable), `1e2` and `16.0` are refused rather
 * than read as something the user did not type.
 */
export function parseMaxResponseSize(value: string): number {
  const trimmed = value.trim();
  const mb = /^\d+$/.test(trimmed) ? Number(trimmed) : NaN;
  if (!isMaxResponseSizeMb(mb)) {
    throw new UsageError(
      `--max-response-size must be ${MAX_RESPONSE_SIZE_MB_EXPECTED}.`,
    );
  }
  return mb;
}
