/**
 * Enforces MCP Apps tool visibility on `tools/call` requests that a running
 * app sends through its bridge. The MCP Apps spec says a host MUST reject an
 * app's `tools/call` for any tool whose `_meta.ui.visibility` does not include
 * `"app"`; ext-apps' `AppBridge.connect()` forwards every such call to the
 * server unchecked, so the host wraps the handler it installs. See
 * {@link gateAppToolCalls} below.
 */

import { ProtocolError, ProtocolErrorCode } from "@modelcontextprotocol/client";
import type {
  CallToolRequest,
  CallToolResult,
  Client,
  Tool,
} from "@modelcontextprotocol/client";
import type { AppBridge } from "@modelcontextprotocol/ext-apps/app-bridge";

/** The `tools/call` handler shape `AppBridge` exposes as `oncalltool`. */
type CallToolHandler = NonNullable<AppBridge["oncalltool"]>;

/** The request context the bridge hands that handler (abort signal, etc.). */
type CallToolExtra = Parameters<CallToolHandler>[1];

/**
 * The only part of a bridge this needs: its `tools/call` handler slot.
 * Structural so tests can drive it without a real `AppBridge`.
 */
export interface ToolCallGateable {
  oncalltool: CallToolHandler | undefined;
}

/**
 * Resolves the server's own definition of a tool by name, or `undefined` when
 * the server does not list it. The definition must come from the server,
 * never from anything the app supplied.
 */
export type ServerToolLookup = (
  name: string,
  signal: AbortSignal | undefined,
) => Promise<Tool | undefined>;

/**
 * Whether the MCP Apps spec lets an app call this tool.
 *
 * `_meta.ui.visibility` defaults to `["model", "app"]` when absent, so a tool
 * that declares no visibility (or no `_meta.ui` at all) stays callable. When it
 * is declared, the app may call the tool only if the list contains `"app"` —
 * so `["model"]` and `[]` are both refused.
 *
 * ext-apps' own `isToolVisibilityModelOnly` is not used here: it is true only
 * for exactly `["model"]`, so it lets `[]` (and a list like `["model",
 * "model"]`) through, which is the wrong direction to fail in. A declared
 * visibility that is not an array is malformed and is refused for the same
 * reason.
 */
export function isToolCallableByApp(tool: Pick<Tool, "_meta">): boolean {
  const ui: unknown = tool._meta?.ui;
  if (ui === undefined || ui === null || typeof ui !== "object") return true;
  if (!("visibility" in ui)) return true;
  const visibility: unknown = (ui as { visibility: unknown }).visibility;
  if (visibility === undefined) return true;
  return Array.isArray(visibility) && visibility.includes("app");
}

/**
 * Look a tool up by name with a fresh `tools/list` from the server.
 *
 * Fresh on every call, and deliberately not from a cache, for two reasons. A
 * stale cache fails in both directions: a tool added since the last listing
 * would be refused, and a tool whose visibility the server has since narrowed
 * to `["model"]` would still be let through. And the Inspector's own tool list
 * may hold only the pages the user has loaded so far, so a miss there does not
 * mean the server lacks the tool.
 *
 * The SDK's no-cursor `listTools()` walks every page itself (bounded by the
 * client's `listMaxPages`, and failing rather than truncating past it, so a
 * refusal is never the result of a partial listing). `cacheMode: "bypass"`
 * skips the SDK's response cache on the way in and leaves it untouched on the
 * way out, so this lookup cannot change what the rest of the client sees.
 */
export function lookupServerTool(
  client: Pick<Client, "listTools">,
): ServerToolLookup {
  return async (name, signal) => {
    const { tools } = await client.listTools(undefined, {
      cacheMode: "bypass",
      signal,
    });
    return tools.find((t) => t.name === name);
  };
}

/**
 * Wrap a connected bridge's `tools/call` handler so an app can only call tools
 * whose visibility includes `"app"`.
 *
 * Call AFTER `bridge.connect(transport)`: `connect` is what installs the
 * forwarding handler this wraps. A bridge whose server advertises no tools has
 * no handler, and is left alone (the bridge already refuses the method).
 *
 * A refused call never reaches the server. It is answered with a JSON-RPC
 * Invalid Params error, the code MCP uses for a call naming a tool the caller
 * cannot use; an unknown tool is refused the same way, so an app cannot tell
 * "hidden from you" apart from "does not exist".
 */
export function gateAppToolCalls(
  bridge: ToolCallGateable,
  lookupTool: ServerToolLookup,
): void {
  const forward = bridge.oncalltool;
  if (!forward) return;
  const gated = async (
    params: CallToolRequest["params"],
    extra: CallToolExtra,
  ): Promise<CallToolResult> => {
    const tool = await lookupTool(params.name, extra.mcpReq.signal);
    if (!tool || !isToolCallableByApp(tool)) {
      throw new ProtocolError(
        ProtocolErrorCode.InvalidParams,
        `Tool "${params.name}" is not available to this app`,
      );
    }
    return forward(params, extra);
  };
  // Clear the slot first: the bridge's setter warns when one handler replaces
  // another, and this replacement is intended.
  bridge.oncalltool = undefined;
  bridge.oncalltool = gated;
}
