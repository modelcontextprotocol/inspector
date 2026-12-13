/**
 * Every `mcpdo` command that clears stored OAuth also revokes the grant at the
 * authorization server (#3257), driven through `runMcp` against a real store
 * file. The requests themselves are the shared helper's
 * (`core/cli/clear-stored-auth.ts`, tested in clients/cli); these cover the
 * wiring: which commands send them, that `oauth.revokeOnClear` and the server's
 * headers reach them, and that a failure is reported without failing the clear.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { resetNodeOAuthStorageCache } from "@inspector/core/auth/node/storage-node.js";

const callDaemon = vi.fn();

vi.mock("../src/daemon/index.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/daemon/index.js")>()),
  callDaemon: (...args: unknown[]) => callDaemon(...args),
  ensureDaemon: () => Promise.resolve({ socketPath: "/tmp/unused.sock" }),
}));

// The OAuth destination guard calls undici directly, past the fetch spy below.
vi.mock("@inspector/core/mcp/node/fetchGuard.js", async (importOriginal) => ({
  ...(await importOriginal<
    typeof import("@inspector/core/mcp/node/fetchGuard.js")
  >()),
  createGuardedFetch: (): typeof fetch => (input, init) =>
    globalThis.fetch(input, init),
}));

const { runMcp } = await import("./helpers/mcp-runner.js");

const URL_A = "https://a.example/mcp";
const URL_B = "https://b.example/mcp";
const WARNING = /Warning: could not revoke the OAuth grant/;

let dir: string;
let storeFile: string;
let env: Record<string, string>;

/** A stored grant whose authorization server sits on the server's own origin. */
function entry(url: string, withEndpoint = true): Record<string, unknown> {
  const issuer = new URL(url).origin;
  return {
    activeIssuer: issuer,
    byIssuer: {
      [issuer]: {
        tokens: {
          access_token: "a",
          token_type: "Bearer",
          refresh_token: `r-${new URL(url).host}`,
        },
      },
    },
    serverMetadata: {
      issuer,
      authorization_endpoint: `${issuer}/authorize`,
      token_endpoint: `${issuer}/token`,
      ...(withEndpoint && { revocation_endpoint: `${issuer}/revoke` }),
      response_types_supported: ["code"],
    },
  };
}

function seed(servers: Record<string, unknown>): void {
  fs.writeFileSync(storeFile, JSON.stringify({ servers, idpSessions: {} }));
  resetNodeOAuthStorageCache();
}

function writeCatalog(oauthA: Record<string, unknown>): void {
  fs.writeFileSync(
    env.MCP_CATALOG_PATH!,
    JSON.stringify({
      mcpServers: {
        a: {
          type: "streamable-http",
          url: URL_A,
          headers: { "X-Environment": "staging" },
          oauth: oauthA,
        },
        local: { command: "node", args: ["server.js"] },
      },
    }),
  );
}

function storedUrls(): string[] {
  const blob = JSON.parse(fs.readFileSync(storeFile, "utf8")) as {
    servers: Record<string, unknown>;
  };
  return Object.keys(blob.servers);
}

/** Answer every request with `status`; returns the tokens each URL received. */
function stubRevocation(status = 200) {
  return vi
    .spyOn(globalThis, "fetch")
    .mockImplementation(() => Promise.resolve(new Response(null, { status })));
}

function revoked(spy: ReturnType<typeof stubRevocation>): [string, string][] {
  return spy.mock.calls.map(([url, init]) => [
    String(url),
    new URLSearchParams(String(init?.body)).get("token") ?? "",
  ]);
}

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "mcpdo-revoke-"));
  storeFile = path.join(dir, "oauth.json");
  env = {
    MCP_INSPECTOR_OAUTH_STATE_PATH: storeFile,
    MCP_CATALOG_PATH: path.join(dir, "mcp.json"),
  };
  callDaemon.mockReset();
  callDaemon.mockResolvedValue({ connections: [] });
  writeCatalog({});
});

afterEach(() => {
  vi.restoreAllMocks();
  resetNodeOAuthStorageCache();
  fs.rmSync(dir, { recursive: true, force: true });
});

