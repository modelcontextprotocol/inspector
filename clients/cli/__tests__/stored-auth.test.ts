import {
  describe,
  it,
  expect,
  beforeAll,
  afterAll,
  afterEach,
  vi,
} from "vitest";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { join, dirname } from "node:path";
import { tmpdir } from "node:os";
import { runCli } from "./helpers/cli-runner.js";
import { expectCliFailure, expectCliSuccess } from "./helpers/assertions.js";
import {
  normalizeServerUrl,
  deepLinkTransport,
  refreshStoredAuthToken,
  waitForStoredToken,
  resolveStoredCredentials,
  type StoredServers,
} from "../src/cli.js";
import type { refreshAuthorization } from "@modelcontextprotocol/client";
import { SecretFileLockHeldError } from "@inspector/core/auth/node/secret-store.js";
import {
  readOAuthStore,
  writeOAuthSections,
} from "@inspector/core/auth/node/oauth-persist-file.js";
import type { ServerOAuthState } from "@inspector/core/auth/store.js";
import { oauthSecretServerId } from "@inspector/core/auth/node/oauth-secrets.js";
import { defaultSecretStore } from "@inspector/core/auth/node/secret-store-selection.js";
import {
  createTestServerHttp,
  createEchoTool,
  createTestServerInfo,
} from "@modelcontextprotocol/inspector-test-server";

/**
 * Writes an oauth.json fixture in the plain `{ servers, idpSessions }` layout
 * the web backend persists (also accepted: the legacy `{ state, version }`
 * envelope). The CLI reads it through the shared `parseOAuthPersistBlob`, so
 * both sides agree on the format and the URL-normalised server key.
 */
function writeOAuthFixture(servers: Record<string, unknown>): string {
  const dir = mkdtempSync(join(tmpdir(), "inspector-cli-stored-auth-"));
  const file = join(dir, "oauth.json");
  writeFileSync(file, JSON.stringify({ servers, idpSessions: {} }), "utf8");
  return file;
}

describe("normalizeServerUrl", () => {
  it("canonicalises a URL via new URL().href (lowercases scheme/host)", () => {
    expect(normalizeServerUrl("HTTP://Example.COM/Mcp")).toBe(
      "http://example.com/Mcp",
    );
  });

  it("returns the raw string when the value is not a parseable URL", () => {
    expect(normalizeServerUrl("not a url")).toBe("not a url");
  });
});

describe("deepLinkTransport", () => {
  it("honors an explicit sse/http transport over the URL path", () => {
    expect(deepLinkTransport("https://x.example/mcp", "sse")).toBe("sse");
    expect(deepLinkTransport("https://x.example/sse", "http")).toBe("http");
  });

  it("auto-detects sse from a /sse path when no transport is given", () => {
    expect(deepLinkTransport("https://x.example/sse", undefined)).toBe("sse");
  });

  it("defaults to http for a /mcp path, an ambiguous path, or stdio", () => {
    expect(deepLinkTransport("https://x.example/mcp", undefined)).toBe("http");
    expect(deepLinkTransport("https://x.example/", undefined)).toBe("http");
    expect(deepLinkTransport("https://x.example/mcp", "stdio")).toBe("http");
  });

  it("defaults to http for an unparseable URL without throwing", () => {
    expect(deepLinkTransport("not a url", undefined)).toBe("http");
  });
});

