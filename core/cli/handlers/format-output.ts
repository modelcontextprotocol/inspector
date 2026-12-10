/**
 * Writes a command result to stdout as pretty JSON or a `{ "result": … }`
 * envelope. See the comment on `writeFormattedResult` below for why both forms
 * go through `stringifySafe`.
 */

import { awaitableLog } from "../utils/awaitable-log.js";
import { stringifySafe } from "../sanitize.js";

export type OutputFormat = "text" | "json";

/**
 * Write a command result to stdout. Text = pretty-printed JSON; json = single
 * `{ "result": … }` envelope (same family as CLI `--format json`). Both are
 * serialized with {@link stringifySafe}, since the result is server-controlled
 * and `JSON.stringify` leaves C1 terminal controls raw.
 */
export async function writeFormattedResult(
  result: unknown,
  format: OutputFormat = "text",
): Promise<void> {
  if (format === "json") {
    await awaitableLog(stringifySafe({ result }) + "\n");
    return;
  }
  await awaitableLog(stringifySafe(result, 2) + "\n");
}
