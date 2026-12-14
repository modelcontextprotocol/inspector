import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { serve } from "@hono/node-server";
import type { ServerType } from "@hono/node-server";
import { InspectorClient } from "@inspector/core/mcp/inspectorClient.js";
import { createTransportNode } from "@inspector/core/mcp/node/transport.js";
import { createRemoteTransport } from "@inspector/core/mcp/remote/createRemoteTransport.js";
import { createRemoteFetch } from "@inspector/core/mcp/remote/createRemoteFetch.js";
import { createRemoteApp } from "@inspector/core/mcp/remote/node/server.js";
import {
  eraToVersionNegotiation,
  type InspectorClientEnvironment,
} from "@inspector/core/mcp/types.js";
import {
  EventSubscriptionsState,
  type EventSubscribeOptions,
} from "@inspector/core/mcp/state/eventSubscriptionsState.js";
import { NodeOAuthStorage } from "@inspector/core/auth/node/storage-node.js";
import { ConsoleNavigation } from "@inspector/core/auth/providers.js";
import {
  clearOAuthTestData,
  createOAuthTestServerConfig,
  EVENT_TYPE_NAMES,
  invalidateAccessToken,
  TestServerHttp,
  waitForOAuthWellKnown,
} from "@modelcontextprotocol/inspector-test-server";
import {
  completeOAuthAuthorization,
  createOAuthClientConfig,
} from "../helpers/oauth-client-fixtures.js";

/**
 * An Events subscription whose requests the server answers with an auth
 * challenge (#3293), over both ways the Inspector reaches a server: directly
 * (TUI, CLIs) and through the web backend. Every delivery mode must end the
 * subscription instead of retrying, and announce the sign-in it needs the way
 * any other challenge with no waiting caller is announced.
 */

const REDIRECT_URL = "http://localhost:3000/oauth/callback";
const CLIENT_ID = "events-auth";
const CLIENT_SECRET = "events-auth-secret";
const SCOPE = "events:read";
const WAIT = { timeout: 10_000, interval: 20 };

const MODES: EventSubscribeOptions[] = [
  { mode: "push" },
  { mode: "poll" },
  { mode: "webhook", webhook: { url: "https://hooks.example.com/mcp" } },
];