describe("refreshStoredAuthToken", () => {
  const SERVER = "https://api.example/mcp";

  // Persisted writes split tokens into the process-wide (in-memory, per
  // vitest.config.ts) secret store, and joined reads prefer the store over
  // file plaintext — so purge the entry between tests or one test's rotated
  // tokens would leak into the next test's fixture. Post-#2549 each fixture
  // file mints its own secrets namespace, so namespaced entries can't collide
  // across tests; this purge covers the legacy (un-namespaced) id.
  afterEach(async () => {
    await defaultSecretStore().deleteAllForServer(oauthSecretServerId(SERVER));
  });

  const freshTokens = {
    access_token: "refreshed-access-token",
    token_type: "Bearer",
    refresh_token: "rotated-refresh-token",
    expires_in: 3600,
  };

  it("runs the refresh grant, injects the fresh token, and persists the rotation", async () => {
    const path = writeOAuthFixture({
      [SERVER]: {
        tokens: { refresh_token: "old-refresh", token_type: "Bearer" },
        clientInformation: { client_id: "cid", client_secret: "sec" },
        serverMetadata: {
          issuer: "https://auth.example",
          token_endpoint: "https://auth.example/token",
        },
      },
    });
    try {
      const refresh = vi.fn().mockResolvedValue(freshTokens);
      const discover = vi.fn();
      const token = await refreshStoredAuthToken(SERVER, path, {
        refresh,
        discover,
      });
      expect(token).toBe("refreshed-access-token");
      // Stored metadata present → no discovery needed.
      expect(discover).not.toHaveBeenCalled();
      // Refresh called with the stored refresh token + client information.
      expect(refresh).toHaveBeenCalledTimes(1);
      const [, opts] = refresh.mock.calls[0]!;
      expect(opts.refreshToken).toBe("old-refresh");
      expect(opts.clientInformation).toEqual({
        client_id: "cid",
        client_secret: "sec",
      });
      // Rotation persisted back under the same key — via a joined read, since
      // the tokens themselves now live in the secret store, not the file.
      const persisted = await readOAuthStore(path);
      expect(persisted?.servers[SERVER]?.tokens?.refresh_token).toBe(
        "rotated-refresh-token",
      );
    } finally {
      rmSync(path, { force: true });
    }
  });

  it("discovers the auth-server metadata when it was not persisted", async () => {
    const path = writeOAuthFixture({
      [SERVER]: {
        tokens: { refresh_token: "old-refresh", token_type: "Bearer" },
        clientInformation: { client_id: "cid" },
      },
    });
    try {
      const refresh = vi.fn().mockResolvedValue(freshTokens);
      const discover = vi.fn().mockResolvedValue({
        issuer: "https://api.example",
        token_endpoint: "https://api.example/token",
      });
      const token = await refreshStoredAuthToken(SERVER, path, {
        refresh,
        discover,
      });
      expect(token).toBe("refreshed-access-token");
      expect(discover).toHaveBeenCalledTimes(1);
    } finally {
      rmSync(path, { force: true });
    }
  });

  // #2846: a destination-guard refusal on this path is warned about as it
  // happens, since discovery and the grant may recover from it or fail with
  // an error that names something else.
  it("warns about a destination-guard refusal on its own fetch", async () => {
    const path = writeOAuthFixture({
      [SERVER]: {
        tokens: { refresh_token: "old-refresh", token_type: "Bearer" },
        clientInformation: { client_id: "cid" },
        serverMetadata: {
          issuer: "https://auth.example",
          token_endpoint: "https://auth.example/token",
        },
      },
    });
    try {
      const warn = vi.fn();
      const refresh = vi.fn<typeof refreshAuthorization>(async (_url, opts) => {
        await expect(
          opts.fetchFn!("http://169.254.169.254/token"),
        ).rejects.toThrow(/link-local or metadata address/);
        return freshTokens;
      });
      await refreshStoredAuthToken(SERVER, path, {
        refresh,
        discover: vi.fn(),
        warn,
      });
      expect(warn).toHaveBeenCalledWith(
        "Warning: Refused to fetch http://169.254.169.254/token: Refusing to fetch from a link-local or metadata address (169.254.169.254)\n",
      );
    } finally {
      rmSync(path, { force: true });
    }
  });

  it("passes metadata=undefined to the refresh grant when discovery returns nothing", async () => {
    const path = writeOAuthFixture({
      [SERVER]: {
        tokens: { refresh_token: "old-refresh", token_type: "Bearer" },
        clientInformation: { client_id: "cid" },
      },
    });
    try {
      const refresh = vi.fn().mockResolvedValue(freshTokens);
      const discover = vi.fn().mockResolvedValue(undefined);
      const token = await refreshStoredAuthToken(SERVER, path, {
        refresh,
        discover,
      });
      expect(token).toBe("refreshed-access-token");
      const [, opts] = refresh.mock.calls[0]!;
      expect(opts.metadata).toBeUndefined();
    } finally {
      rmSync(path, { force: true });
    }
  });

  // #2110: with no stored metadata the MCP server URL stands in as the
  // authorization server. A path-hosted server has two plausible answers, and
  // both must keep working — the path-scoped URL for a server that publishes
  // its metadata under its own path, the bare origin for one that merely lives
  // under a path. The candidate that answers is also the base the token request
  // is made against, so the walk has to report *which* one it was.
  it("prefers the path-scoped authorization server for a path-hosted MCP server", async () => {
    const path = writeOAuthFixture({
      [SERVER]: {
        tokens: { refresh_token: "old-refresh", token_type: "Bearer" },
        clientInformation: { client_id: "cid" },
      },
    });
    try {
      const refresh = vi.fn().mockResolvedValue(freshTokens);
      const pathMetadata = {
        issuer: "https://api.example/mcp",
        token_endpoint: "https://api.example/mcp/token",
      };
      const discover = vi.fn().mockResolvedValue(pathMetadata);

      await refreshStoredAuthToken(SERVER, path, { refresh, discover });

      expect(discover).toHaveBeenCalledTimes(1);
      expect(discover).toHaveBeenCalledWith(new URL("https://api.example/mcp"));
      const [authServerUrl, opts] = refresh.mock.calls[0]!;
      expect(authServerUrl).toEqual(new URL("https://api.example/mcp"));
      expect(opts.metadata).toEqual(pathMetadata);
    } finally {
      rmSync(path, { force: true });
    }
  });

  it("falls back to the origin when a path-hosted server publishes metadata at the root", async () => {
    const path = writeOAuthFixture({
      [SERVER]: {
        tokens: { refresh_token: "old-refresh", token_type: "Bearer" },
        clientInformation: { client_id: "cid" },
      },
    });
    try {
      const refresh = vi.fn().mockResolvedValue(freshTokens);
      const rootMetadata = {
        issuer: "https://api.example",
        token_endpoint: "https://api.example/token",
      };
      const discover = vi
        .fn()
        .mockResolvedValueOnce(undefined)
        .mockResolvedValueOnce(rootMetadata);

      const token = await refreshStoredAuthToken(SERVER, path, {
        refresh,
        discover,
      });

      expect(token).toBe("refreshed-access-token");
      expect(discover).toHaveBeenNthCalledWith(
        2,
        new URL("https://api.example/"),
      );
      // The candidate that answered is the one the token request targets.
      const [authServerUrl, opts] = refresh.mock.calls[0]!;
      expect(authServerUrl).toEqual(new URL("https://api.example/"));
      expect(opts.metadata).toEqual(rootMetadata);
    } finally {
      rmSync(path, { force: true });
    }
  });

  it("keeps the path-scoped candidate as the token-request base when no candidate answers", async () => {
    const path = writeOAuthFixture({
      [SERVER]: {
        tokens: { refresh_token: "old-refresh", token_type: "Bearer" },
        clientInformation: { client_id: "cid" },
      },
    });
    try {
      const refresh = vi.fn().mockResolvedValue(freshTokens);
      const discover = vi.fn().mockResolvedValue(undefined);

      await refreshStoredAuthToken(SERVER, path, { refresh, discover });

      expect(discover).toHaveBeenCalledTimes(2);
      const [authServerUrl] = refresh.mock.calls[0]!;
      expect(authServerUrl).toEqual(new URL("https://api.example/mcp"));
    } finally {
      rmSync(path, { force: true });
    }
  });

  it("uses the distinct no_client_information code when client info is missing", async () => {
    const path = writeOAuthFixture({
      [SERVER]: {
        tokens: { refresh_token: "old-refresh", token_type: "Bearer" },
      },
    });
    try {
      await expect(
        refreshStoredAuthToken(SERVER, path, { refresh: vi.fn() }),
      ).rejects.toMatchObject({
        exitCode: 3,
        envelope: { code: "no_client_information" },
      });
    } finally {
      rmSync(path, { force: true });
    }
  });

  it("throws AUTH_REQUIRED when no refresh token is stored", async () => {
    const path = writeOAuthFixture({
      [SERVER]: {
        tokens: { access_token: "only-access", token_type: "Bearer" },
      },
    });
    try {
      await expect(
        refreshStoredAuthToken(SERVER, path, { refresh: vi.fn() }),
      ).rejects.toMatchObject({ exitCode: 3 });
    } finally {
      rmSync(path, { force: true });
    }
  });

  it("throws AUTH_REQUIRED when a refresh token is present but client information is missing", async () => {
    const path = writeOAuthFixture({
      [SERVER]: {
        tokens: { refresh_token: "old-refresh", token_type: "Bearer" },
      },
    });
    try {
      await expect(
        refreshStoredAuthToken(SERVER, path, { refresh: vi.fn() }),
      ).rejects.toMatchObject({ exitCode: 3 });
    } finally {
      rmSync(path, { force: true });
    }
  });

  // #2985: this refresh runs outside InspectorClient, so it carries the run's
  // custom headers itself — to a token endpoint on the server's own origin.
  it("sends the custom headers to a same-origin token endpoint", async () => {
    let seen: string | string[] | undefined;
    const tokenServer: Server = createServer((req, res) => {
      seen = req.headers["x-environment"];
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify(freshTokens));
    });
    await new Promise<void>((resolve) => tokenServer.listen(0, resolve));
    const addr = tokenServer.address();
    const base =
      typeof addr === "object" && addr ? `http://127.0.0.1:${addr.port}` : "";
    const path = writeOAuthFixture({
      [`${base}/mcp`]: {
        tokens: { refresh_token: "old-refresh", token_type: "Bearer" },
        clientInformation: { client_id: "cid", client_secret: "sec" },
        serverMetadata: {
          issuer: base,
          token_endpoint: `${base}/token`,
          response_types_supported: ["code"],
          grant_types_supported: ["authorization_code", "refresh_token"],
          token_endpoint_auth_methods_supported: ["client_secret_post"],
        },
      },
    });
    try {
      const token = await refreshStoredAuthToken(`${base}/mcp`, path, {
        headers: { "X-Environment": "staging" },
      });
      expect(token).toBe("refreshed-access-token");
      expect(seen).toBe("staging");
    } finally {
      rmSync(path, { force: true });
      await new Promise<void>((resolve) => tokenServer.close(() => resolve()));
    }
  });

  it("surfaces a refresh-grant failure as AUTH_REQUIRED (refresh_failed)", async () => {
    const path = writeOAuthFixture({
      [SERVER]: {
        tokens: { refresh_token: "old-refresh", token_type: "Bearer" },
        clientInformation: { client_id: "cid" },
        serverMetadata: {
          issuer: "https://auth.example",
          token_endpoint: "https://auth.example/token",
        },
      },
    });
    try {
      const refresh = vi
        .fn()
        .mockRejectedValue(new Error("invalid_grant: token revoked"));
      await expect(
        refreshStoredAuthToken(SERVER, path, { refresh }),
      ).rejects.toMatchObject({
        exitCode: 3,
        envelope: { code: "refresh_failed" },
      });
    } finally {
      rmSync(path, { force: true });
    }
  });
});

