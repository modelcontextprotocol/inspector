import { auth } from "@modelcontextprotocol/sdk/client/auth.js";
import {
  DebugInspectorOAuthClientProvider,
  InspectorOAuthClientProvider,
  saveClientInformationToSessionStorage,
} from "../auth";
import { AuthDebuggerState, EMPTY_DEBUGGER_STATE } from "../auth-types";
import { OAuthStateMachine } from "../oauth-state-machine";

// ESM-only, so Jest cannot resolve it from the SDK's CJS build.
jest.mock(
  "pkce-challenge",
  () => ({
    __esModule: true,
    default: async () => ({
      code_verifier: "verifier",
      code_challenge: "challenge",
    }),
  }),
  { virtual: true },
);

const SERVER = "https://mcp.example.com/mcp";
const AS_A = "https://as-a.example.com/";
const AS_B = "https://as-b.example.com/";
const SECRET = "configured-secret";
const CONFIGURED = { client_id: "configured-id", client_secret: SECRET };

/** An MCP server whose advertised authorization server can be switched. */
function fakeNetwork() {
  const net = { as: AS_A, sent: [] as { url: string; text: string }[] };
  const json = (body: unknown, status = 200) =>
    ({
      ok: status < 400,
      status,
      headers: new Headers({ "content-type": "application/json" }),
      json: async () => body,
      text: async () => JSON.stringify(body),
      body: { cancel: async () => undefined },
    }) as unknown as Response; // jsdom has no Response; the SDK reads only these members
  const fetchFn = (async (input: string | URL, init?: RequestInit) => {
    const url = String(input);
    const headers = JSON.stringify([
      ...new Headers(init?.headers as HeadersInit).entries(),
    ]);
    net.sent.push({ url, text: `${headers} ${String(init?.body ?? "")}` });
    if (url.includes("oauth-protected-resource")) {
      return json({ resource: SERVER, authorization_servers: [net.as] });
    }
    const origin = `${new URL(url).origin}/`;
    if (url.includes("/.well-known/")) {
      return json({
        issuer: origin,
        authorization_endpoint: `${origin}authorize`,
        token_endpoint: `${origin}token`,
        registration_endpoint: `${origin}register`,
        response_types_supported: ["code"],
        code_challenge_methods_supported: ["S256"],
        token_endpoint_auth_methods_supported: ["client_secret_post"],
      });
    }
    if (url.endsWith("/register")) {
      return json({
        client_id: `registered-at-${origin}`,
        client_secret: `secret-from-${origin}`,
        redirect_uris: ["http://localhost/oauth/callback"],
      });
    }
    return json({
      access_token: "at",
      token_type: "Bearer",
      refresh_token: `refresh-from-${origin}`,
    });
  }) as typeof fetch;
  const sentTo = (as: string) =>
    net.sent
      .filter((r) => r.url.startsWith(as))
      .map((r) => decodeURIComponent(r.text))
      .join("\n");
  return { net, fetchFn, sentTo };
}

class NonNavigatingProvider extends InspectorOAuthClientProvider {
  redirectToAuthorization() {}
}

const configure = (clientInformation = CONFIGURED) =>
  saveClientInformationToSessionStorage({
    serverUrl: SERVER,
    clientInformation,
    isPreregistered: true,
  });

/** Drives the debugger through one step, or to completion. */
async function runDebugger(
  fetchFn: typeof fetch,
  { until }: { until?: AuthDebuggerState["oauthStep"] } = {},
  start: Partial<AuthDebuggerState> = {},
) {
  let state: AuthDebuggerState = { ...EMPTY_DEBUGGER_STATE, ...start };
  const machine = new OAuthStateMachine(
    SERVER,
    (updates) => {
      state = { ...state, ...updates };
    },
    fetchFn,
  );
  while (state.oauthStep !== "complete" && state.oauthStep !== until) {
    if (state.oauthStep === "authorization_code") {
      state = { ...state, authorizationCode: "code" };
    }
    await machine.executeStep(state);
  }
  return state;
}

