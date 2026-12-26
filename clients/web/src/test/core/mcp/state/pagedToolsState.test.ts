import { describe, it, expect, beforeEach, vi } from "vitest";
import type { Tool } from "@modelcontextprotocol/client";
import type { InspectorServerSettings } from "@inspector/core/mcp/types.js";
import { PagedToolsState } from "@inspector/core/mcp/state/pagedToolsState";
import { FakeInspectorClient } from "@inspector/core/mcp/__tests__/fakeInspectorClient";

function tool(name: string): Tool {
  return { name, inputSchema: { type: "object" } };
}

const PAGINATED_SETTINGS: InspectorServerSettings = {
  headers: [],
  env: [],
  metadata: {},
  connectionTimeout: 0,
  requestTimeout: 0,
  taskTtl: 60000,
  maxFetchRequests: 1000,
  roots: [],
  paginatedLists: true,
};

function waitForChange(state: PagedToolsState): Promise<Tool[]> {
  return new Promise((resolve) => {
    state.addEventListener("toolsChange", (e) => resolve(e.detail), {
      once: true,
    });
  });
}

function waitForError(state: PagedToolsState): Promise<Error | null> {
  return new Promise((resolve) => {
    state.addEventListener("errorChange", (e) => resolve(e.detail), {
      once: true,
    });
  });
}

