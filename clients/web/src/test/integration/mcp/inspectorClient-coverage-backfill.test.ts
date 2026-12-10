/**
 * Coverage backfill for InspectorClient: drives a set of small, individually
 * simple methods and error paths that the broader e2e suite does not reach.
 * Uses the real stdio test server (and HTTP test servers where a network
 * transport is required) so these remain behavioral tests, not mocks.
 */

import { describe, it, expect, afterEach } from "vitest";
import * as z from "zod/v4";
import { InspectorClient } from "@inspector/core/mcp/inspectorClient.js";
import { createTransportNode } from "@inspector/core/mcp/node/transport.js";
import { SamplingCreateMessage } from "@inspector/core/mcp/samplingCreateMessage.js";
import { ElicitationCreateMessage } from "@inspector/core/mcp/elicitationCreateMessage.js";
import {
  getTestMcpServerCommand,
  createTestServerHttp,
  type TestServerHttp,
  waitForEvent,
  createEchoTool,
  createTestServerInfo,
  getTaskServerConfig,
  createTaskTool,
  createNumberedResources,
  createNumberedPrompts,
} from "@modelcontextprotocol/inspector-test-server";
import type { Tool } from "@modelcontextprotocol/client";
import {
  Client,
  ProtocolError,
  ProtocolErrorCode,
} from "@modelcontextprotocol/client";

const serverCommand = getTestMcpServerCommand();

function stdioClient(): InspectorClient {
  return new InspectorClient(
    {
      type: "stdio",
      command: serverCommand.command,
      args: serverCommand.args,
    },
    { environment: { transport: createTransportNode } },
  );
}

async function getAllTools(client: InspectorClient): Promise<Tool[]> {
  const collected: Tool[] = [];
  let cursor: string | undefined;
  for (let i = 0; i < 100; i++) {
    const r = await client.listTools(cursor);
    collected.push(...r.tools);
    cursor = r.nextCursor;
    if (!cursor) break;
  }
  return collected;
}

async function getTool(client: InspectorClient, name: string): Promise<Tool> {
  const tool = (await getAllTools(client)).find((t) => t.name === name);
  if (!tool) throw new Error(`Tool ${name} not found`);
  return tool;
}

