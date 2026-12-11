/**
 * Enforces MCP Apps tool visibility on `tools/call` requests a running app
 * sends through its bridge (GHSA-6977). The MCP Apps spec says a host MUST
 * reject an app's `tools/call` for any tool whose `_meta.ui.visibility` does
 * not include "app", and an app may only reach tools the server lists.
 *
 * `@mcp-ui/client`'s `onCallTool` prop cannot carry this check while the
 * renderer is given a `client`: the bridge installs that handler first and
 * `AppBridge.connect()` then replaces it with a forwarder that sends every
 * call straight to `client.request`. So the gate sits on the client handed to
 * the renderer instead, intercepting exactly that forwarded `tools/call`.
 */
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { ErrorCode, McpError, Tool } from "@modelcontextprotocol/sdk/types.js";

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Whether the MCP Apps spec lets an app call this tool.
 *
 * `_meta.ui.visibility` defaults to `["model", "app"]` when absent. When it is
 * declared, the list must contain "app". A declaration that is present but
 * malformed at any level is refused rather than read as the permissive default.
 */
export function isToolCallableByApp(tool: Tool): boolean {
  const meta: unknown = tool._meta;
  if (meta === undefined) return true;
  if (!isRecord(meta)) return false;
  const ui = meta.ui;
  if (ui === undefined) return true;
  if (!isRecord(ui)) return false;
  const visibility = ui.visibility;
  if (visibility === undefined) return true;
  return Array.isArray(visibility) && visibility.includes("app");
}

/**
 * The server's own `tools/list` entry for `name`, read fresh across every
 * page, or `undefined` when the server does not list it.
 */
async function findListedTool(
  client: Client,
  name: string,
  signal: AbortSignal | undefined,
): Promise<Tool | undefined> {
  let cursor: string | undefined;
  const seen = new Set<string>();
  do {
    const page = await client.listTools(cursor ? { cursor } : {}, { signal });
    const match = page.tools.find((tool) => tool.name === name);
    if (match) return match;
    cursor = page.nextCursor;
    if (cursor !== undefined) {
      if (seen.has(cursor)) return undefined;
      seen.add(cursor);
    }
  } while (cursor);
  return undefined;
}

/**
 * Wrap `client` so a `tools/call` issued through it is forwarded only for a
 * listed tool the app may call. Any other request passes through untouched.
 * A refused call never reaches the server: it rejects with JSON-RPC Invalid
 * Params, which the bridge returns to the app. An unlisted tool is refused the
 * same way, so an app cannot tell "hidden" from "does not exist".
 */
export function gateAppToolCalls(client: Client): Client {
  const request: Client["request"] = async (req, resultSchema, options) => {
    if (req.method === "tools/call") {
      const name = isRecord(req.params) ? req.params.name : undefined;
      const tool =
        typeof name === "string"
          ? await findListedTool(client, name, options?.signal)
          : undefined;
      if (!tool || !isToolCallableByApp(tool)) {
        throw new McpError(
          ErrorCode.InvalidParams,
          `Tool "${String(name)}" is not available to this app`,
        );
      }
    }
    return client.request(req, resultSchema, options);
  };
  return new Proxy(client, {
    get(target, prop) {
      if (prop === "request") return request;
      const value: unknown = Reflect.get(target, prop, target);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
}
