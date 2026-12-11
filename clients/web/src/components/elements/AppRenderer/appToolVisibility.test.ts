/**
 * Tests for the MCP Apps tool-visibility gate on app-initiated `tools/call`:
 * the visibility predicate, the handler wrapper that refuses a call before it
 * reaches the server, and the same wrapper on a REAL ext-apps `AppBridge`, so
 * an ext-apps change to how `connect()` installs or dispatches `tools/call`
 * turns this suite red instead of silently un-gating the bridge.
 */

import { describe, it, expect, vi, afterEach } from "vitest";
import {
  InMemoryTransport,
  ProtocolError,
  ProtocolErrorCode,
} from "@modelcontextprotocol/client";
import type {
  CallToolRequest,
  CallToolResult,
  JSONRPCMessage,
} from "@modelcontextprotocol/client";
import { AppBridge } from "@modelcontextprotocol/ext-apps/app-bridge";
import { partialMock } from "@inspector/core/__tests__/partialMock.js";
import { gateAppToolCalls, isToolCallableByApp } from "./appToolVisibility";
import type {
  ListedToolEntry,
  ServerToolLookup,
  ToolCallGateable,
} from "./appToolVisibility";

type Handler = NonNullable<ToolCallGateable["oncalltool"]>;
type Extra = Parameters<Handler>[1];

function makeTool(name: string, meta?: unknown): ListedToolEntry {
  return {
    name,
    inputSchema: { type: "object" },
    ...(meta !== undefined ? { _meta: meta } : {}),
  };
}

const RESULT: CallToolResult = { content: [{ type: "text", text: "ok" }] };

function makeExtra(signal = new AbortController().signal): Extra {
  // Only `mcpReq.signal` is read by the gate; the rest of the context is
  // irrelevant to it, so a narrow cast keeps the fixture readable.
  return { mcpReq: { signal } } as Extra;
}

function makeBridge(): {
  bridge: ToolCallGateable;
  forward: ReturnType<typeof vi.fn<Handler>>;
} {
  const forward = vi.fn<Handler>().mockResolvedValue(RESULT);
  return { bridge: { oncalltool: forward }, forward };
}

function lookupFrom(tools: ListedToolEntry[]): ServerToolLookup {
  return vi.fn(async (name: string) => tools.find((t) => t.name === name));
}

const params = (name: string): CallToolRequest["params"] => ({
  name,
  arguments: {},
});

describe("isToolCallableByApp", () => {
  it.each([
    ["no _meta", makeTool("t")],
    ["_meta without ui", makeTool("t", { other: 1 })],
    ["ui without visibility", makeTool("t", { ui: { resourceUri: "ui://a" } })],
    ["visibility: undefined", makeTool("t", { ui: { visibility: undefined } })],
    ["visibility: [app]", makeTool("t", { ui: { visibility: ["app"] } })],
    [
      "visibility: [model, app]",
      makeTool("t", { ui: { visibility: ["model", "app"] } }),
    ],
  ])("allows %s", (_label, tool) => {
    expect(isToolCallableByApp(tool)).toBe(true);
  });

  it.each([
    ["visibility: [model]", makeTool("t", { ui: { visibility: ["model"] } })],
    ["visibility: []", makeTool("t", { ui: { visibility: [] } })],
    [
      "visibility: [model, model]",
      makeTool("t", { ui: { visibility: ["model", "model"] } }),
    ],
    ["visibility: null", makeTool("t", { ui: { visibility: null } })],
    ["visibility as a string", makeTool("t", { ui: { visibility: "app" } })],
    ["_meta: null", makeTool("t", null)],
    ["_meta as an array", makeTool("t", [])],
    ["ui: null", makeTool("t", { ui: null })],
    ["ui is not an object", makeTool("t", { ui: "x" })],
  ])("refuses %s", (_label, tool) => {
    expect(isToolCallableByApp(tool)).toBe(false);
  });
});