describe("auth/clear", () => {
  it("revokes the cleared grant and reports it in the JSON result", async () => {
    seed({ [URL_A]: entry(URL_A), [URL_B]: entry(URL_B) });
    const spy = stubRevocation();

    const result = await runMcp(["auth/clear", URL_A, "--format", "json"], {
      env,
    });

    expect(result.exitCode).toBe(0);
    expect(revoked(spy)).toEqual([["https://a.example/revoke", "r-a.example"]]);
    expect(JSON.parse(result.stdout)).toEqual({
      url: URL_A,
      revocation: {
        status: "revoked",
        tokenTypeHint: "refresh_token",
        endpoint: "https://a.example/revoke",
      },
    });
    expect(result.stderr).toBe("");
    expect(storedUrls()).toEqual([URL_B]);
  });

  it("sends the catalog entry's headers to the server's own origin", async () => {
    seed({ [URL_A]: entry(URL_A) });
    const spy = stubRevocation();
    await runMcp(["auth/clear", "a"], { env });
    const headers = new Headers(spy.mock.calls[0]![1]?.headers);
    expect(headers.get("x-environment")).toBe("staging");
  });

  it.each(["text", "json"])(
    "still clears, and warns, when the request fails (%s)",
    async (format) => {
      seed({ [URL_A]: entry(URL_A) });
      stubRevocation(500);

      const result = await runMcp(["auth/clear", URL_A, "--format", format], {
        env,
      });

      expect(result.exitCode).toBe(0);
      expect(result.stderr).toMatch(WARNING);
      expect(storedUrls()).toEqual([]);
      if (format === "json") {
        expect(JSON.parse(result.stdout)).toMatchObject({
          revocation: { status: "failed" },
        });
      } else {
        expect(result.stdout).toContain("Cleared");
      }
    },
  );

  it("sends nothing to a server that advertises no endpoint", async () => {
    seed({ [URL_A]: entry(URL_A, false) });
    const spy = stubRevocation();
    const result = await runMcp(["auth/clear", URL_A, "--format", "json"], {
      env,
    });
    expect(spy).not.toHaveBeenCalled();
    expect(result.stderr).toBe("");
    expect(JSON.parse(result.stdout)).toMatchObject({
      revocation: { status: "skipped", reason: "no_endpoint" },
    });
  });

  it("honors oauth.revokeOnClear: false from the catalog", async () => {
    writeCatalog({ revokeOnClear: false });
    seed({ [URL_A]: entry(URL_A) });
    const spy = stubRevocation();
    const result = await runMcp(["auth/clear", URL_A, "--format", "json"], {
      env,
    });
    expect(spy).not.toHaveBeenCalled();
    expect(JSON.parse(result.stdout)).toEqual({ url: URL_A });
    expect(storedUrls()).toEqual([]);
  });

  // Two entries for one URL share its one stored grant, so neither order of
  // entries may lose the opt-out.
  it.each([
    [false, true],
    [true, false],
  ])("lets any entry sharing the URL opt out (%s, %s)", async (one, two) => {
    const remote = (revokeOnClear: boolean) => ({
      type: "streamable-http",
      url: URL_A,
      oauth: { revokeOnClear },
    });
    fs.writeFileSync(
      env.MCP_CATALOG_PATH!,
      JSON.stringify({ mcpServers: { one: remote(one), two: remote(two) } }),
    );
    seed({ [URL_A]: entry(URL_A) });
    const spy = stubRevocation();
    await runMcp(["auth/clear", URL_A], { env });
    expect(spy).not.toHaveBeenCalled();
  });

  // One URL can be two catalog entries told apart only by a routing header.
  it.each([
    ["auth/clear, by name", ["auth/clear", "prod"], "prod"],
    ["auth/clear, by the other name", ["auth/clear", "staging"], "staging"],
    ["auth/clear, by URL: the first entry's", ["auth/clear", URL_A], "staging"],
    ["disconnect", ["disconnect", "prod", "--clear-auth"], "prod"],
  ])("sends the named entry's headers (%s)", async (_label, args, expected) => {
    const remote = (environment: string) => ({
      type: "streamable-http",
      url: URL_A,
      headers: { "X-Environment": environment },
    });
    fs.writeFileSync(
      env.MCP_CATALOG_PATH!,
      JSON.stringify({
        mcpServers: { staging: remote("staging"), prod: remote("prod") },
      }),
    );
    seed({ [URL_A]: entry(URL_A) });
    callDaemon.mockResolvedValue({
      connections: [],
      name: "prod",
      serverUrl: URL_A,
    });
    const spy = stubRevocation();
    await runMcp(args, { env });
    expect(spy).toHaveBeenCalledTimes(1);
    const headers = new Headers(spy.mock.calls[0]![1]?.headers);
    expect(headers.get("x-environment")).toBe(expected);
  });

  it("clears and revokes when the catalog cannot be read", async () => {
    fs.writeFileSync(env.MCP_CATALOG_PATH!, "{ not json");
    seed({ [URL_A]: entry(URL_A) });
    const spy = stubRevocation();
    const result = await runMcp(["auth/clear", URL_A], { env });
    expect(result.exitCode).toBe(0);
    expect(spy).toHaveBeenCalledTimes(1);
    expect(storedUrls()).toEqual([]);
  });
});