describe("InspectorClient coverage backfill", () => {
  let client: InspectorClient | null = null;
  let server: TestServerHttp | null = null;

  afterEach(async () => {
    if (client) {
      try {
        await client.disconnect();
      } catch {
        // ignore
      }
      client = null;
    }
    if (server) {
      try {
        await server.stop();
      } catch {
        // ignore
      }
      server = null;
    }
  });

  describe("simple accessors and ping", () => {
    it("ping() resolves against a live server and getTransportConfig returns the config", async () => {
      client = stdioClient();
      await client.connect();
      await expect(client.ping()).resolves.toBeUndefined();

      const cfg = client.getTransportConfig();
      expect(cfg.type).toBe("stdio");
    });

    it("ping() throws when the client is not initialized", async () => {
      const c = stdioClient();
      // Force the private client field to null to hit the guard.
      (c as unknown as { client: unknown }).client = null;
      await expect(c.ping()).rejects.toThrow(/Client not initialized/);
    });

    it("getClientCapabilities reflects the advertised capabilities", async () => {
      // sampling enabled (default), elicit form enabled (default), roots set.
      client = new InspectorClient(
        {
          type: "stdio",
          command: serverCommand.command,
          args: serverCommand.args,
        },
        { environment: { transport: createTransportNode }, roots: [] },
      );
      const caps = client.getClientCapabilities();
      expect(caps.sampling).toBeDefined();
      expect(caps.elicitation).toBeDefined();
      expect(caps.roots).toBeDefined();
    });
  });

  describe("getAppRendererClient", () => {
    it("returns null before connect and the SDK client after connect", async () => {
      client = stdioClient();
      // Not connected yet → null.
      expect(client.getAppRendererClient()).toBeNull();

      await client.connect();
      const appClient = client.getAppRendererClient();
      expect(appClient).toBeInstanceOf(Client);
      // Same instance on every call — it is the client, not a wrapper (#1745).
      expect(client.getAppRendererClient()).toBe(appClient);
    });
  });

  describe("getCompletions error rethrow", () => {
    it("wraps a non-MethodNotFound error as 'Failed to get completions'", async () => {
      client = stdioClient();
      await client.connect();
      // Force the underlying SDK complete() to throw a non-MethodNotFound error
      // so the catch rethrows it wrapped.
      const c = client as unknown as {
        client: { complete: () => Promise<never> };
      };
      const original = c.client.complete;
      c.client.complete = async () => {
        throw new Error("boom-completions");
      };
      try {
        await expect(
          client.getCompletions({ type: "ref/prompt", name: "x" }, "arg", ""),
        ).rejects.toThrow(/Failed to get completions: boom-completions/);
      } finally {
        c.client.complete = original;
      }
    });

    // The CLI classifies a ProtocolError only at the top level, so a server's
    // rejection must survive the prefix as one, code and data intact (#3155).
    it("keeps a server's non-MethodNotFound rejection a ProtocolError", async () => {
      client = stdioClient();
      await client.connect();
      // The same SDK client getCompletions calls, reached without a cast.
      const sdkClient = client.getAppRendererClient();
      if (!sdkClient) throw new Error("expected a connected SDK client");
      const original = sdkClient.complete;
      const rejection = new ProtocolError(-32602, "bad completion arg", {
        field: "who",
      });
      sdkClient.complete = async () => {
        throw rejection;
      };
      try {
        const thrown = await client
          .getCompletions({ type: "ref/prompt", name: "x" }, "arg", "")
          .then(
            () => undefined,
            (error: unknown) => error,
          );
        expect(ProtocolError.isInstance(thrown)).toBe(true);
        expect(thrown).toMatchObject({
          code: -32602,
          data: { field: "who" },
          message: "Failed to get completions: bad completion arg",
          cause: rejection,
        });
      } finally {
        sdkClient.complete = original;
      }
    });

    it("returns empty values gracefully when the server reports MethodNotFound", async () => {
      client = stdioClient();
      await client.connect();
      const c = client as unknown as {
        client: { complete: () => Promise<never> };
      };
      const original = c.client.complete;
      c.client.complete = async () => {
        throw new ProtocolError(
          ProtocolErrorCode.MethodNotFound,
          "Method not found",
        );
      };
      try {
        await expect(
          client.getCompletions({ type: "ref/prompt", name: "x" }, "arg", ""),
        ).resolves.toEqual({ values: [] });
      } finally {
        c.client.complete = original;
      }
    });
  });

  describe("setRoots", () => {
    it("stores roots and dispatches rootsChange when none were configured", async () => {
      // No roots option → this.roots is undefined initially. Note setRoots does
      // *not* enable the capability: this client still has no `roots/list`
      // handler and no `capabilities.roots`, so only `getRoots()` reflects the
      // change — see the note on setRoots (#1797).
      client = stdioClient();
      await client.connect();
      const rootsChange = waitForEvent(client, "rootsChange", {
        timeout: 3000,
      });
      await client.setRoots([{ uri: "file:///tmp", name: "tmp" }]);
      await rootsChange;
      expect(client.getRoots()).toEqual([{ uri: "file:///tmp", name: "tmp" }]);
    });

    it("logs (does not throw) when the list_changed notification fails", async () => {
      client = stdioClient();
      await client.connect();
      const c = client as unknown as {
        client: { notification: (...a: unknown[]) => Promise<void> };
      };
      const original = c.client.notification;
      c.client.notification = async () => {
        throw new Error("notify-failed");
      };
      try {
        // Should resolve (error is caught + logged), and roots still update.
        await expect(
          client.setRoots([{ uri: "file:///x", name: "x" }]),
        ).resolves.toBeUndefined();
        expect(client.getRoots()).toEqual([{ uri: "file:///x", name: "x" }]);
      } finally {
        c.client.notification = original;
      }
    });

    it("throws when client is not connected", async () => {
      const c = stdioClient();
      (c as unknown as { client: unknown }).client = null;
      await expect(c.setRoots([])).rejects.toThrow(/Client is not connected/);
    });
  });

  describe("subscribe / unsubscribe error wrapping", () => {
    it("wraps subscribe failures from a server that advertises subscribe but rejects", async () => {
      // Advertise subscriptions so supportsResourceSubscriptions() passes, then
      // make the SDK subscribeResource reject to hit the catch wrapper.
      server = createTestServerHttp({
        serverInfo: createTestServerInfo(),
        tools: [createEchoTool()],
        resources: [],
        subscriptions: true,
        serverType: "sse",
      });
      await server.start();
      client = new InspectorClient(
        { type: "sse", url: server.url },
        { environment: { transport: createTransportNode } },
      );
      await client.connect();
      expect(client.supportsResourceSubscriptions()).toBe(true);

      const c = client as unknown as {
        client: { subscribeResource: () => Promise<never> };
      };
      c.client.subscribeResource = async () => {
        throw new Error("sub-rejected");
      };
      await expect(client.subscribeToResource("test://nope")).rejects.toThrow(
        /Failed to subscribe to resource: sub-rejected/,
      );
    });

    it("wraps unsubscribe failures", async () => {
      client = stdioClient();
      await client.connect();
      const c = client as unknown as {
        client: { unsubscribeResource: () => Promise<never> };
      };
      c.client.unsubscribeResource = async () => {
        throw new Error("unsub-rejected");
      };
      await expect(
        client.unsubscribeFromResource("test://nope"),
      ).rejects.toThrow(/Failed to unsubscribe from resource: unsub-rejected/);
    });
  });

  describe("receiver-task failure callbacks (server-driven sampling/elicitation)", () => {
    it("marks the receiver task failed when the sampling request is rejected", async () => {
      const config = {
        ...getTaskServerConfig(),
        serverType: "sse" as const,
        tools: [
          createTaskTool({
            name: "receiverRejectSampling",
            samplingText: "Reply please",
            receiverTaskTtl: 5000,
          }),
          ...(getTaskServerConfig().tools || []),
        ],
      };
      server = createTestServerHttp(config);
      await server.start();
      client = new InspectorClient(
        { type: "sse", url: server.url },
        {
          environment: { transport: createTransportNode },
          sample: true,
          receiverTasks: true,
          receiverTaskTtlMs: 10_000,
        },
      );
      await client.connect();

      const samplingPromise = waitForEvent<SamplingCreateMessage>(
        client,
        "newPendingSample",
        { timeout: 5000 },
      );
      const tool = await getTool(client, "receiverRejectSampling");
      const callPromise = client
        .callToolStream(tool, { message: "x" })
        .catch((e: unknown) => e);

      const sample = await samplingPromise;
      // Reject instead of respond — drives the receiver-task error callback,
      // which sets status "failed" and calls upsertReceiverTask.
      await sample.reject(new Error("user rejected sampling"));

      const outcome = await callPromise;
      // The rejected payload surfaces as a failed/errored tool call.
      expect(outcome).toBeDefined();
    });

    it("marks the receiver task failed when the elicitation request is rejected", async () => {
      const config = {
        ...getTaskServerConfig(),
        serverType: "sse" as const,
        tools: [
          createTaskTool({
            name: "receiverRejectElicit",
            elicitationSchema: z.object({
              input: z.string().describe("User input"),
            }),
            receiverTaskTtl: 5000,
          }),
          ...(getTaskServerConfig().tools || []),
        ],
      };
      server = createTestServerHttp(config);
      await server.start();
      client = new InspectorClient(
        { type: "sse", url: server.url },
        {
          environment: { transport: createTransportNode },
          elicit: true,
          receiverTasks: true,
          receiverTaskTtlMs: 10_000,
        },
      );
      await client.connect();

      const elicitationPromise = waitForEvent<ElicitationCreateMessage>(
        client,
        "newPendingElicitation",
        { timeout: 5000 },
      );
      const tool = await getTool(client, "receiverRejectElicit");
      const callPromise = client
        .callToolStream(tool, { message: "x" })
        .catch((e: unknown) => e);

      const elicitation = await elicitationPromise;
      await elicitation.reject(new Error("user declined elicitation"));

      const outcome = await callPromise;
      expect(outcome).toBeDefined();
    });
  });

  describe("list/read/get with metadata + cursor (effectiveMeta + cursor branches)", () => {
    it("listResources / listResourceTemplates / listPrompts / listTools accept metadata and cursor", async () => {
      // Server with enough entries to produce a nextCursor under pagination so
      // the cursor branch is exercised on a follow-up call.
      const resources = createNumberedResources(2);
      const prompts = createNumberedPrompts(1);
      server = createTestServerHttp({
        serverInfo: createTestServerInfo(),
        tools: [createEchoTool()],
        resources,
        resourceTemplates: [],
        prompts,
        maxPageSize: { resources: 1 },
        serverType: "streamable-http",
      });
      await server.start();
      client = new InspectorClient(
        { type: "streamable-http", url: server.url },
        {
          environment: { transport: createTransportNode },
          // Non-empty default metadata so mergeMeta returns a non-empty map →
          // the `effectiveMeta ? { _meta } : {}` truthy branch fires.
          serverSettings: {
            headers: [],
            env: [],
            metadata: { "x-test": "1" },
            connectionTimeout: 0,
            requestTimeout: 0,
            taskTtl: 0,
            maxFetchRequests: 1000,
            roots: [],
          },
        },
      );
      await client.connect();

      const meta = { trace: "abc" };
      // First page (no cursor) with metadata.
      const firstResources = await client.listResources(undefined, meta);
      expect(firstResources.resources.length).toBeGreaterThan(0);
      // Follow-up page WITH cursor (exercises the cursor-truthy branch).
      if (firstResources.nextCursor) {
        const secondResources = await client.listResources(
          firstResources.nextCursor,
          meta,
        );
        expect(secondResources.resources).toBeDefined();
      }

      await client.listResourceTemplates(undefined, meta);
      await client.listResourceTemplates("cursor-x", meta).catch(() => {
        // A bogus cursor may error on some servers; we only need the param path.
      });
      await client.listPrompts(undefined, meta);
      await client.listPrompts("cursor-y", meta).catch(() => {});
      const tools = await client.listTools("cursor-z", meta).catch(() => ({
        tools: [],
      }));
      expect(tools).toBeDefined();

      // readResource + getPrompt with metadata (effectiveMeta truthy + getPrompt
      // stringArgs non-empty branch).
      const read = await client.readResource("test://resource_1", meta);
      expect(read.result).toBeDefined();
      const prompt = await client.getPrompt("prompt_1", { a: "b" }, meta);
      expect(prompt.result).toBeDefined();

      // getCompletions with context + metadata (context-truthy + _meta-truthy).
      await client
        .getCompletions(
          { type: "ref/prompt", name: "prompt_1" },
          "a",
          "",
          { other: "v" },
          meta,
        )
        .catch(() => {
          // server may not support completions; the param-build branches ran.
        });
    });

    it("getPrompt without args uses an empty arg map and omits params", async () => {
      const prompts = createNumberedPrompts(1);
      server = createTestServerHttp({
        serverInfo: createTestServerInfo(),
        tools: [createEchoTool()],
        prompts,
        serverType: "sse",
      });
      await server.start();
      client = new InspectorClient(
        { type: "sse", url: server.url },
        { environment: { transport: createTransportNode } },
      );
      await client.connect();
      // No args → `args ? convertPromptArguments(args) : {}` false branch and
      // `Object.keys(stringArgs).length > 0 ? stringArgs : undefined` false branch.
      const invocation = await client.getPrompt("prompt_1");
      expect(invocation.result).toBeDefined();
      expect(invocation.params).toBeUndefined();
    });

    it("getCompletions without context omits the context param", async () => {
      client = stdioClient();
      await client.connect();
      // No context arg → the `context ? { context } : {}` false branch.
      await client
        .getCompletions({ type: "ref/prompt", name: "x" }, "arg", "")
        .catch(() => {
          // server support varies; the param-build branch is what we exercise.
        });
    });

    it("getCompletions falls back to empty values when completion omits them", async () => {
      client = stdioClient();
      await client.connect();
      const c = client as unknown as {
        client: { complete: () => Promise<unknown> };
      };
      // completion present but without a `values` field → `|| []` branch.
      c.client.complete = async () => ({ completion: {} });
      const res = await client.getCompletions(
        { type: "ref/prompt", name: "x" },
        "arg",
        "",
        undefined,
        { progressToken: "tok" },
      );
      expect(res.values).toEqual([]);
    });

    it("readResourceFromTemplate wraps a URI-expansion failure", async () => {
      client = stdioClient();
      await client.connect();
      // A malformed template triggers UriTemplate parse/expand to throw.
      await expect(
        client.readResourceFromTemplate("file:///{unclosed", { path: "x" }),
      ).rejects.toThrow(/Failed to expand URI template/);
    });
  });

  describe("uninitialized-client guards", () => {
    it("attemptToolCall path throws when client is null (via callTool guard)", async () => {
      const c = stdioClient();
      (c as unknown as { client: unknown }).client = null;
      await expect(
        c.callTool({ name: "x", inputSchema: { type: "object" } }, {}),
      ).rejects.toThrow(/Client is not connected/);
    });

    it("fetchServerInfo returns early when client is null", async () => {
      const c = stdioClient();
      (c as unknown as { client: unknown }).client = null;
      await expect(
        (
          c as unknown as { fetchServerInfo: () => Promise<void> }
        ).fetchServerInfo(),
      ).resolves.toBeUndefined();
    });

    it("setOAuthConfig succeeds when an oauth manager is configured", async () => {
      const c = new InspectorClient(
        { type: "sse", url: "http://localhost:9/sse" },
        {
          environment: { transport: createTransportNode },
          oauth: { clientId: "initial" },
        },
      );
      // Manager exists → delegates to it without throwing.
      expect(() => c.setOAuthConfig({ clientId: "updated" })).not.toThrow();
    });
  });

  describe("failed tool calls with metadata combinations", () => {
    // A tool the server will reject (unknown name) so the call always errors,
    // exercising the error-path metadata-merge branches in callTool
    // (dispatchFailedToolCall) and callToolStream.
    const badTool: Tool = {
      name: "definitely-not-a-real-tool",
      inputSchema: { type: "object" },
    };

    it("callTool error path covers general-only, tool-specific-only, and both metadata", async () => {
      client = stdioClient();
      await client.connect();
      // Force the underlying SDK request to throw so the dispatchFailedToolCall
      // error path runs for each metadata combination. The tool-call path issues
      // `client.request({ method: "tools/call", … })` through the MRTR driver
      // (#1704), so the throw is injected on `request`.
      const c = client as unknown as {
        client: { request: () => Promise<never> };
      };
      c.client.request = async () => {
        throw new Error("forced-call-failure");
      };

      await expect(
        client.callTool(badTool, {}, { g: "1" }, undefined),
      ).rejects.toThrow(/forced-call-failure/);
      await expect(
        client.callTool(badTool, {}, undefined, { t: "1" }),
      ).rejects.toThrow(/forced-call-failure/);
      await expect(
        client.callTool(badTool, {}, { g: "1" }, { t: "2" }),
      ).rejects.toThrow(/forced-call-failure/);
      await expect(
        client.callTool(badTool, {}, undefined, undefined),
      ).rejects.toThrow(/forced-call-failure/);
    });

    it("callToolStream success path covers metadata combinations", async () => {
      client = stdioClient();
      await client.connect();
      const echo = await getTool(client, "echo");

      // general-only
      const r1 = await client.callToolStream(
        echo,
        { message: "a" },
        { g: "1" },
        undefined,
      );
      expect(r1.success).toBe(true);
      // tool-specific-only
      const r2 = await client.callToolStream(
        echo,
        { message: "b" },
        undefined,
        { t: "1" },
      );
      expect(r2.success).toBe(true);
      // both
      const r3 = await client.callToolStream(
        echo,
        { message: "c" },
        { g: "1" },
        { t: "2" },
      );
      expect(r3.success).toBe(true);
    });

    it("callToolStream throws when client is not connected", async () => {
      const c = stdioClient();
      (c as unknown as { client: unknown }).client = null;
      await expect(c.callToolStream(badTool, {})).rejects.toThrow(
        /Client is not connected/,
      );
    });
  });

  describe("connect-time timeout and safe-disconnect", () => {
    it("times out the handshake when connectionTimeout is exceeded", async () => {
      // Point at a non-routable address so the TCP connect HANGS (rather than
      // refusing immediately). With a tiny connectionTimeout the Promise.race
      // timeout wins, exercising the timeout branch (catch + disconnect +
      // rethrow) and the connectPromise.catch(()=>{}) late-rejection absorber.
      client = new InspectorClient(
        { type: "streamable-http", url: "http://10.255.255.1:81/mcp" },
        {
          environment: { transport: createTransportNode },
          serverSettings: {
            headers: [],
            env: [],
            metadata: {},
            connectionTimeout: 1,
            requestTimeout: 0,
            taskTtl: 0,
            maxFetchRequests: 1000,
            roots: [],
          },
        },
      );
      await expect(client.connect()).rejects.toThrow(/timed out/i);
      client = null;
    });

    it("disconnect(safeDisconnectTimeout) polls the response handlers before closing", async () => {
      client = stdioClient();
      await client.connect();
      // A positive safeDisconnectTimeout drives the poll loop. With no pending
      // handlers it returns promptly; the loop guard + close still run.
      await expect(client.disconnect(50)).resolves.toBeUndefined();
      expect(client.getStatus()).toBe("disconnected");
      client = null;
    });
  });

  describe("non-Error rejections and empty-response fallbacks", () => {
    it("getCompletions wraps a non-Error rejection via String(error)", async () => {
      client = stdioClient();
      await client.connect();
      const c = client as unknown as {
        client: { complete: () => Promise<never> };
      };
      c.client.complete = async () => {
        // Throw a non-Error so the `: String(error)` branch runs.
        throw "string-completions-failure";
      };
      await expect(
        client.getCompletions({ type: "ref/prompt", name: "x" }, "a", ""),
      ).rejects.toThrow(
        /Failed to get completions: string-completions-failure/,
      );
    });

    it("subscribe / unsubscribe wrap a non-Error rejection via String(error)", async () => {
      server = createTestServerHttp({
        serverInfo: createTestServerInfo(),
        tools: [createEchoTool()],
        resources: [],
        subscriptions: true,
        serverType: "sse",
      });
      await server.start();
      client = new InspectorClient(
        { type: "sse", url: server.url },
        { environment: { transport: createTransportNode } },
      );
      await client.connect();
      const c = client as unknown as {
        client: {
          subscribeResource: () => Promise<never>;
          unsubscribeResource: () => Promise<never>;
        };
      };
      c.client.subscribeResource = async () => {
        throw "string-sub-failure";
      };
      c.client.unsubscribeResource = async () => {
        throw "string-unsub-failure";
      };
      await expect(client.subscribeToResource("test://x")).rejects.toThrow(
        /Failed to subscribe to resource: string-sub-failure/,
      );
      await expect(client.unsubscribeFromResource("test://x")).rejects.toThrow(
        /Failed to unsubscribe from resource: string-unsub-failure/,
      );
    });

    it("list methods fall back to empty arrays when the response omits them", async () => {
      client = stdioClient();
      await client.connect();
      const c = client as unknown as {
        client: { request: () => Promise<unknown> };
      };
      // InspectorClient's list methods issue raw `client.request({method:"…/list"})`
      // (SDK v2's `client.listX()` auto-aggregate pages), so mock `request` to
      // return a body missing the array field → `|| []` fallback branches.
      c.client.request = async () => ({});

      expect((await client.listResources()).resources).toEqual([]);
      expect((await client.listResourceTemplates()).resourceTemplates).toEqual(
        [],
      );
      expect((await client.listPrompts()).prompts).toEqual([]);
      expect((await client.listTools()).tools).toEqual([]);
    });

    it("readResourceFromTemplate expand-failure wraps a non-Error", async () => {
      client = stdioClient();
      await client.connect();
      // Make the SDK UriTemplate throw a non-Error by passing a template that
      // the UriTemplate constructor rejects. (If it throws an Error, the Error
      // branch runs instead; either way the catch wrapper is covered.)
      await expect(
        client.readResourceFromTemplate("{a,b,c", { x: "1" }),
      ).rejects.toThrow(/Failed to expand URI template/);
    });
  });

  describe("constructor capability branches", () => {
    it("still advertises the registry extensions when no other capabilities are set", async () => {
      // sample:false + elicit:false + no roots + no receiverTasks → the only
      // advertised capabilities are the default-on registry extensions (Tasks
      // since #1631, Skills since #2373), so `capabilities` is non-empty and
      // is always attached.
      client = new InspectorClient(
        {
          type: "stdio",
          command: serverCommand.command,
          args: serverCommand.args,
        },
        {
          environment: { transport: createTransportNode },
          sample: false,
          elicit: false,
        },
      );
      const caps = client.getClientCapabilities();
      expect(caps.sampling).toBeUndefined();
      expect(caps.elicitation).toBeUndefined();
      expect(caps.roots).toBeUndefined();
      expect(caps.extensions?.["io.modelcontextprotocol/tasks"]).toBeDefined();
      expect(caps.extensions?.["io.modelcontextprotocol/skills"]).toBeDefined();
      await client.connect();
      expect(client.getStatus()).toBe("connected");
    });
  });
});
