import { describe, it, expect, beforeEach, afterEach } from "vitest";
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  InMemorySecretStore,
  SECRET_FIELD_OAUTH_CLIENT_SECRET,
} from "@inspector/core/auth/node/secret-store";
import {
  headersToServerSettings,
  loadServerEntries,
  selectServerEntry,
  type ResolvedServer,
} from "@inspector/core/mcp/node/servers.js";
import { DEFAULT_CONNECTION_TIMEOUT_MS } from "@inspector/core/mcp/types.js";

describe("headersToServerSettings", () => {
  it("returns undefined when no headers are given", () => {
    expect(headersToServerSettings()).toBeUndefined();
    expect(headersToServerSettings({})).toBeUndefined();
  });

  it("builds a settings object carrying the headers as key/value pairs", () => {
    const settings = headersToServerSettings({ Authorization: "Bearer t" });
    expect(settings?.headers).toEqual([
      { key: "Authorization", value: "Bearer t" },
    ]);
    expect(settings?.metadata).toEqual({});
    expect(settings?.roots).toEqual([]);
    // The header-only shell is what the CLI/TUI hand the client when a file
    // sets no timeout, so it must carry the product default — a regression
    // back to 0 here would silently unbound every such connect (#2320).
    expect(settings?.connectionTimeout).toBe(DEFAULT_CONNECTION_TIMEOUT_MS);
  });
});