describe("--use-stored-auth", () => {
  let server: ReturnType<typeof createTestServerHttp>;
  let serverUrl: string;
  let fixturePath: string;
  const TOKEN = "stored-access-token-abc";

  beforeAll(async () => {
    server = createTestServerHttp({
      serverInfo: createTestServerInfo(),
      tools: [createEchoTool()],
    });
    await server.start();
    serverUrl = server.url;
    fixturePath = writeOAuthFixture({
      [serverUrl]: { tokens: { access_token: TOKEN, token_type: "Bearer" } },
    });
  });

  afterAll(async () => {
    await server.stop();
    rmSync(fixturePath, { force: true });
  });

  // Same secret-store hygiene as the refreshStoredAuthToken suite: a joined
  // read prefers the store, so rotated tokens persisted by one test must not
  // leak into the next test's fixture for the same server URL.
  afterEach(async () => {
    await defaultSecretStore().deleteAllForServer(
      oauthSecretServerId(serverUrl),
    );
  });

  it("injects the stored token as Authorization: Bearer on the outgoing request", async () => {
    const result = await runCli(
      [
        "--transport",
        "http",
        "--server-url",
        serverUrl,
        "--use-stored-auth",
        "--method",
        "tools/list",
      ],
      { env: { MCP_INSPECTOR_OAUTH_STATE_PATH: fixturePath } },
    );
    expectCliSuccess(result);
    const recorded = server.getRecordedRequests();
    expect(recorded.length).toBeGreaterThan(0);
    const last = recorded[recorded.length - 1]!;
    expect(last.headers?.authorization).toBe(`Bearer ${TOKEN}`);
  });

  it("surfaces an unreadable state path as an error, not no_stored_token", async () => {
    // The blanket catch this replaces read *any* failure as an empty
    // snapshot, so an unreadable state file (here: a directory) reported
    // no_stored_token / exit 3 — "re-authorize" advice for a failure that
    // re-authorizing cannot fix. Operational read failures now propagate.
    const dir = mkdtempSync(join(tmpdir(), "inspector-cli-eisdir-"));
    try {
      const result = await runCli(
        [
          "--transport",
          "http",
          "--server-url",
          serverUrl,
          "--use-stored-auth",
          "--method",
          "tools/list",
        ],
        { env: { MCP_INSPECTOR_OAUTH_STATE_PATH: dir } },
      );
      expect(result.exitCode).toBe(1);
      const env = JSON.parse(result.stderr.trim()) as {
        error: { code: string; message: string };
      };
      expect(env.error.code).toBe("error");
      expect(env.error.message).toContain("EISDIR");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("merges with --header (explicit headers + stored auth coexist)", async () => {
    const result = await runCli(
      [
        "--transport",
        "http",
        "--server-url",
        serverUrl,
        "--use-stored-auth",
        "--header",
        "X-Trace: abc",
        "--method",
        "tools/list",
      ],
      { env: { MCP_INSPECTOR_OAUTH_STATE_PATH: fixturePath } },
    );
    expectCliSuccess(result);
    const last = server.getRecordedRequests().at(-1)!;
    expect(last.headers?.authorization).toBe(`Bearer ${TOKEN}`);
    expect(last.headers?.["x-trace"]).toBe("abc");
  });

  it("errors clearly when --server-url is missing", async () => {
    const result = await runCli(
      ["--use-stored-auth", "--method", "tools/list"],
      { env: { MCP_INSPECTOR_OAUTH_STATE_PATH: fixturePath } },
    );
    expectCliFailure(result);
    expect(result.stderr).toContain("--use-stored-auth requires --server-url");
  });

  it("errors clearly when --wait-for-auth is set without --server-url", async () => {
    // Exercises the `--wait-for-auth` arm of the shared missing-server-url
    // guard's message ternary (the --use-stored-auth arm is covered above).
    const result = await runCli(
      ["--wait-for-auth", "5", "--method", "tools/list"],
      { env: { MCP_INSPECTOR_OAUTH_STATE_PATH: fixturePath } },
    );
    expectCliFailure(result);
    expect(result.stderr).toContain("--wait-for-auth requires --server-url");
  });

  it("errors with exit 3 (AUTH_REQUIRED) and lists stored keys when no token matches", async () => {
    const other = writeOAuthFixture({
      "https://other.example/mcp": {
        tokens: { access_token: "x", token_type: "Bearer" },
      },
    });
    try {
      const result = await runCli(
        [
          "--transport",
          "http",
          "--server-url",
          serverUrl,
          "--use-stored-auth",
          "--method",
          "tools/list",
        ],
        { env: { MCP_INSPECTOR_OAUTH_STATE_PATH: other } },
      );
      expect(result.exitCode).toBe(3);
      const env = JSON.parse(result.stderr.trim()) as {
        error: { code: string; message: string };
      };
      expect(env.error.code).toBe("no_stored_token");
      expect(env.error.message).toContain("No stored OAuth token");
      expect(env.error.message).toContain("https://other.example/mcp");
    } finally {
      rmSync(other, { force: true });
    }
  });

  it("matches a stored key even when --server-url differs by URL normalisation", async () => {
    // Store under the normalised form; pass the upper-cased scheme on the
    // command line. new URL().href lowercases the scheme, so the lookup still
    // resolves.
    const normalised = normalizeServerUrl(serverUrl);
    const upper = serverUrl.replace("http://", "HTTP://");
    const fixture = writeOAuthFixture({
      [normalised]: { tokens: { access_token: TOKEN, token_type: "Bearer" } },
    });
    try {
      const result = await runCli(
        [
          "--transport",
          "http",
          "--server-url",
          upper,
          "--use-stored-auth",
          "--method",
          "tools/list",
        ],
        { env: { MCP_INSPECTOR_OAUTH_STATE_PATH: fixture } },
      );
      expectCliSuccess(result);
    } finally {
      rmSync(fixture, { force: true });
    }
  });

  it("honours MCP_STORAGE_DIR when MCP_INSPECTOR_OAUTH_STATE_PATH is unset", async () => {
    const dir = dirname(fixturePath);
    const result = await runCli(
      [
        "--transport",
        "http",
        "--server-url",
        serverUrl,
        "--use-stored-auth",
        "--method",
        "tools/list",
      ],
      // Blank out the suite-wide isolated path (oauth-state-isolation.ts) so
      // resolution falls through to MCP_STORAGE_DIR, as the title says.
      { env: { MCP_STORAGE_DIR: dir, MCP_INSPECTOR_OAUTH_STATE_PATH: "" } },
    );
    expectCliSuccess(result);
    const last = server.getRecordedRequests().at(-1)!;
    expect(last.headers?.authorization).toBe(`Bearer ${TOKEN}`);
  });

  it("refreshes a stored refresh_token end-to-end and injects the fresh access token (#1665)", async () => {
    // Minimal OAuth token endpoint: honors the refresh_token grant with a
    // rotated token pair, so the CLI's real SDK refresh path has something to
    // talk to (the MCP test server accepts any bearer, so a successful connect
    // proves the refreshed token was injected).
    let tokenRequests = 0;
    let tokenServerSawHeader = false;
    const tokenServer: Server = createServer((req, res) => {
      tokenRequests += 1;
      tokenServerSawHeader ||= "x-environment" in req.headers;
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          access_token: "refreshed-access-token",
          token_type: "Bearer",
          refresh_token: "rotated-refresh-token",
          expires_in: 3600,
        }),
      );
    });
    await new Promise<void>((resolve) => tokenServer.listen(0, resolve));
    const addr = tokenServer.address();
    const tokenBase =
      typeof addr === "object" && addr ? `http://127.0.0.1:${addr.port}` : "";
    const fixture = writeOAuthFixture({
      [serverUrl]: {
        tokens: { refresh_token: "old-refresh", token_type: "Bearer" },
        clientInformation: { client_id: "cid", client_secret: "sec" },
        serverMetadata: {
          issuer: tokenBase,
          token_endpoint: `${tokenBase}/token`,
          response_types_supported: ["code"],
          grant_types_supported: ["authorization_code", "refresh_token"],
          token_endpoint_auth_methods_supported: ["client_secret_post"],
        },
      },
    });
    try {
      const result = await runCli(
        [
          "--transport",
          "http",
          "--server-url",
          serverUrl,
          "--use-stored-auth",
          "--header",
          "X-Environment: staging",
          "--method",
          "tools/list",
        ],
        { env: { MCP_INSPECTOR_OAUTH_STATE_PATH: fixture } },
      );
      expectCliSuccess(result);
      expect(tokenRequests).toBeGreaterThan(0);
      const last = server.getRecordedRequests().at(-1)!;
      expect(last.headers?.authorization).toBe("Bearer refreshed-access-token");
      // #2985: a custom header goes to the MCP server and to OAuth endpoints
      // on its origin — this token endpoint is on another (a different port).
      expect(last.headers?.["x-environment"]).toBe("staging");
      expect(tokenServerSawHeader).toBe(false);
      // Rotation persisted so a subsequent run reuses the new refresh token —
      // asserted through a joined read (tokens live in the secret store).
      const persisted = await readOAuthStore(fixture);
      expect(persisted?.servers[serverUrl]?.tokens?.refresh_token).toBe(
        "rotated-refresh-token",
      );
    } finally {
      rmSync(fixture, { force: true });
      await new Promise<void>((resolve) => tokenServer.close(() => resolve()));
    }
  });

  it("falls back to the stored access token when the refresh grant fails (#1665 review #1)", async () => {
    // Token endpoint that rejects the refresh grant, so the CLI must fall back
    // to the still-present stored access token instead of hard-failing.
    const tokenServer: Server = createServer((_req, res) => {
      res.writeHead(400, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: "invalid_grant" }));
    });
    await new Promise<void>((resolve) => tokenServer.listen(0, resolve));
    const addr = tokenServer.address();
    const tokenBase =
      typeof addr === "object" && addr ? `http://127.0.0.1:${addr.port}` : "";
    const fixture = writeOAuthFixture({
      [serverUrl]: {
        tokens: {
          access_token: "still-usable-access",
          refresh_token: "old-refresh",
          token_type: "Bearer",
        },
        clientInformation: { client_id: "cid", client_secret: "sec" },
        serverMetadata: {
          issuer: tokenBase,
          token_endpoint: `${tokenBase}/token`,
          response_types_supported: ["code"],
          grant_types_supported: ["authorization_code", "refresh_token"],
          token_endpoint_auth_methods_supported: ["client_secret_post"],
        },
      },
    });
    try {
      const result = await runCli(
        [
          "--transport",
          "http",
          "--server-url",
          serverUrl,
          "--use-stored-auth",
          "--method",
          "tools/list",
        ],
        { env: { MCP_INSPECTOR_OAUTH_STATE_PATH: fixture } },
      );
      expectCliSuccess(result);
      const last = server.getRecordedRequests().at(-1)!;
      expect(last.headers?.authorization).toBe("Bearer still-usable-access");
    } finally {
      rmSync(fixture, { force: true });
      await new Promise<void>((resolve) => tokenServer.close(() => resolve()));
    }
  });
});

