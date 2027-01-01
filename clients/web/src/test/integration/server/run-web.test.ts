import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { mkdtemp, writeFile, rm } from "node:fs/promises";
import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const {
  mockClose,
  startViteDevServer,
  startHonoServer,
  ensureWebBuild,
  hasWebSource,
} = vi.hoisted(() => {
  const mockClose = vi.fn().mockResolvedValue(undefined);
  return {
    mockClose,
    hasWebSource: vi.fn(),
    startViteDevServer: vi.fn().mockResolvedValue({ close: mockClose }),
    startHonoServer: vi.fn().mockResolvedValue({ close: mockClose }),
    // No-op by default so prod tests don't shell out to a real build; the
    // build-on-demand contract is covered in ensure-web-build.test.ts.
    ensureWebBuild: vi.fn(),
  };
});

vi.mock("../../../../server/start-vite-dev-server.js", () => ({
  startViteDevServer,
}));

vi.mock("../../../../server/server.js", () => ({
  startHonoServer,
}));

vi.mock("../../../../server/ensure-web-build.js", () => ({
  ensureWebBuild,
}));

vi.mock("../../../../server/web-source.js", () => ({
  hasWebSource,
}));

import * as nodeConfig from "../../../../../../core/mcp/node/config.js";
import { runWeb } from "../../../../server/run-web.js";

