/**
 * GHSA-6977: an MCP App must not be able to call a tool whose
 * `_meta.ui.visibility` excludes "app", nor a tool the server does not list.
 *
 * These tests drive the real ext-apps `AppBridge` (the class `@mcp-ui/client`
 * re-exports and bundles) with whatever client `AppRenderer` hands to the
 * renderer, then send a raw `tools/call` from the app side of the bridge.
 */
import { render } from "@testing-library/react";
import "@testing-library/jest-dom";
import { describe, it, jest, beforeEach, expect } from "@jest/globals";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import {
  ErrorCode,
  JSONRPCMessage,
  ListResourcesResultSchema,
  ListToolsResult,
  Tool,
} from "@modelcontextprotocol/sdk/types.js";
import { AppBridge } from "@modelcontextprotocol/ext-apps/app-bridge";
import AppRenderer from "../AppRenderer";
import { MAX_TOOL_LIST_PAGES } from "@/utils/appToolVisibility";

let capturedClient: Client | undefined;

jest.mock("@mcp-ui/client", () => ({
  AppRenderer: ({ client }: { client: Client }) => {
    capturedClient = client;
    return null;
  },
}));

jest.mock("@/lib/hooks/useToast", () => ({
  useToast: () => ({ toast: jest.fn() }),
}));

const tool = (name: string, meta?: Record<string, unknown>): Tool => ({
  name,
  inputSchema: { type: "object" },
  ...(meta === undefined ? {} : { _meta: meta }),
});

const LISTED_TOOLS: Tool[] = [
  tool("modelOnly", { ui: { visibility: ["model"] } }),
  tool("appVisible", { ui: { visibility: ["app"] } }),
  tool("bothVisible", { ui: { visibility: ["model", "app"] } }),
  tool("noVisibility", { ui: { resourceUri: "ui://x" } }),
  tool("noMeta"),
  tool("emptyVisibility", { ui: { visibility: [] } }),
  tool("malformedVisibility", { ui: { visibility: "app" } }),
  tool("malformedUi", { ui: "app" }),
];

type ToolCallRequest = { method: string; params: { name: string } };

function makeServerClient(pages: Tool[][]) {
  const request = jest.fn(async (req: ToolCallRequest) => ({
    content: [{ type: "text", text: `ran ${req.params.name}` }],
  }));
  const listTools = jest.fn(
    async (params?: { cursor?: string }): Promise<ListToolsResult> => {
      const index = params?.cursor ? Number(params.cursor) : 0;
      const next = index + 1 < pages.length ? String(index + 1) : undefined;
      return { tools: pages[index], nextCursor: next };
    },
  );
  const fake = {
    getServerCapabilities: () => ({ tools: {} }),
    setNotificationHandler: jest.fn(),
    request,
    listTools,
  };
  // A test double: only the members the bridge and AppRenderer touch are
  // implemented, and the full Client class has no structural overlap with
  // this literal that a single cast would accept.
  const client = fake as unknown as Client;
  return { client, request, listTools };
}

/** Render AppRenderer, then wire a real AppBridge to the client it passed on. */
async function connectApp(serverClient: Client) {
  render(
    <AppRenderer
      sandboxPath="/sandbox"
      tool={tool("host", { ui: { resourceUri: "ui://host" } })}
      mcpClient={serverClient}
    />,
  );
  if (!capturedClient) throw new Error("renderer did not receive a client");
  const bridge = new AppBridge(
    capturedClient,
    { name: "test-host", version: "1.0.0" },
    { serverTools: {} },
  );
  const [appSide, hostSide] = InMemoryTransport.createLinkedPair();
  const responses = new Map<number, JSONRPCMessage>();
  appSide.onmessage = (message) => {
    if ("id" in message && typeof message.id === "number") {
      responses.set(message.id, message);
    }
  };
  await bridge.connect(hostSide);
  await appSide.start();

  let nextId = 1;
  const callTool = async (name: string) => {
    const id = nextId++;
    await appSide.send({
      jsonrpc: "2.0",
      id,
      method: "tools/call",
      params: { name, arguments: {} },
    });
    for (let i = 0; i < 50 && !responses.has(id); i++) {
      await new Promise((resolve) => setTimeout(resolve, 0));
    }
    const response = responses.get(id);
    if (!response) throw new Error(`no response for ${name}`);
    return response;
  };
  return { callTool };
}

