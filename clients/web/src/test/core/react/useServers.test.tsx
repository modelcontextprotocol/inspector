/**
 * Tests for useServers — runs in happy-dom under the unit project, but
 * exercises a real `createRemoteApp` Hono instance via `app.fetch` (no TCP,
 * no port juggling) backed by a per-test tmp `mcp.json`. The route handlers
 * and on-disk persistence are exercised end-to-end alongside the React hook.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { act, renderHook, waitFor } from "@testing-library/react";
import { mkdtempSync, rmSync, writeFileSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  ServerListReloadError,
  useServers,
} from "@inspector/core/react/useServers";
import { createRemoteApp } from "@inspector/core/mcp/remote/node/server";
import {
  defaultSeedConfig,
  storedFieldsToInspectorSettings,
} from "@inspector/core/mcp/serverList";
import { InMemorySecretStore } from "@inspector/core/auth/node/secret-store";
import type { MCPConfig } from "@inspector/core/mcp/types";

interface Harness {
  fetchFn: typeof fetch;
  configPath: string;
  tempDir: string;
  closeApi: () => Promise<void>;
}

function setupHarness(): Harness {
  const tempDir = mkdtempSync(join(tmpdir(), "inspector-useServers-"));
  const configPath = join(tempDir, "mcp.json");
  const { app, close: closeApi } = createRemoteApp({
    dangerouslyOmitAuth: true,
    mcpConfigPath: configPath,
    initialConfig: { defaultEnvironment: {} },
    // Inject an in-memory secret store so the test never touches the
    // developer's real OS keychain (and so the suite passes on Linux CI
    // runners without libsecret).
    secretStore: new InMemorySecretStore(),
  });
  // Wrap so the typing matches Web fetch — Hono's app.fetch expects a Request
  // (not a URL string), so build one from string/URL inputs before dispatch.
  const fetchFn: typeof fetch = async (input, init) => {
    const req =
      input instanceof Request
        ? input
        : new Request(input as string | URL, init);
    return app.fetch(req) as Promise<Response>;
  };
  return { fetchFn, configPath, tempDir, closeApi };
}

async function teardownHarness(h: Harness): Promise<void> {
  // Closing here releases the lazy chokidar watcher started by the SSE
  // subscription useServers opens on mount. Without it the watcher would
  // hang around for the lifetime of the vitest worker — harmless for the
  // suite as a whole, but it would slow worker exit and could leak inotify
  // watches on Linux.
  await h.closeApi();
  try {
    rmSync(h.tempDir, { recursive: true });
  } catch {
    /* ignore */
  }
}

function readConfig(path: string): MCPConfig {
  return JSON.parse(readFileSync(path, "utf-8")) as MCPConfig;
}

/**
 * React's message for a render loop. It is logged, not thrown, so a looping
 * test still passes — this suite did exactly that for months (#2508), because
 * an inline `fetchFn` arrow is a new function on every render and the hook's
 * effects key off it. Every test asserts the message never appeared.
 */
const RENDER_LOOP_MESSAGE = "Maximum update depth exceeded";

function renderLoopErrors(spy: { mock: { calls: unknown[][] } }): unknown[][] {
  return spy.mock.calls.filter((args) =>
    args.some(
      (arg) =>
        (typeof arg === "string" && arg.includes(RENDER_LOOP_MESSAGE)) ||
        (arg instanceof Error && arg.message.includes(RENDER_LOOP_MESSAGE)),
    ),
  );
}

