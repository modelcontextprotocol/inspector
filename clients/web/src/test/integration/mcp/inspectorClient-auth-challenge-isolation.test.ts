/**
 * One request's auth challenge must not touch the others on the session
 * (#3323), over both ways the Inspector reaches a server: directly (TUI, CLIs)
 * and through the web backend.
 *
 * The tools count their own runs at the server, because the failure this
 * guards against is invisible to the client: a healthy call handed another
 * request's challenge was sent again after the refresh, ran twice, and still
 * returned one successful result.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { serve } from "@hono/node-server";
import type { ServerType } from "@hono/node-server";
import type { JSONRPCMessage, Tool } from "@modelcontextprotocol/client";
import { InspectorClient } from "@inspector/core/mcp/inspectorClient.js";
import { createTransportNode } from "@inspector/core/mcp/node/transport.js";
import { createRemoteTransport } from "@inspector/core/mcp/remote/createRemoteTransport.js";
import { RemoteClientTransport } from "@inspector/core/mcp/remote/remoteClientTransport.js";
import { createRemoteFetch } from "@inspector/core/mcp/remote/createRemoteFetch.js";
import { createRemoteApp } from "@inspector/core/mcp/remote/node/server.js";
import {
  eraToVersionNegotiation,
  type InspectorClientEnvironment,
} from "@inspector/core/mcp/types.js";
import {
  type AuthChallenge,
  AuthRecoveryRequiredError,
} from "@inspector/core/auth/challenge.js";
import { NodeOAuthStorage } from "@inspector/core/auth/node/storage-node.js";
import { ConsoleNavigation } from "@inspector/core/auth/providers.js";
import {
  clearOAuthTestData,
  createOAuthTestServerConfig,
  invalidateAccessToken,
  TestServerHttp,
  waitForOAuthWellKnown,
  type ToolDefinition,
} from "@modelcontextprotocol/inspector-test-server";
import {
  completeOAuthAuthorization,
  createOAuthClientConfig,
} from "../helpers/oauth-client-fixtures.js";
import { closeHarnessServer } from "./remote/harnessTeardown.js";

const REDIRECT_URL = "http://localhost:3000/oauth/callback";
const CLIENT_ID = "challenge-isolation";
const CLIENT_SECRET = "challenge-isolation-secret";
const WAIT = { timeout: 10_000, interval: 10 };

/** The Inspector's web backend on an ephemeral port. */
async function startBackend() {
  const { app, authToken } = createRemoteApp({
    initialConfig: { defaultEnvironment: {} },
  });
  let server!: ServerType;
  const baseUrl = await new Promise<string>((resolve) => {
    server = serve(
      { fetch: app.fetch, port: 0, hostname: "127.0.0.1" },
      (info) => resolve(`http://127.0.0.1:${info.port}`),
    );
  });
  return { connection: { baseUrl, authToken }, server };
}