describe("AppRenderer app tool-call visibility (GHSA-6977)", () => {
  beforeEach(() => {
    capturedClient = undefined;
  });

  it("rejects an app call to a model-only tool without reaching the server", async () => {
    const { client, request } = makeServerClient([LISTED_TOOLS]);
    const { callTool } = await connectApp(client);

    const response = await callTool("modelOnly");

    expect(response).toMatchObject({
      error: { code: ErrorCode.InvalidParams },
    });
    expect(request).not.toHaveBeenCalled();
  });

  it.each(["emptyVisibility", "malformedVisibility", "malformedUi"])(
    "rejects %s",
    async (name) => {
      const { client, request } = makeServerClient([LISTED_TOOLS]);
      const { callTool } = await connectApp(client);

      const response = await callTool(name);

      expect(response).toMatchObject({
        error: { code: ErrorCode.InvalidParams },
      });
      expect(request).not.toHaveBeenCalled();
    },
  );

  it("rejects an app call to a tool the server does not list", async () => {
    const { client, request } = makeServerClient([LISTED_TOOLS]);
    const { callTool } = await connectApp(client);

    const response = await callTool("notListed");

    expect(response).toMatchObject({
      error: { code: ErrorCode.InvalidParams },
    });
    expect(request).not.toHaveBeenCalled();
  });

  it.each(["appVisible", "bothVisible"])(
    "forwards an app call to app-visible tool %s",
    async (name) => {
      const { client, request } = makeServerClient([LISTED_TOOLS]);
      const { callTool } = await connectApp(client);

      const response = await callTool(name);

      expect(response).toMatchObject({
        result: { content: [{ type: "text", text: `ran ${name}` }] },
      });
      expect(request).toHaveBeenCalledTimes(1);
      expect(request.mock.calls[0][0]).toMatchObject({
        method: "tools/call",
        params: { name },
      });
    },
  );

  it.each(["noVisibility", "noMeta"])(
    "forwards %s, whose visibility defaults to model and app",
    async (name) => {
      const { client, request } = makeServerClient([LISTED_TOOLS]);
      const { callTool } = await connectApp(client);

      const response = await callTool(name);

      expect(response).toMatchObject({
        result: { content: [{ type: "text", text: `ran ${name}` }] },
      });
      expect(request).toHaveBeenCalledTimes(1);
    },
  );

  it("finds a tool listed on a later page", async () => {
    const { client, request, listTools } = makeServerClient([
      [tool("first")],
      [tool("modelOnlyLater", { ui: { visibility: ["model"] } })],
      [tool("appLater", { ui: { visibility: ["app"] } })],
    ]);
    const { callTool } = await connectApp(client);

    expect(await callTool("appLater")).toHaveProperty("result");
    expect(listTools).toHaveBeenCalledTimes(3);
    expect(await callTool("modelOnlyLater")).toHaveProperty("error");
    expect(request).toHaveBeenCalledTimes(1);
  });

  it("refuses rather than loops when the server repeats a cursor", async () => {
    const { client, request, listTools } = makeServerClient([[]]);
    listTools.mockImplementation(async () => ({
      tools: [tool("other")],
      nextCursor: "again",
    }));
    const { callTool } = await connectApp(client);

    expect(await callTool("appVisible")).toMatchObject({
      error: { code: ErrorCode.InvalidParams },
    });
    expect(listTools).toHaveBeenCalledTimes(2);
    expect(request).not.toHaveBeenCalled();
  });

  it("refuses once the page bound is reached on endless fresh cursors", async () => {
    const { client, request, listTools } = makeServerClient([[]]);
    let page = 0;
    listTools.mockImplementation(async () => ({
      tools: [tool(`other${page}`)],
      nextCursor: `cursor${page++}`,
    }));
    const { callTool } = await connectApp(client);

    expect(await callTool("appVisible")).toMatchObject({
      error: { code: ErrorCode.InvalidParams },
    });
    expect(listTools).toHaveBeenCalledTimes(MAX_TOOL_LIST_PAGES);
    expect(request).not.toHaveBeenCalled();
  });

  it("follows an empty-string cursor to the next page", async () => {
    const { client, request, listTools } = makeServerClient([[]]);
    listTools.mockImplementation(async (params?: { cursor?: string }) =>
      params?.cursor === ""
        ? { tools: [tool("appVisible", { ui: { visibility: ["app"] } })] }
        : { tools: [tool("first")], nextCursor: "" },
    );
    const { callTool } = await connectApp(client);

    expect(await callTool("appVisible")).toHaveProperty("result");
    expect(listTools).toHaveBeenCalledTimes(2);
    expect(listTools.mock.calls[1][0]).toEqual({ cursor: "" });
    expect(request).toHaveBeenCalledTimes(1);
  });

  it("leaves non-tool requests from the bridge untouched", async () => {
    const { client, request } = makeServerClient([LISTED_TOOLS]);
    render(
      <AppRenderer
        sandboxPath="/sandbox"
        tool={tool("host")}
        mcpClient={client}
      />,
    );

    await capturedClient?.request(
      { method: "resources/list", params: {} },
      ListResourcesResultSchema,
    );

    expect(request).toHaveBeenCalledTimes(1);
    expect(request.mock.calls[0][0]).toMatchObject({
      method: "resources/list",
    });
  });
});