describe("useServers", () => {
  let h: Harness;
  // Passes through to the real console.error: the spy only records calls, so
  // any unrelated console.error output still reaches the console unchanged.
  let consoleError: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    h = setupHarness();
    consoleError = vi.spyOn(console, "error");
  });

  afterEach(async () => {
    try {
      expect(renderLoopErrors(consoleError)).toEqual([]);
    } finally {
      consoleError.mockRestore();
      await teardownHarness(h);
    }
  });

  it("starts in loading state, then loads and converts the seed config", async () => {
    const { result } = renderHook(() =>
      useServers({ baseUrl: "http://test.local", fetchFn: h.fetchFn }),
    );

    expect(result.current.loading).toBe(true);
    expect(result.current.servers).toEqual([]);

    await waitFor(() => {
      expect(result.current.loading).toBe(false);
    });

    const ids = result.current.servers.map((s) => s.id);
    expect(ids).toEqual([
      "filesystem-server-default",
      "everything-server-default",
      "remote-example-with-oauth-default",
    ]);
    // Map key is used as both id and name; connection initializes disconnected
    for (const s of result.current.servers) {
      expect(s.name).toBe(s.id);
      expect(s.connection).toEqual({ status: "disconnected" });
    }
    expect(result.current.error).toBeUndefined();
  });

  it("addServer persists and refreshes the list", async () => {
    const { result } = renderHook(() =>
      useServers({ baseUrl: "http://test.local", fetchFn: h.fetchFn }),
    );
    await waitFor(() => expect(result.current.loading).toBe(false));

    await act(async () => {
      await result.current.addServer("alpha", {
        type: "stdio",
        command: "node",
      });
    });

    await waitFor(() => {
      expect(result.current.servers.some((s) => s.id === "alpha")).toBe(true);
    });
    expect(readConfig(h.configPath).mcpServers.alpha).toEqual({
      type: "stdio",
      command: "node",
    });
  });

  it("importSource returns a result for a known source type", async () => {
    const { result } = renderHook(() =>
      useServers({ baseUrl: "http://test.local", fetchFn: h.fetchFn }),
    );
    await waitFor(() => expect(result.current.loading).toBe(false));

    const res = await result.current.importSource("cursor");
    expect(res.type).toBe("cursor");
    expect(typeof res.found).toBe("boolean");
    expect(Array.isArray(res.searched)).toBe(true);
  });

  it("importSource throws on an unknown source type", async () => {
    const { result } = renderHook(() =>
      useServers({ baseUrl: "http://test.local", fetchFn: h.fetchFn }),
    );
    await waitFor(() => expect(result.current.loading).toBe(false));

    await expect(result.current.importSource("bogus")).rejects.toThrow(
      /Unknown import source/,
    );
  });

  it("addServer throws on 409 (duplicate id)", async () => {
    const { result } = renderHook(() =>
      useServers({ baseUrl: "http://test.local", fetchFn: h.fetchFn }),
    );
    await waitFor(() => expect(result.current.loading).toBe(false));

    await act(async () => {
      await result.current.addServer("alpha", {
        type: "stdio",
        command: "node",
      });
    });

    await expect(
      act(async () => {
        await result.current.addServer("alpha", {
          type: "stdio",
          command: "other",
        });
      }),
    ).rejects.toThrow(/already exists/);
  });

  it("updateServer renames a key and updates config", async () => {
    writeFileSync(
      h.configPath,
      JSON.stringify({
        mcpServers: { alpha: { type: "stdio", command: "old" } },
      }),
    );

    const { result } = renderHook(() =>
      useServers({ baseUrl: "http://test.local", fetchFn: h.fetchFn }),
    );
    await waitFor(() => expect(result.current.loading).toBe(false));

    await act(async () => {
      await result.current.updateServer("alpha", "alpha-renamed", {
        type: "stdio",
        command: "new",
      });
    });

    await waitFor(() => {
      expect(result.current.servers.map((s) => s.id)).toEqual([
        "alpha-renamed",
      ]);
    });
    const cfg = readConfig(h.configPath);
    expect(cfg.mcpServers).not.toHaveProperty("alpha");
    expect(cfg.mcpServers["alpha-renamed"]).toEqual({
      type: "stdio",
      command: "new",
    });
  });

  it("removeServer drops the entry and refreshes", async () => {
    writeFileSync(
      h.configPath,
      JSON.stringify({
        mcpServers: {
          alpha: { type: "stdio", command: "node" },
          beta: { type: "stdio", command: "node" },
        },
      }),
    );

    const { result } = renderHook(() =>
      useServers({ baseUrl: "http://test.local", fetchFn: h.fetchFn }),
    );
    await waitFor(() =>
      expect(result.current.servers.map((s) => s.id)).toEqual([
        "alpha",
        "beta",
      ]),
    );

    await act(async () => {
      await result.current.removeServer("alpha");
    });

    await waitFor(() => {
      expect(result.current.servers.map((s) => s.id)).toEqual(["beta"]);
    });
  });

  it("refresh() re-reads from disk when the file changes externally", async () => {
    const { result } = renderHook(() =>
      useServers({ baseUrl: "http://test.local", fetchFn: h.fetchFn }),
    );
    await waitFor(() => expect(result.current.loading).toBe(false));

    // External edit (simulates the user editing mcp.json by hand)
    writeFileSync(
      h.configPath,
      JSON.stringify({
        mcpServers: { hand: { type: "stdio", command: "hand-edited" } },
      }),
    );

    await act(async () => {
      await result.current.refresh();
    });

    expect(result.current.servers.map((s) => s.id)).toEqual(["hand"]);
  });

  it("auto-refreshes when the /api/servers/events SSE channel signals a change", async () => {
    // Mount the hook (which also opens the SSE subscription) and let the
    // initial GET settle so we're observing a steady state before mutating
    // the file.
    let streamOpen = false;
    const fetchFn: typeof fetch = async (input, init) => {
      const res = await h.fetchFn(input, init);
      if (String(input).endsWith("/api/servers/events")) streamOpen = true;
      return res;
    };
    const { result } = renderHook(() =>
      useServers({ baseUrl: "http://test.local", fetchFn }),
    );
    // Those two conditions are all an edit needs: the backend reports any
    // change made after the stream opened, whether or not its watcher has
    // finished attaching (#3320).
    await waitFor(() => {
      expect(streamOpen).toBe(true);
      expect(result.current.loading).toBe(false);
    });

    // Simulate an external editor save. The watcher fires → SSE broadcasts
    // → the hook's reader-loop calls refresh() without us touching the
    // exposed refresh() API.
    writeFileSync(
      h.configPath,
      JSON.stringify({
        mcpServers: { external: { type: "stdio", command: "outside" } },
      }) + "\n",
    );

    await waitFor(
      () => {
        expect(result.current.servers.map((s) => s.id)).toEqual(["external"]);
      },
      { timeout: 3000 },
    );
  });

  it("refreshes through a caller's subscription instead of opening the SSE channel (#3107)", async () => {
    let notify: (() => void) | undefined;
    const unsubscribe = vi.fn();
    const subscribeServerChanges = vi.fn((listener: () => void) => {
      notify = listener;
      return unsubscribe;
    });
    const seen: string[] = [];
    const fetchFn: typeof fetch = (input, init) => {
      seen.push(String(input));
      return h.fetchFn(input, init);
    };
    const { result, unmount } = renderHook(() =>
      useServers({
        baseUrl: "http://test.local",
        fetchFn,
        subscribeServerChanges,
      }),
    );
    await waitFor(() => expect(result.current.loading).toBe(false));
    expect(seen.some((url) => url.endsWith("/api/servers/events"))).toBe(false);

    writeFileSync(
      h.configPath,
      JSON.stringify({
        mcpServers: { external: { type: "stdio", command: "outside" } },
      }) + "\n",
    );
    act(() => notify!());
    await waitFor(() =>
      expect(result.current.servers.map((s) => s.id)).toEqual(["external"]),
    );
    unmount();
    expect(unsubscribe).toHaveBeenCalledTimes(1);
  });

  it("SSE-driven refresh does not flip loading back to true (no skeleton flicker)", async () => {
    // Regression guard for the background-refresh split: a consumer
    // rendering a loading spinner / skeleton must not see `loading` go
    // true on every external mcp.json edit. The hook's SSE handler calls
    // refreshInternal(true), which skips the setLoading toggles entirely;
    // sampling a single point can miss the bug under React batching, so
    // record every observed `loading` value across the SSE cycle and
    // assert none of them is true.
    const loadingHistory: boolean[] = [];
    const { result } = renderHook(() => {
      const r = useServers({
        baseUrl: "http://test.local",
        fetchFn: h.fetchFn,
      });
      loadingHistory.push(r.loading);
      return r;
    });

    await waitFor(() => expect(result.current.loading).toBe(false));
    // Slice off the mount-phase renders; only renders after the initial
    // load are subject to the no-flicker contract.
    const baselineLen = loadingHistory.length;

    await new Promise((r) => setTimeout(r, 200));
    writeFileSync(
      h.configPath,
      JSON.stringify({
        mcpServers: { flicker: { type: "stdio", command: "outside" } },
      }) + "\n",
    );

    await waitFor(
      () => {
        expect(result.current.servers.map((s) => s.id)).toEqual(["flicker"]);
      },
      { timeout: 3000 },
    );

    const postRefreshLoadings = loadingHistory.slice(baselineLen);
    expect(postRefreshLoadings.length).toBeGreaterThan(0);
    expect(postRefreshLoadings.every((v) => v === false)).toBe(true);
  });

  it("captures the error message on fetch network failure", async () => {
    const failingFetch = vi
      .fn<typeof fetch>()
      .mockRejectedValue(new Error("network down"));
    const { result } = renderHook(() =>
      useServers({
        baseUrl: "http://test.local",
        fetchFn: failingFetch as typeof fetch,
      }),
    );
    await waitFor(() => expect(result.current.loading).toBe(false));
    expect(result.current.error).toBe("network down");
    expect(result.current.servers).toEqual([]);
  });

  it("captures the error message on HTTP 500 from the backend", async () => {
    const failingFetch = vi.fn<typeof fetch>().mockResolvedValue(
      new Response(JSON.stringify({ error: "disk full" }), {
        status: 500,
        headers: { "Content-Type": "application/json" },
      }),
    );
    const { result } = renderHook(() =>
      useServers({
        baseUrl: "http://test.local",
        fetchFn: failingFetch as typeof fetch,
      }),
    );
    await waitFor(() => expect(result.current.loading).toBe(false));
    expect(result.current.error).toBe("disk full");
  });

  it("falls back to HTTP status when the error body has no `error` field", async () => {
    const failingFetch = vi
      .fn<typeof fetch>()
      .mockResolvedValue(new Response("oops", { status: 502 }));
    const { result } = renderHook(() =>
      useServers({
        baseUrl: "http://test.local",
        fetchFn: failingFetch as typeof fetch,
      }),
    );
    await waitFor(() => expect(result.current.loading).toBe(false));
    expect(result.current.error).toBe("HTTP 502");
  });

  it("sends the x-mcp-remote-auth header when authToken is provided", async () => {
    const seenHeaders: Headers[] = [];
    const sniffingFetch: typeof fetch = async (input, init) => {
      seenHeaders.push(new Headers(init?.headers));
      return h.fetchFn(input, init);
    };
    const { result } = renderHook(() =>
      useServers({
        baseUrl: "http://test.local",
        authToken: "secret",
        fetchFn: sniffingFetch,
      }),
    );
    await waitFor(() => expect(result.current.loading).toBe(false));
    expect(seenHeaders[0]?.get("x-mcp-remote-auth")).toBe("Bearer secret");
  });

  it("updateServerSettings persists the new settings node without touching config", async () => {
    writeFileSync(
      h.configPath,
      JSON.stringify({
        mcpServers: {
          alpha: { type: "streamable-http", url: "https://x.test/mcp" },
        },
      }),
    );

    const { result } = renderHook(() =>
      useServers({ baseUrl: "http://test.local", fetchFn: h.fetchFn }),
    );
    await waitFor(() => expect(result.current.loading).toBe(false));

    await act(async () => {
      await result.current.updateServerSettings("alpha", {
        headers: [{ key: "X-Tenant", value: "acme" }],
        env: [],
        metadata: { trace: "abc" },
        connectionTimeout: 5000,
        requestTimeout: 30000,
        taskTtl: 30000,
        maxFetchRequests: 1000,
        roots: [],
      });
    });

    await waitFor(() => {
      expect(result.current.servers[0]?.settings).toEqual({
        headers: [{ key: "X-Tenant", value: "acme" }],
        env: [],
        metadata: { trace: "abc" },
        connectionTimeout: 5000,
        requestTimeout: 30000,
        taskTtl: 30000,
        maxFetchRequests: 1000,
        autoRefreshOnListChanged: false,
        paginatedLists: false,
        roots: [],
      });
    });
    // Spread into a plain record: the entry's type is a union of transports.
    const stored: Record<string, unknown> = {
      ...readConfig(h.configPath).mcpServers.alpha,
    };
    // Post-#1358: settings round-trip onto top-level keys on disk, no
    // nested `settings` wrapper. Each non-zero/non-empty field surfaces
    // as a sibling of `type` / `url`.
    expect(stored.type).toBe("streamable-http");
    expect(stored.url).toBe("https://x.test/mcp");
    expect(stored).not.toHaveProperty("settings");
    expect(stored.headers).toEqual({ "X-Tenant": "acme" });
    expect(stored.metadata).toEqual({ trace: "abc" });
    expect(stored.connectionTimeout).toBe(5000);
    expect(stored.requestTimeout).toBe(30000);
    expect(stored.taskTtl).toBe(30000);
  });

  it("updateServerSettings throws when the target id does not exist (server-side 404)", async () => {
    const { result } = renderHook(() =>
      useServers({ baseUrl: "http://test.local", fetchFn: h.fetchFn }),
    );
    await waitFor(() => expect(result.current.loading).toBe(false));

    await expect(
      act(async () => {
        await result.current.updateServerSettings("nonexistent", {
          headers: [],
          env: [],
          metadata: {},
          connectionTimeout: 0,
          requestTimeout: 0,
          taskTtl: 0,
          maxFetchRequests: 1000,
          roots: [],
        });
      }),
    ).rejects.toThrow(/not found/);
  });

  it("addServer and updateServer persist the settings they are given (#3277)", async () => {
    const { result } = renderHook(() =>
      useServers({ baseUrl: "http://test.local", fetchFn: h.fetchFn }),
    );
    await waitFor(() => expect(result.current.loading).toBe(false));
    const config = {
      type: "streamable-http",
      url: "https://x.test/mcp",
    } as const;
    const stored = () => readConfig(h.configPath).mcpServers.imported;

    // The secret goes where one typed into Server Settings goes: out of
    // mcp.json. Headers are saved as written, as Server Settings saves them.
    await act(() =>
      result.current.addServer(
        "imported",
        config,
        storedFieldsToInspectorSettings({
          headers: { "X-A": "1" },
          oauth: { clientId: "id", clientSecret: "shh" },
        }),
      ),
    );
    expect(stored()).toEqual({
      ...config,
      headers: { "X-A": "1" },
      oauth: { clientId: "id" },
    });

    await act(() =>
      result.current.updateServer(
        "imported",
        "imported",
        config,
        storedFieldsToInspectorSettings({
          headers: { "X-B": "2" },
          elicitCapability: "url",
        }),
      ),
    );
    expect(stored()).toEqual({
      ...config,
      headers: { "X-B": "2" },
      elicitCapability: "url",
    });
  });

  it("updateServer preserves the existing settings node across a config update", async () => {
    writeFileSync(
      h.configPath,
      JSON.stringify({
        mcpServers: {
          alpha: {
            type: "streamable-http",
            url: "https://x.test/mcp",
            // Post-#1358 flat shape on disk; the hook lifts `headers` into
            // the pair-array `settings.headers` it exposes.
            headers: { "X-Keep": "yes" },
          },
        },
      }),
    );

    const { result } = renderHook(() =>
      useServers({ baseUrl: "http://test.local", fetchFn: h.fetchFn }),
    );
    await waitFor(() => expect(result.current.loading).toBe(false));

    await act(async () => {
      // ServerConfigModal saves do not touch settings; updateServer must not
      // drop them, otherwise the user loses persisted headers / metadata when
      // they tweak the URL.
      await result.current.updateServer("alpha", "alpha", {
        type: "streamable-http",
        url: "https://x.test/other",
      });
    });

    await waitFor(() => {
      expect(result.current.servers[0]?.config).toMatchObject({
        url: "https://x.test/other",
      });
    });
    expect(result.current.servers[0]?.settings).toEqual({
      headers: [{ key: "X-Keep", value: "yes" }],
      env: [],
      metadata: {},
      // Absent connectionTimeout on disk reads back as the 30 s product
      // default for the form (#2320).
      connectionTimeout: 30000,
      requestTimeout: 0,
      // Absent taskTtl on disk reads back as the product default for the form.
      taskTtl: 60000,
      maxFetchRequests: 1000,
      // Absent autoRefreshOnListChanged on disk reads back as false.
      autoRefreshOnListChanged: false,
      paginatedLists: false,
      // Absent roots on disk reads back as an empty list for the form.
      roots: [],
    });
  });

  it("reorderServers persists the new order to disk and updates the list", async () => {
    writeFileSync(
      h.configPath,
      JSON.stringify({
        mcpServers: {
          alpha: { type: "stdio", command: "a" },
          beta: { type: "stdio", command: "b" },
          gamma: { type: "stdio", command: "g" },
        },
      }),
    );

    const { result } = renderHook(() =>
      useServers({ baseUrl: "http://test.local", fetchFn: h.fetchFn }),
    );
    await waitFor(() =>
      expect(result.current.servers.map((s) => s.id)).toEqual([
        "alpha",
        "beta",
        "gamma",
      ]),
    );

    await act(async () => {
      await result.current.reorderServers(["gamma", "alpha", "beta"]);
    });

    await waitFor(() => {
      expect(result.current.servers.map((s) => s.id)).toEqual([
        "gamma",
        "alpha",
        "beta",
      ]);
    });
    // mcp.json map iteration order reflects the new order.
    expect(Object.keys(readConfig(h.configPath).mcpServers)).toEqual([
      "gamma",
      "alpha",
      "beta",
    ]);
  });

  it("reorderServers updates the list optimistically before the round-trip resolves", async () => {
    writeFileSync(
      h.configPath,
      JSON.stringify({
        mcpServers: {
          alpha: { type: "stdio", command: "a" },
          beta: { type: "stdio", command: "b" },
        },
      }),
    );

    let resolvePut: (() => void) | undefined;
    const gatedFetch: typeof fetch = async (input, init) => {
      const url = input instanceof Request ? input.url : String(input);
      if (init?.method === "PUT" && url.endsWith("/api/servers/order")) {
        // Hold the PUT response open so we can observe the optimistic state
        // that must already be applied before the network settles.
        await new Promise<void>((r) => {
          resolvePut = r;
        });
      }
      return h.fetchFn(input, init);
    };

    const { result } = renderHook(() =>
      useServers({ baseUrl: "http://test.local", fetchFn: gatedFetch }),
    );
    await waitFor(() =>
      expect(result.current.servers.map((s) => s.id)).toEqual([
        "alpha",
        "beta",
      ]),
    );

    let pending: Promise<void>;
    act(() => {
      pending = result.current.reorderServers(["beta", "alpha"]);
    });

    // Optimistic reorder is visible while the PUT is still in flight.
    await waitFor(() =>
      expect(result.current.servers.map((s) => s.id)).toEqual([
        "beta",
        "alpha",
      ]),
    );

    await act(async () => {
      resolvePut?.();
      await pending;
    });
  });

  it("reorderServers reverts to disk truth and throws when the set no longer matches (409)", async () => {
    writeFileSync(
      h.configPath,
      JSON.stringify({
        mcpServers: {
          alpha: { type: "stdio", command: "a" },
          beta: { type: "stdio", command: "b" },
        },
      }),
    );

    const { result } = renderHook(() =>
      useServers({ baseUrl: "http://test.local", fetchFn: h.fetchFn }),
    );
    await waitFor(() =>
      expect(result.current.servers.map((s) => s.id)).toEqual([
        "alpha",
        "beta",
      ]),
    );

    // Incomplete set (missing `beta`) — the backend rejects with 409 and the
    // hook re-fetches, snapping the list back to the on-disk order.
    await expect(
      act(async () => {
        await result.current.reorderServers(["alpha"]);
      }),
    ).rejects.toThrow(/does not match/);

    await waitFor(() => {
      expect(result.current.servers.map((s) => s.id)).toEqual([
        "alpha",
        "beta",
      ]);
    });
    expect(Object.keys(readConfig(h.configPath).mcpServers)).toEqual([
      "alpha",
      "beta",
    ]);
  });

  it("updateServer throws the backend error message on a non-ok response", async () => {
    // Drive the mutator through a fetchFn that serves the initial GET from the
    // real app but fails the PUT, so the updateServer !res.ok throw path runs.
    const fetchFn: typeof fetch = async (input, init) => {
      const url = input instanceof Request ? input.url : String(input);
      if (init?.method === "PUT") {
        return new Response(JSON.stringify({ error: "put blew up" }), {
          status: 500,
          headers: { "Content-Type": "application/json" },
        });
      }
      return h.fetchFn(url, init);
    };
    const { result } = renderHook(() =>
      useServers({ baseUrl: "http://test.local", fetchFn }),
    );
    await waitFor(() => expect(result.current.loading).toBe(false));

    await expect(
      act(async () => {
        await result.current.updateServer("alpha", "alpha", {
          type: "stdio",
          command: "node",
        });
      }),
    ).rejects.toThrow("put blew up");
  });

  it("removeServer throws the backend error message on a non-ok response", async () => {
    const fetchFn: typeof fetch = async (input, init) => {
      const url = input instanceof Request ? input.url : String(input);
      if (init?.method === "DELETE") {
        return new Response(JSON.stringify({ error: "delete blew up" }), {
          status: 500,
          headers: { "Content-Type": "application/json" },
        });
      }
      return h.fetchFn(url, init);
    };
    const { result } = renderHook(() =>
      useServers({ baseUrl: "http://test.local", fetchFn }),
    );
    await waitFor(() => expect(result.current.loading).toBe(false));

    await expect(
      act(async () => {
        await result.current.removeServer("filesystem-server-default");
      }),
    ).rejects.toThrow("delete blew up");
  });

  it("importSource throws the backend error message on a non-ok response", async () => {
    const fetchFn: typeof fetch = async (input, init) => {
      const url = input instanceof Request ? input.url : String(input);
      if (url.includes("/api/import-source")) {
        return new Response(JSON.stringify({ error: "import blew up" }), {
          status: 500,
          headers: { "Content-Type": "application/json" },
        });
      }
      return h.fetchFn(url, init);
    };
    const { result } = renderHook(() =>
      useServers({ baseUrl: "http://test.local", fetchFn }),
    );
    await waitFor(() => expect(result.current.loading).toBe(false));

    await expect(result.current.importSource("cursor")).rejects.toThrow(
      "import blew up",
    );
  });

  it("reorderServers rethrows a non-Error rejection wrapped as an Error", async () => {
    writeFileSync(
      h.configPath,
      JSON.stringify({
        mcpServers: {
          alpha: { type: "stdio", command: "a" },
          beta: { type: "stdio", command: "b" },
        },
      }),
    );

    const fetchFn: typeof fetch = async (input, init) => {
      const url = input instanceof Request ? input.url : String(input);
      if (init?.method === "PUT" && url.endsWith("/api/servers/order")) {
        // Reject with a non-Error so the `err instanceof Error` false
        // branch (wrap-as-Error) is taken.
        return Promise.reject("string failure");
      }
      return h.fetchFn(url, init);
    };
    const { result } = renderHook(() =>
      useServers({ baseUrl: "http://test.local", fetchFn }),
    );
    await waitFor(() =>
      expect(result.current.servers.map((s) => s.id)).toEqual([
        "alpha",
        "beta",
      ]),
    );

    await expect(
      act(async () => {
        await result.current.reorderServers(["beta", "alpha"]);
      }),
    ).rejects.toThrow("string failure");

    // Reverted to disk truth after the failed round-trip.
    await waitFor(() => {
      expect(result.current.servers.map((s) => s.id)).toEqual([
        "alpha",
        "beta",
      ]);
    });
  });

  it("reorderServers keeps stray entries the requested order omitted", async () => {
    // Defensive stray-keep branch: pass an order that drops `beta`. The
    // optimistic setter appends the un-listed entry at the end so nothing
    // vanishes before the failed-reorder refresh reconciles. The PUT 409s
    // (incomplete set), so the list reverts — but the optimistic stray-keep
    // ran first, which is the branch under test.
    writeFileSync(
      h.configPath,
      JSON.stringify({
        mcpServers: {
          alpha: { type: "stdio", command: "a" },
          beta: { type: "stdio", command: "b" },
        },
      }),
    );

    let resolvePut: (() => void) | undefined;
    const observed: string[][] = [];
    const fetchFn: typeof fetch = async (input, init) => {
      const url = input instanceof Request ? input.url : String(input);
      if (init?.method === "PUT" && url.endsWith("/api/servers/order")) {
        // Hold the PUT so we can sample the optimistic stray-kept order.
        await new Promise<void>((r) => {
          resolvePut = r;
        });
      }
      return h.fetchFn(url, init);
    };
    const { result } = renderHook(() =>
      useServers({ baseUrl: "http://test.local", fetchFn }),
    );
    await waitFor(() =>
      expect(result.current.servers.map((s) => s.id)).toEqual([
        "alpha",
        "beta",
      ]),
    );

    let pending: Promise<void>;
    act(() => {
      // Only `alpha` in the order; `beta` is the stray that must be kept.
      pending = result.current.reorderServers(["alpha"]);
    });

    await waitFor(() => {
      observed.push(result.current.servers.map((s) => s.id));
      // alpha first (requested), beta appended as the stray.
      expect(result.current.servers.map((s) => s.id)).toEqual([
        "alpha",
        "beta",
      ]);
    });

    await act(async () => {
      resolvePut?.();
      await pending.catch(() => undefined);
    });
  });

  it("ignores an SSE channel that responds non-ok (no crash, list stays)", async () => {
    // The events subscription returns !ok, hitting the `!res.ok || !res.body`
    // early return so the reader loop is never entered.
    const fetchFn: typeof fetch = async (input, init) => {
      const url = input instanceof Request ? input.url : String(input);
      if (url.endsWith("/api/servers/events")) {
        return new Response("nope", { status: 503 });
      }
      return h.fetchFn(url, init);
    };
    const { result } = renderHook(() =>
      useServers({ baseUrl: "http://test.local", fetchFn }),
    );
    await waitFor(() => expect(result.current.loading).toBe(false));
    // The hook still loaded the list from the (real) GET handler.
    expect(result.current.servers.length).toBeGreaterThan(0);
  });

  it("ignores an SSE channel with no body (no crash)", async () => {
    // ok:true but a null body — exercises the `!res.body` half of the guard.
    const fetchFn: typeof fetch = async (input, init) => {
      const url = input instanceof Request ? input.url : String(input);
      if (url.endsWith("/api/servers/events")) {
        // A real Response constructed from `null` has a null `.body`,
        // so the guard is exercised through the actual Response API.
        return new Response(null, { status: 200 });
      }
      return h.fetchFn(url, init);
    };
    const { result } = renderHook(() =>
      useServers({ baseUrl: "http://test.local", fetchFn }),
    );
    await waitFor(() => expect(result.current.loading).toBe(false));
    expect(result.current.servers.length).toBeGreaterThan(0);
  });

  it("survives an SSE reader that throws mid-stream (catch swallows it)", async () => {
    // A body whose reader.read() rejects — the reader-loop catch swallows the
    // error and the hook stays in last-known-good state.
    const fetchFn: typeof fetch = async (input, init) => {
      const url = input instanceof Request ? input.url : String(input);
      if (url.endsWith("/api/servers/events")) {
        // A real stream whose first pull throws — `reader.read()` then
        // rejects exactly as a broken network body would, with no cast.
        const body = new ReadableStream<Uint8Array>({
          pull() {
            throw new Error("stream broke");
          },
        });
        return new Response(body, { status: 200 });
      }
      return h.fetchFn(url, init);
    };
    const { result } = renderHook(() =>
      useServers({ baseUrl: "http://test.local", fetchFn }),
    );
    await waitFor(() => expect(result.current.loading).toBe(false));
    expect(result.current.error).toBeUndefined();
    expect(result.current.servers.length).toBeGreaterThan(0);
  });

  it("SSE reader loop fires a background refresh once per multi-frame chunk", async () => {
    // A single decode chunk carrying two `\n\n`-separated frames must collapse
    // to one refresh (sawFrame true once), then the stream ends (done:true).
    writeFileSync(
      h.configPath,
      JSON.stringify({
        mcpServers: { seed: { type: "stdio", command: "s" } },
      }),
    );

    // The chunk is held back until the test has mutated the file, so the
    // resulting list can only come from a refresh this chunk triggered. This
    // test passed ungated only while an inline `fetchFn` kept the hook in a
    // render loop whose repeated refreshes read the edit on their own (#2508).
    let releaseChunk: (() => void) | undefined;
    const chunkReleased = new Promise<void>((r) => {
      releaseChunk = r;
    });
    let reads = 0;
    let listReads = 0;
    const encoder = new TextEncoder();
    const fetchFn: typeof fetch = async (input, init) => {
      const url = input instanceof Request ? input.url : String(input);
      if (url.endsWith("/api/servers/events")) {
        const body = new ReadableStream<Uint8Array>({
          async pull(controller) {
            reads += 1;
            if (reads === 1) {
              await chunkReleased;
              // Two data frames in one chunk → one background refresh. Both
              // carry an `event:` line: an empty frame is skipped as inert,
              // so `event: change\n\n\n\n` would hold only one.
              controller.enqueue(
                encoder.encode("event: change\n\nevent: change\n\n"),
              );
              return;
            }
            controller.close();
          },
        });
        return new Response(body, { status: 200 });
      }
      if (url.endsWith("/api/servers") && (init?.method ?? "GET") === "GET") {
        listReads += 1;
      }
      return h.fetchFn(url, init);
    };
    const { result } = renderHook(() =>
      useServers({ baseUrl: "http://test.local", fetchFn }),
    );
    await waitFor(() => expect(result.current.loading).toBe(false));
    expect(result.current.servers.map((s) => s.id)).toEqual(["seed"]);
    const readsBeforeChunk = listReads;

    // Mutate disk, then release the chunk so its refresh re-reads it.
    writeFileSync(
      h.configPath,
      JSON.stringify({
        mcpServers: { afterframe: { type: "stdio", command: "x" } },
      }),
    );
    releaseChunk?.();

    await waitFor(
      () => {
        expect(result.current.servers.map((s) => s.id)).toEqual(["afterframe"]);
      },
      { timeout: 3000 },
    );
    // Two frames, one chunk, one re-fetch.
    expect(listReads - readsBeforeChunk).toBe(1);
  });

  it("parses CRLF-delimited SSE frames as change notifications (#2006)", async () => {
    // SSE permits CRLF line endings, and this hook is a hand-rolled parser
    // (EventSource can't send `x-mcp-remote-auth`). Matching only `\n\n` left
    // a CRLF frame buffered forever, so an external mcp.json edit never
    // reached the list.
    writeFileSync(
      h.configPath,
      JSON.stringify({
        mcpServers: { seed: { type: "stdio", command: "s" } },
      }),
    );

    // The frame is held back until the test has mutated the file, so the
    // resulting list can only come from a refresh this frame triggered.
    let releaseFrame: (() => void) | undefined;
    const framed = new Promise<void>((r) => {
      releaseFrame = r;
    });
    const encoder = new TextEncoder();
    // Referentially stable: an inline arrow re-subscribes on every render, and
    // the re-subscription's own mount refresh would pick the edit up on its
    // own — passing whether or not the frame was ever parsed.
    const fetchFn: typeof fetch = async (input, init) => {
      const url = input instanceof Request ? input.url : String(input);
      if (url.endsWith("/api/servers/events")) {
        // A real ReadableStream in a real Response — `pull` is only invoked
        // when the hook's reader asks for a chunk, so awaiting inside it
        // gates delivery exactly the way a hand-rolled reader double would,
        // while keeping the mock type-checked against the Response API.
        const stream = new ReadableStream<Uint8Array>({
          async pull(controller) {
            await framed;
            controller.enqueue(encoder.encode("event: change\r\n\r\n"));
            controller.close();
          },
        });
        return new Response(stream, { status: 200 });
      }
      return h.fetchFn(url, init);
    };
    const { result } = renderHook(() =>
      useServers({ baseUrl: "http://test.local", fetchFn }),
    );
    await waitFor(() => expect(result.current.loading).toBe(false));
    expect(result.current.servers.map((s) => s.id)).toEqual(["seed"]);

    writeFileSync(
      h.configPath,
      JSON.stringify({
        mcpServers: { aftercrlf: { type: "stdio", command: "x" } },
      }),
    );
    releaseFrame?.();

    await waitFor(
      () => {
        expect(result.current.servers.map((s) => s.id)).toEqual(["aftercrlf"]);
      },
      { timeout: 3000 },
    );
  });

  it("does not split a CRLF frame separator straddling two chunks (#2006)", async () => {
    // The bare-CR terminator is deliberately not accepted: a chunk ending in
    // `…\r\n\r` would otherwise read as a completed frame, and the `\n`
    // arriving next would start a bogus one. Deliver exactly that split and
    // assert the frame is recognized once — only after both halves land.
    writeFileSync(
      h.configPath,
      JSON.stringify({
        mcpServers: { seed: { type: "stdio", command: "s" } },
      }),
    );

    let releaseFirstHalf: (() => void) | undefined;
    const firstHalf = new Promise<void>((r) => {
      releaseFirstHalf = r;
    });
    let releaseSecondHalf: (() => void) | undefined;
    const secondHalf = new Promise<void>((r) => {
      releaseSecondHalf = r;
    });
    let listGets = 0;
    let chunks = 0;
    const encoder = new TextEncoder();
    const fetchFn: typeof fetch = async (input, init) => {
      const url = input instanceof Request ? input.url : String(input);
      if (url.endsWith("/api/servers/events")) {
        // `pull` runs once per chunk the hook's reader consumes, so `chunks`
        // reaching 2 proves the half-separator chunk was read and parsed.
        const stream = new ReadableStream<Uint8Array>({
          async pull(controller) {
            chunks += 1;
            if (chunks === 1) {
              await firstHalf;
              controller.enqueue(encoder.encode("event: change\r\n\r"));
              return;
            }
            if (chunks === 2) {
              await secondHalf;
              controller.enqueue(encoder.encode("\n"));
              return;
            }
            controller.close();
          },
        });
        return new Response(stream, { status: 200 });
      }
      if (url.endsWith("/api/servers")) listGets += 1;
      return h.fetchFn(url, init);
    };
    const { result } = renderHook(() =>
      useServers({ baseUrl: "http://test.local", fetchFn }),
    );
    await waitFor(() => expect(result.current.loading).toBe(false));
    expect(listGets).toBe(1);

    // Half a separator is not a frame: no refresh yet.
    releaseFirstHalf?.();
    await waitFor(() => expect(chunks).toBeGreaterThanOrEqual(2));
    await new Promise((r) => setTimeout(r, 100));
    expect(listGets).toBe(1);

    writeFileSync(
      h.configPath,
      JSON.stringify({
        mcpServers: { aftersplit: { type: "stdio", command: "x" } },
      }),
    );
    releaseSecondHalf?.();

    await waitFor(
      () => {
        expect(result.current.servers.map((s) => s.id)).toEqual(["aftersplit"]);
      },
      { timeout: 3000 },
    );
    expect(listGets).toBe(2);
  });

  it("ignores the backend's inert priming comment frame (#1858)", async () => {
    // The backend opens every SSE stream with a `:` comment so a streaming
    // fetch() resolves on Firefox at all. That frame carries no event/data
    // field and must NOT be read as a change — otherwise every connection
    // would fire a spurious background re-fetch on open.
    writeFileSync(
      h.configPath,
      JSON.stringify({
        mcpServers: { seed: { type: "stdio", command: "s" } },
      }),
    );

    // Count list GETs rather than watching the rendered list: a spurious
    // refresh fires the instant the priming frame is read, so it would race
    // ahead of any later disk mutation and land the same data — invisible in
    // the output but a real extra round-trip on every connection.
    let listGets = 0;
    let reads = 0;
    let releaseSecondRead: (() => void) | undefined;
    const secondRead = new Promise<void>((r) => {
      releaseSecondRead = r;
    });
    const encoder = new TextEncoder();
    // Must be referentially stable: the hook's SSE effect keys off `fetchFn`,
    // so an inline arrow would re-subscribe (and re-refresh) every render and
    // inflate the very count this test asserts on.
    const fetchFn: typeof fetch = async (input, init) => {
      const url = input instanceof Request ? input.url : String(input);
      if (url.endsWith("/api/servers/events")) {
        // `pull` runs once per read, so the counting and the blocking
        // second read work the same way they would on a hand-rolled reader
        // double — while staying type-checked against the Response API.
        const body = new ReadableStream<Uint8Array>({
          async pull(controller) {
            reads += 1;
            // Priming comment only — no `event:` / `data:` line.
            if (reads === 1) {
              controller.enqueue(encoder.encode(":\n\n"));
              return;
            }
            // Hold the stream open so the loop can't end and let a
            // teardown-time settle hide a queued refresh.
            await secondRead;
            controller.close();
          },
        });
        return new Response(body, { status: 200 });
      }
      if (url.endsWith("/api/servers")) listGets += 1;
      return h.fetchFn(url, init);
    };
    const { result } = renderHook(() =>
      useServers({ baseUrl: "http://test.local", fetchFn }),
    );
    await waitFor(() => expect(result.current.loading).toBe(false));
    expect(result.current.servers.map((s) => s.id)).toEqual(["seed"]);

    // The priming frame has been consumed (the loop is parked on read #2).
    await waitFor(() => expect(reads).toBeGreaterThanOrEqual(2));
    await new Promise((r) => setTimeout(r, 100));

    // Exactly one GET: the hook's mount refresh. The comment frame added none.
    expect(listGets).toBe(1);

    await act(async () => {
      releaseSecondRead?.();
      await Promise.resolve();
    });
  });

  it("falls back to globalThis.fetch when no fetchFn is provided", async () => {
    // No fetchFn → the `doFetch = fetchFn ?? globalThis.fetch` default branch.
    const globalFetch = vi
      .fn<typeof fetch>()
      .mockImplementation((input, init) => {
        const url = input instanceof Request ? input.url : String(input);
        return h.fetchFn(url, init);
      });
    const original = globalThis.fetch;
    globalThis.fetch = globalFetch as typeof fetch;
    try {
      const { result } = renderHook(() =>
        useServers({ baseUrl: "http://test.local" }),
      );
      await waitFor(() => expect(result.current.loading).toBe(false));
      expect(globalFetch).toHaveBeenCalled();
      expect(result.current.servers.length).toBeGreaterThan(0);
    } finally {
      globalThis.fetch = original;
    }
  });

  /**
   * #1914 — a write that lands but whose list reload fails must reject.
   *
   * `ServerConfigModal` renders `submitError` only for something `onSubmit`
   * threw, so while the post-write refresh swallowed its failure into the
   * `error` state the Add Server modal closed as though nothing had gone
   * wrong. That is the "silent failure" in the report: the POST succeeded,
   * the GET 500'd, and the user saw neither the new row nor an error.
   *
   * `failGetAfterWrite` lets the seed load and the write itself through, then
   * fails every subsequent list read — the shape a container with no
   * reachable keychain produced before #1848.
   */
  function failGetAfterWrite(message: string): {
    fetchFn: typeof fetch;
    startFailing: () => void;
  } {
    let failing = false;
    const fetchFn: typeof fetch = async (input, init) => {
      const req =
        input instanceof Request
          ? input
          : new Request(input as string | URL, init);
      if (failing && req.method === "GET" && req.url.endsWith("/api/servers")) {
        return new Response(JSON.stringify({ error: message }), {
          status: 500,
          headers: { "Content-Type": "application/json" },
        });
      }
      return h.fetchFn(req);
    };
    return {
      fetchFn,
      startFailing: () => {
        failing = true;
      },
    };
  }

  it("addServer rejects when the post-write list reload fails (#1914)", async () => {
    const { fetchFn, startFailing } = failGetAfterWrite("keyring unavailable");
    const { result } = renderHook(() =>
      useServers({ baseUrl: "http://test.local", fetchFn }),
    );
    await waitFor(() => expect(result.current.loading).toBe(false));

    startFailing();
    await act(async () => {
      await expect(
        result.current.addServer("alpha", { type: "stdio", command: "node" }),
      ).rejects.toThrow(
        /The server was added, but the server list could not be reloaded: keyring unavailable/,
      );
    });

    // The write itself landed, and the message says so — a bare failure would
    // send the user into a retry that trips the duplicate-id check.
    expect(readConfig(h.configPath).mcpServers.alpha).toEqual({
      type: "stdio",
      command: "node",
    });
    // Still recorded in `error` for any list-level UI reading it.
    await waitFor(() =>
      expect(result.current.error).toBe("keyring unavailable"),
    );
    expect(result.current.loading).toBe(false);
  });

  it("updateServer rejects when the post-write list reload fails (#1914)", async () => {
    const { fetchFn, startFailing } = failGetAfterWrite("disk full");
    const { result } = renderHook(() =>
      useServers({ baseUrl: "http://test.local", fetchFn }),
    );
    await waitFor(() => expect(result.current.loading).toBe(false));
    const existing = result.current.servers[0]!.id;

    startFailing();
    await act(async () => {
      await expect(
        result.current.updateServer(existing, existing, {
          type: "stdio",
          command: "node",
        }),
      ).rejects.toThrow(
        /The server was saved, but the server list could not be reloaded: disk full/,
      );
    });
  });

  it("updateServerSettings rejects when the post-write list reload fails (#1914)", async () => {
    const { fetchFn, startFailing } = failGetAfterWrite("disk full");
    const { result } = renderHook(() =>
      useServers({ baseUrl: "http://test.local", fetchFn }),
    );
    await waitFor(() => expect(result.current.loading).toBe(false));
    const existing = result.current.servers[0]!.id;

    startFailing();
    await act(async () => {
      await expect(
        result.current.updateServerSettings(existing, {
          headers: [],
          env: [],
          metadata: {},
          roots: [],
          connectionTimeout: 5000,
          requestTimeout: 30000,
          taskTtl: 30000,
          maxFetchRequests: 1000,
          paginatedLists: true,
        }),
      ).rejects.toThrow(
        /The server was saved, but the server list could not be reloaded: disk full/,
      );
    });
  });

  it("tags a post-write reload failure as ServerListReloadError, not a failed write (#1914)", async () => {
    // The pagination toggle updates optimistically and reverts the live
    // client on a rejection. That is right for a failed PUT and wrong for a
    // failed reload — the setting IS on disk — so the two must be tellable
    // apart by type, not by message matching.
    const { fetchFn, startFailing } = failGetAfterWrite("disk full");
    const { result } = renderHook(() =>
      useServers({ baseUrl: "http://test.local", fetchFn }),
    );
    await waitFor(() => expect(result.current.loading).toBe(false));

    startFailing();
    await act(async () => {
      await expect(
        result.current.addServer("alpha", { type: "stdio", command: "node" }),
      ).rejects.toBeInstanceOf(ServerListReloadError);
    });

    // A rejected *write* stays a plain Error, so a caller branching on the
    // type still rolls back for the case the rollback was written for.
    await act(async () => {
      const err = await result.current
        .addServer("alpha", { type: "stdio", command: "node" })
        .catch((e: unknown) => e);
      expect(err).toBeInstanceOf(Error);
      expect(err).not.toBeInstanceOf(ServerListReloadError);
    });
  });

  it("removeServer rejects when the post-write list reload fails (#1914)", async () => {
    const { fetchFn, startFailing } = failGetAfterWrite("disk full");
    const { result } = renderHook(() =>
      useServers({ baseUrl: "http://test.local", fetchFn }),
    );
    await waitFor(() => expect(result.current.loading).toBe(false));
    const existing = result.current.servers[0]!.id;

    startFailing();
    await act(async () => {
      await expect(result.current.removeServer(existing)).rejects.toThrow(
        /The server was removed, but the server list could not be reloaded: disk full/,
      );
    });
    expect(readConfig(h.configPath).mcpServers[existing]).toBeUndefined();
  });

  it("a plain refresh() still resolves on a failed list read, recording the error (#1914)", async () => {
    // The rethrow is scoped to post-write reloads. `refresh()` is awaited by
    // the mount effect and the SSE loop, neither of which has anywhere to put
    // a rejection, so it must keep swallowing into `error`.
    const { fetchFn, startFailing } = failGetAfterWrite("keyring unavailable");
    const { result } = renderHook(() =>
      useServers({ baseUrl: "http://test.local", fetchFn }),
    );
    await waitFor(() => expect(result.current.loading).toBe(false));

    startFailing();
    await act(async () => {
      await expect(result.current.refresh()).resolves.toBeUndefined();
    });
    expect(result.current.error).toBe("keyring unavailable");
  });

  it("uses the default seed keys on the first load (seed-write contract)", async () => {
    const { result } = renderHook(() =>
      useServers({ baseUrl: "http://test.local", fetchFn: h.fetchFn }),
    );
    await waitFor(() => expect(result.current.loading).toBe(false));

    expect(result.current.servers.map((s) => s.id)).toEqual(
      Object.keys(defaultSeedConfig(tmpdir()).mcpServers),
    );
  });
});