describe("auth/clear --all", () => {
  it("revokes every entry and names the ones it could not", async () => {
    seed({ [URL_A]: entry(URL_A), [URL_B]: entry(URL_B) });
    vi.spyOn(globalThis, "fetch").mockImplementation((input) =>
      Promise.resolve(
        new Response(null, {
          status: String(input).startsWith("https://b.") ? 503 : 200,
        }),
      ),
    );

    const result = await runMcp(
      ["auth/clear", "--all", "--yes", "--format", "json"],
      { env },
    );

    expect(result.exitCode).toBe(0);
    expect(JSON.parse(result.stdout)).toMatchObject({
      all: true,
      cleared: 2,
      servers: [
        { url: URL_A, revocation: { status: "revoked" } },
        { url: URL_B, revocation: { status: "failed" } },
      ],
    });
    expect(result.stderr.trim().split("\n")).toHaveLength(1);
    expect(result.stderr).toContain(`grant for ${URL_B} at`);
    expect(storedUrls()).toEqual([]);
  });

  it("leaves out the revocation of an entry that opted out", async () => {
    writeCatalog({ revokeOnClear: false });
    seed({ [URL_A]: entry(URL_A), [URL_B]: entry(URL_B) });
    const spy = stubRevocation();
    const result = await runMcp(
      ["auth/clear", "--all", "--yes", "--format", "json"],
      { env },
    );
    expect(revoked(spy).map(([url]) => url)).toEqual([
      "https://b.example/revoke",
    ]);
    expect(JSON.parse(result.stdout).servers[0]).toEqual({ url: URL_A });
  });
});

describe("connect --relogin", () => {
  const connected = {
    name: "a",
    isMru: true,
    serverIdentity: URL_A,
    connectedAt: 0,
    lastAccessedAt: 0,
  };

  it("revokes the old grant before connecting", async () => {
    seed({ [URL_A]: entry(URL_A) });
    const order: string[] = [];
    vi.spyOn(globalThis, "fetch").mockImplementation(() => {
      order.push("revoke");
      return Promise.resolve(new Response(null, { status: 200 }));
    });
    callDaemon.mockImplementation((method: string) => {
      order.push(method);
      return Promise.resolve(connected);
    });

    const result = await runMcp(
      ["connect", "a", "--relogin", "--format", "json"],
      { env },
    );

    expect(result.exitCode).toBe(0);
    expect(order).toEqual(["revoke", "connect"]);
    expect(storedUrls()).toEqual([]);
  });

  it("warns and still connects when the request fails", async () => {
    seed({ [URL_A]: entry(URL_A) });
    stubRevocation(500);
    callDaemon.mockResolvedValue(connected);
    const result = await runMcp(
      ["connect", "a", "--relogin", "--format", "json"],
      { env },
    );
    expect(result.exitCode).toBe(0);
    expect(result.stderr).toMatch(WARNING);
    expect(JSON.parse(result.stdout)).toMatchObject({ name: "a" });
  });

  it("honors oauth.revokeOnClear: false", async () => {
    writeCatalog({ revokeOnClear: false });
    seed({ [URL_A]: entry(URL_A) });
    const spy = stubRevocation();
    callDaemon.mockResolvedValue(connected);
    await runMcp(["connect", "a", "--relogin"], { env });
    expect(spy).not.toHaveBeenCalled();
    expect(storedUrls()).toEqual([]);
  });
});

describe("disconnect --clear-auth", () => {
  it("revokes, and reports a failure in both channels", async () => {
    seed({ [URL_A]: entry(URL_A) });
    const spy = stubRevocation(500);
    callDaemon.mockResolvedValue({ name: "a", serverUrl: URL_A });
    const result = await runMcp(
      ["disconnect", "a", "--clear-auth", "--format", "json"],
      { env },
    );
    expect(result.exitCode).toBe(0);
    expect(spy).toHaveBeenCalledTimes(1);
    expect(result.stderr).toMatch(WARNING);
    expect(JSON.parse(result.stdout)).toMatchObject({
      name: "a",
      clearedAuthUrl: URL_A,
      revocation: { status: "failed" },
    });
    expect(storedUrls()).toEqual([]);
  });

  // A connection can be opened with `--header`, or under a name of its own.
  it("sends the headers the connection ran with, not the catalog's", async () => {
    seed({ [URL_A]: entry(URL_A) });
    const spy = stubRevocation();
    callDaemon.mockResolvedValue({
      name: "alias",
      serverUrl: URL_A,
      clearAuth: {
        revoke: true,
        headers: [{ key: "X-Environment", value: "override" }],
      },
    });
    const result = await runMcp(
      ["disconnect", "alias", "--clear-auth", "--format", "json"],
      { env },
    );
    const headers = new Headers(spy.mock.calls[0]![1]?.headers);
    expect(headers.get("x-environment")).toBe("override");
    expect(result.stdout).not.toContain("override");
  });

  it.each([
    ["the connection", {}, false],
    ["the catalog entry", { revokeOnClear: false }, true],
  ])("honors an opt-out from %s", async (_label, oauth, revoke) => {
    writeCatalog(oauth);
    seed({ [URL_A]: entry(URL_A) });
    const spy = stubRevocation();
    callDaemon.mockResolvedValue({
      name: "a",
      serverUrl: URL_A,
      clearAuth: { revoke, headers: [] },
    });
    await runMcp(["disconnect", "a", "--clear-auth"], { env });
    expect(spy).not.toHaveBeenCalled();
    expect(storedUrls()).toEqual([]);
  });
});
