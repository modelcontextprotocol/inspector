/**
 * What mcpdo reports when the server challenges a request on a connection that
 * is already open (#3258). The daemon cannot run the sign-in itself, so the
 * error has to name what is missing and the command that fixes it.
 *
 * Driven against a real OAuth test server through an in-process daemon, which
 * shares this process's in-memory secret store with the sign-in below.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
  clearOAuthTestData,
  createOAuthTestServerConfig,
  EVENT_TYPE_NAMES,
  getDefaultServerConfig,
  invalidateAccessToken,
  TestServerHttp,
  waitForOAuthWellKnown,
} from "@modelcontextprotocol/inspector-test-server";
import {
  CallbackNavigation,
  MutableRedirectUrlProvider,
} from "@inspector/core/auth/index.js";
import {
  AccessTokenRejectedError,
  AuthChallengeError,
  AuthRecoveryRequiredError,
  type AuthChallenge,
} from "@inspector/core/auth/challenge.js";
import {
  NodeOAuthStorage,
  resetNodeOAuthStorageCache,
} from "@inspector/core/auth/node/storage-node.js";
import { EXIT_CODES } from "@inspector/core/cli/error-handler.js";
import { InspectorClient } from "@inspector/core/mcp/index.js";
import { createTransportNode } from "@inspector/core/mcp/node/transport.js";
import type {
  MCPServerConfig,
  ServerProtocolEra,
} from "@inspector/core/mcp/types.js";
import { completeOAuthAuthorization } from "../../cli/__tests__/helpers/complete-oauth-authorization.js";
import { makeFakeServerSettings } from "../../cli/__tests__/helpers/oauth-test-fakes.js";
import { quoteShellArg } from "../src/connection/shell-quote.js";
import { DaemonServer } from "../src/daemon/server.js";
import type { DaemonResponse } from "../src/daemon/protocol.js";

const REDIRECT_URL = "http://127.0.0.1:6276/oauth/callback";

describe("a mid-session auth challenge", () => {
  let dir: string;
  let daemon: DaemonServer;
  let server: TestServerHttp;
  let serverConfig: MCPServerConfig & { url: string };
  let prevStatePath: string | undefined;

  beforeEach(async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "mcpdo-step-up-"));
    prevStatePath = process.env.MCP_INSPECTOR_OAUTH_STATE_PATH;
    process.env.MCP_INSPECTOR_OAUTH_STATE_PATH = path.join(dir, "oauth.json");
    resetNodeOAuthStorageCache();

    const base = getDefaultServerConfig();
    server = new TestServerHttp({
      ...base,
      serverType: "streamable-http",
      tools: base.tools!.map((tool) =>
        tool.name === "get_temp"
          ? { ...tool, requiredScopes: ["weather:read"] }
          : tool,
      ),
      ...createOAuthTestServerConfig({
        requireAuth: true,
        supportRefreshTokens: true,
        supportDCR: true,
      }),
    });
    const origin = `http://localhost:${await server.start()}`;
    await waitForOAuthWellKnown(origin);
    serverConfig = { type: "streamable-http", url: `${origin}/mcp` };
    daemon = new DaemonServer({ dir, idleMs: 0 });
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await daemon.stop("stop");
    await server.stop();
    clearOAuthTestData();
    if (prevStatePath === undefined)
      delete process.env.MCP_INSPECTOR_OAUTH_STATE_PATH;
    else process.env.MCP_INSPECTOR_OAUTH_STATE_PATH = prevStatePath;
    resetNodeOAuthStorageCache();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  /** Sign in with `scope` outside the daemon, as `mcpdo connect` does. */
  async function signIn(scope: string): Promise<void> {
    resetNodeOAuthStorageCache();
    const storage = new NodeOAuthStorage();
    await storage.clear(serverConfig.url);
    const redirectUrlProvider = new MutableRedirectUrlProvider();
    redirectUrlProvider.redirectUrl = REDIRECT_URL;
    const client = new InspectorClient(serverConfig, {
      environment: {
        transport: createTransportNode,
        oauth: {
          storage,
          navigation: new CallbackNavigation(async () => {}),
          redirectUrlProvider,
        },
      },
      oauth: { scope },
    });
    const url = await client.authenticate();
    const { code, iss } = await completeOAuthAuthorization(url!);
    await client.completeOAuthFlow(code, iss);
    await client.disconnect();
  }

  function connect(
    oauthScopes: string,
    protocolEra: ServerProtocolEra = "legacy",
  ): Promise<DaemonResponse> {
    return daemon.handle({
      id: "connect",
      op: "connect",
      params: {
        name: "demo",
        serverConfig,
        serverSettings: makeFakeServerSettings({ oauthScopes, protocolEra }),
        serverIdentity: "demo",
        reopen: { args: ["demo", "--config", "/etc/my servers.json"] },
      },
    });
  }

  const call = (toolName: string, interactive = false) =>
    daemon.handle({
      id: "call",
      op: "rpc",
      params: {
        name: "demo",
        method: "tools/call",
        toolName,
        toolArg: { message: "hi", city: "Paris" },
        interactive,
      },
    });

  /** Make the next MCP operation on the open connection fail with `error`. */
  function failNextCall(error: Error): void {
    vi.spyOn(
      daemon.registry.clientFor("demo", true),
      "callTool",
    ).mockRejectedValue(error);
  }

  // `interactive` picks between the parking and the prompting rpc path.
  it.each([false, true])(
    "names the missing scope and the way to add it (interactive: %s)",
    async (interactive) => {
      await signIn("mcp");
      expect(await connect("mcp")).toMatchObject({ ok: true });

      expect(await call("get_temp", interactive)).toMatchObject({
        ok: false,
        error: {
          code: "insufficient_scope",
          exitCode: EXIT_CODES.AUTH_REQUIRED,
          status: 403,
          message:
            "This operation needs additional scope: weather:read. " +
            'Set oauth.scopes to "mcp weather:read" in the server\'s catalog ' +
            "entry, then run:\n  mcpdo connect demo --config " +
            `${quoteShellArg("/etc/my servers.json")} --relogin`,
        },
      });
    },
  );

  // The advice has to work whatever status the challenge leaves the client in.
  // A client in `error` is re-dialed by the next op, which re-reads the stored
  // tokens; one left `connected` is not, so only the explicit reconnect the
  // message names may be relied on.
  it.each(["connected", "error"] as const)(
    "is fixed by the reconnect it names when the client is left %s",
    async (status) => {
      await signIn("mcp");
      await connect("mcp");
      expect(await call("get_temp")).toMatchObject({ ok: false });
      const challenged = daemon.registry.clientFor("demo", true);
      vi.spyOn(challenged, "getStatus").mockReturnValue(status);

      await signIn("mcp weather:read");
      expect(await connect("mcp weather:read")).toMatchObject({ ok: true });

      expect(daemon.registry.clientFor("demo", true)).not.toBe(challenged);
      expect(await call("get_temp")).toMatchObject({ ok: true });
    },
  );

  it("leaves the connection usable for what its token does cover", async () => {
    await signIn("mcp");
    await connect("mcp");
    expect(await call("get_temp")).toMatchObject({ ok: false });
    expect(await call("echo")).toMatchObject({ ok: true });
  });

  it("asks for a new sign-in when the token itself was refused", async () => {
    await signIn("mcp");
    await connect("mcp");
    failNextCall(
      new AuthRecoveryRequiredError(new URL("https://as.example/authorize"), {
        reason: "token_expired",
        raw: { httpStatus: 401 },
      }),
    );

    expect(await call("echo")).toMatchObject({
      ok: false,
      error: {
        code: "auth_required",
        exitCode: EXIT_CODES.AUTH_REQUIRED,
        status: 401,
        message:
          "Connection 'demo' needs re-authentication — the server refused its " +
          "credentials (token_expired). To sign in again, run:\n" +
          `  mcpdo connect demo --config ${quoteShellArg("/etc/my servers.json")}`,
      },
    });
  });

  it("leaves a rejected enterprise token its own code", async () => {
    await signIn("mcp");
    await connect("mcp");
    failNextCall(
      new AccessTokenRejectedError({
        reason: "invalid_token",
        raw: { httpStatus: 401 },
      }),
    );
    const response = await call("echo");
    expect(response).toMatchObject({
      ok: false,
      error: { code: "token_rejected", exitCode: EXIT_CODES.AUTH_REQUIRED },
    });
    expect(JSON.stringify(response)).not.toContain("mcpdo connect");
  });

  describe("midSessionAuthError", () => {
    beforeEach(async () => {
      await signIn("mcp");
      await connect("mcp");
    });

    const messageFor = (challenge: AuthChallenge): string | undefined =>
      daemon.registry.midSessionAuthError(
        daemon.registry.clientFor("demo", true),
        // Wrapped, as core wraps a failed subscribe.
        new Error("Failed to subscribe to resource", {
          cause: new AuthChallengeError(challenge, 403),
        }),
      )?.message;

    it("names every missing scope, through a wrapped challenge", () => {
      expect(
        messageFor({
          reason: "insufficient_scope",
          requiredScopes: ["a", "b"],
        }),
      ).toContain(
        "This operation needs additional scopes: a, b. Add them to oauth.scopes in",
      );
      expect(
        messageFor({ reason: "insufficient_scope", requiredScopes: ["a"] }),
      ).toContain("scope: a. Add it to oauth.scopes in");
    });

    it("says so when the server named no scope", () => {
      expect(messageFor({ reason: "insufficient_scope" })).toContain(
        "This operation needs additional OAuth scopes the server did not name. " +
          "Add them to oauth.scopes in the server's catalog entry",
      );
    });

    it("leaves other errors, and connections since replaced, alone", async () => {
      const client = daemon.registry.clientFor("demo", true);
      expect(
        daemon.registry.midSessionAuthError(client, new Error("boom")),
      ).toBeUndefined();
      await connect("mcp");
      expect(
        daemon.registry.midSessionAuthError(
          client,
          new AuthChallengeError({ reason: "insufficient_scope" }, 403),
        ),
      ).toBeUndefined();
    });
  });

  // An `events/stream` opens its request after the stream op has answered, so
  // its challenge arrives as the last line and not as an error (#3293).
  describe("an events/stream", () => {
    type Line = Record<string, unknown>;

    beforeEach(() => startEventsServer(false));

    async function startEventsServer(supportRefreshTokens: boolean) {
      await server.stop();
      server = new TestServerHttp({
        serverInfo: { name: "events-auth", version: "1.0.0" },
        serverType: "streamable-http",
        modern: {},
        events: {
          requiredScopes: { [EVENT_TYPE_NAMES.allModes]: ["events:read"] },
        },
        ...createOAuthTestServerConfig({
          requireAuth: true,
          supportRefreshTokens,
          supportDCR: true,
        }),
      });
      const origin = `http://localhost:${await server.start()}`;
      await waitForOAuthWellKnown(origin);
      serverConfig = { type: "streamable-http", url: `${origin}/mcp` };
    }

    async function streamToEnd(
      beforeOpen?: () => Promise<void>,
      onLine?: (line: Line) => void,
    ) {
      const opened = await daemon.handleOutcome({
        id: "stream",
        op: "stream",
        params: {
          name: "demo",
          method: "events/stream",
          eventName: EVENT_TYPE_NAMES.allModes,
        },
      });
      expect(opened.response).toMatchObject({ ok: true });
      await beforeOpen?.();
      const lines: Line[] = [];
      let stop = (): void => {};
      await new Promise<void>((resolve) => {
        stop = opened.startStream!((line) => {
          lines.push(line as Line);
          onLine?.(line as Line);
        }, resolve);
      });
      stop();
      return lines;
    }

    it("ends naming the missing scope and the way to add it", async () => {
      await signIn("mcp");
      expect(await connect("mcp", "modern")).toMatchObject({ ok: true });

      const lines = await streamToEnd();
      expect(lines.map((line) => line.type)).toEqual([
        "subscribed",
        "terminated",
      ]);
      expect(lines[1]).toMatchObject({
        reason: "auth_required",
        error: {
          code: 403,
          message:
            "This operation needs additional scope: events:read. " +
            'Set oauth.scopes to "mcp events:read" in the server\'s catalog ' +
            "entry, then run:\n  mcpdo connect demo --config " +
            `${quoteShellArg("/etc/my servers.json")} --relogin`,
          data: {
            reason: "insufficient_scope",
            requiredScopes: ["events:read"],
          },
        },
      });
    });

    it("ends asking for a new sign-in when the token is refused", async () => {
      await signIn("mcp events:read");
      await connect("mcp events:read", "modern");

      const lines = await streamToEnd(async () => {
        const client = daemon.registry.clientFor("demo", true);
        invalidateAccessToken((await client.getOAuthTokens())!.access_token);
      });
      expect(lines.at(-1)).toMatchObject({
        type: "terminated",
        reason: "auth_required",
        error: {
          code: 401,
          message: expect.stringContaining("mcpdo connect demo"),
        },
      });
    });

    it("still ends at once when the connection fails for another reason", async () => {
      await signIn("mcp events:read");
      await connect("mcp events:read", "modern");
      const client = daemon.registry.clientFor("demo", true);

      const lines = await streamToEnd(undefined, (line) => {
        if (line.type !== "subscribed") return;
        // A transport error flips the status, then reports itself.
        queueMicrotask(() => {
          client.dispatchTypedEvent("statusChange", "error");
          client.dispatchTypedEvent("error", new Error("socket hang up"));
        });
      });
      expect(lines.map((line) => line.type)).toEqual(["subscribed"]);
    });

    it("ends an accepted stream when another request's token is refused", async () => {
      await signIn("mcp events:read");
      await connect("mcp events:read", "modern");
      const client = daemon.registry.clientFor("demo", true);
      const { access_token } = (await client.getOAuthTokens())!;

      let listed: Promise<unknown> | undefined;
      const lines = await streamToEnd(undefined, (line) => {
        if (line.type !== "active") return;
        invalidateAccessToken(access_token);
        listed = daemon.handle({
          id: "list",
          op: "rpc",
          params: { name: "demo", method: "tools/list" },
        });
      });
      expect(lines.map((line) => line.type)).toEqual(["subscribed", "active"]);
      expect(await listed).toMatchObject({
        ok: false,
        error: { code: "auth_required" },
      });
    });

    it("carries on when another request's refused token is refreshed (#3317)", async () => {
      await startEventsServer(true);
      await signIn("mcp events:read");
      await connect("mcp events:read", "modern");
      const client = daemon.registry.clientFor("demo", true);
      const emit = () =>
        daemon.handle({
          id: "emit",
          op: "rpc",
          params: {
            name: "demo",
            method: "tools/call",
            toolName: "emit_event",
            toolArg: { name: EVENT_TYPE_NAMES.allModes },
          },
        });

      const results: Promise<unknown>[] = [];
      // One occurrence on the token the stream opened with, one on the
      // refreshed token, and then the connection goes away.
      const steps = [
        emit,
        async () => {
          invalidateAccessToken((await client.getOAuthTokens())!.access_token);
          return emit();
        },
        async () => {
          // An occurrence can outrun the answer to the call that emitted it.
          await Promise.all(results.slice(0, 2));
          await daemon.registry.disconnect("demo", false);
        },
      ];
      const lines = await streamToEnd(undefined, (line) => {
        if (line.type === "subscribed") return;
        const step = steps.shift();
        if (step) results.push(step());
      });
      expect((await Promise.all(results)).slice(0, 2)).toEqual([
        expect.objectContaining({ ok: true }),
        expect.objectContaining({ ok: true }),
      ]);
      expect(lines.map((line) => line.type)).toEqual([
        "subscribed",
        "active",
        "event",
        "event",
      ]);
    });
  });

  it("tells tools/call with no tool name to pass the positional one", async () => {
    await signIn("mcp");
    await connect("mcp");
    const response = await daemon.handle({
      id: "call",
      op: "rpc",
      params: { name: "demo", method: "tools/call" },
    });
    expect(response).toMatchObject({
      ok: false,
      error: { code: "usage", exitCode: EXIT_CODES.USAGE },
    });
    const message = response.ok ? "" : response.error.message;
    expect(message).toContain("mcpdo tools/call <tool>");
    expect(message).not.toContain("--tool-name");
  });
});
