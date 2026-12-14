/**
 * What a running session on a direct transport (TUI, CLIs) still holds once its
 * token has been replaced: by a silent refresh (#3317) and by an interactive
 * sign-in (#3322), on both protocol eras. Events subscriptions across a silent
 * refresh are in `eventSubscriptions.auth.test.ts`.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  clearOAuthTestData,
  createGetTempTool,
  createNumberedResources,
  createOAuthTestServerConfig,
  createUpdateResourceTool,
  EVENT_TYPE_NAMES,
  invalidateAccessToken,
  TestServerHttp,
  waitForOAuthWellKnown,
} from "@modelcontextprotocol/inspector-test-server";
import type { Tool } from "@modelcontextprotocol/client";
import { AuthRecoveryRequiredError } from "@inspector/core/auth/challenge.js";
import type { OAuthCallbackServer } from "@inspector/core/auth/node/oauth-callback-server.js";
import { runRunnerInteractiveOAuth } from "@inspector/core/auth/node/runner-interactive-oauth.js";
import { NodeOAuthStorage } from "@inspector/core/auth/node/storage-node.js";
import { ConsoleNavigation } from "@inspector/core/auth/providers.js";
import { InspectorClient } from "@inspector/core/mcp/inspectorClient.js";
import { createTransportNode } from "@inspector/core/mcp/node/transport.js";
import { EventSubscriptionsState } from "@inspector/core/mcp/state/eventSubscriptionsState.js";
import { ManagedResourcesState } from "@inspector/core/mcp/state/managedResourcesState.js";
import { ManagedToolsState } from "@inspector/core/mcp/state/managedToolsState.js";
import { MessageLogState } from "@inspector/core/mcp/state/messageLogState.js";
import { ResourceSubscriptionsState } from "@inspector/core/mcp/state/resourceSubscriptionsState.js";
import { eraToVersionNegotiation } from "@inspector/core/mcp/types.js";
import {
  completeOAuthAuthorization,
  createOAuthClientConfig,
} from "../helpers/oauth-client-fixtures.js";

const REDIRECT_URL = "http://localhost:3000/oauth/callback";
const CLIENT_ID = "reauth-session";
const CLIENT_SECRET = "reauth-session-secret";
const SCOPE = "weather:read";
const URI = "test://resource_1";
const WAIT = { timeout: 10_000, interval: 20 };

describe.each(["legacy", "modern"] as const)(
  "a running session whose token is replaced (%s era)",
  (era) => {
    let dir: string;
    let server: TestServerHttp;
    let origin: string;
    let client: InspectorClient;
    let log: MessageLogState;
    let toolsState: ManagedToolsState;
    let resources: ResourceSubscriptionsState;
    let events: EventSubscriptionsState;
    let tools: Tool[];
    /** What the authorization server puts in the next access token. */
    let claims: Record<string, unknown>;
    /** Lets the `hold` tool answer. */
    let release: () => void;
    let held: boolean;
    let sessionEvents: string[];
    /** Stands between the clients and the server's MCP endpoint. */
    let onMcpRequest: typeof fetch;

    beforeEach(() => {
      clearOAuthTestData();
      dir = mkdtempSync(join(tmpdir(), "inspector-reauth-session-"));
      claims = { iss: "https://as.example", sub: "alice" };
      held = false;
      sessionEvents = [];
      onMcpRequest = fetch;
    });

    afterEach(async () => {
      release?.();
      events.destroy();
      resources.destroy();
      toolsState.destroy();
      log.destroy();
      await client.disconnect().catch(() => {});
      await server.stop();
      rmSync(dir, { recursive: true, force: true });
    });

    const call = (name: string, args = {}) =>
      client.callTool(tools.find((tool) => tool.name === name)!, args);

    /** A client of the server; all of them share one token store. */
    function newClient(): InspectorClient {
      return new InspectorClient(
        { type: "streamable-http", url: `${origin}/mcp` },
        {
          environment: {
            transport: createTransportNode,
            fetch: (input, init) =>
              String(input).endsWith("/mcp")
                ? onMcpRequest(input, init)
                : fetch(input, init),
            oauth: {
              storage: new NodeOAuthStorage(join(dir, "oauth.json")),
              navigation: new ConsoleNavigation(),
              redirectUrlProvider: createOAuthClientConfig({
                mode: "static",
                clientId: CLIENT_ID,
                clientSecret: CLIENT_SECRET,
                redirectUrl: REDIRECT_URL,
              }).redirectUrlProvider,
            },
          },
          versionNegotiation: eraToVersionNegotiation(era),
          directAuthRecovery: true,
          oauth: {
            clientId: CLIENT_ID,
            clientSecret: CLIENT_SECRET,
            scope: "mcp",
          },
        },
      );
    }

    /** Connect, and give the session something of every kind to lose. */
    async function setup(
      options: { opaqueTokens?: boolean; refreshTokens?: boolean } = {},
    ) {
      const released = new Promise<void>((resolve) => (release = resolve));
      server = new TestServerHttp({
        serverInfo: { name: "reauth-session", version: "1.0.0" },
        serverType: "streamable-http",
        ...(era === "modern" && { modern: {}, events: true }),
        resources: createNumberedResources(1),
        subscriptions: true,
        tools: [
          { ...createGetTempTool(), requiredScopes: [SCOPE] },
          createUpdateResourceTool(),
          {
            name: "hold",
            description: "Answers once released",
            handler: async () => {
              held = true;
              await released;
              return { content: [{ type: "text", text: "held" }] };
            },
          },
        ],
        ...createOAuthTestServerConfig({
          requireAuth: true,
          supportRefreshTokens: options.refreshTokens ?? true,
          scopesSupported: ["mcp", SCOPE],
          staticClients: [
            {
              clientId: CLIENT_ID,
              clientSecret: CLIENT_SECRET,
              redirectUris: [REDIRECT_URL],
            },
          ],
          ...(!options.opaqueTokens && { accessTokenClaims: () => claims }),
        }),
      });
      origin = `http://localhost:${await server.start()}`;
      await waitForOAuthWellKnown(origin);
      client = newClient();
      log = new MessageLogState(client);
      toolsState = new ManagedToolsState(client);
      resources = new ResourceSubscriptionsState(client);
      events = new EventSubscriptionsState(client);
      await signIn((await client.authenticate())!);
      await client.connect();
      await vi.waitFor(
        () => expect(toolsState.getTools().length).toBeGreaterThan(2),
        WAIT,
      );
      tools = toolsState.getTools();

      await client.subscribeToResource(URI);
      if (era === "modern") {
        await vi.waitFor(
          () => expect(resources.getStreamState().active).toBe(true),
          WAIT,
        );
        const types = (await client.listAllEvents()).events;
        // Push with no replay, so a dropped stream cannot hide.
        const { id } = events.subscribe(
          types.find((type) => type.name === EVENT_TYPE_NAMES.pushOnly)!,
          { mode: "push" },
        );
        await vi.waitFor(
          () => expect(events.getSubscription(id)?.status).toBe("active"),
          WAIT,
        );
      }
      const inFlight = call("hold");
      inFlight.catch(() => {});
      await vi.waitFor(() => expect(held).toBe(true), WAIT);
      for (const type of ["statusChange", "disconnect", "connect"] as const)
        client.addEventListener(type, () => sessionEvents.push(type));
      return { inFlight, logged: log.getMessages() };
    }

    async function signIn(authorizationUrl: URL, as = client) {
      const { code, iss } = await completeOAuthAuthorization(authorizationUrl);
      await as.completeOAuthFlow(code, iss);
    }

    /** Call the tool the token lacks a scope for. */
    async function refusedForScope(): Promise<AuthRecoveryRequiredError> {
      const error: unknown = await call("get_temp", { city: "Paris" }).then(
        () => undefined,
        (reason: unknown) => reason,
      );
      expect(error).toBeInstanceOf(AuthRecoveryRequiredError);
      return error as AuthRecoveryRequiredError;
    }

    async function expectSessionKept({
      inFlight,
      logged,
    }: Awaited<ReturnType<typeof setup>>) {
      expect(sessionEvents).toEqual([]);
      const messages = log.getMessages();
      expect(messages.slice(0, logged.length)).toEqual(logged);

      const [before] = resources.getSubscriptions();
      expect(before).toMatchObject({ resource: { uri: URI } });
      expect(before!.lastUpdated).toBeUndefined();
      if (era === "modern") {
        // A modern tool call has no session to reach the stream through.
        server["modernHandler"]!.notify.resourceUpdated(URI);
      } else {
        const updated = await call("update_resource", {
          uri: URI,
          text: "new",
        });
        expect(updated.result?.isError).not.toBe(true);
      }
      await vi.waitFor(
        () =>
          expect(resources.getSubscriptions()[0]?.lastUpdated).toBeDefined(),
        WAIT,
      );

      if (era === "modern") {
        const emit = (await client.listAllTools()).tools.find(
          (tool) => tool.name === "emit_event",
        )!;
        await client.callTool(emit, { name: EVENT_TYPE_NAMES.pushOnly });
        await vi.waitFor(
          () => expect(events.getLog().map((e) => e.kind)).toEqual(["event"]),
          WAIT,
        );
      }

      release();
      await expect(inFlight).resolves.toMatchObject({ success: true });
    }

    async function expectReconnected({
      inFlight,
    }: Awaited<ReturnType<typeof setup>>) {
      expect(sessionEvents).toContain("disconnect");
      expect(client.getStatus()).toBe("connected");
      expect(resources.getSubscriptions()).toEqual([]);
      expect(events.getSubscriptions()).toEqual([]);
      const outcome = await inFlight.then(
        (result) => result.success,
        () => false,
      );
      expect(outcome).toBe(false);
    }

    it("keeps everything across a silent refresh", async () => {
      const held = await setup();
      const stale = (await client.getOAuthTokens())!.access_token;
      invalidateAccessToken(stale);

      await client.listTools();

      expect((await client.getOAuthTokens())!.access_token).not.toBe(stale);
      await expectSessionKept(held);
    });

    it("keeps everything across a step-up by the same user, and reloads the lists", async () => {
      const held = await setup();
      const { authorizationUrl } = await refusedForScope();
      const reloaded = vi.fn();
      toolsState.addEventListener("toolsChange", reloaded);

      await signIn(authorizationUrl);

      await vi.waitFor(() => expect(reloaded).toHaveBeenCalled(), WAIT);
      await expect(call("get_temp", { city: "Paris" })).resolves.toMatchObject({
        success: true,
      });
      await expectSessionKept(held);
    });

    it.each([
      { what: "another user's", next: { sub: "bob" } },
      { what: "another client's", next: { client_id: "someone-else" } },
      { what: "another issuer's", next: { iss: "https://other.example" } },
      { what: "nobody's in particular", next: { sub: undefined } },
    ])("reconnects when the new token is $what", async ({ next }) => {
      const held = await setup();
      const { authorizationUrl } = await refusedForScope();
      claims = { ...claims, ...next };

      await signIn(authorizationUrl);

      await expectReconnected(held);
    });

    it("reconnects when another client had already switched the stored user", async () => {
      // Without refresh tokens, so the other client has to ask for a sign-in.
      const held = await setup({ refreshTokens: false });
      const alices = (await client.getOAuthTokens())!.access_token;
      claims = { ...claims, sub: "bob" };
      const other = newClient();
      await signIn((await other.authenticate())!, other);
      expect((await client.getOAuthTokens())!.access_token).not.toBe(alices);

      // Bob's token before and after, on the session Alice's opened.
      await signIn((await refusedForScope()).authorizationUrl);

      await expectReconnected(held);
    });

    it("reconnects when the stored user changed during the handshake", async () => {
      let switched = false;
      onMcpRequest = async (input, init) => {
        const response = await fetch(input, init);
        if (!switched && response.ok) {
          switched = true;
          claims = { ...claims, sub: "bob" };
          const other = newClient();
          await signIn((await other.authenticate())!, other);
        }
        return response;
      };
      // Slower than the switch, should the handshake not wait for it.
      const getTokens = vi.spyOn(InspectorClient.prototype, "getOAuthTokens");
      getTokens.mockImplementationOnce(async function (this: InspectorClient) {
        await new Promise((resolve) => setTimeout(resolve, 300));
        return this.getOAuthTokens();
      });
      const held = await setup({ refreshTokens: false });
      getTokens.mockRestore();
      expect(switched).toBe(true);

      await signIn((await refusedForScope()).authorizationUrl);

      await expectReconnected(held);
    });

    it("retries a request the old token was refused for only after the sign-in", async () => {
      const held = await setup({ refreshTokens: false });
      const { authorizationUrl } = await refusedForScope();
      let refuse!: () => void;
      const signedIn = new Promise<void>((resolve) => (refuse = resolve));
      let caught = false;
      onMcpRequest = async (input, init) => {
        if (caught || !String(init?.body).includes('"tools/list"'))
          return fetch(input, init);
        caught = true;
        await signedIn;
        return new Response(null, {
          status: 401,
          headers: { "WWW-Authenticate": 'Bearer error="invalid_token"' },
        });
      };
      const listed = client.listTools();
      await vi.waitFor(() => expect(caught).toBe(true), WAIT);

      await signIn(authorizationUrl);
      refuse();

      expect((await listed).tools.length).toBeGreaterThan(0);
      await expectSessionKept(held);
    });

    // A modern server has no session to tie to a token.
    it.runIf(era === "legacy")(
      "reconnects once, with no further sign-in, when the server ties the session to its first token",
      async () => {
        const firstToken = new Map<string, string | null>();
        onMcpRequest = async (input, init) => {
          const headers = new Headers(init?.headers);
          const session = headers.get("mcp-session-id");
          const token = headers.get("authorization");
          if (session && init?.method === "POST") {
            if (!firstToken.has(session)) firstToken.set(session, token);
            if (firstToken.get(session) !== token)
              return new Response(null, {
                status: 401,
                headers: { "WWW-Authenticate": 'Bearer error="invalid_token"' },
              });
          }
          return fetch(input, init);
        };
        await setup({ refreshTokens: false });
        // So that more than one reload is refused.
        const resourcesState = new ManagedResourcesState(client);
        const signInAsked = vi.fn();
        client.addEventListener("oauthAuthorizationRequired", signInAsked);
        const { authorizationUrl } = await refusedForScope();
        signInAsked.mockClear();

        await signIn(authorizationUrl);
        await vi.waitFor(
          () => expect(sessionEvents).toContain("connect"),
          WAIT,
        );
        await vi.waitFor(
          () => expect(resourcesState.getResources()).toHaveLength(1),
          WAIT,
        );

        await expect(
          call("get_temp", { city: "Paris" }),
        ).resolves.toMatchObject({ success: true });
        expect(sessionEvents.filter((e) => e === "connect")).toHaveLength(1);
        expect(signInAsked).not.toHaveBeenCalled();
        resourcesState.destroy();
      },
    );

    it("reconnects when the tokens do not say whose they are", async () => {
      const held = await setup({ opaqueTokens: true });
      const { authorizationUrl } = await refusedForScope();

      await signIn(authorizationUrl);

      await expectReconnected(held);
    });

    it("keeps everything when the sign-in is cancelled", async () => {
      const held = await setup();
      const { authorizationUrl, authChallenge } = await refusedForScope();

      await expect(
        runRunnerInteractiveOAuth({
          client,
          redirectUrlProvider: { redirectUrl: REDIRECT_URL },
          callbackListen: { hostname: "localhost", port: 0, pathname: "/" },
          authorizationUrl,
          authChallenge,
          createCallbackServer: () =>
            ({
              start: async (options) => {
                // The browser comes back with the user's refusal.
                setTimeout(
                  () =>
                    options?.onError?.({
                      error: "access_denied",
                      source: "redirect",
                    }),
                  0,
                );
                return { port: 0, redirectUrl: REDIRECT_URL };
              },
              stop: async () => {},
            }) as OAuthCallbackServer,
        }),
      ).rejects.toThrow("access_denied");

      await expectSessionKept(held);
    });

    it("keeps everything when the sign-in fails", async () => {
      const held = await setup();
      await refusedForScope();

      await expect(
        client.completeOAuthFlow("not-a-code", undefined),
      ).rejects.toThrow();

      await expectSessionKept(held);
    });
  },
);
