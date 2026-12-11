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
 * A tool entry as the server listed it, read raw: only `_meta` is consulted,
 * and its shape is checked here rather than assumed.
 */
export type ListedToolEntry = Record<string, unknown>;

/**
 * Resolves the server's own `tools/list` entry for a tool name, or `undefined`
 * when the server does not list it. The entry must come from the server, never
 * from anything the app supplied, and should be fresh rather than cached (see
 * `InspectorClient.findListedTool`, which backs it in the web client).
 */
export type ServerToolLookup = (
  name: string,
  signal: AbortSignal | undefined,
) => Promise<ListedToolEntry | undefined>;

/** A plain JSON object (not null, not an array). */
function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Whether the MCP Apps spec lets an app call this tool.
 *
 * `_meta.ui.visibility` defaults to `["model", "app"]` when absent, so a tool
 * that declares no visibility (no `_meta`, no `_meta.ui`, or no `visibility`
 * key) stays callable. When it is declared, the app may call the tool only if
 * the list contains `"app"`, so `["model"]` and `[]` are both refused.
 *
 * ext-apps' own `isToolVisibilityModelOnly` is not used here: it is true only
 * for exactly `["model"]`, so it lets `[]` (and a list like `["model",
 * "model"]`) through, which is the wrong direction to fail in. For the same
 * reason, a declaration that is present but malformed at any level (a `_meta`
 * or `ui` that is not an object, a `visibility` that is not an array) is
 * refused: the host cannot read what the server declared, so it does not
 * assume the permissive default.
 */
export function isToolCallableByApp(tool: ListedToolEntry): boolean {
  const meta = tool._meta;
  if (meta === undefined) return true;
  if (!isPlainObject(meta)) return false;
  const ui = meta.ui;
  if (ui === undefined) return true;
  if (!isPlainObject(ui)) return false;
  const visibility = ui.visibility;
  if (visibility === undefined) return true;
  return Array.isArray(visibility) && visibility.includes("app");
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