describe("--list-stored-auth", () => {
  it("prints the stored server URLs and the resolved state path", async () => {
    const fixture = writeOAuthFixture({
      "https://a.example/mcp": {
        tokens: { access_token: "t1", token_type: "Bearer" },
      },
      "https://b.example/mcp": { tokens: {} },
    });
    try {
      const result = await runCli(["--list-stored-auth"], {
        env: { MCP_INSPECTOR_OAUTH_STATE_PATH: fixture },
      });
      expectCliSuccess(result);
      const out = JSON.parse(result.stdout) as {
        oauthStatePath: string;
        storedServerUrls: string[];
      };
      expect(out.oauthStatePath).toBe(fixture);
      expect(out.storedServerUrls).toEqual(["https://a.example/mcp"]);
    } finally {
      rmSync(fixture, { force: true });
    }
  });

  it("emits an empty list when the state file is absent", async () => {
    const result = await runCli(["--list-stored-auth"], {
      env: { MCP_INSPECTOR_OAUTH_STATE_PATH: "/no/such/file.json" },
    });
    expectCliSuccess(result);
    const out = JSON.parse(result.stdout) as { storedServerUrls: string[] };
    expect(out.storedServerUrls).toEqual([]);
  });
});

describe("--print-handoff", () => {
  it("emits a JSON handoff block with deepLink, port-forward command, and the resolved state path", async () => {
    const result = await runCli(
      ["--print-handoff", "--server-url", "https://x.example/mcp"],
      {
        env: {
          MCP_INSPECTOR_API_TOKEN: "tok123",
          CLIENT_PORT: "16274",
          MCP_SANDBOX_PORT: "16275",
          MCP_APP_ORIGIN_PORT: "16278",
          MCP_STORAGE_DIR: "/tmp/inspector-storage",
          MCP_INSPECTOR_OAUTH_STATE_PATH: "",
        },
      },
    );
    expectCliSuccess(result);
    const out = JSON.parse(result.stdout) as {
      serverUrl: string;
      deepLink: string;
      portForwardCmd: string;
      oauthStatePath: string;
      apiToken: string;
    };
    expect(out.serverUrl).toBe("https://x.example/mcp");
    expect(out.deepLink).toContain("autoConnect=tok123");
    expect(out.deepLink).toContain("serverUrl=https%3A%2F%2Fx.example%2Fmcp");
    // Canonical #1576 deep-link: a `/mcp` server hands off `transport=http`.
    expect(out.deepLink).toContain("transport=http");
    expect(out.portForwardCmd).toContain("--tcp 16274:16274");
    expect(out.portForwardCmd).toContain("--tcp 16275:16275");
    // The dedicated app origin (#2056) forwards with the other two — an app
    // declaring `_meta.ui.domain` is unreachable without it.
    expect(out.portForwardCmd).toContain("--tcp 16278:16278");
    expect(out.oauthStatePath).toBe(
      join("/tmp/inspector-storage", "oauth.json"),
    );
    expect(out.apiToken).toBe("tok123");
  });

  it("canonicalizes the deep-link host so it matches the web allow-list (mapped IPv4)", async () => {
    // HOST=::ffff:127.0.0.1 binds/serves 127.0.0.1; the deep link must advertise
    // that canonical host, not [::ffff:127.0.0.1], or the web autoConnect POST
    // 403s (the web allow-list emits the loopback trio for this HOST).
    const result = await runCli(
      ["--print-handoff", "--server-url", "https://x.example/mcp"],
      {
        env: {
          MCP_INSPECTOR_API_TOKEN: "tok123",
          HOST: "::ffff:127.0.0.1",
          CLIENT_PORT: "16274",
        },
      },
    );
    expectCliSuccess(result);
    const out = JSON.parse(result.stdout) as { deepLink: string };
    expect(out.deepLink.startsWith("http://127.0.0.1:16274/?")).toBe(true);
  });

  it("advertises localhost in the deep link for a wildcard HOST", async () => {
    // 0.0.0.0 is allow-listed so it connects, but the deep link is handed to a
    // human — advertise localhost like the web banner does.
    const result = await runCli(
      ["--print-handoff", "--server-url", "https://x.example/mcp"],
      {
        env: {
          MCP_INSPECTOR_API_TOKEN: "tok123",
          HOST: "0.0.0.0",
          DANGEROUSLY_BIND_ALL_INTERFACES: "true",
          CLIENT_PORT: "16274",
        },
      },
    );
    expectCliSuccess(result);
    const out = JSON.parse(result.stdout) as { deepLink: string };
    expect(out.deepLink.startsWith("http://localhost:16274/?")).toBe(true);
  });

  // The web listener serves https only when both TLS paths are set (#2446), so
  // a handoff for it must link https or the page cannot load (#2770).
  it.each([
    [
      "both TLS paths set",
      { INSPECTOR_TLS_KEY_PATH: "/k.pem", INSPECTOR_TLS_CERT_PATH: "/c.pem" },
      "https",
    ],
    [
      "only the key path set",
      { INSPECTOR_TLS_KEY_PATH: "/k.pem", INSPECTOR_TLS_CERT_PATH: "" },
      "http",
    ],
    [
      "only the cert path set",
      { INSPECTOR_TLS_KEY_PATH: "", INSPECTOR_TLS_CERT_PATH: "/c.pem" },
      "http",
    ],
    [
      "a blank key path",
      { INSPECTOR_TLS_KEY_PATH: "  ", INSPECTOR_TLS_CERT_PATH: "/c.pem" },
      "http",
    ],
  ])(
    "links the web UI's scheme in the deep link with %s",
    async (_case, tlsEnv, scheme) => {
      const result = await runCli(
        ["--print-handoff", "--server-url", "https://x.example/mcp"],
        {
          env: {
            MCP_INSPECTOR_API_TOKEN: "tok123",
            HOST: "127.0.0.1",
            CLIENT_PORT: "16274",
            ...tlsEnv,
          },
        },
      );
      expectCliSuccess(result);
      const out = JSON.parse(result.stdout) as {
        deepLink: string;
        portForwardCmd: string;
      };
      expect(out.deepLink.startsWith(`${scheme}://127.0.0.1:16274/?`)).toBe(
        true,
      );
      // The sandbox and app-origin ports stay plain http under TLS, and the
      // port-forward command forwards ports, not schemes, so it is unchanged.
      expect(out.portForwardCmd).toContain("--tcp 16274:16274");
    },
  );

  it("classifies a bad --callback-url as a usage error, not auth_required", async () => {
    // The guard's message contains "OAuth"; without the explicit exit-code pin
    // the heuristic would map it to auth_required (exit 3) and tell an automated
    // caller to re-auth on a config error. Fires before connect, so any server.
    const result = await runCli([
      "--server-url",
      "https://x.example/mcp",
      "--method",
      "tools/list",
      "--callback-url",
      "http://0.0.0.0:6276/oauth/callback",
    ]);
    expect(result.exitCode).toBe(1);
    const envelope = JSON.parse(result.stderr.trim()) as {
      error: { code: string; message: string };
    };
    // "usage" (#3138), not "auth_required" — the point of pinning the exit code.
    expect(envelope.error.code).toBe("usage");
    expect(envelope.error.message).toContain("must bind a loopback host");
  });

  it("derives transport=sse for an SSE server (auto-detected from the /sse path)", async () => {
    const result = await runCli(
      ["--print-handoff", "--server-url", "https://x.example/sse"],
      { env: { MCP_INSPECTOR_API_TOKEN: "tok123" } },
    );
    expectCliSuccess(result);
    const out = JSON.parse(result.stdout) as { deepLink: string };
    expect(out.deepLink).toContain("transport=sse");
    expect(out.deepLink).not.toContain("transport=http");
  });

  it("honors an explicit --transport sse over the URL path", async () => {
    const result = await runCli(
      [
        "--print-handoff",
        "--server-url",
        "https://x.example/mcp",
        "--transport",
        "sse",
      ],
      { env: { MCP_INSPECTOR_API_TOKEN: "tok123" } },
    );
    expectCliSuccess(result);
    const out = JSON.parse(result.stdout) as { deepLink: string };
    expect(out.deepLink).toContain("transport=sse");
  });

  it("includes a note when MCP_INSPECTOR_API_TOKEN is unset", async () => {
    const result = await runCli(
      ["--print-handoff", "--server-url", "https://x.example/mcp"],
      { env: { MCP_INSPECTOR_API_TOKEN: "" } },
    );
    expectCliSuccess(result);
    const out = JSON.parse(result.stdout) as {
      apiToken: string | null;
      note?: string;
    };
    expect(out.apiToken).toBeNull();
    expect(out.note).toContain("MCP_INSPECTOR_API_TOKEN is not set");
  });

  it("requires --server-url", async () => {
    const result = await runCli(["--print-handoff"]);
    expectCliFailure(result);
    expect(result.stderr).toContain("--print-handoff requires --server-url");
  });
});

