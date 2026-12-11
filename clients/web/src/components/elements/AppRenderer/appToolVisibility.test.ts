/**
 * Tests for the MCP Apps tool-visibility gate on app-initiated `tools/call`:
 * the visibility predicate, the fresh server lookup, and the handler wrapper
 * that refuses a call before it reaches the server.
 */

import { describe, it, expect, vi } from "vitest";
import { ProtocolError, ProtocolErrorCode } from "@modelcontextprotocol/client";
import type {
  CallToolRequest,
  CallToolResult,
  Client,
  Tool,
} from "@modelcontextprotocol/client";
import {
  gateAppToolCalls,
  isToolCallableByApp,
  lookupServerTool,
} from "./appToolVisibility";
import type { ServerToolLookup, ToolCallGateable } from "./appToolVisibility";

type Handler = NonNullable<ToolCallGateable["oncalltool"]>;
type Extra = Parameters<Handler>[1];

function makeTool(name: string, meta?: Record<string, unknown>): Tool {
  return {
    name,
    inputSchema: { type: "object" },
    ...(meta ? { _meta: meta } : {}),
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

function lookupFrom(tools: Tool[]): ServerToolLookup {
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
    ["ui: null", makeTool("t", { ui: null })],
    ["ui is not an object", makeTool("t", { ui: "x" })],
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
  ])("refuses %s", (_label, tool) => {
    expect(isToolCallableByApp(tool)).toBe(false);
  });
});

describe("lookupServerTool", () => {
  it("lists tools fresh from the server, bypassing the cache, and finds by name", async () => {
    const tools = [makeTool("a"), makeTool("b")];
    const listTools = vi.fn<Client["listTools"]>().mockResolvedValue({ tools });
    const client = { listTools };
    const signal = new AbortController().signal;

    await expect(lookupServerTool(client)("b", signal)).resolves.toBe(tools[1]);
    expect(listTools).toHaveBeenCalledWith(undefined, {
      cacheMode: "bypass",
      signal,
    });
    await expect(
      lookupServerTool(client)("missing", undefined),
    ).resolves.toBeUndefined();
    // Every lookup goes to the server; nothing is remembered between calls.
    expect(listTools).toHaveBeenCalledTimes(2);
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
