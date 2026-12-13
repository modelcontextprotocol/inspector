import { describe, it, expect, vi } from "vitest";
import { renderHook, act } from "@testing-library/react";
import {
  useImportClientConfig,
  type UseImportClientConfigOptions,
} from "./useImportClientConfig";
import { useLastPersistedSettings } from "./useLastPersistedSettings";
import type { ImportSourceResult } from "@inspector/core/mcp/import/index.js";
import type {
  InspectorServerSettings,
  MCPConfig,
  ServerEntry,
} from "@inspector/core/mcp/types.js";
import { ServerListReloadError } from "@inspector/core/react/useServers.js";
import { EMPTY_SETTINGS } from "../utils/serverSettingsDefaults";

function config(...ids: string[]): MCPConfig {
  const mcpServers: MCPConfig["mcpServers"] = {};
  for (const id of ids) mcpServers[id] = { command: "node", args: [id] };
  return { mcpServers };
}

function foundSource(cfg: MCPConfig): ImportSourceResult {
  return { type: "claude", found: true, config: cfg, searched: ["/path"] };
}

const REMOTE = { type: "streamable-http", url: "https://x.test/mcp" } as const;

function remote(id: string, headers: Record<string, string>): MCPConfig {
  return { mcpServers: { [id]: { ...REMOTE, headers } } };
}

/** A `persistedSettings` whose writes report to spies. */
function persisted(existing?: InspectorServerSettings) {
  const landed = vi.fn(() => true);
  const failed = vi.fn();
  const begin = vi.fn(() => ({ landed, failed }));
  return { resolve: () => existing, begin, landed, failed };
}

function setup(over: Partial<UseImportClientConfigOptions> = {}) {
  const onFetchSource =
    over.onFetchSource ?? vi.fn(async () => foundSource(config("alpha")));
  const onAddServer = over.onAddServer ?? vi.fn(async () => {});
  const onUpdateServer = over.onUpdateServer ?? vi.fn(async () => {});
  const opts: UseImportClientConfigOptions = {
    opened: true,
    existingIds: [],
    onFetchSource,
    persistedSettings: persisted(),
    onAddServer,
    onUpdateServer,
    ...over,
  };
  const view = renderHook(
    (p: UseImportClientConfigOptions) => useImportClientConfig(p),
    { initialProps: opts },
  );
  return { ...view, onFetchSource, onAddServer, onUpdateServer };
}