describe.each(["direct", "remote"] as const)(
  "an auth challenge leaves other requests alone (%s)",
  (path) => {
    describe.each(["legacy", "modern"] as const)("%s era", (era) => {
      let dir: string;
      let server: TestServerHttp;
      let backend: ServerType | undefined;
      let client: InspectorClient;
      /** How often each tool's handler ran on the server. */
      let runs: Record<string, number>;
      /** Lets every held call finish. */
      let releaseSlow: () => void;
      /** Refresh grants the client sent to the token endpoint. */
      let refreshes: number;
      /** Awaited before each refresh grant goes out. */
      let beforeRefresh: () => Promise<void>;
      let tools: Map<string, Tool>;
      /** Every send the client's transport was given, recovery included. */
      let sends: Promise<unknown>[];

      beforeEach(() => {
        clearOAuthTestData();
        dir = mkdtempSync(join(tmpdir(), "inspector-challenge-isolation-"));
        runs = {};
        refreshes = 0;
        beforeRefresh = async () => {};
        sends = [];
      });

      afterEach(async () => {
        releaseSlow();
        await client.disconnect().catch(() => {});
        await server.stop();
        if (backend) await closeHarnessServer(backend);
        backend = undefined;
        rmSync(dir, { recursive: true, force: true });
      });

      async function environment(): Promise<
        Pick<InspectorClientEnvironment, "transport" | "fetch">
      > {
        if (path === "direct") return { transport: createTransportNode };
        const { connection, server: started } = await startBackend();
        backend = started;
        return {
          transport: createRemoteTransport(connection),
          fetch: createRemoteFetch(connection),
        };
      }

      function countingTool(
        name: string,
        options: {
          until?: Promise<void>;
          requiredScopes?: string[];
          progress?: boolean;
        } = {},
      ): ToolDefinition {
        return {
          name,
          description: `Counts its runs as ${name}`,
          ...(options.requiredScopes && {
            requiredScopes: options.requiredScopes,
          }),
          handler: async (_params, _context, extra) => {
            runs[name] = (runs[name] ?? 0) + 1;
            if (options.progress) {
              await extra!.sendNotification!({
                method: "notifications/progress",
                params: {
                  progressToken: extra!._meta!.progressToken!,
                  progress: 1,
                },
              });
            }
            await options.until;
            return { content: [{ type: "text", text: `${name} done` }] };
          },
        };
      }

      const call = (name: string) => client.callTool(tools.get(name)!, {});

      async function connect(): Promise<void> {
        const held = new Promise<void>((resolve) => {
          releaseSlow = resolve;
        });
        server = new TestServerHttp({
          serverInfo: { name: "challenge-isolation", version: "1.0.0" },
          serverType: "streamable-http",
          ...(era === "modern" && { modern: {} }),
          tools: [
            countingTool("slow_write", { until: held }),
            countingTool("slow_streaming_write", {
              until: held,
              progress: true,
            }),
            countingTool("write_a"),
            countingTool("write_b"),
            countingTool("scoped_write", { requiredScopes: ["admin:write"] }),
          ],
          ...createOAuthTestServerConfig({
            requireAuth: true,
            supportRefreshTokens: true,
            scopesSupported: ["mcp", "admin:write"],
            staticClients: [
              {
                clientId: CLIENT_ID,
                clientSecret: CLIENT_SECRET,
                redirectUris: [REDIRECT_URL],
              },
            ],
          }),
        });
        const origin = `http://localhost:${await server.start()}`;
        await waitForOAuthWellKnown(origin);
        const oauth = createOAuthClientConfig({
          mode: "static",
          clientId: CLIENT_ID,
          clientSecret: CLIENT_SECRET,
          redirectUrl: REDIRECT_URL,
        });
        const { transport, fetch: baseFetch = globalThis.fetch } =
          await environment();
        client = new InspectorClient(
          { type: "streamable-http", url: `${origin}/mcp` },
          {
            environment: {
              transport: (config, options) => {
                const created = transport(config, options);
                const send = created.transport.send.bind(created.transport);
                created.transport.send = (message, sendOptions) => {
                  const sent = send(message, sendOptions);
                  sends.push(sent);
                  return sent;
                };
                return created;
              },
              fetch: async (input, init) => {
                if (String(init?.body).includes("grant_type=refresh_token")) {
                  refreshes += 1;
                  await beforeRefresh();
                }
                return baseFetch(input, init);
              },
              oauth: {
                storage: new NodeOAuthStorage(join(dir, "oauth.json")),
                navigation: new ConsoleNavigation(),
                redirectUrlProvider: oauth.redirectUrlProvider,
              },
            },
            versionNegotiation: eraToVersionNegotiation(era),
            directAuthRecovery: path === "direct",
            oauth: {
              clientId: CLIENT_ID,
              clientSecret: CLIENT_SECRET,
              scope: "mcp",
            },
          },
        );
        const authUrl = await client.authenticate();
        const { code, iss } = await completeOAuthAuthorization(authUrl!);
        await client.completeOAuthFlow(code, iss);
        if (client.getStatus() !== "connected") await client.connect();
        const listed = await client.listAllTools();
        tools = new Map(listed.tools.map((tool) => [tool.name, tool]));
      }

      async function refuseCurrentToken(): Promise<void> {
        invalidateAccessToken((await client.getOAuthTokens())!.access_token);
      }

      // The server answers a call that has reported progress with an open
      // stream, and a silent one not at all until it finishes. The transport
      // has handed the first over and is still sending the second.
      it.each(["slow_write", "slow_streaming_write"])(
        "runs an in-flight %s once while another request's token is refreshed",
        async (name) => {
          await connect();
          const slow = call(name);
          await vi.waitFor(() => expect(runs[name]).toBe(1), WAIT);

          await refuseCurrentToken();
          expect((await call("write_a")).success).toBe(true);

          releaseSlow();
          expect((await slow).success).toBe(true);
          // A second run can start after the first has already answered, so
          // the count is final only once no send is still being recovered.
          await Promise.allSettled(sends);
          expect(runs).toEqual({ [name]: 1, write_a: 1 });
          expect(refreshes).toBe(1);
        },
      );

      it("recovers two requests refused together with one refresh and one retry each", async () => {
        await connect();
        await refuseCurrentToken();
        let refused = 0;
        client.addEventListener("fetchRequest", (event) => {
          if (event.detail.responseStatus === 401) refused += 1;
        });
        beforeRefresh = () => vi.waitFor(() => expect(refused).toBe(2), WAIT);

        const results = await Promise.all([call("write_a"), call("write_b")]);

        expect(results.map((result) => result.success)).toEqual([true, true]);
        await Promise.allSettled(sends);
        expect(refreshes).toBe(1);
        expect(refused).toBe(2);
        expect(runs).toEqual({ write_a: 1, write_b: 1 });
      });

      it("rejects only the request that needs a wider scope", async () => {
        await connect();
        const slow = call("slow_streaming_write");
        await vi.waitFor(() => expect(runs.slow_streaming_write).toBe(1), WAIT);

        const refusal = await call("scoped_write").catch((err: unknown) => err);
        expect(refusal).toBeInstanceOf(AuthRecoveryRequiredError);
        expect(refusal).toMatchObject({
          authChallenge: {
            reason: "insufficient_scope",
            requiredScopes: ["admin:write"],
          },
        });

        releaseSlow();
        expect((await slow).success).toBe(true);
        await Promise.allSettled(sends);
        expect(runs).toEqual({ slow_streaming_write: 1 });
        expect(client.getStatus()).toBe("connected");
      });
    });
  },
);