describe.each(["direct", "remote"] as const)(
  "an auth challenge to an Events subscription (%s)",
  (path) => {
    let dir: string;
    let server: TestServerHttp;
    let backend: ServerType | undefined;
    let client: InspectorClient;
    let state: EventSubscriptionsState;

    beforeEach(() => {
      clearOAuthTestData();
      dir = mkdtempSync(join(tmpdir(), "inspector-events-auth-"));
    });

    afterEach(async () => {
      state.destroy();
      await client.disconnect().catch(() => {});
      await server.stop();
      // The client's pooled sockets would otherwise hold `close` open.
      if (backend && "closeAllConnections" in backend)
        backend.closeAllConnections();
      await new Promise<void>((resolve) =>
        backend ? backend.close(() => resolve()) : resolve(),
      );
      backend = undefined;
      rmSync(dir, { recursive: true, force: true });
    });

    async function environment(): Promise<
      Pick<InspectorClientEnvironment, "transport" | "fetch">
    > {
      if (path === "direct") return { transport: createTransportNode };
      const { app, authToken } = createRemoteApp({
        initialConfig: { defaultEnvironment: {} },
      });
      const baseUrl = await new Promise<string>((resolve) => {
        backend = serve(
          { fetch: app.fetch, port: 0, hostname: "127.0.0.1" },
          (info) => resolve(`http://127.0.0.1:${info.port}`),
        );
      });
      return {
        transport: createRemoteTransport({ baseUrl, authToken }),
        fetch: createRemoteFetch({ baseUrl, authToken }),
      };
    }

    /** Connect with a token granted `scope`, and subscribe-ready state. */
    async function setup(options: {
      requiredScopes: boolean;
      refreshTokens?: boolean;
    }) {
      server = new TestServerHttp({
        serverInfo: { name: "events-auth", version: "1.0.0" },
        serverType: "streamable-http",
        modern: {},
        events: options.requiredScopes
          ? { requiredScopes: { [EVENT_TYPE_NAMES.allModes]: [SCOPE] } }
          : true,
        ...createOAuthTestServerConfig({
          requireAuth: true,
          supportRefreshTokens: options.refreshTokens ?? false,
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
      client = new InspectorClient(
        { type: "streamable-http", url: `${origin}/mcp` },
        {
          environment: {
            ...(await environment()),
            oauth: {
              storage: new NodeOAuthStorage(join(dir, "oauth.json")),
              navigation: new ConsoleNavigation(),
              redirectUrlProvider: oauth.redirectUrlProvider,
            },
          },
          versionNegotiation: eraToVersionNegotiation("modern"),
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
      state = new EventSubscriptionsState(client, {
        pollFloorMs: 20,
        reconnectJitterMs: 5,
        maxReconnectDelayMs: 5,
      });
      const { events } = await client.listAllEvents();
      return events.find((e) => e.name === EVENT_TYPE_NAMES.allModes)!;
    }

    it.each(MODES)(
      "ends a $mode subscription whose token lacks a scope",
      async (options) => {
        const eventType = await setup({ requiredScopes: true });
        const interactive = vi.fn();
        client.addEventListener("authChallengeInteractive", interactive);

        const { id } = state.subscribe(eventType, options);
        await vi.waitFor(
          () => expect(state.getSubscription(id)?.status).toBe("terminated"),
          WAIT,
        );

        const ended = state.getSubscription(id)!;
        expect(ended.counts.reconnects).toBe(0);
        expect(ended.termination).toMatchObject({
          reason: "auth_required",
          relist: "skipped",
          canResubscribe: true,
          error: {
            code: 403,
            message: "This operation needs additional scope: events:read.",
          },
        });
        expect(state.getLog(id).map((entry) => entry.kind)).toEqual([
          "terminated",
        ]);
        expect(interactive).toHaveBeenCalledTimes(1);
        expect(interactive.mock.calls[0]![0].detail).toMatchObject({
          challenge: {
            reason: "insufficient_scope",
            requiredScopes: [SCOPE],
          },
          authorizationUrl: expect.any(URL),
        });
      },
    );

    it("ends a poll subscription whose token is revoked and cannot be refreshed", async () => {
      const eventType = await setup({ requiredScopes: false });
      const { id } = state.subscribe(eventType, { mode: "poll" });
      await vi.waitFor(
        () => expect(state.getSubscription(id)?.status).toBe("active"),
        WAIT,
      );
      invalidateAccessToken((await client.getOAuthTokens())!.access_token);

      await vi.waitFor(
        () => expect(state.getSubscription(id)?.status).toBe("terminated"),
        WAIT,
      );
      expect(state.getSubscription(id)?.termination).toMatchObject({
        reason: "auth_required",
        canResubscribe: true,
        error: { code: 401 },
      });
    });

    // #3317: the direct path used to reconnect to present the refreshed token,
    // which dropped every subscription and the log without a word.
    it("keeps subscriptions, cursors and log across a silent refresh", async () => {
      await setup({ requiredScopes: false, refreshTokens: true });
      const { events } = await client.listAllEvents();
      const typeNamed = (name: string) => events.find((e) => e.name === name)!;
      const { tools } = await client.listAllTools();
      const emit = async (name: string) => {
        const result = await client.callTool(
          tools.find((t) => t.name === "emit_event")!,
          { name },
        );
        expect(result.success).toBe(true);
      };
      // `pushOnly` has no replay: an occurrence missed while a stream is down
      // is gone, so this one holds only if the stream was never dropped.
      const ids = [
        [EVENT_TYPE_NAMES.allModes, "push"] as const,
        [EVENT_TYPE_NAMES.pushOnly, "push"] as const,
        [EVENT_TYPE_NAMES.allModes, "poll"] as const,
      ].map(([name, mode]) => state.subscribe(typeNamed(name), { mode }).id);
      const eventCounts = () =>
        ids.map((id) => state.getSubscription(id)?.counts.events);
      await vi.waitFor(() => {
        for (const id of ids)
          expect(state.getSubscription(id)?.status).toBe("active");
      }, WAIT);
      await emit(EVENT_TYPE_NAMES.allModes);
      await emit(EVENT_TYPE_NAMES.pushOnly);
      await vi.waitFor(() => expect(eventCounts()).toEqual([1, 1, 1]), WAIT);

      const statuses: string[] = [];
      client.addEventListener("statusChange", (e) => statuses.push(e.detail));
      const disconnected = vi.fn();
      client.addEventListener("disconnect", disconnected);
      const stale = (await client.getOAuthTokens())!.access_token;
      invalidateAccessToken(stale);
      await emit(EVENT_TYPE_NAMES.allModes);
      await emit(EVENT_TYPE_NAMES.pushOnly);

      await vi.waitFor(() => expect(eventCounts()).toEqual([2, 2, 2]), WAIT);
      expect((await client.getOAuthTokens())!.access_token).not.toBe(stale);
      for (const id of ids) {
        expect(state.getSubscription(id)).toMatchObject({
          status: "active",
          counts: { gaps: 0, errors: 0, reconnects: 0 },
        });
        // Through the web backend the streams are asked for twice (#3323).
        if (path === "direct")
          expect(state.getSubscription(id)!.counts.duplicates).toBe(0);
        expect(state.getLog(id).map((e) => e.kind)).toEqual(["event", "event"]);
      }
      expect(statuses).toEqual([]);
      expect(disconnected).not.toHaveBeenCalled();

      // A deliberate disconnect is still the end of them.
      await client.disconnect();
      expect(state.getSubscriptions()).toEqual([]);
      expect(state.getLog()).toEqual([]);
    });
  },
);
