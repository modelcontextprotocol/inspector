/**
 * The check a list command makes before reading a managed list (#3422).
 *
 * A managed list state answers a refresh on a client that is not connected
 * with the list it already holds, which suits a UI keeping its last-known
 * items and is a false "this server has none" for a command that prints it.
 */

import type { InspectorClient } from "../../mcp/index.js";

/** Throw unless `inspectorClient` can still send `method`. */
export function assertConnected(
  inspectorClient: InspectorClient,
  method: string,
): void {
  const status = inspectorClient.getStatus();
  if (status === "connected") return;
  throw new Error(
    `Cannot send ${method}: the connection to the server is no longer usable (status: ${status}).`,
  );
}