describe("useImportClientConfig", () => {
  it("starts in the select phase with nothing to import", () => {
    const { result } = setup();
    expect(result.current.phase).toBe("select");
    expect(result.current.plan).toBeNull();
    expect(result.current.canImport).toBe(false);
    expect(result.current.importCount).toBe(0);
  });

  it("setSelectedType records the choice", () => {
    const { result } = setup();
    act(() => result.current.setSelectedType("claude"));
    expect(result.current.selectedType).toBe("claude");
  });

  it("pickSource loads a config and moves to review", async () => {
    const { result } = setup({
      onFetchSource: vi.fn(async () => foundSource(config("alpha", "beta"))),
    });
    await act(async () => {
      await result.current.pickSource("claude");
    });
    expect(result.current.phase).toBe("review");
    expect(result.current.plan?.additions).toHaveLength(2);
    expect(result.current.importCount).toBe(2);
    expect(result.current.canImport).toBe(true);
  });

  it("pickSource surfaces a fetch-reported error", async () => {
    const { result } = setup({
      onFetchSource: vi.fn(async () => ({
        type: "claude",
        found: false,
        searched: [],
        error: "backend blew up",
      })),
    });
    await act(async () => {
      await result.current.pickSource("claude");
    });
    expect(result.current.phase).toBe("select");
    expect(result.current.error).toBe("backend blew up");
  });

  it("pickSource shows a not-found notice", async () => {
    const { result } = setup({
      onFetchSource: vi.fn(async () => ({
        type: "claude",
        found: false,
        searched: ["/a", "/b"],
      })),
    });
    await act(async () => {
      await result.current.pickSource("claude");
    });
    expect(result.current.phase).toBe("select");
    expect(result.current.notice).toContain("No config found");
  });

  it("pickSource handles an empty config as no servers", async () => {
    const { result } = setup({
      onFetchSource: vi.fn(async () => foundSource(config())),
    });
    await act(async () => {
      await result.current.pickSource("claude");
    });
    expect(result.current.phase).toBe("select");
    expect(result.current.error).toContain("No servers found");
  });

  it("pickSource surfaces a thrown fetch error", async () => {
    const { result } = setup({
      onFetchSource: vi.fn(async () => {
        throw new Error("network down");
      }),
    });
    await act(async () => {
      await result.current.pickSource("claude");
    });
    expect(result.current.phase).toBe("select");
    expect(result.current.error).toBe("network down");
  });

  it("pickFile parses an uploaded config", async () => {
    const { result } = setup();
    const raw = JSON.stringify({ mcpServers: { gamma: { command: "go" } } });
    const file = new File([raw], "claude.json");
    await act(async () => {
      await result.current.pickFile(file);
    });
    expect(result.current.phase).toBe("review");
    expect(result.current.plan?.additions[0].id).toBe("gamma");
  });

  it("pickFile ignores a null file", async () => {
    const { result } = setup();
    await act(async () => {
      await result.current.pickFile(null);
    });
    expect(result.current.phase).toBe("select");
  });

  it("pickFile surfaces a parse error", async () => {
    const { result } = setup();
    const file = new File(["{ not json"], "claude.json");
    await act(async () => {
      await result.current.pickFile(file);
    });
    expect(result.current.phase).toBe("select");
    expect(result.current.error).toBeTruthy();
  });

  it("runImport adds new servers and reports outcomes", async () => {
    const onAddServer = vi.fn(async () => {});
    const { result } = setup({
      onFetchSource: vi.fn(async () => foundSource(config("alpha", "beta"))),
      onAddServer,
    });
    await act(async () => {
      await result.current.pickSource("claude");
    });
    await act(async () => {
      await result.current.runImport();
    });
    expect(result.current.phase).toBe("summary");
    expect(onAddServer).toHaveBeenCalledTimes(2);
    expect(result.current.outcomes.every((o) => o.status === "added")).toBe(
      true,
    );
  });

  it("runImport skips additions opted out", async () => {
    const onAddServer = vi.fn(async () => {});
    const { result } = setup({
      onFetchSource: vi.fn(async () => foundSource(config("alpha", "beta"))),
      onAddServer,
    });
    await act(async () => {
      await result.current.pickSource("claude");
    });
    act(() => result.current.setAdditionAction("beta", "skip"));
    expect(result.current.importCount).toBe(1);
    await act(async () => {
      await result.current.runImport();
    });
    expect(onAddServer).toHaveBeenCalledTimes(1);
    expect(result.current.outcomes.find((o) => o.id === "beta")?.status).toBe(
      "skipped",
    );
  });

  it("runImport reports an addition failure", async () => {
    const onAddServer = vi.fn(async () => {
      throw new Error("add failed");
    });
    const { result } = setup({
      onFetchSource: vi.fn(async () => foundSource(config("alpha"))),
      onAddServer,
    });
    await act(async () => {
      await result.current.pickSource("claude");
    });
    await act(async () => {
      await result.current.runImport();
    });
    const outcome = result.current.outcomes[0];
    expect(outcome.status).toBe("failed");
    expect(outcome.detail).toBe("add failed");
  });

  it("reports a reload failure as imported-with-a-warning, not failed (#1914)", async () => {
    // A `ServerListReloadError` rejects *after* the write landed, so the entry
    // really was added. A red "Failed" badge would contradict the error's own
    // message and invite a retry that then collides with the row it claims
    // wasn't created. The reason still shows, as `detail`.
    const onAddServer = vi.fn(async () => {
      throw new ServerListReloadError(
        "The server was added, but the server list could not be reloaded: disk full",
      );
    });
    const { result } = setup({
      onFetchSource: vi.fn(async () => foundSource(config("alpha"))),
      onAddServer,
    });
    await act(async () => {
      await result.current.pickSource("claude");
    });
    await act(async () => {
      await result.current.runImport();
    });
    const outcome = result.current.outcomes[0];
    expect(outcome.status).toBe("added");
    expect(outcome.detail).toMatch(/could not be reloaded: disk full/);
  });

  it("resolves conflicts by overwrite, skip, and rename", async () => {
    const onAddServer = vi.fn(async () => {});
    const onUpdateServer = vi.fn(async () => {});
    const { result } = setup({
      existingIds: ["alpha", "beta", "gamma"],
      onFetchSource: vi.fn(async () =>
        foundSource(config("alpha", "beta", "gamma")),
      ),
      onAddServer,
      onUpdateServer,
    });
    await act(async () => {
      await result.current.pickSource("claude");
    });
    expect(result.current.plan?.conflicts).toHaveLength(3);
    // Default is skip for all three.
    act(() => result.current.setResolution("alpha", "overwrite"));
    act(() => result.current.setResolution("gamma", "rename"));
    act(() => result.current.setRenameTo("gamma", "gamma-new"));
    await act(async () => {
      await result.current.runImport();
    });
    expect(onUpdateServer).toHaveBeenCalledWith(
      "alpha",
      "alpha",
      expect.any(Object),
    );
    expect(onAddServer).toHaveBeenCalledWith(
      "gamma-new",
      expect.any(Object),
      undefined,
    );
    const statuses = Object.fromEntries(
      result.current.outcomes.map((o) => [o.id, o.status]),
    );
    expect(statuses["alpha"]).toBe("overwritten");
    expect(statuses["beta"]).toBe("skipped");
    expect(statuses["gamma-new"]).toBe("renamed");
  });

  it("flags invalid and colliding rename targets", async () => {
    const { result } = setup({
      existingIds: ["alpha", "beta"],
      onFetchSource: vi.fn(async () => foundSource(config("alpha", "beta"))),
    });
    await act(async () => {
      await result.current.pickSource("claude");
    });
    // Empty rename target.
    act(() => result.current.setResolution("alpha", "rename"));
    act(() => result.current.setRenameTo("alpha", "   "));
    expect(result.current.renameErrors["alpha"]).toContain("required");
    // Syntactically invalid.
    act(() => result.current.setRenameTo("alpha", "bad id!"));
    expect(result.current.renameErrors["alpha"]).toContain("letters");
    // Collides with the other existing id.
    act(() => result.current.setRenameTo("alpha", "beta"));
    expect(result.current.renameErrors["alpha"]).toContain("already in use");
    expect(result.current.canImport).toBe(false);
  });

  it("flags a rename target that collides with another rename", async () => {
    const { result } = setup({
      existingIds: ["alpha", "beta"],
      onFetchSource: vi.fn(async () => foundSource(config("alpha", "beta"))),
    });
    await act(async () => {
      await result.current.pickSource("claude");
    });
    act(() => result.current.setResolution("alpha", "rename"));
    act(() => result.current.setResolution("beta", "rename"));
    act(() => result.current.setRenameTo("alpha", "shared"));
    act(() => result.current.setRenameTo("beta", "shared"));
    // The collision check is symmetric — each rename sees the other's target
    // already claimed, so both must be flagged (asserting only one would pass
    // even if the check regressed to one-directional).
    expect(result.current.renameErrors["alpha"]).toContain("already in use");
    expect(result.current.renameErrors["beta"]).toContain("already in use");
    expect(result.current.canImport).toBe(false);
  });

  it("renames to the original id when the rename target is blank", async () => {
    const onAddServer = vi.fn(async () => {});
    const { result } = setup({
      existingIds: ["alpha"],
      onFetchSource: vi.fn(async () => foundSource(config("alpha"))),
      onAddServer,
    });
    await act(async () => {
      await result.current.pickSource("claude");
    });
    act(() => result.current.setResolution("alpha", "rename"));
    act(() => result.current.setRenameTo("alpha", "   "));
    // A blank rename also sets renameErrors, so canImport is false and the real
    // UI blocks submit here — this exercises the defensive fallback at
    // useImportClientConfig.ts (`res.renameTo.trim() || conflict.id`)
    // programmatically, which the UI can't reach.
    await act(async () => {
      await result.current.runImport();
    });
    // A blank rename target falls back to the original id.
    expect(onAddServer).toHaveBeenCalledWith(
      "alpha",
      expect.any(Object),
      undefined,
    );
    expect(result.current.outcomes[0].status).toBe("renamed");
  });

  it("sends an added server's headers as settings, not inside config (#3277)", async () => {
    const onAddServer = vi.fn(async () => {});
    const { result } = setup({
      onFetchSource: vi.fn(async () =>
        foundSource(remote("alpha", { A: "1" })),
      ),
      onAddServer,
    });
    await act(() => result.current.pickSource("cursor"));
    await act(() => result.current.runImport());
    expect(onAddServer).toHaveBeenCalledWith(
      "alpha",
      REMOTE,
      expect.objectContaining({ headers: [{ key: "A", value: "1" }] }),
    );
  });

  it("sends a renamed server's headers without the existing server's settings", async () => {
    const onAddServer = vi.fn(async () => {});
    const { result } = setup({
      existingIds: ["alpha"],
      onFetchSource: vi.fn(async () =>
        foundSource(remote("alpha", { A: "1" })),
      ),
      persistedSettings: persisted({ ...EMPTY_SETTINGS, requestTimeout: 5 }),
      onAddServer,
    });
    await act(() => result.current.pickSource("cursor"));
    act(() => result.current.setResolution("alpha", "rename"));
    await act(() => result.current.runImport());
    expect(onAddServer).toHaveBeenCalledWith(
      "alpha-2",
      REMOTE,
      expect.objectContaining({
        headers: [{ key: "A", value: "1" }],
        requestTimeout: 0,
      }),
    );
  });

  it("overwrites from the tracked settings after the batch has reloaded the list", async () => {
    // An earlier save landed but its reload failed, so only the real tracker
    // knows its `requestTimeout`. The addition reloads the list, which drops
    // that record before the overwrite runs.
    const stale = { ...EMPTY_SETTINGS, requestTimeout: 1 };
    const saved = { ...EMPTY_SETTINGS, requestTimeout: 2 };
    const entry = (settings: InspectorServerSettings): ServerEntry => ({
      id: "alpha",
      name: "alpha",
      config: REMOTE,
      settings,
      connection: { status: "disconnected" },
    });
    const onUpdateServer = vi.fn(async () => {});
    let finishAdd = () => {};
    const added = new Promise<void>((resolve) => (finishAdd = resolve));
    const incoming = remote("alpha", { A: "1" });
    incoming.mcpServers.fresh = REMOTE;
    const { result, rerender } = renderHook(
      ({ servers }: { servers: ServerEntry[] }) => {
        const persistedSettings = useLastPersistedSettings(servers);
        const vm = useImportClientConfig({
          opened: true,
          existingIds: ["alpha"],
          onFetchSource: async () => foundSource(incoming),
          persistedSettings,
          onAddServer: () => added,
          onUpdateServer,
        });
        return { vm, persistedSettings };
      },
      { initialProps: { servers: [entry(stale)] } },
    );
    act(() => {
      result.current.persistedSettings.begin("alpha").landed(saved);
    });
    await act(() => result.current.vm.pickSource("cursor"));
    act(() => result.current.vm.setResolution("alpha", "overwrite"));
    let run = Promise.resolve();
    act(() => {
      run = result.current.vm.runImport();
    });
    rerender({ servers: [entry(saved)] });
    await act(async () => {
      finishAdd();
      await run;
    });
    expect(onUpdateServer).toHaveBeenCalledWith(
      "alpha",
      "alpha",
      REMOTE,
      expect.objectContaining({ requestTimeout: 2 }),
    );
  });

  describe("overwriting with a source that has headers (#3277)", () => {
    async function overwrite(onUpdateServer: () => Promise<void>) {
      const persistedSettings = persisted({
        ...EMPTY_SETTINGS,
        headers: [{ key: "Old", value: "0" }],
        requestTimeout: 5,
      });
      const view = setup({
        existingIds: ["alpha"],
        onFetchSource: vi.fn(async () =>
          foundSource(remote("alpha", { A: "1" })),
        ),
        persistedSettings,
        onUpdateServer,
      });
      await act(() => view.result.current.pickSource("cursor"));
      act(() => view.result.current.setResolution("alpha", "overwrite"));
      await act(() => view.result.current.runImport());
      return { ...view, persistedSettings };
    }
    const expected = expect.objectContaining({
      headers: [{ key: "A", value: "1" }],
      requestTimeout: 5,
    });

    it("replaces the headers and keeps the other settings", async () => {
      const onUpdateServer = vi.fn(async () => {});
      const { persistedSettings } = await overwrite(onUpdateServer);
      expect(onUpdateServer).toHaveBeenCalledWith(
        "alpha",
        "alpha",
        REMOTE,
        expected,
      );
      expect(persistedSettings.begin).toHaveBeenCalledWith("alpha");
      expect(persistedSettings.landed).toHaveBeenCalledWith(expected);
    });

    it("records the settings as landed when only the reload failed", async () => {
      const { result, persistedSettings } = await overwrite(async () => {
        throw new ServerListReloadError("reload failed");
      });
      expect(persistedSettings.landed).toHaveBeenCalledWith(expected);
      expect(persistedSettings.failed).not.toHaveBeenCalled();
      expect(result.current.outcomes[0].status).toBe("overwritten");
    });

    it("records the settings as failed when the write failed", async () => {
      const { result, persistedSettings } = await overwrite(async () => {
        throw new Error("nope");
      });
      expect(persistedSettings.landed).not.toHaveBeenCalled();
      expect(persistedSettings.failed).toHaveBeenCalled();
      expect(result.current.outcomes[0].status).toBe("failed");
    });
  });

  it("back returns to the select phase", async () => {
    const { result } = setup();
    await act(async () => {
      await result.current.pickSource("claude");
    });
    expect(result.current.phase).toBe("review");
    act(() => result.current.back());
    expect(result.current.phase).toBe("select");
  });

  it("resets when the modal is re-opened", async () => {
    const { result, rerender } = setup({ opened: false });
    const props = (opened: boolean): UseImportClientConfigOptions => ({
      opened,
      existingIds: [],
      onFetchSource: vi.fn(async () => foundSource(config("alpha"))),
      persistedSettings: persisted(),
      onAddServer: vi.fn(async () => {}),
      onUpdateServer: vi.fn(async () => {}),
    });
    rerender(props(true));
    await act(async () => {
      await result.current.pickSource("claude");
    });
    expect(result.current.phase).toBe("review");
    rerender(props(false));
    rerender(props(true));
    expect(result.current.phase).toBe("select");
    expect(result.current.plan).toBeNull();
  });

  it("stringifies a non-Error thrown by pickSource", async () => {
    const { result } = setup({
      onFetchSource: vi.fn(async () => {
        throw "plain fetch failure";
      }),
    });
    await act(async () => {
      await result.current.pickSource("claude");
    });
    expect(result.current.error).toBe("plain fetch failure");
  });

  it("stringifies a non-Error thrown by pickFile", async () => {
    const { result } = setup();
    const file = new File(["x"], "claude.json");
    vi.spyOn(file, "text").mockRejectedValue("plain read failure");
    await act(async () => {
      await result.current.pickFile(file);
    });
    expect(result.current.error).toBe("plain read failure");
  });

  it("stringifies a non-Error thrown while applying an import", async () => {
    const onAddServer = vi.fn(async () => {
      throw "plain add failure";
    });
    const { result } = setup({
      onFetchSource: vi.fn(async () => foundSource(config("alpha"))),
      onAddServer,
    });
    await act(async () => {
      await result.current.pickSource("claude");
    });
    await act(async () => {
      await result.current.runImport();
    });
    expect(result.current.outcomes[0]).toMatchObject({
      status: "failed",
      detail: "plain add failure",
    });
  });

  it("runImport with no plan is a no-op", async () => {
    const { result } = setup();
    await act(async () => {
      await result.current.runImport();
    });
    expect(result.current.phase).toBe("select");
    expect(result.current.outcomes).toEqual([]);
  });
});