describe("--wait-for-auth", () => {
  let server: ReturnType<typeof createTestServerHttp>;
  let serverUrl: string;

  beforeAll(async () => {
    server = createTestServerHttp({
      serverInfo: createTestServerInfo(),
      tools: [createEchoTool()],
    });
    await server.start();
    serverUrl = server.url;
  });

  afterAll(async () => {
    await server.stop();
  });

  it("polls until the token appears, then proceeds with it", async () => {
    const dir = mkdtempSync(join(tmpdir(), "inspector-cli-wait-"));
    const file = join(dir, "oauth.json");
    // Write the token after a short delay so the first poll misses.
    setTimeout(() => {
      writeFileSync(
        file,
        JSON.stringify({
          servers: {
            [normalizeServerUrl(serverUrl)]: {
              tokens: { access_token: "waited-tok", token_type: "Bearer" },
            },
          },
          idpSessions: {},
        }),
        "utf8",
      );
    }, 200);
    try {
      const result = await runCli(
        [
          "--transport",
          "http",
          "--server-url",
          serverUrl,
          "--wait-for-auth",
          "5",
          "--method",
          "tools/list",
        ],
        { env: { MCP_INSPECTOR_OAUTH_STATE_PATH: file } },
      );
      expectCliSuccess(result);
      const last = server.getRecordedRequests().at(-1)!;
      expect(last.headers?.authorization).toBe("Bearer waited-tok");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("times out with exit 3 (AUTH_REQUIRED) when no token appears", async () => {
    const result = await runCli(
      [
        "--transport",
        "http",
        "--server-url",
        serverUrl,
        "--wait-for-auth",
        "1",
        "--method",
        "tools/list",
      ],
      { env: { MCP_INSPECTOR_OAUTH_STATE_PATH: "/no/such/file.json" } },
    );
    expect(result.exitCode).toBe(3);
    const env = JSON.parse(result.stderr.trim()) as {
      error: { code: string };
    };
    expect(env.error.code).toBe("auth_wait_timeout");
  });

  it("rejects a non-positive timeout", async () => {
    const result = await runCli([
      "--server-url",
      "https://x.example/mcp",
      "--wait-for-auth",
      "0",
      "--method",
      "tools/list",
    ]);
    expectCliFailure(result);
    expect(result.stderr).toContain("positive number of seconds");
  });

  it("rejects a timeout setTimeout would overflow to 1 ms (#3071)", async () => {
    const result = await runCli([
      "--server-url",
      "https://x.example/mcp",
      "--wait-for-auth",
      "2147484",
      "--method",
      "tools/list",
    ]);
    expectCliFailure(result);
    expect(result.stderr).toContain(
      "--wait-for-auth must be at most 2147483.647 seconds",
    );
    expect(result.stderr).not.toContain("TimeoutOverflowWarning");
  });

  it("rethrows a persistent read failure at the deadline instead of masking it as a timeout", async () => {
    // Polling races the browser flow *writing* the same state file under the
    // same lock, so lock contention is tolerated (see the waitForStoredToken
    // unit tests). But a *permanent* operational failure — here EISDIR from
    // a state path that is a directory — is something re-authorizing cannot
    // fix, so the deadline rethrows it and classifyError maps it to an
    // operational envelope (exit 1), not `auth_wait_timeout` (exit 3).
    const dir = mkdtempSync(join(tmpdir(), "inspector-cli-wait-eisdir-"));
    try {
      const result = await runCli(
        [
          "--transport",
          "http",
          "--server-url",
          serverUrl,
          "--wait-for-auth",
          "1",
          "--method",
          "tools/list",
        ],
        { env: { MCP_INSPECTOR_OAUTH_STATE_PATH: dir } },
      );
      expect(result.exitCode).toBe(1);
      const env = JSON.parse(result.stderr.trim()) as {
        error: { code: string; message: string };
      };
      expect(env.error.code).not.toBe("auth_wait_timeout");
      expect(env.error.message).toContain("EISDIR");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

/**
 * Unit tests for the waitForStoredToken read-failure policy, via the injected
 * `readServers` (integration can't exercise lock contention: acquisition
 * retries internally for ~10s before throwing, longer than any sane test
 * timeout). Policy under test: held locks are the success case in progress
 * (never retained); other failures keep polling but are rethrown at the
 * deadline; a later successful read clears the retained error.
 */
describe("waitForStoredToken read-failure policy", () => {
  const url = "https://wait.example/mcp";
  const withToken: StoredServers = {
    [normalizeServerUrl(url)]: {
      tokens: { access_token: "healed-tok", token_type: "Bearer" },
    },
  };

  it("treats a held lock as contention, not an error: deadline reports the ordinary timeout", async () => {
    const readServers = vi
      .fn<(p: string) => Promise<StoredServers>>()
      .mockRejectedValue(new SecretFileLockHeldError("state file locked"));
    await expect(
      waitForStoredToken(url, "/tmp/state.json", 0.3, readServers),
    ).rejects.toMatchObject({
      exitCode: 3,
      envelope: { code: "auth_wait_timeout" },
    });
  });

  it("rethrows a retained non-lock failure at the deadline", async () => {
    const boom = Object.assign(new Error("EACCES: permission denied"), {
      code: "EACCES",
    });
    const readServers = vi
      .fn<(p: string) => Promise<StoredServers>>()
      .mockRejectedValue(boom);
    await expect(
      waitForStoredToken(url, "/tmp/state.json", 0.3, readServers),
    ).rejects.toBe(boom);
  });

  it("clears a retained failure once a later read succeeds with the token", async () => {
    const readServers = vi
      .fn<(p: string) => Promise<StoredServers>>()
      .mockRejectedValueOnce(new Error("transient outage"))
      .mockResolvedValue(withToken);
    await expect(
      waitForStoredToken(url, "/tmp/state.json", 5, readServers),
    ).resolves.toBe("healed-tok");
  });

  it("honors the deadline while a read is stuck on the state-file lock", async () => {
    // A single lock acquisition retries for ~15s; the deadline must abandon
    // the in-flight read, not wait it out.
    const readServers = vi
      .fn<(p: string) => Promise<StoredServers>>()
      .mockImplementation(() => new Promise(() => {}));
    const started = Date.now();
    await expect(
      waitForStoredToken(url, "/tmp/state.json", 0.3, readServers),
    ).rejects.toMatchObject({
      exitCode: 3,
      envelope: { code: "auth_wait_timeout" },
    });
    expect(Date.now() - started).toBeLessThan(2_000);
  });

  it("rethrows the retained failure when the deadline lands mid-read", async () => {
    const boom = Object.assign(new Error("EACCES: permission denied"), {
      code: "EACCES",
    });
    const readServers = vi
      .fn<(p: string) => Promise<StoredServers>>()
      .mockRejectedValueOnce(boom)
      .mockImplementation(() => new Promise(() => {}));
    await expect(
      waitForStoredToken(url, "/tmp/state.json", 0.3, readServers),
    ).rejects.toBe(boom);
  });

  it("swallows an abandoned read's late rejection instead of crashing", async () => {
    // The abandoned read's promise settles after the wait has already
    // thrown; its rejection must not surface as an unhandled rejection.
    let rejectLate: ((e: unknown) => void) | undefined;
    const readServers = vi
      .fn<(p: string) => Promise<StoredServers>>()
      .mockImplementation(
        () =>
          new Promise((_, reject) => {
            rejectLate = reject;
          }),
      );
    await expect(
      waitForStoredToken(url, "/tmp/state.json", 0.3, readServers),
    ).rejects.toMatchObject({ envelope: { code: "auth_wait_timeout" } });
    rejectLate?.(new Error("lock acquisition gave up after abandonment"));
    // A macrotask tick: an unhandled rejection here would fail the run.
    await new Promise((r) => setTimeout(r, 20));
  });
});

/**
 * The stored-token refresh path calls SDK discovery directly rather than
 * through `InspectorClient.effectiveAuthFetch`, so it carries its own copy of
 * the #2172 compatibility wrapper. This test injects no `discover`, because
 * the wrapper lives in the *default* — injecting one would bypass exactly what
 * is under test.
 */
describe("refreshStoredAuthToken discovery compatibility (#2172)", () => {
  const REFRESHED = {
    access_token: "refreshed-access-token",
    token_type: "Bearer",
    refresh_token: "rotated-refresh-token",
    expires_in: 3600,
  };

  it("refreshes against an AS publishing RFC 8414 metadata at the OIDC path", async () => {
    let base = "";
    let rfc8414Probes = 0;
    const server: Server = createServer((req, res) => {
      const path = req.url ?? "";
      if (path.startsWith("/.well-known/oauth-authorization-server")) {
        rfc8414Probes += 1;
        res.writeHead(404).end();
        return;
      }
      // Plain OAuth 2.0: no jwks_uri, no subject_types_supported, no
      // id_token_signing_alg_values_supported — the shape the SDK rejects when
      // it finds it under this filename.
      if (path === "/mcp/.well-known/openid-configuration") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            issuer: `${base}/mcp`,
            authorization_endpoint: `${base}/oauth/authorize`,
            token_endpoint: `${base}/oauth/token`,
            response_types_supported: ["code"],
            grant_types_supported: ["authorization_code", "refresh_token"],
            token_endpoint_auth_methods_supported: ["client_secret_post"],
          }),
        );
        return;
      }
      if (path === "/oauth/token") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify(REFRESHED));
        return;
      }
      res.writeHead(404).end();
    });
    await new Promise<void>((resolve) => {
      server.listen(0, "127.0.0.1", resolve);
    });
    const addr = server.address();
    base =
      typeof addr === "object" && addr ? `http://127.0.0.1:${addr.port}` : "";
    const serverUrl = `${base}/mcp`;
    const fixture = writeOAuthFixture({
      [serverUrl]: {
        tokens: { refresh_token: "old-refresh", token_type: "Bearer" },
        clientInformation: { client_id: "cid", client_secret: "sec" },
      },
    });
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      await expect(refreshStoredAuthToken(serverUrl, fixture)).resolves.toBe(
        "refreshed-access-token",
      );
      // The RFC 8414 location really was tried and really did 404, so the
      // document could only have come from the OIDC path.
      expect(rfc8414Probes).toBeGreaterThan(0);
      expect(warn).toHaveBeenCalledWith(
        expect.stringContaining("/mcp/.well-known/openid-configuration"),
      );
    } finally {
      warn.mockRestore();
      rmSync(dirname(fixture), { recursive: true, force: true });
      await new Promise<void>((resolve) => {
        server.close(() => resolve());
      });
    }
  });
});

/**
 * #2517: since the store was re-keyed per authorization server (#1625), an
 * acquired token lives at `servers[url].byIssuer[activeIssuer].tokens`, not at
 * the server level. Every stored-auth lookup must read that shape — the suites
 * above use the legacy top-level shape, which still has to keep working.
 */
describe("issuer-keyed stored auth (#2517)", () => {
  const ISSUER = "https://as.example";
  const OTHER = "https://old-as.example";

  /** A server entry whose credentials live under `issuer`'s active slot. */
  const issuerKeyed = (issuer: string, tokens: Record<string, string>) => ({
    activeIssuer: issuer,
    byIssuer: {
      [issuer]: {
        tokens: { token_type: "Bearer", ...tokens },
        clientInformation: { client_id: "cid", client_secret: "sec" },
      },
    },
  });

  describe("resolveStoredCredentials", () => {
    it("answers with the active issuer's slot, tokens and client together", () => {
      expect(
        resolveStoredCredentials({
          activeIssuer: ISSUER,
          byIssuer: {
            [OTHER]: {
              tokens: { access_token: "other", token_type: "Bearer" },
              clientInformation: { client_id: "other-client" },
            },
            [ISSUER]: {
              tokens: { access_token: "active", token_type: "Bearer" },
              clientInformation: { client_id: "active-client" },
            },
          },
          tokens: { access_token: "legacy", token_type: "Bearer" },
          clientInformation: { client_id: "legacy-client" },
        }),
      ).toEqual({
        issuer: ISSUER,
        tokens: { access_token: "active", token_type: "Bearer" },
        clientInformation: { client_id: "active-client" },
      });
    });

    it("never borrows the legacy client for an issuer slot's tokens", () => {
      expect(
        resolveStoredCredentials({
          activeIssuer: ISSUER,
          byIssuer: {
            [ISSUER]: {
              tokens: { access_token: "active", token_type: "Bearer" },
            },
          },
          clientInformation: { client_id: "legacy-client" },
        }).clientInformation,
      ).toBeUndefined();
    });

    it("prefers a preregistered (static) client over the slot's", () => {
      expect(
        resolveStoredCredentials({
          activeIssuer: ISSUER,
          byIssuer: {
            [ISSUER]: {
              tokens: { access_token: "active", token_type: "Bearer" },
              clientInformation: { client_id: "dcr-client" },
            },
          },
          preregisteredClientInformation: { client_id: "static-client" },
        }).clientInformation,
      ).toEqual({ client_id: "static-client" });
    });

    it("falls back to the legacy fields when the active slot holds no tokens", () => {
      expect(
        resolveStoredCredentials({
          activeIssuer: ISSUER,
          byIssuer: { [ISSUER]: { clientInformation: { client_id: "c" } } },
          tokens: { access_token: "legacy", token_type: "Bearer" },
          clientInformation: { client_id: "legacy-client" },
        }),
      ).toEqual({
        tokens: { access_token: "legacy", token_type: "Bearer" },
        clientInformation: { client_id: "legacy-client" },
      });
    });

    it("never picks an arbitrary issuer when none is active", () => {
      expect(
        resolveStoredCredentials({
          byIssuer: {
            [ISSUER]: {
              tokens: { access_token: "orphan", token_type: "Bearer" },
            },
          },
        }),
      ).toEqual({ tokens: undefined, clientInformation: undefined });
    });

    it("does not resolve a __proto__ active issuer to the prototype", () => {
      expect(
        resolveStoredCredentials({ activeIssuer: "__proto__", byIssuer: {} })
          .tokens,
      ).toBeUndefined();
    });
  });

  describe("refreshStoredAuthToken", () => {
    const SERVER = "https://issuer-keyed.example/mcp";

    afterEach(async () => {
      await defaultSecretStore().deleteAllForServer(
        oauthSecretServerId(SERVER),
      );
    });

    it("refreshes with the active issuer's credentials and persists the rotation under it", async () => {
      const path = writeOAuthFixture({
        [SERVER]: {
          activeIssuer: ISSUER,
          byIssuer: {
            [ISSUER]: {
              tokens: { refresh_token: "active-refresh", token_type: "Bearer" },
              clientInformation: { client_id: "active-client" },
            },
            [OTHER]: {
              tokens: { refresh_token: "other-refresh", token_type: "Bearer" },
              clientInformation: { client_id: "other-client" },
            },
          },
          serverMetadata: {
            issuer: ISSUER,
            token_endpoint: `${ISSUER}/token`,
          },
        },
      });
      try {
        const refresh = vi.fn().mockResolvedValue({
          access_token: "rotated-access",
          token_type: "Bearer",
          refresh_token: "rotated-refresh",
        });
        const token = await refreshStoredAuthToken(SERVER, path, {
          refresh,
          discover: vi.fn(),
        });
        expect(token).toBe("rotated-access");
        const [, opts] = refresh.mock.calls[0]!;
        expect(opts.refreshToken).toBe("active-refresh");
        expect(opts.clientInformation).toEqual({ client_id: "active-client" });

        const persisted = (await readOAuthStore(path))?.servers[SERVER];
        expect(persisted?.activeIssuer).toBe(ISSUER);
        expect(persisted?.byIssuer?.[ISSUER]?.tokens?.refresh_token).toBe(
          "rotated-refresh",
        );
        expect(persisted?.byIssuer?.[ISSUER]?.clientInformation).toEqual({
          client_id: "active-client",
        });
        // The other issuer's slot is untouched, and nothing is written to the
        // legacy top-level fallback.
        expect(persisted?.byIssuer?.[OTHER]?.tokens?.refresh_token).toBe(
          "other-refresh",
        );
        expect(persisted?.tokens).toBeUndefined();
      } finally {
        rmSync(path, { force: true });
      }
    });

    // #2574: the write-back lands after a network round trip, so a same-server
    // write made meanwhile — here a web OAuth flow against a second AS — must
    // survive it. Only the refreshed slot's tokens may change.
    describe("concurrent same-server writes during the grant (#2574)", () => {
      const SLOT = {
        tokens: { refresh_token: "active-refresh", token_type: "Bearer" },
        clientInformation: { client_id: "active-client" },
      };
      const ROTATED = {
        access_token: "rotated-access",
        token_type: "Bearer",
        refresh_token: "rotated-refresh",
      };
      const fixture = () =>
        writeOAuthFixture({
          [SERVER]: {
            activeIssuer: ISSUER,
            byIssuer: { [ISSUER]: SLOT },
            serverMetadata: {
              issuer: ISSUER,
              token_endpoint: `${ISSUER}/token`,
            },
          },
        });

      /** A refresh grant that lets `during` rewrite the server mid-flight. */
      const refreshWhile = (
        path: string,
        during: (entry: ServerOAuthState) => ServerOAuthState | undefined,
      ) =>
        vi.fn(async () => {
          const current = (await readOAuthStore(path))!.servers[SERVER]!;
          const next = during(current);
          await writeOAuthSections(
            path,
            {
              servers: next === undefined ? {} : { [SERVER]: next },
              idpSessions: {},
            },
            { servers: [SERVER] },
          );
          return ROTATED;
        });

      it("keeps an issuer slot and activeIssuer change made during the refresh", async () => {
        const path = fixture();
        try {
          const refresh = refreshWhile(path, (entry) => ({
            ...entry,
            activeIssuer: OTHER,
            byIssuer: {
              ...entry.byIssuer,
              [OTHER]: {
                tokens: { access_token: "web-access", token_type: "Bearer" },
                clientInformation: { client_id: "web-client" },
              },
            },
          }));
          await expect(
            refreshStoredAuthToken(SERVER, path, { refresh }),
          ).resolves.toBe("rotated-access");

          const persisted = (await readOAuthStore(path))?.servers[SERVER];
          // The web flow's write survives…
          expect(persisted?.activeIssuer).toBe(OTHER);
          expect(persisted?.byIssuer?.[OTHER]?.tokens?.access_token).toBe(
            "web-access",
          );
          // …and the rotation still lands in the slot it was read from.
          expect(persisted?.byIssuer?.[ISSUER]).toEqual({
            ...SLOT,
            tokens: ROTATED,
          });
        } finally {
          rmSync(path, { force: true });
        }
      });

      it("does not resurrect a server cleared during the refresh", async () => {
        const path = fixture();
        try {
          const refresh = refreshWhile(path, () => undefined);
          await expect(
            refreshStoredAuthToken(SERVER, path, { refresh }),
          ).resolves.toBe("rotated-access");
          expect((await readOAuthStore(path))?.servers[SERVER]).toBeUndefined();
        } finally {
          rmSync(path, { force: true });
        }
      });

      it("keeps a slot whose tokens were cleared during the refresh cleared", async () => {
        const path = fixture();
        try {
          const refresh = refreshWhile(path, (entry) => ({
            ...entry,
            byIssuer: {
              [ISSUER]: { clientInformation: SLOT.clientInformation },
            },
          }));
          await refreshStoredAuthToken(SERVER, path, { refresh });
          const persisted = (await readOAuthStore(path))?.servers[SERVER];
          expect(persisted?.byIssuer?.[ISSUER]?.tokens).toBeUndefined();
          expect(persisted?.byIssuer?.[ISSUER]?.clientInformation).toEqual(
            SLOT.clientInformation,
          );
        } finally {
          rmSync(path, { force: true });
        }
      });

      it("keeps a same-issuer re-authorization made during the refresh", async () => {
        const path = fixture();
        const reauthed = {
          access_token: "web-access",
          token_type: "Bearer",
          refresh_token: "web-refresh",
        };
        try {
          const refresh = refreshWhile(path, (entry) => ({
            ...entry,
            byIssuer: { [ISSUER]: { ...SLOT, tokens: reauthed } },
          }));
          await expect(
            refreshStoredAuthToken(SERVER, path, { refresh }),
          ).resolves.toBe("rotated-access");
          const persisted = (await readOAuthStore(path))?.servers[SERVER];
          expect(persisted?.byIssuer?.[ISSUER]?.tokens).toEqual(reauthed);
        } finally {
          rmSync(path, { force: true });
        }
      });

      it("keeps a legacy entry's tokens replaced during the refresh", async () => {
        const path = writeOAuthFixture({
          [SERVER]: {
            tokens: { refresh_token: "legacy-refresh", token_type: "Bearer" },
            clientInformation: { client_id: "legacy-client" },
            serverMetadata: {
              issuer: ISSUER,
              token_endpoint: `${ISSUER}/token`,
            },
          },
        });
        const replaced = {
          access_token: "web-access",
          token_type: "Bearer",
          refresh_token: "web-refresh",
        };
        try {
          const refresh = refreshWhile(path, (entry) => ({
            ...entry,
            tokens: replaced,
          }));
          await refreshStoredAuthToken(SERVER, path, { refresh });
          expect((await readOAuthStore(path))?.servers[SERVER]?.tokens).toEqual(
            replaced,
          );
        } finally {
          rmSync(path, { force: true });
        }
      });

      it("does not resurrect an issuer slot removed during the refresh", async () => {
        const path = fixture();
        try {
          const refresh = refreshWhile(path, (entry) => ({
            ...entry,
            activeIssuer: undefined,
            byIssuer: {},
          }));
          await refreshStoredAuthToken(SERVER, path, { refresh });
          const persisted = (await readOAuthStore(path))?.servers[SERVER];
          expect(persisted?.byIssuer?.[ISSUER]).toBeUndefined();
          expect(persisted?.tokens).toBeUndefined();
        } finally {
          rmSync(path, { force: true });
        }
      });
    });

    it("reports no_client_information when the active slot has a refresh token but no client", async () => {
      const path = writeOAuthFixture({
        [SERVER]: {
          activeIssuer: ISSUER,
          byIssuer: {
            [ISSUER]: {
              tokens: { refresh_token: "active-refresh", token_type: "Bearer" },
            },
          },
          clientInformation: { client_id: "legacy-client" },
        },
      });
      try {
        await expect(
          refreshStoredAuthToken(SERVER, path, { refresh: vi.fn() }),
        ).rejects.toMatchObject({
          exitCode: 3,
          envelope: { code: "no_client_information" },
        });
      } finally {
        rmSync(path, { force: true });
      }
    });
  });

  describe("CLI flags", () => {
    let server: ReturnType<typeof createTestServerHttp>;
    let serverUrl: string;

    beforeAll(async () => {
      server = createTestServerHttp({
        serverInfo: createTestServerInfo(),
        tools: [createEchoTool()],
      });
      await server.start();
      serverUrl = server.url;
    });

    afterAll(async () => {
      await server.stop();
    });

    afterEach(async () => {
      await defaultSecretStore().deleteAllForServer(
        oauthSecretServerId(serverUrl),
      );
    });

    it("--list-stored-auth lists a server whose token is under its active issuer", async () => {
      const fixture = writeOAuthFixture({
        "https://keyed.example/mcp": issuerKeyed(ISSUER, {
          access_token: "t1",
        }),
        "https://no-active.example/mcp": {
          byIssuer: {
            [ISSUER]: { tokens: { access_token: "t2", token_type: "Bearer" } },
          },
        },
      });
      try {
        const result = await runCli(["--list-stored-auth"], {
          env: { MCP_INSPECTOR_OAUTH_STATE_PATH: fixture },
        });
        expectCliSuccess(result);
        const out = JSON.parse(result.stdout) as { storedServerUrls: string[] };
        expect(out.storedServerUrls).toEqual(["https://keyed.example/mcp"]);
      } finally {
        rmSync(fixture, { force: true });
      }
    });

    it("--use-stored-auth injects the active issuer's access token", async () => {
      const fixture = writeOAuthFixture({
        [serverUrl]: issuerKeyed(ISSUER, { access_token: "issuer-access" }),
      });
      try {
        const result = await runCli(
          [
            "--transport",
            "http",
            "--server-url",
            serverUrl,
            "--use-stored-auth",
            "--method",
            "tools/list",
          ],
          { env: { MCP_INSPECTOR_OAUTH_STATE_PATH: fixture } },
        );
        expectCliSuccess(result);
        const last = server.getRecordedRequests().at(-1)!;
        expect(last.headers?.authorization).toBe("Bearer issuer-access");
      } finally {
        rmSync(fixture, { force: true });
      }
    });

    it("--use-stored-auth refreshes the active issuer's token and persists it under that issuer", async () => {
      const tokenServer: Server = createServer((_req, res) => {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            access_token: "issuer-refreshed",
            token_type: "Bearer",
            refresh_token: "issuer-rotated",
          }),
        );
      });
      await new Promise<void>((resolve) => tokenServer.listen(0, resolve));
      const addr = tokenServer.address();
      const tokenBase =
        typeof addr === "object" && addr ? `http://127.0.0.1:${addr.port}` : "";
      const fixture = writeOAuthFixture({
        [serverUrl]: {
          ...issuerKeyed(tokenBase, { refresh_token: "issuer-refresh" }),
          serverMetadata: {
            issuer: tokenBase,
            token_endpoint: `${tokenBase}/token`,
            response_types_supported: ["code"],
            grant_types_supported: ["authorization_code", "refresh_token"],
            token_endpoint_auth_methods_supported: ["client_secret_post"],
          },
        },
      });
      try {
        const result = await runCli(
          [
            "--transport",
            "http",
            "--server-url",
            serverUrl,
            "--use-stored-auth",
            "--method",
            "tools/list",
          ],
          { env: { MCP_INSPECTOR_OAUTH_STATE_PATH: fixture } },
        );
        expectCliSuccess(result);
        const last = server.getRecordedRequests().at(-1)!;
        expect(last.headers?.authorization).toBe("Bearer issuer-refreshed");
        const persisted = (await readOAuthStore(fixture))?.servers[serverUrl];
        expect(persisted?.byIssuer?.[tokenBase]?.tokens?.refresh_token).toBe(
          "issuer-rotated",
        );
      } finally {
        rmSync(fixture, { force: true });
        await new Promise<void>((resolve) =>
          tokenServer.close(() => resolve()),
        );
      }
    });

    it("--wait-for-auth returns as soon as an issuer-keyed token lands", async () => {
      const dir = mkdtempSync(join(tmpdir(), "inspector-cli-wait-issuer-"));
      const file = join(dir, "oauth.json");
      setTimeout(() => {
        writeFileSync(
          file,
          JSON.stringify({
            servers: {
              [normalizeServerUrl(serverUrl)]: issuerKeyed(ISSUER, {
                access_token: "waited-issuer-tok",
              }),
            },
            idpSessions: {},
          }),
          "utf8",
        );
      }, 200);
      try {
        const result = await runCli(
          [
            "--transport",
            "http",
            "--server-url",
            serverUrl,
            "--wait-for-auth",
            "5",
            "--method",
            "tools/list",
          ],
          { env: { MCP_INSPECTOR_OAUTH_STATE_PATH: file } },
        );
        expectCliSuccess(result);
        const last = server.getRecordedRequests().at(-1)!;
        expect(last.headers?.authorization).toBe("Bearer waited-issuer-tok");
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    });
  });
});