describe("loadServerEntries", () => {
  let tempDir: string;

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), "server-entries-test-"));
  });

  afterEach(() => {
    rmSync(tempDir, { recursive: true, force: true });
  });

  it("lifts disk headers, timeouts, and OAuth into per-server settings", async () => {
    const configPath = join(tempDir, "mcp.json");
    writeFileSync(
      configPath,
      JSON.stringify({
        mcpServers: {
          web: {
            type: "streamable-http",
            url: "http://x/mcp",
            headers: { Authorization: "Bearer disk" },
            connectionTimeout: 5000,
            requestTimeout: 9000,
            oauth: {
              clientId: "client-abc",
              clientSecret: "shh",
              scopes: ["a", "b"],
            },
          },
        },
      }),
    );

    const servers = await loadServerEntries({ configPath });
    const settings = servers.web?.settings;
    expect(settings?.headers).toEqual([
      { key: "Authorization", value: "Bearer disk" },
    ]);
    expect(settings?.connectionTimeout).toBe(5000);
    expect(settings?.requestTimeout).toBe(9000);
    expect(settings?.oauthClientId).toBe("client-abc");
    expect(settings?.oauthClientSecret).toBe("shh");
    expect(settings?.oauthScopes).toEqual(["a", "b"]);
  });

  it("rehydrates OAuth client secrets from the keychain when stripped on disk", async () => {
    const configPath = join(tempDir, "mcp.json");
    writeFileSync(
      configPath,
      JSON.stringify({
        mcpServers: {
          Todo0: {
            type: "streamable-http",
            url: "https://mcp.xaa.dev/mcp",
            oauth: {
              clientId: "client_febcc047cef20866-at-todo0-mcp",
              scopes: "todos.read mcp.access",
              enterpriseManaged: true,
            },
          },
        },
      }),
    );

    const secretStore = new InMemorySecretStore();
    await secretStore.set(
      "Todo0",
      SECRET_FIELD_OAUTH_CLIENT_SECRET,
      "resource-as-secret-from-keychain",
    );

    const servers = await loadServerEntries({ configPath, secretStore });
    expect(servers.Todo0?.settings?.oauthClientId).toBe(
      "client_febcc047cef20866-at-todo0-mcp",
    );
    expect(servers.Todo0?.settings?.oauthClientSecret).toBe(
      "resource-as-secret-from-keychain",
    );
    expect(servers.Todo0?.settings?.enterpriseManaged).toBe(true);
  });

  it("merges --header over disk headers while preserving disk timeouts", async () => {
    const configPath = join(tempDir, "mcp.json");
    writeFileSync(
      configPath,
      JSON.stringify({
        mcpServers: {
          web: {
            type: "streamable-http",
            url: "http://x/mcp",
            headers: { Authorization: "Bearer disk" },
            requestTimeout: 9000,
          },
        },
      }),
    );

    const servers = await loadServerEntries({
      configPath,
      headers: { Authorization: "Bearer cli" },
    });
    expect(servers.web?.settings?.headers).toEqual([
      { key: "Authorization", value: "Bearer cli" },
    ]);
    // Disk timeout survives the header override.
    expect(servers.web?.settings?.requestTimeout).toBe(9000);
  });

  it("merges --header into a server that has no disk settings", async () => {
    const configPath = join(tempDir, "mcp.json");
    writeFileSync(
      configPath,
      JSON.stringify({
        mcpServers: {
          web: { type: "streamable-http", url: "http://x/mcp" },
        },
      }),
    );

    const servers = await loadServerEntries({
      configPath,
      headers: { Authorization: "Bearer cli" },
    });
    expect(servers.web?.settings?.headers).toEqual([
      { key: "Authorization", value: "Bearer cli" },
    ]);
  });

  it("applies env and cwd overrides to stdio configs only", async () => {
    const configPath = join(tempDir, "mcp.json");
    writeFileSync(
      configPath,
      JSON.stringify({
        mcpServers: {
          local: { command: "node", args: ["server.js"], env: { A: "1" } },
          web: { type: "streamable-http", url: "http://x/mcp" },
        },
      }),
    );

    const servers = await loadServerEntries({
      configPath,
      env: { B: "2" },
      cwd: "/tmp/work",
    });
    expect(servers.local?.config).toMatchObject({
      type: "stdio",
      command: "node",
      env: { A: "1", B: "2" },
      cwd: "/tmp/work",
    });
    // Non-stdio config is left untouched by env/cwd overrides.
    expect(servers.web?.config).toMatchObject({
      type: "streamable-http",
      url: "http://x/mcp",
    });
  });

  it("seeds an empty writable catalog when --catalog is missing", async () => {
    const catalogPath = join(tempDir, "catalog.json");
    const servers = await loadServerEntries({ catalogPath });
    expect(servers).toEqual({});
    expect(existsSync(catalogPath)).toBe(true);
    expect(JSON.parse(readFileSync(catalogPath, "utf-8"))).toEqual({
      mcpServers: {},
    });
  });

  it("throws when a read-only --config file is missing (never seeds)", async () => {
    const configPath = join(tempDir, "absent.json");
    await expect(loadServerEntries({ configPath })).rejects.toThrow(
      /Config file not found/,
    );
    expect(existsSync(configPath)).toBe(false);
  });

  it("rejects --catalog and --config together", async () => {
    const catalogPath = join(tempDir, "catalog.json");
    const configPath = join(tempDir, "config.json");
    writeFileSync(catalogPath, JSON.stringify({ mcpServers: {} }));
    writeFileSync(configPath, JSON.stringify({ mcpServers: {} }));
    await expect(
      loadServerEntries({ catalogPath, configPath }),
    ).rejects.toThrow(/mutually exclusive/);
  });

  it("rejects --catalog combined with an ad-hoc target", async () => {
    const catalogPath = join(tempDir, "catalog.json");
    writeFileSync(catalogPath, JSON.stringify({ mcpServers: {} }));
    await expect(
      loadServerEntries({ catalogPath, target: ["my-server"] }),
    ).rejects.toThrow(/--catalog cannot be combined/);
  });

  it("overrides the disk protocolEra with --protocol-era, preserving the rest", async () => {
    const configPath = join(tempDir, "mcp.json");
    writeFileSync(
      configPath,
      JSON.stringify({
        mcpServers: {
          web: {
            type: "streamable-http",
            url: "http://x/mcp",
            headers: { Authorization: "Bearer disk" },
            protocolEra: "auto",
            requestTimeout: 9000,
          },
        },
      }),
    );

    const servers = await loadServerEntries({
      configPath,
      protocolEra: "modern",
    });
    expect(servers.web?.settings?.protocolEra).toBe("modern");
    expect(servers.web?.settings?.requestTimeout).toBe(9000);
    expect(servers.web?.settings?.headers).toEqual([
      { key: "Authorization", value: "Bearer disk" },
    ]);
  });

  it("applies --protocol-era to a server that has no disk settings", async () => {
    const configPath = join(tempDir, "mcp.json");
    writeFileSync(
      configPath,
      JSON.stringify({
        mcpServers: {
          web: { type: "streamable-http", url: "http://x/mcp" },
        },
      }),
    );

    const servers = await loadServerEntries({
      configPath,
      protocolEra: "auto",
    });
    expect(servers.web?.settings).toMatchObject({
      protocolEra: "auto",
      headers: [],
      connectionTimeout: DEFAULT_CONNECTION_TIMEOUT_MS,
    });
  });

  it("applies --protocol-era and --header together to an ad-hoc URL", async () => {
    const servers = await loadServerEntries({
      serverUrl: "http://x/mcp",
      transport: "http",
      headers: { Authorization: "Bearer t" },
      protocolEra: "modern",
    });
    expect(servers.x?.settings).toMatchObject({
      protocolEra: "modern",
      headers: [{ key: "Authorization", value: "Bearer t" }],
    });
  });

  it("overrides the disk skills catalog budget with --skill-catalog-max-*, preserving the rest", async () => {
    const configPath = join(tempDir, "mcp.json");
    writeFileSync(
      configPath,
      JSON.stringify({
        mcpServers: {
          web: {
            type: "streamable-http",
            url: "http://x/mcp",
            skillCatalogMaxSkills: 10,
            skillCatalogMaxBytes: 2048,
            requestTimeout: 9000,
          },
        },
      }),
    );

    const fromFile = await loadServerEntries({ configPath });
    expect(fromFile.web?.settings).toMatchObject({
      skillCatalogMaxSkills: 10,
      skillCatalogMaxBytes: 2048,
    });

    const servers = await loadServerEntries({
      configPath,
      skillCatalogMaxSkills: 3,
      skillCatalogMaxBytes: 4096,
    });
    expect(servers.web?.settings).toMatchObject({
      skillCatalogMaxSkills: 3,
      skillCatalogMaxBytes: 4096,
      requestTimeout: 9000,
    });

    const onlyBytes = await loadServerEntries({
      configPath,
      skillCatalogMaxBytes: 1,
    });
    expect(onlyBytes.web?.settings).toMatchObject({
      skillCatalogMaxSkills: 10,
      skillCatalogMaxBytes: 1,
    });
  });

  it("overrides the disk maxResponseSizeMb with --max-response-size, preserving the rest", async () => {
    const configPath = join(tempDir, "mcp.json");
    writeFileSync(
      configPath,
      JSON.stringify({
        mcpServers: {
          web: {
            type: "streamable-http",
            url: "http://x/mcp",
            maxResponseSizeMb: 64,
            requestTimeout: 9000,
          },
        },
      }),
    );
    const fromFile = await loadServerEntries({ configPath });
    expect(fromFile.web?.settings?.maxResponseSizeMb).toBe(64);
    const overridden = await loadServerEntries({
      configPath,
      maxResponseSizeMb: 2,
    });
    expect(overridden.web?.settings).toMatchObject({
      maxResponseSizeMb: 2,
      requestTimeout: 9000,
    });
  });

  it("applies --max-response-size to an ad-hoc URL with no other settings", async () => {
    const servers = await loadServerEntries({
      serverUrl: "http://x/mcp",
      transport: "http",
      maxResponseSizeMb: 2,
    });
    expect(servers.x?.settings).toMatchObject({
      maxResponseSizeMb: 2,
      connectionTimeout: DEFAULT_CONNECTION_TIMEOUT_MS,
    });
  });

  it("applies --skill-catalog-max-* to an ad-hoc URL with no other settings", async () => {
    const servers = await loadServerEntries({
      serverUrl: "http://x/mcp",
      transport: "http",
      skillCatalogMaxSkills: 5,
    });
    expect(servers.x?.settings).toMatchObject({
      skillCatalogMaxSkills: 5,
      headers: [],
      connectionTimeout: DEFAULT_CONNECTION_TIMEOUT_MS,
    });
    expect(servers.x?.settings?.skillCatalogMaxBytes).toBeUndefined();

    const bytesOnly = await loadServerEntries({
      serverUrl: "http://x/mcp",
      transport: "http",
      skillCatalogMaxBytes: 7,
    });
    expect(bytesOnly.x?.settings).toMatchObject({
      skillCatalogMaxBytes: 7,
      headers: [],
    });
  });

  it("turns on oauthDpop with --dpop over a disk entry, preserving the rest (#3193)", async () => {
    const configPath = join(tempDir, "mcp.json");
    writeFileSync(
      configPath,
      JSON.stringify({
        mcpServers: {
          web: {
            type: "streamable-http",
            url: "http://x/mcp",
            requestTimeout: 9000,
            oauth: { clientId: "disk-client" },
          },
        },
      }),
    );

    const servers = await loadServerEntries({ configPath, dpop: true });
    expect(servers.web?.settings).toMatchObject({
      oauthDpop: true,
      oauthClientId: "disk-client",
      requestTimeout: 9000,
    });
  });

  it("applies --dpop to an ad-hoc URL with no other settings (#3193)", async () => {
    const servers = await loadServerEntries({
      serverUrl: "http://x/mcp",
      transport: "http",
      dpop: true,
    });
    expect(servers.x?.settings).toMatchObject({
      oauthDpop: true,
      headers: [],
      connectionTimeout: DEFAULT_CONNECTION_TIMEOUT_MS,
    });
  });

  it("leaves a disk oauth.dpop alone when --dpop is absent or false (#3193)", async () => {
    const configPath = join(tempDir, "mcp.json");
    writeFileSync(
      configPath,
      JSON.stringify({
        mcpServers: {
          web: {
            type: "streamable-http",
            url: "http://x/mcp",
            oauth: { dpop: true },
          },
        },
      }),
    );

    const servers = await loadServerEntries({ configPath, dpop: false });
    expect(servers.web?.settings?.oauthDpop).toBe(true);
    const adHoc = await loadServerEntries({
      serverUrl: "http://x/mcp",
      transport: "http",
      dpop: false,
    });
    expect(adHoc.x?.settings).toBeUndefined();
  });

  it("gives an ad-hoc target with neither flag no settings (legacy default)", async () => {
    const servers = await loadServerEntries({ target: ["my-server"] });
    expect(servers["my-server"]?.settings).toBeUndefined();
  });

  it("builds a single ad-hoc server from a positional target", async () => {
    const servers = await loadServerEntries({
      target: ["my-server", "--flag"],
      headers: { Authorization: "Bearer t" },
    });
    expect(Object.keys(servers)).toEqual(["my-server"]);
    expect(servers["my-server"]?.config).toMatchObject({
      type: "stdio",
      command: "my-server",
      args: ["--flag"],
    });
    expect(servers["my-server"]?.settings?.headers).toEqual([
      { key: "Authorization", value: "Bearer t" },
    ]);
  });
});