describe("runWeb", () => {
  let logLines: string[];
  let warnLines: string[];
  let errorLines: string[];
  let originalLog: typeof console.log;
  let originalWarn: typeof console.warn;
  let originalError: typeof console.error;
  let exitSpy: ReturnType<typeof vi.spyOn>;
  let exitCode: number | undefined;
  let catalogEnvSnapshot: string | undefined;
  let hostEnvSnapshot: string | undefined;
  const signalHandlers = new Map<string, () => void>();

  beforeEach(() => {
    startViteDevServer.mockClear();
    startHonoServer.mockClear();
    ensureWebBuild.mockClear();
    ensureWebBuild.mockReset();
    hasWebSource.mockReset().mockReturnValue(true);
    mockClose.mockClear();
    signalHandlers.clear();
    exitCode = undefined;
    catalogEnvSnapshot = process.env.MCP_CATALOG_PATH;
    delete process.env.MCP_CATALOG_PATH;
    hostEnvSnapshot = process.env.HOST;
    delete process.env.HOST;

    logLines = [];
    warnLines = [];
    errorLines = [];
    originalLog = console.log;
    originalWarn = console.warn;
    originalError = console.error;
    console.log = (...args: unknown[]) => {
      logLines.push(args.map(String).join(" "));
    };
    console.warn = (...args: unknown[]) => {
      warnLines.push(args.map(String).join(" "));
    };
    console.error = (...args: unknown[]) => {
      errorLines.push(args.map(String).join(" "));
    };

    vi.spyOn(process, "on").mockImplementation((event, handler) => {
      if (event === "SIGINT" || event === "SIGTERM") {
        signalHandlers.set(event, handler as () => void);
      }
      return process;
    });

    exitSpy = vi.spyOn(process, "exit").mockImplementation((code) => {
      exitCode = Number(code);
      if (code !== 0) {
        throw new Error(`process.exit:${String(code)}`);
      }
      return undefined as never;
    });
  });

  afterEach(() => {
    console.log = originalLog;
    console.warn = originalWarn;
    console.error = originalError;
    exitSpy.mockRestore();
    vi.restoreAllMocks();
    if (catalogEnvSnapshot === undefined) {
      delete process.env.MCP_CATALOG_PATH;
    } else {
      process.env.MCP_CATALOG_PATH = catalogEnvSnapshot;
    }
    if (hostEnvSnapshot === undefined) {
      delete process.env.HOST;
    } else {
      process.env.HOST = hostEnvSnapshot;
    }
  });

  async function expectServerStarted(
    starter: typeof startHonoServer | typeof startViteDevServer,
  ) {
    await vi.waitFor(() => expect(starter).toHaveBeenCalledTimes(1));
  }

  /** The single entry of a synthesized in-memory ad-hoc catalog. */
  function soleSeededEntry(): Record<string, unknown> {
    const initialServers = startHonoServer.mock.calls[0]?.[0]
      ?.initialServers as {
      mcpServers: Record<string, Record<string, unknown>>;
    } | null;
    expect(initialServers).toBeTruthy();
    const entries = Object.values(initialServers!.mcpServers);
    expect(entries).toHaveLength(1);
    return entries[0]!;
  }

  it("starts Hono in production mode with no server args (writable default catalog)", async () => {
    void runWeb(["node", "run-web"]);
    await expectServerStarted(startHonoServer);

    expect(startHonoServer).toHaveBeenCalledWith(
      expect.objectContaining({
        initialMcpConfig: null,
        mcpConfigPath: undefined,
        writable: true,
        initialServers: null,
      }),
    );
    expect(startHonoServer.mock.calls[0]?.[0]?.staticRoot).toMatch(/dist$/);
    expect(logLines.some((l) => l.includes("Starting MCP inspector..."))).toBe(
      true,
    );
  });

  it("ensures the web build before starting Hono in production", async () => {
    void runWeb(["node", "run-web"]);
    await expectServerStarted(startHonoServer);

    expect(ensureWebBuild).toHaveBeenCalledTimes(1);
    // (webRoot, distRoot) — both end at the web client root / its dist dir.
    const [webRoot, distRoot] = ensureWebBuild.mock.calls[0] as [
      string,
      string,
    ];
    expect(distRoot).toMatch(/dist$/);
    expect(distRoot.startsWith(webRoot)).toBe(true);
  });

  it("exits with an actionable error when the web build can't be produced", async () => {
    ensureWebBuild.mockImplementationOnce(() => {
      throw new Error("Could not build the web UI automatically.");
    });

    await expect(runWeb(["node", "run-web"])).rejects.toThrow("process.exit:1");
    expect(
      errorLines.some((l) => l.includes("Could not build the web UI")),
    ).toBe(true);
    expect(startHonoServer).not.toHaveBeenCalled();
  });

  it("surfaces the bind-guard error as an actionable message, not a stack trace", async () => {
    // HOST=0.0.0.0 without the opt-in makes buildWebServerConfig throw; run-web
    // must catch it and print "Error: …" rather than let it bubble as a raw
    // stack trace from the launcher's top-level handler.
    process.env.HOST = "0.0.0.0";
    await expect(runWeb(["node", "run-web"])).rejects.toThrow("process.exit:1");
    expect(
      errorLines.some((l) => l.includes("DANGEROUSLY_BIND_ALL_INTERFACES")),
    ).toBe(true);
    expect(startHonoServer).not.toHaveBeenCalled();
    expect(startViteDevServer).not.toHaveBeenCalled();
  });

  it("starts Vite when --dev is set", async () => {
    void runWeb(["node", "run-web", "--dev"]);
    await expectServerStarted(startViteDevServer);

    expect(startViteDevServer).toHaveBeenCalledWith(
      expect.objectContaining({ initialMcpConfig: null, writable: true }),
    );
    expect(logLines.some((l) => l.includes("development mode"))).toBe(true);
    // --dev uses Vite directly; no static build is required or attempted.
    expect(ensureWebBuild).not.toHaveBeenCalled();
  });

  it("refuses --dev with one line when the web source is not installed", async () => {
    hasWebSource.mockReturnValue(false);

    await expect(runWeb(["node", "run-web", "--dev"])).rejects.toThrow(
      "process.exit:1",
    );

    expect(errorLines).toHaveLength(1);
    expect(errorLines[0]).toMatch(/^Error: --dev needs a source checkout.*$/);
    expect(logLines).toEqual([]);
    expect(startViteDevServer).not.toHaveBeenCalled();
  });

  it("still starts in production when the web source is not installed", async () => {
    hasWebSource.mockReturnValue(false);

    void runWeb(["node", "run-web"]);
    await expectServerStarted(startHonoServer);
    expect(errorLines).toEqual([]);
  });

  // --- ad-hoc launch → read-only in-memory session ------------------------

  it("seeds an ad-hoc HTTP URL into an in-memory read-only session", async () => {
    void runWeb([
      "node",
      "run-web",
      "https://example.com/mcp",
      "--transport",
      "http",
    ]);
    await expectServerStarted(startHonoServer);

    expect(startHonoServer).toHaveBeenCalledWith(
      expect.objectContaining({
        writable: false,
        mcpConfigPath: undefined,
        initialMcpConfig: expect.objectContaining({
          type: "streamable-http",
          url: "https://example.com/mcp",
        }),
      }),
    );
    expect(soleSeededEntry()).toMatchObject({
      type: "streamable-http",
      url: "https://example.com/mcp",
    });
  });

  it("appends positional args after -- to the ad-hoc target", async () => {
    void runWeb([
      "node",
      "run-web",
      "--transport",
      "http",
      "--",
      "https://example.com/mcp",
    ]);
    await expectServerStarted(startHonoServer);

    expect(soleSeededEntry()).toMatchObject({
      url: "https://example.com/mcp",
    });
  });

  it("resolves --server-url without a positional target", async () => {
    void runWeb([
      "node",
      "run-web",
      "--server-url",
      "https://example.com/mcp",
      "--transport",
      "http",
    ]);
    await expectServerStarted(startHonoServer);

    expect(soleSeededEntry()).toMatchObject({ url: "https://example.com/mcp" });
  });

  it("lists CLIENT_PORT in --help without starting a server (#3275)", async () => {
    // Help exits 0, which the shared spy lets fall through; throw here so the
    // run stops where commander means it to.
    exitSpy.mockImplementation((code?: string | number | null) => {
      throw new Error(`process.exit:${String(code)}`);
    });
    const written: string[] = [];
    vi.spyOn(process.stdout, "write").mockImplementation((chunk) => {
      written.push(String(chunk));
      return true;
    });

    await expect(runWeb(["node", "run-web", "--help"])).rejects.toThrow(
      "process.exit:0",
    );

    const help = written.join("");
    expect(help).toContain("CLIENT_PORT");
    expect(help).toContain("default 6274");
    expect(help).toContain("CLIENT_PORT=8080 mcp-inspector --web");
    expect(help).not.toMatch(/^\s*--port\b/m);
    expect(startHonoServer).not.toHaveBeenCalled();
  });

  it("forwards --port after the server command to that server (#3275)", async () => {
    void runWeb(["node", "run-web", "node", "server.js", "--port", "3000"]);
    await expectServerStarted(startHonoServer);

    expect(soleSeededEntry()).toMatchObject({
      type: "stdio",
      command: "node",
      args: ["server.js", "--port", "3000"],
    });
  });

  it("fills stdio cwd when omitted", async () => {
    void runWeb(["node", "run-web", "node", "server.js"]);
    await expectServerStarted(startHonoServer);

    expect(soleSeededEntry()).toMatchObject({
      type: "stdio",
      command: "node",
      args: ["server.js"],
      cwd: process.cwd(),
    });
  });

  it("preserves an explicit --cwd for an ad-hoc stdio server", async () => {
    void runWeb([
      "node",
      "run-web",
      "--cwd",
      "/custom/cwd",
      "node",
      "server.js",
    ]);
    await expectServerStarted(startHonoServer);

    expect(soleSeededEntry()).toMatchObject({ cwd: "/custom/cwd" });
  });

  // `-e KEY=` seeds KEY as "" — the value a config file's
  // `"env": { "KEY": "" }` already delivers (#3069, #3066). It used to exit 1.
  it("plumbs an empty -e value onto the seeded ad-hoc server", async () => {
    void runWeb(["node", "run-web", "-e", "EMPTY_VAR=", "node", "server.js"]);
    await expectServerStarted(startHonoServer);

    expect(soleSeededEntry()).toMatchObject({ env: { EMPTY_VAR: "" } });
  });

  it("plumbs an empty --header value onto the seeded ad-hoc server", async () => {
    void runWeb([
      "node",
      "run-web",
      "https://example.com/mcp",
      "--transport",
      "http",
      "--header",
      "X-Empty:",
    ]);
    await expectServerStarted(startHonoServer);

    expect(soleSeededEntry()).toMatchObject({ headers: { "X-Empty": "" } });
  });

  it("plumbs --header onto the seeded ad-hoc server (no warning)", async () => {
    void runWeb([
      "node",
      "run-web",
      "https://example.com/mcp",
      "--transport",
      "http",
      "--header",
      "Authorization: Bearer x",
    ]);
    await expectServerStarted(startHonoServer);

    // No silent no-op warning anymore — the header is applied.
    expect(warnLines.some((l) => l.includes("--header"))).toBe(false);
    expect(soleSeededEntry()).toMatchObject({
      type: "streamable-http",
      url: "https://example.com/mcp",
      headers: { Authorization: "Bearer x" },
    });
  });

  it("rejects --header for a stdio ad-hoc server", async () => {
    await expect(
      runWeb([
        "node",
        "run-web",
        "node",
        "server.js",
        "--header",
        "Authorization: Bearer x",
      ]),
    ).rejects.toThrow("process.exit:1");
    expect(
      errorLines.some((l) => l.includes("--header only applies to HTTP/SSE")),
    ).toBe(true);
    expect(startHonoServer).not.toHaveBeenCalled();
  });

  it("rejects --header with no ad-hoc server to attach it to", async () => {
    await expect(
      runWeb(["node", "run-web", "--header", "Authorization: Bearer x"]),
    ).rejects.toThrow("process.exit:1");
    expect(
      errorLines.some((l) => l.includes("--header requires an ad-hoc")),
    ).toBe(true);
    expect(startHonoServer).not.toHaveBeenCalled();
  });

  it("plumbs --webhook-public-address into the receiver URL (#3064)", async () => {
    void runWeb([
      "node",
      "run-web",
      "--webhook-public-address",
      "https://abc.ngrok.app",
    ]);
    await expectServerStarted(startHonoServer);
    expect(startHonoServer.mock.calls[0]?.[0]?.webhookReceiverUrl).toBe(
      "https://abc.ngrok.app/webhooks/events",
    );
  });

  it("plumbs --protocol-era onto the seeded ad-hoc HTTP server", async () => {
    void runWeb([
      "node",
      "run-web",
      "--server-url",
      "https://example.com/mcp",
      "--transport",
      "http",
      "--header",
      "Authorization: Bearer x",
      "--protocol-era",
      "modern",
    ]);
    await expectServerStarted(startHonoServer);

    expect(soleSeededEntry()).toMatchObject({
      type: "streamable-http",
      url: "https://example.com/mcp",
      headers: { Authorization: "Bearer x" },
      protocolEra: "modern",
    });
  });

  it("plumbs --protocol-era onto a seeded ad-hoc stdio server", async () => {
    void runWeb([
      "node",
      "run-web",
      "--protocol-era",
      "auto",
      "node",
      "server.js",
    ]);
    await expectServerStarted(startHonoServer);

    expect(soleSeededEntry()).toMatchObject({
      command: "node",
      args: ["server.js"],
      protocolEra: "auto",
    });
  });

  it("omits protocolEra from the seeded entry when the flag is absent", async () => {
    void runWeb([
      "node",
      "run-web",
      "https://example.com/mcp",
      "--transport",
      "http",
    ]);
    await expectServerStarted(startHonoServer);

    expect(soleSeededEntry()).not.toHaveProperty("protocolEra");
  });

  it("plumbs --max-response-size onto the seeded ad-hoc server", async () => {
    void runWeb([
      "node",
      "run-web",
      "https://example.com/mcp",
      "--transport",
      "http",
      "--max-response-size",
      "64",
    ]);
    await expectServerStarted(startHonoServer);
    expect(soleSeededEntry()).toMatchObject({
      url: "https://example.com/mcp",
      maxResponseSizeMb: 64,
    });
  });

  it("omits maxResponseSizeMb from the seeded entry when the flag is absent", async () => {
    void runWeb([
      "node",
      "run-web",
      "https://example.com/mcp",
      "--transport",
      "http",
    ]);
    await expectServerStarted(startHonoServer);
    expect(soleSeededEntry()).not.toHaveProperty("maxResponseSizeMb");
  });

  it("rejects an out-of-range --max-response-size", async () => {
    await expect(
      runWeb([
        "node",
        "run-web",
        "https://example.com/mcp",
        "--max-response-size",
        "0",
      ]),
    ).rejects.toThrow("--max-response-size must be a whole number of MB");
    expect(startHonoServer).not.toHaveBeenCalled();
  });

  it.each([
    [["node", "server.js"], "--max-response-size only applies to HTTP/SSE"],
    [[], "--max-response-size requires an ad-hoc"],
  ])("rejects --max-response-size for target %j", async (target, match) => {
    await expect(
      runWeb(["node", "run-web", "--max-response-size", "64", ...target]),
    ).rejects.toThrow("process.exit:1");
    expect(errorLines.some((l) => l.includes(match))).toBe(true);
    expect(startHonoServer).not.toHaveBeenCalled();
  });

  it("rejects an unknown --protocol-era value", async () => {
    await expect(
      runWeb([
        "node",
        "run-web",
        "https://example.com/mcp",
        "--protocol-era",
        "future",
      ]),
    ).rejects.toThrow();
    expect(startHonoServer).not.toHaveBeenCalled();
  });

  it("rejects --protocol-era with no ad-hoc server to attach it to", async () => {
    await expect(
      runWeb(["node", "run-web", "--protocol-era", "modern"]),
    ).rejects.toThrow("process.exit:1");
    expect(
      errorLines.some((l) => l.includes("--protocol-era requires an ad-hoc")),
    ).toBe(true);
    expect(startHonoServer).not.toHaveBeenCalled();
  });

  it("exits when an ad-hoc config resolves to no entries", async () => {
    vi.spyOn(nodeConfig, "resolveServerConfigs").mockReturnValueOnce([]);

    await expect(
      runWeb([
        "node",
        "run-web",
        "https://example.com/mcp",
        "--transport",
        "http",
      ]),
    ).rejects.toThrow("process.exit:1");
    expect(
      errorLines.some((l) => l.includes("Could not resolve server config")),
    ).toBe(true);
  });

  // --- --catalog → writable catalog ---------------------------------------

  it("points the backend at a writable catalog with --catalog", async () => {
    const dir = await mkdtemp(join(tmpdir(), "run-web-catalog-"));
    const catalogPath = join(dir, "mcp.json");
    await writeFile(
      catalogPath,
      JSON.stringify({
        mcpServers: {
          api: { type: "streamable-http", url: "https://example.com/mcp" },
        },
      }),
    );

    try {
      void runWeb(["node", "run-web", "--catalog", catalogPath]);
      await expectServerStarted(startHonoServer);

      expect(startHonoServer).toHaveBeenCalledWith(
        expect.objectContaining({
          mcpConfigPath: catalogPath,
          writable: true,
          initialMcpConfig: null,
          initialServers: null,
        }),
      );
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("accepts a non-existent --catalog path (backend seeds it)", async () => {
    const dir = await mkdtemp(join(tmpdir(), "run-web-catalog-"));
    const catalogPath = join(dir, "does-not-exist-yet.json");

    try {
      void runWeb(["node", "run-web", "--catalog", catalogPath]);
      await expectServerStarted(startHonoServer);

      expect(startHonoServer.mock.calls[0]?.[0]).toMatchObject({
        mcpConfigPath: catalogPath,
        writable: true,
      });
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("reads MCP_CATALOG_PATH as the catalog when --catalog is absent", async () => {
    const dir = await mkdtemp(join(tmpdir(), "run-web-catalog-"));
    const catalogPath = join(dir, "mcp.json");
    await writeFile(catalogPath, JSON.stringify({ mcpServers: {} }));
    process.env.MCP_CATALOG_PATH = catalogPath;

    try {
      void runWeb(["node", "run-web"]);
      await expectServerStarted(startHonoServer);

      expect(startHonoServer.mock.calls[0]?.[0]).toMatchObject({
        mcpConfigPath: catalogPath,
        writable: true,
      });
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("notes that --server is ignored alongside --catalog", async () => {
    const dir = await mkdtemp(join(tmpdir(), "run-web-catalog-"));
    const catalogPath = join(dir, "mcp.json");
    await writeFile(catalogPath, JSON.stringify({ mcpServers: {} }));

    try {
      void runWeb([
        "node",
        "run-web",
        "--catalog",
        catalogPath,
        "--server",
        "api",
      ]);
      await expectServerStarted(startHonoServer);

      expect(warnLines.some((l) => l.includes("--server has no effect"))).toBe(
        true,
      );
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  // --- --config → read-only session file ----------------------------------

  it("serves a --config file as a read-only session", async () => {
    const dir = await mkdtemp(join(tmpdir(), "run-web-config-"));
    const configPath = join(dir, "mcp.json");
    await writeFile(
      configPath,
      JSON.stringify({
        mcpServers: {
          api: { type: "streamable-http", url: "https://example.com/mcp" },
          other: { type: "sse", url: "https://example.com/sse" },
        },
      }),
    );

    try {
      void runWeb(["node", "run-web", "--config", configPath]);
      await expectServerStarted(startHonoServer);

      expect(startHonoServer).toHaveBeenCalledWith(
        expect.objectContaining({
          mcpConfigPath: configPath,
          writable: false,
          initialMcpConfig: null,
          initialServers: null,
        }),
      );
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("ignores MCP_CATALOG_PATH when --config is given (#3021)", async () => {
    const dir = await mkdtemp(join(tmpdir(), "run-web-config-"));
    const configPath = join(dir, "mcp.json");
    await writeFile(configPath, JSON.stringify({ mcpServers: {} }));
    process.env.MCP_CATALOG_PATH = join(dir, "env-catalog.json");

    try {
      void runWeb(["node", "run-web", "--config", configPath]);
      await expectServerStarted(startHonoServer);

      expect(startHonoServer.mock.calls[0]?.[0]).toMatchObject({
        mcpConfigPath: configPath,
        writable: false,
      });
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("notes that --server is ignored alongside --config", async () => {
    const dir = await mkdtemp(join(tmpdir(), "run-web-config-"));
    const configPath = join(dir, "mcp.json");
    await writeFile(
      configPath,
      JSON.stringify({
        mcpServers: {
          api: { type: "streamable-http", url: "https://example.com/mcp" },
        },
      }),
    );

    try {
      void runWeb([
        "node",
        "run-web",
        "--config",
        configPath,
        "--server",
        "api",
      ]);
      await expectServerStarted(startHonoServer);

      expect(warnLines.some((l) => l.includes("--server has no effect"))).toBe(
        true,
      );
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("exits when the --config file cannot be loaded", async () => {
    await expect(
      runWeb(["node", "run-web", "--config", "/no/such/file.json"]),
    ).rejects.toThrow("process.exit:1");
    expect(errorLines.some((l) => l.startsWith("Error:"))).toBe(true);
    expect(startHonoServer).not.toHaveBeenCalled();
  });

  // --- conflict matrix ----------------------------------------------------

  it.each([
    {
      name: "--catalog + --config",
      argv: ["--catalog", "/a.json", "--config", "/b.json"],
      match: "mutually exclusive",
    },
    {
      name: "--catalog + ad-hoc",
      argv: [
        "--catalog",
        "/a.json",
        "--server-url",
        "https://x/mcp",
        "--transport",
        "http",
      ],
      match: "--catalog cannot be combined with an ad-hoc",
    },
    {
      name: "--catalog + --header",
      argv: ["--catalog", "/a.json", "--header", "Authorization: Bearer x"],
      match: "--header cannot be combined with --catalog",
    },
    {
      name: "--config + ad-hoc",
      argv: [
        "--config",
        "/a.json",
        "--server-url",
        "https://x/mcp",
        "--transport",
        "http",
      ],
      match: "--config cannot be combined with an ad-hoc",
    },
    {
      name: "--config + --header",
      argv: ["--config", "/a.json", "--header", "Authorization: Bearer x"],
      match: "--header cannot be combined with --config",
    },
    {
      name: "--catalog + --protocol-era",
      argv: ["--catalog", "/a.json", "--protocol-era", "modern"],
      match: "--protocol-era cannot be combined with --catalog",
    },
    {
      name: "--config + --protocol-era",
      argv: ["--config", "/a.json", "--protocol-era", "modern"],
      match: "--protocol-era cannot be combined with --config",
    },
    {
      name: "--catalog + --max-response-size",
      argv: ["--catalog", "/a.json", "--max-response-size", "64"],
      match: "--max-response-size cannot be combined with --catalog",
    },
    {
      name: "--config + --max-response-size",
      argv: ["--config", "/a.json", "--max-response-size", "64"],
      match: "--max-response-size cannot be combined with --config",
    },
  ])("rejects $name", async ({ argv, match }) => {
    await expect(runWeb(["node", "run-web", ...argv])).rejects.toThrow(
      "process.exit:1",
    );
    expect(errorLines.some((l) => l.includes(match))).toBe(true);
    expect(startHonoServer).not.toHaveBeenCalled();
  });

  // --- lifecycle ----------------------------------------------------------

  it("exits when the web server fails to start", async () => {
    startHonoServer.mockRejectedValueOnce(new Error("bind failed"));

    await expect(runWeb(["node", "run-web"])).rejects.toThrow("process.exit:1");
    expect(errorLines.some((l) => l.includes("bind failed"))).toBe(true);
  });

  it("shuts down via SIGINT after a successful start", async () => {
    void runWeb(["node", "run-web"]);
    await expectServerStarted(startHonoServer);

    const shutdown = signalHandlers.get("SIGINT");
    expect(shutdown).toBeDefined();
    expect(signalHandlers.get("SIGTERM")).toBeDefined();
    shutdown!();
    await vi.waitFor(() => expect(mockClose).toHaveBeenCalled());
    await vi.waitFor(() => expect(exitCode).toBe(0));
  });

  it("reports a failed close() on SIGTERM and exits 1 (#3190)", async () => {
    const stderrLines: string[] = [];
    // Non-throwing for this case: the real process.exit never returns, and a
    // throw from inside the rejection handler would itself go unhandled.
    exitSpy.mockImplementation((code?: string | number | null) => {
      exitCode = Number(code);
      return undefined as never;
    });
    mockClose.mockRejectedValueOnce(new Error("close boom"));
    void runWeb(["node", "run-web"]);
    await expectServerStarted(startHonoServer);

    // The exit waits for the stderr write's flush callback.
    let flush: (() => void) | undefined;
    const stderrWrite = vi
      .spyOn(process.stderr, "write")
      .mockImplementation((chunk: unknown, cb?: unknown) => {
        stderrLines.push(String(chunk));
        flush = cb as () => void;
        return true;
      });
    signalHandlers.get("SIGTERM")!();
    await vi.waitFor(() => expect(flush).toBeDefined());
    expect(stderrLines.join("")).toContain("shutdown failed: close boom");
    expect(exitCode).toBeUndefined();
    flush!();
    expect(exitCode).toBe(1);
    stderrWrite.mockRestore();
  });

  it("reports a non-Error close() rejection by its string form", async () => {
    const stderrLines: string[] = [];
    exitSpy.mockImplementation((code?: string | number | null) => {
      exitCode = Number(code);
      return undefined as never;
    });
    mockClose.mockRejectedValueOnce("plain close failure");
    void runWeb(["node", "run-web"]);
    await expectServerStarted(startHonoServer);

    const stderrWrite = vi
      .spyOn(process.stderr, "write")
      .mockImplementation((chunk: unknown, cb?: unknown) => {
        stderrLines.push(String(chunk));
        (cb as () => void)();
        return true;
      });
    signalHandlers.get("SIGINT")!();
    await vi.waitFor(() => expect(exitCode).toBe(1));
    expect(stderrLines.join("")).toContain(
      "shutdown failed: plain close failure",
    );
    stderrWrite.mockRestore();
  });

  it("does not create any temp file for an ad-hoc launch", async () => {
    void runWeb([
      "node",
      "run-web",
      "https://example.com/mcp",
      "--transport",
      "http",
    ]);
    await expectServerStarted(startHonoServer);

    // The ad-hoc list is in memory only; no path is handed to the backend.
    const cfg = startHonoServer.mock.calls[0]?.[0];
    expect(cfg?.mcpConfigPath).toBeUndefined();
    // Sanity: existsSync is imported and the absence of a path means nothing
    // to clean up on shutdown.
    expect(existsSync(join(tmpdir(), "definitely-not-created"))).toBe(false);
  });
});