/**
 * The standalone SSE stream's GET has no request behind it, so its challenge
 * goes out on the events stream, also while a request is pending. A hand-rolled
 * server, because the stream has to be dropped and then refused mid-call.
 */
describe("an auth challenge to the notification stream (remote)", () => {
  let upstream: Server;
  let backend: ServerType;
  let transport: RemoteClientTransport;

  afterEach(async () => {
    await transport.close();
    await closeHarnessServer(backend);
    await closeHarnessServer(upstream);
  });

  it("is announced without touching a pending request", async () => {
    const streams: ServerResponse[] = [];
    const calls: ServerResponse[] = [];
    const openStream = (res: ServerResponse) => {
      res.writeHead(200, { "Content-Type": "text/event-stream" });
      // Reconnect at once when the stream drops.
      res.write("retry: 1\n\n");
      return res;
    };
    upstream = createServer((req, res) => {
      if (req.method === "GET") {
        if (streams.length === 1) {
          streams.push(
            res.writeHead(401, {
              "WWW-Authenticate": 'Bearer error="invalid_token"',
            }),
          );
          res.end();
          return;
        }
        streams.push(openStream(res));
        return;
      }
      let body = "";
      req.on("data", (chunk) => (body += chunk));
      req.on("end", () => {
        if (req.method === "POST" && JSON.parse(body).method === "tools/call") {
          calls.push(openStream(res));
          return;
        }
        res.writeHead(202).end();
      });
    });
    await new Promise<void>((resolve) =>
      upstream.listen(0, "127.0.0.1", resolve),
    );
    const { port } = upstream.address() as AddressInfo;

    const { connection, server } = await startBackend();
    backend = server;
    const challenges: AuthChallenge[] = [];
    const messages: JSONRPCMessage[] = [];
    transport = new RemoteClientTransport(
      {
        ...connection,
        onAuthChallenge: (challenge) => challenges.push(challenge),
      },
      { type: "streamable-http", url: `http://127.0.0.1:${port}/mcp` },
    );
    transport.onmessage = (message) => {
      messages.push(message);
    };
    await transport.start();
    // What makes the backend's transport open the standalone stream.
    await transport.send({
      jsonrpc: "2.0",
      method: "notifications/initialized",
    });
    await vi.waitFor(() => expect(streams).toHaveLength(1), WAIT);

    const pending = transport.send({
      jsonrpc: "2.0",
      id: 7,
      method: "tools/call",
      params: { name: "slow_write", arguments: {} },
    });
    await vi.waitFor(() => expect(calls).toHaveLength(1), WAIT);
    streams[0]!.end();
    await vi.waitFor(() => expect(challenges).toHaveLength(1), WAIT);
    expect(challenges[0]).toMatchObject({ reason: "invalid_token" });

    const answer = { jsonrpc: "2.0", id: 7, result: { content: [] } };
    calls[0]!.end(`data: ${JSON.stringify(answer)}\n\n`);
    await pending;
    expect(messages).toEqual([answer]);
    expect(calls).toHaveLength(1);
  });
});