describe("selectServerEntry", () => {
  const a: ResolvedServer = {
    config: { type: "stdio", command: "a" },
  };
  const b: ResolvedServer = {
    config: { type: "stdio", command: "b" },
  };

  it("returns the named entry when it exists", () => {
    expect(selectServerEntry({ a, b }, "b")).toBe(b);
  });

  it("throws listing available servers when the name is unknown", () => {
    expect(() => selectServerEntry({ a, b }, "missing")).toThrow(
      /Server 'missing' not found.*Available servers: a, b/,
    );
  });

  // #2537: `--server constructor` against a source without that server used to
  // return the inherited Object.prototype member and fail with an unrelated
  // error; it must report "not found" like any other absent name.
  it.each(["constructor", "toString", "hasOwnProperty", "__proto__"])(
    "reports an absent entry named %s as not found",
    (name) => {
      expect(() => selectServerEntry({ a, b }, name)).toThrow(
        `Server '${name}' not found. Available servers: a, b`,
      );
    },
  );

  it("returns an entry genuinely named constructor", () => {
    expect(selectServerEntry({ constructor: a, b }, "constructor")).toBe(a);
  });

  it("returns the only entry when no name is given", () => {
    expect(selectServerEntry({ a })).toBe(a);
  });

  it("throws when the source is empty and no name is given", () => {
    expect(() => selectServerEntry({})).toThrow(/No servers found/);
  });

  it("throws asking for --server when several exist and no name is given", () => {
    expect(() => selectServerEntry({ a, b })).toThrow(
      /Multiple servers found.*--server.*Available servers: a, b/,
    );
  });
});

describe("rehydrateMcpConfigFromKeychain bulk seam", () => {
  it("tolerates a store whose bulk read omits a server", async () => {
    // `getMany` is an optional seam, so an implementation — a test double, a
    // future store — may answer only for the servers it knows. The merge must
    // treat a missing entry as "no secrets" rather than reading `undefined`
    // into the config, which is what the `?? {}` guard is for.
    const { rehydrateMcpConfigFromKeychain } =
      await import("@inspector/core/mcp/node/server-secrets.js");
    const partial = {
      async get() {
        return null;
      },
      async set() {},
      async delete() {},
      async deleteAllForServer() {},
      async getMany() {
        // Deliberately answers for nobody.
        return {};
      },
    };
    const config = {
      mcpServers: {
        alpha: { type: "streamable-http" as const, url: "https://a.example" },
      },
    };
    const out = await rehydrateMcpConfigFromKeychain(config, partial);
    expect(out.mcpServers.alpha).toEqual(config.mcpServers.alpha);
  });
});