describe("PagedToolsState", () => {
  let client: FakeInspectorClient;
  let state: PagedToolsState;

  beforeEach(() => {
    client = new FakeInspectorClient();
    state = new PagedToolsState(client);
  });

  it("starts empty and returns defensive copies", () => {
    expect(state.getTools()).toEqual([]);
    expect(state.getTools()).not.toBe(state.getTools());
  });

  it("loadPage no-ops when disconnected", async () => {
    const result = await state.loadPage();
    expect(result).toEqual({ tools: [], nextCursor: undefined });
    expect(client.listTools).not.toHaveBeenCalled();
  });

  it("loadPage without cursor replaces the aggregated list", async () => {
    client.setStatus("connected");
    client.queueToolPages({ tools: [tool("a"), tool("b")] });
    const changePromise = waitForChange(state);
    const result = await state.loadPage();
    expect(result.tools.map((t) => t.name)).toEqual(["a", "b"]);
    expect(await changePromise).toEqual(result.tools);
  });

  it("loadPage with cursor appends to the aggregated list", async () => {
    client.setStatus("connected");
    client.queueToolPages(
      { tools: [tool("a")], nextCursor: "c1" },
      { tools: [tool("b")] },
    );
    const first = await state.loadPage();
    expect(first.nextCursor).toBe("c1");
    const second = await state.loadPage("c1");
    expect(second.nextCursor).toBeUndefined();
    expect(state.getTools().map((t) => t.name)).toEqual(["a", "b"]);
  });

  describe("excluded tools (SEP-2243, #3343)", () => {
    const bad = (name: string) => ({ tool: tool(name), reason: "invalid" });
    const excludedNames = () =>
      state.getExcludedTools().map((x) => x.tool.name);

    async function loadTwoPages() {
      client.setStatus("connected");
      client.queueToolPages(
        { tools: [tool("a")], excluded: [bad("x")], nextCursor: "c1" },
        { tools: [tool("b")], excluded: [bad("y")] },
      );
      await state.loadPage();
      await state.loadPage("c1");
    }

    it("accumulates them across pages, beside the tools", async () => {
      const changes: string[][] = [];
      state.addEventListener("excludedToolsChange", (e) =>
        changes.push(e.detail.map((x) => x.tool.name)),
      );
      await loadTwoPages();
      expect(state.getTools().map((t) => t.name)).toEqual(["a", "b"]);
      expect(excludedNames()).toEqual(["x", "y"]);
      expect(changes).toEqual([["x"], ["x", "y"]]);
      expect(state.getExcludedTools()).not.toBe(state.getExcludedTools());
    });

    it("replaces them when page 1 is loaded again", async () => {
      await loadTwoPages();
      client.queueToolPages({ tools: [tool("a")], excluded: [bad("z")] });
      await state.loadPage();
      expect(excludedNames()).toEqual(["z"]);
    });

    it("keeps them when a later page fails to load", async () => {
      await loadTwoPages();
      client.listTools.mockRejectedValueOnce(new Error("page 3 failed"));
      await expect(state.loadPage("c2")).rejects.toThrow("page 3 failed");
      expect(excludedNames()).toEqual(["x", "y"]);
    });

    it.each([
      ["clear()", () => state.clear()],
      ["a disconnect", () => client.setStatus("disconnected")],
    ])("drops them on %s", async (_what, reset) => {
      await loadTwoPages();
      const changes: number[] = [];
      state.addEventListener("excludedToolsChange", (e) =>
        changes.push(e.detail.length),
      );
      reset();
      expect(excludedNames()).toEqual([]);
      expect(changes).toEqual([0]);
    });

    it("drops them on destroy", async () => {
      await loadTwoPages();
      state.destroy();
      expect(excludedNames()).toEqual([]);
    });
  });

  it("clear empties the aggregated list and dispatches", async () => {
    client.setStatus("connected");
    client.queueToolPages({ tools: [tool("a")] });
    await state.loadPage();
    const changePromise = waitForChange(state);
    state.clear();
    expect(await changePromise).toEqual([]);
    expect(state.getTools()).toEqual([]);
  });

  it("statusChange to disconnected clears tools", async () => {
    client.setStatus("connected");
    client.queueToolPages({ tools: [tool("a")] });
    await state.loadPage();
    const changePromise = waitForChange(state);
    client.setStatus("disconnected");
    expect(await changePromise).toEqual([]);
    expect(state.getTools()).toEqual([]);
  });

  it("statusChange to error clears tools (error is terminal, #1490)", async () => {
    client.setStatus("connected");
    client.queueToolPages({ tools: [tool("a")] });
    await state.loadPage();
    const changePromise = waitForChange(state);
    client.setStatus("error");
    expect(await changePromise).toEqual([]);
    expect(state.getTools()).toEqual([]);
  });

  it("statusChange to a non-terminal value (connecting) is a no-op", async () => {
    client.setStatus("connected");
    client.queueToolPages({ tools: [tool("a")] });
    await state.loadPage();
    client.setStatus("connecting");
    expect(state.getTools().map((t) => t.name)).toEqual(["a"]);
  });

  it("does not subscribe to toolsListChanged (paged is caller-driven)", async () => {
    client.setStatus("connected");
    client.queueToolPages({ tools: [tool("a")] });
    client.dispatchTypedEvent("toolsListChanged");
    await Promise.resolve();
    expect(state.getTools()).toEqual([]);
    expect(client.listTools).not.toHaveBeenCalled();
  });

  it("destroy stops listening and clears state", async () => {
    client.setStatus("connected");
    client.queueToolPages({ tools: [tool("a")] });
    await state.loadPage();
    state.destroy();
    expect(state.getTools()).toEqual([]);

    client.setStatus("disconnected");
    await Promise.resolve();
    expect(state.getTools()).toEqual([]);
  });

  it("destroy is idempotent", () => {
    state.destroy();
    expect(() => state.destroy()).not.toThrow();
  });

  describe("pagination progress (#1721)", () => {
    it("tracks nextCursor and page count across loads", async () => {
      client.setStatus("connected");
      client.queueToolPages(
        { tools: [tool("a")], nextCursor: "c1" },
        { tools: [tool("b")] },
      );
      expect(state.getPagination()).toEqual({
        nextCursor: undefined,
        pageCount: 0,
      });
      await state.loadPage();
      expect(state.getPagination()).toEqual({ nextCursor: "c1", pageCount: 1 });
      await state.loadPage("c1");
      expect(state.getPagination()).toEqual({
        nextCursor: undefined,
        pageCount: 2,
      });
    });

    it("dispatches paginationChange on load and reset", async () => {
      client.setStatus("connected");
      client.queueToolPages({ tools: [tool("a")], nextCursor: "c1" });
      const onLoad = new Promise<{ nextCursor?: string; pageCount: number }>(
        (resolve) => {
          state.addEventListener("paginationChange", (e) => resolve(e.detail), {
            once: true,
          });
        },
      );
      await state.loadPage();
      expect(await onLoad).toEqual({ nextCursor: "c1", pageCount: 1 });

      const onClear = new Promise<{ nextCursor?: string; pageCount: number }>(
        (resolve) => {
          state.addEventListener("paginationChange", (e) => resolve(e.detail), {
            once: true,
          });
        },
      );
      state.clear();
      expect(await onClear).toEqual({ nextCursor: undefined, pageCount: 0 });
    });

    it("resets pagination when the connection goes terminal", async () => {
      client.setStatus("connected");
      client.queueToolPages({ tools: [tool("a")], nextCursor: "c1" });
      await state.loadPage();
      client.setStatus("disconnected");
      expect(state.getPagination()).toEqual({
        nextCursor: undefined,
        pageCount: 0,
      });
    });
  });

  it("ignores a concurrent loadPage (double-click guard, #1721)", async () => {
    // Two overlapping loadPage(cursor) calls must not both append the same
    // page. The second (while the first is in flight) is a no-op that returns
    // the current cursor.
    client.setStatus("connected");
    client.queueToolPages(
      { tools: [tool("a")], nextCursor: "c1" },
      { tools: [tool("b")], nextCursor: "c2" },
    );
    await state.loadPage(); // page 1 → cursor c1
    const first = state.loadPage("c1");
    const second = state.loadPage("c1"); // concurrent — should be dropped
    const [r1, r2] = await Promise.all([first, second]);
    expect(r1.tools.map((t) => t.name)).toEqual(["b"]);
    expect(r2.tools).toEqual([]); // guarded no-op
    expect(r2.nextCursor).toBe("c1"); // preserves the in-flight cursor
    // Page appended exactly once.
    expect(state.getTools().map((t) => t.name)).toEqual(["a", "b"]);
    expect(state.getPagination().pageCount).toBe(2);
  });

  describe("connect auto-load (#1721)", () => {
    it("loads page 1 on connect in paginated mode", async () => {
      const spClient = new FakeInspectorClient({
        serverSettings: PAGINATED_SETTINGS,
      });
      spClient.setStatus("connected");
      const spState = new PagedToolsState(spClient);
      spClient.queueToolPages({ tools: [tool("a")], nextCursor: "c1" });
      const changed = waitForChange(spState);
      spClient.dispatchTypedEvent("connect");
      expect((await changed).map((t) => t.name)).toEqual(["a"]);
      expect(spState.getPagination()).toEqual({
        nextCursor: "c1",
        pageCount: 1,
      });
      spState.destroy();
    });

    it("does NOT load on connect when paginated mode is off", async () => {
      client.setStatus("connected");
      client.queueToolPages({ tools: [tool("a")] });
      client.dispatchTypedEvent("connect");
      await Promise.resolve();
      expect(client.listTools).not.toHaveBeenCalled();
      expect(state.getTools()).toEqual([]);
    });
  });

  // #1998: in paginated mode this store — not the managed one — drives the
  // sidebar, so a failed page must surface here or the panel renders empty
  // with no alert and no Retry.
  describe("load errors (#1998)", () => {
    it("records the failure, dispatches errorChange, and re-throws", async () => {
      client.setStatus("connected");
      const boom = new Error("list failed");
      client.listTools.mockRejectedValueOnce(boom);
      const errorPromise = waitForError(state);
      await expect(state.loadPage()).rejects.toThrow("list failed");
      expect(await errorPromise).toBe(boom);
      expect(state.getError()).toBe(boom);
    });

    it("wraps a non-Error rejection", async () => {
      client.setStatus("connected");
      client.listTools.mockRejectedValueOnce("plain string");
      await expect(state.loadPage()).rejects.toBe("plain string");
      expect(state.getError()?.message).toBe("plain string");
    });

    it("clears the error on the next successful load", async () => {
      client.setStatus("connected");
      client.listTools.mockRejectedValueOnce(new Error("list failed"));
      await expect(state.loadPage()).rejects.toThrow();
      client.queueToolPages({ tools: [tool("a")] });
      const cleared = waitForError(state);
      await state.loadPage();
      expect(await cleared).toBeNull();
      expect(state.getError()).toBeNull();
    });

    it("clears the error on disconnect", async () => {
      client.setStatus("connected");
      client.listTools.mockRejectedValueOnce(new Error("list failed"));
      await expect(state.loadPage()).rejects.toThrow();
      const cleared = waitForError(state);
      client.setStatus("disconnected");
      expect(await cleared).toBeNull();
    });

    it("records a connect-time auto-load failure instead of floating it", async () => {
      const spClient = new FakeInspectorClient({
        serverSettings: PAGINATED_SETTINGS,
      });
      spClient.setStatus("connected");
      const spState = new PagedToolsState(spClient);
      const boom = new Error("connect-time list failed");
      spClient.listTools.mockRejectedValueOnce(boom);
      const errored = waitForError(spState);
      spClient.dispatchTypedEvent("connect");
      expect(await errored).toBe(boom);
      expect(spState.getError()).toBe(boom);
      spState.destroy();
    });
  });

  // #3327: the session outlives a same-user sign-in, so no `connect` follows it
  // and this store has to reload by itself.
  describe("a sign-in that keeps the session (#3327)", () => {
    function connected(settings?: InspectorServerSettings) {
      const spClient = new FakeInspectorClient({ serverSettings: settings });
      spClient.setStatus("connected");
      return { spClient, spState: new PagedToolsState(spClient) };
    }

    /** Hold the next page request open until the test settles it. */
    function holdNextPage(spClient: FakeInspectorClient) {
      const held: { resolve: (item: Tool) => void; reject: () => void } = {
        resolve: () => {},
        reject: () => {},
      };
      spClient.listTools.mockImplementationOnce(
        () =>
          new Promise((resolve, reject) => {
            held.resolve = (item) => resolve({ tools: [item], excluded: [] });
            held.reject = () => reject(new Error("old grant"));
          }),
      );
      return held;
    }

    it("reloads page 1, dropping the old grant's pages and cursor", async () => {
      const { spClient, spState } = connected(PAGINATED_SETTINGS);
      spClient.queueToolPages(
        { tools: [tool("a")], nextCursor: "old-2" },
        { tools: [tool("b")], nextCursor: "old-3" },
        { tools: [tool("granted")], nextCursor: "new-2" },
      );
      await spState.loadPage();
      await spState.loadPage("old-2");
      const errors: (Error | null)[] = [];
      spState.addEventListener("errorChange", (e) => errors.push(e.detail));

      spClient.dispatchTypedEvent("sessionReauthorized");
      // Cleared at once: a "Load next page" on an old cursor must not be offered.
      expect(spState.getPagination()).toEqual({
        nextCursor: undefined,
        pageCount: 0,
      });
      await vi.waitFor(() =>
        expect(spState.getTools()).toEqual([tool("granted")]),
      );
      expect(spClient.listTools).toHaveBeenLastCalledWith(undefined, undefined);
      expect(spState.getPagination()).toEqual({
        nextCursor: "new-2",
        pageCount: 1,
      });
      expect(errors).toEqual([]);
    });

    it("leaves the store alone when paginated mode is off", async () => {
      const { spClient, spState } = connected();
      spClient.queueToolPages({ tools: [tool("a")] });
      await spState.loadPage();
      spClient.dispatchTypedEvent("sessionReauthorized");
      expect(spClient.listTools).toHaveBeenCalledTimes(1);
      expect(spState.getTools()).toEqual([tool("a")]);
    });

    it("is neither held up nor overwritten by a page requested before it", async () => {
      const { spClient, spState } = connected(PAGINATED_SETTINGS);
      const held = holdNextPage(spClient);
      const stale = spState.loadPage();
      spClient.queueToolPages({ tools: [tool("granted")] });
      spClient.dispatchTypedEvent("sessionReauthorized");
      await vi.waitFor(() =>
        expect(spState.getTools()).toEqual([tool("granted")]),
      );

      held.resolve(tool("stale"));
      expect(await stale).toEqual({ tools: [], nextCursor: undefined });
      expect(spState.getTools()).toEqual([tool("granted")]);
      expect(spState.getPagination().pageCount).toBe(1);
    });

    it("keeps an older page's failure out, and its guard release", async () => {
      const { spClient, spState } = connected(PAGINATED_SETTINGS);
      const old = holdNextPage(spClient);
      const stale = spState.loadPage();
      const current = holdNextPage(spClient);
      spClient.dispatchTypedEvent("sessionReauthorized");

      old.reject();
      await expect(stale).rejects.toThrow("old grant");
      expect(spState.getError()).toBeNull();
      // The reload still holds the double-click guard.
      await spState.loadPage();
      expect(spClient.listTools).toHaveBeenCalledTimes(2);

      current.resolve(tool("granted"));
      await vi.waitFor(() =>
        expect(spState.getTools()).toEqual([tool("granted")]),
      );
    });

    it("stops listening once destroyed", () => {
      const { spClient, spState } = connected(PAGINATED_SETTINGS);
      spState.destroy();
      spClient.dispatchTypedEvent("sessionReauthorized");
      expect(spClient.listTools).not.toHaveBeenCalled();
    });
  });
});