describe("gateAppToolCalls", () => {
  it("forwards a call to a tool with no declared visibility", async () => {
    const { bridge, forward } = makeBridge();
    gateAppToolCalls(bridge, lookupFrom([makeTool("plain")]));
    const extra = makeExtra();

    await expect(bridge.oncalltool?.(params("plain"), extra)).resolves.toBe(
      RESULT,
    );
    expect(forward).toHaveBeenCalledWith(params("plain"), extra);
  });

  it("forwards a call to a tool whose visibility includes app", async () => {
    const { bridge, forward } = makeBridge();
    gateAppToolCalls(
      bridge,
      lookupFrom([
        makeTool("shared", { ui: { visibility: ["model", "app"] } }),
      ]),
    );

    await expect(
      bridge.oncalltool?.(params("shared"), makeExtra()),
    ).resolves.toBe(RESULT);
    expect(forward).toHaveBeenCalledTimes(1);
  });

  it.each([
    ["model-only", { ui: { visibility: ["model"] } }],
    ["empty", { ui: { visibility: [] } }],
  ])(
    "refuses a %s tool with Invalid Params, without forwarding",
    async (_label, meta) => {
      const { bridge, forward } = makeBridge();
      gateAppToolCalls(bridge, lookupFrom([makeTool("hidden", meta)]));

      const call = bridge.oncalltool?.(params("hidden"), makeExtra());
      await expect(call).rejects.toBeInstanceOf(ProtocolError);
      await expect(call).rejects.toMatchObject({
        code: ProtocolErrorCode.InvalidParams,
      });
      expect(forward).not.toHaveBeenCalled();
    },
  );

  it("refuses a tool the server does not list, without forwarding", async () => {
    const { bridge, forward } = makeBridge();
    gateAppToolCalls(bridge, lookupFrom([makeTool("other")]));

    await expect(
      bridge.oncalltool?.(params("unknown"), makeExtra()),
    ).rejects.toMatchObject({ code: ProtocolErrorCode.InvalidParams });
    expect(forward).not.toHaveBeenCalled();
  });

  it("passes the request's abort signal to the lookup", async () => {
    const { bridge } = makeBridge();
    const lookup = vi.fn<ServerToolLookup>().mockResolvedValue(makeTool("t"));
    gateAppToolCalls(bridge, lookup);
    const signal = new AbortController().signal;

    await bridge.oncalltool?.(params("t"), makeExtra(signal));
    expect(lookup).toHaveBeenCalledWith("t", signal);
  });

  it("refuses the call when the lookup itself fails", async () => {
    const { bridge, forward } = makeBridge();
    gateAppToolCalls(
      bridge,
      vi.fn<ServerToolLookup>().mockRejectedValue(new Error("list failed")),
    );

    await expect(bridge.oncalltool?.(params("t"), makeExtra())).rejects.toThrow(
      "list failed",
    );
    expect(forward).not.toHaveBeenCalled();
  });

  it("leaves a bridge with no tools/call handler alone", () => {
    const bridge: ToolCallGateable = { oncalltool: undefined };
    const lookup = vi.fn<ServerToolLookup>();
    gateAppToolCalls(bridge, lookup);
    expect(bridge.oncalltool).toBeUndefined();
    expect(lookup).not.toHaveBeenCalled();
  });

  it("clears the slot before installing the wrapper", () => {
    const assigned: (Handler | undefined)[] = [];
    const forward = vi.fn<Handler>();
    let current: Handler | undefined = forward;
    const bridge: ToolCallGateable = {
      get oncalltool() {
        return current;
      },
      set oncalltool(h) {
        assigned.push(h);
        current = h;
      },
    };
    gateAppToolCalls(bridge, lookupFrom([]));
    expect(assigned).toHaveLength(2);
    expect(assigned[0]).toBeUndefined();
    expect(assigned[1]).toBeTypeOf("function");
    expect(assigned[1]).not.toBe(forward);
  });
});

/**
 * The real bridge, end to end over an in-memory transport. The other tests
 * drive a stand-in, but the gate is only correct because of how ext-apps'
 * `connect()` installs its forwarder (through the public `oncalltool` setter,
 * before it returns) and how `tools/call` dispatches (through that slot, at
 * call time). This pins both against the installed ext-apps.
 */
describe("gateAppToolCalls on a real AppBridge", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  async function connectGated(listed: ListedToolEntry[]) {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const request = vi.fn().mockResolvedValue(RESULT);
    // AppBridge reads only these two members of its client during `connect()`
    // and its forwarded `tools/call`; the rest of the SDK Client is unused.
    const client = partialMock<
      NonNullable<ConstructorParameters<typeof AppBridge>[0]>
    >({
      getServerCapabilities: () => ({ tools: {} }),
      request,
    });
    const bridge = new AppBridge(client, { name: "host", version: "1" }, {});
    const [hostSide, appSide] = InMemoryTransport.createLinkedPair();
    await bridge.connect(hostSide);
    gateAppToolCalls(bridge, lookupFrom(listed));

    const responses = new Map<unknown, JSONRPCMessage>();
    appSide.onmessage = (message) => {
      if ("id" in message) responses.set(message.id, message);
    };
    await appSide.start();
    const call = async (id: number, name: string) => {
      await appSide.send({
        jsonrpc: "2.0",
        id,
        method: "tools/call",
        params: { name, arguments: {} },
      });
      await vi.waitFor(() => {
        expect(responses.has(id)).toBe(true);
      });
      return responses.get(id);
    };
    return { bridge, request, warn, call };
  }

  it("refuses a model-only tool with -32602 and never forwards it", async () => {
    const { request, call } = await connectGated([
      makeTool("hidden", { ui: { visibility: ["model"] } }),
    ]);
    const response = await call(1, "hidden");
    expect(response).toMatchObject({
      id: 1,
      error: { code: ProtocolErrorCode.InvalidParams },
    });
    expect(request).not.toHaveBeenCalled();
  });

  it("forwards an app-visible tool to the client", async () => {
    const { request, call } = await connectGated([
      makeTool("shown", { ui: { visibility: ["app"] } }),
    ]);
    const response = await call(2, "shown");
    expect(response).toMatchObject({ id: 2, result: RESULT });
    expect(request).toHaveBeenCalledTimes(1);
    expect(request.mock.calls[0][0]).toMatchObject({
      method: "tools/call",
      params: { name: "shown" },
    });
  });

  it("installs the gate without the bridge's handler-replaced warning", async () => {
    const { warn } = await connectGated([]);
    expect(warn).not.toHaveBeenCalledWith(
      expect.stringContaining("handler replaced"),
    );
  });
});