describe("OAuth issuer binding (#3269)", () => {
  beforeEach(() => sessionStorage.clear());

  describe("connection flow, preregistered client", () => {
    async function connectToA() {
      const network = fakeNetwork();
      configure();
      const provider = new NonNavigatingProvider(SERVER);
      const options = { serverUrl: SERVER, fetchFn: network.fetchFn };
      await auth(provider, options);
      await auth(provider, { ...options, authorizationCode: "code" });
      return { ...network, provider, options };
    }

    it("binds the configured credentials to the server that accepted them", async () => {
      const { provider, sentTo } = await connectToA();
      expect(sentTo(AS_A)).toContain(SECRET);
      expect(await provider.clientInformation()).toEqual({
        ...CONFIGURED,
        issuer: AS_A,
      });
    });

    it("never sends the secret or refresh token to another authorization server", async () => {
      const { provider, options, net, sentTo } = await connectToA();
      configure(); // the connection hook rewrites the settings on every mount
      net.as = AS_B;
      await auth(provider, options).catch(() => undefined);
      await expect(
        auth(provider, { ...options, authorizationCode: "code-2" }),
      ).rejects.toThrow();
      expect(sentTo(AS_B)).not.toBe("");
      expect(sentTo(AS_B)).not.toContain(SECRET);
      expect(sentTo(AS_B)).not.toContain("refresh-from-");
    });

    it("drops the binding when the configured secret changes", async () => {
      const { provider } = await connectToA();
      const changed = { ...CONFIGURED, client_secret: "rotated" };
      configure(changed);
      expect(await provider.clientInformation()).toEqual(changed);
    });
  });

  describe("OAuth debugger", () => {
    const provider = () => new DebugInspectorOAuthClientProvider(SERVER);

    it("binds preregistered credentials and tokens on completion", async () => {
      const { fetchFn } = fakeNetwork();
      configure();
      await runDebugger(fetchFn);
      expect((await provider().clientInformation())?.issuer).toBe(AS_A);
      expect((await provider().tokens())?.issuer).toBe(AS_A);
    });

    it("refuses preregistered credentials bound to another server", async () => {
      const { net, fetchFn, sentTo } = fakeNetwork();
      configure();
      await runDebugger(fetchFn);
      net.as = AS_B;
      await expect(runDebugger(fetchFn)).rejects.toThrow(
        /bound to authorization server https:\/\/as-a/,
      );
      expect(sentTo(AS_B)).not.toContain(SECRET);
    });

    it("registers again rather than reusing another server's registration", async () => {
      const { net, fetchFn, sentTo } = fakeNetwork();
      await runDebugger(fetchFn);
      net.as = AS_B;
      const state = await runDebugger(fetchFn);
      expect(state.oauthClientInfo?.client_id).toBe(`registered-at-${AS_B}`);
      expect(sentTo(AS_B)).not.toContain(`secret-from-${AS_A}`);
    });

    it("resumes a paused flow against its own server, not one discovered since", async () => {
      const { net, fetchFn, sentTo } = fakeNetwork();
      configure();
      await runDebugger(fetchFn);
      const paused = await runDebugger(fetchFn, {
        until: "authorization_code",
      });
      net.as = AS_B;
      await expect(runDebugger(fetchFn)).rejects.toThrow(/bound to/);
      const resumed = await runDebugger(fetchFn, {}, paused);
      expect(resumed.oauthTokens?.refresh_token).toBe(`refresh-from-${AS_A}`);
      expect(sentTo(AS_B)).not.toContain(SECRET);
    });

    it("checks the binding at the token request, on state restored from JSON", async () => {
      const { net, fetchFn, sentTo } = fakeNetwork();
      net.as = AS_B;
      const atB = await runDebugger(fetchFn, { until: "authorization_code" });
      configure({ ...CONFIGURED, issuer: AS_A } as typeof CONFIGURED);
      const restored = JSON.parse(JSON.stringify(atB));
      await expect(
        runDebugger(fetchFn, {}, { ...restored, resource: null }),
      ).rejects.toThrow(/were not sent to https:\/\/as-b/);
      expect(sentTo(AS_B)).not.toContain(SECRET);
    });
  });
});
