import { describe, it, expect, beforeEach, vi } from "vitest";
import type { Prompt } from "@modelcontextprotocol/client";
import type { InspectorServerSettings } from "@inspector/core/mcp/types.js";
import { PagedPromptsState } from "@inspector/core/mcp/state/pagedPromptsState";
import { FakeInspectorClient } from "@inspector/core/mcp/__tests__/fakeInspectorClient";

function prompt(name: string): Prompt {
  return { name };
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

function waitForChange(state: PagedPromptsState): Promise<Prompt[]> {
  return new Promise((resolve) => {
    state.addEventListener("promptsChange", (e) => resolve(e.detail), {
      once: true,
    });
  });
}

function waitForError(state: PagedPromptsState): Promise<Error | null> {
  return new Promise((resolve) => {
    state.addEventListener("errorChange", (e) => resolve(e.detail), {
      once: true,
    });
  });
}

describe("PagedPromptsState", () => {
  let client: FakeInspectorClient;
  let state: PagedPromptsState;

  beforeEach(() => {
    client = new FakeInspectorClient();
    state = new PagedPromptsState(client);
  });

  it("starts empty and returns defensive copies", () => {
    expect(state.getPrompts()).toEqual([]);
    expect(state.getPrompts()).not.toBe(state.getPrompts());
  });

  it("loadPage no-ops when disconnected", async () => {
    const result = await state.loadPage();
    expect(result).toEqual({ prompts: [], nextCursor: undefined });
    expect(client.listPrompts).not.toHaveBeenCalled();
  });

  it("loadPage without cursor replaces the aggregated list", async () => {
    client.setStatus("connected");
    client.queuePromptPages({ prompts: [prompt("a"), prompt("b")] });
    const changePromise = waitForChange(state);
    const result = await state.loadPage();
    expect(result.prompts.map((p) => p.name)).toEqual(["a", "b"]);
    expect(await changePromise).toEqual(result.prompts);
  });

  it("loadPage with cursor appends to the aggregated list", async () => {
    client.setStatus("connected");
    client.queuePromptPages(
      { prompts: [prompt("a")], nextCursor: "c1" },
      { prompts: [prompt("b")] },
    );
    await state.loadPage();
    await state.loadPage("c1");
    expect(state.getPrompts().map((p) => p.name)).toEqual(["a", "b"]);
  });

  it("loadPage forwards metadata", async () => {
    client.setStatus("connected");
    client.queuePromptPages({ prompts: [prompt("a")] });
    await state.loadPage(undefined, { k: "v" });
    expect(client.listPrompts).toHaveBeenCalledWith(undefined, { k: "v" });
  });

  it("clear empties the aggregated list and dispatches", async () => {
    client.setStatus("connected");
    client.queuePromptPages({ prompts: [prompt("a")] });
    await state.loadPage();
    const changePromise = waitForChange(state);
    state.clear();
    expect(await changePromise).toEqual([]);
    expect(state.getPrompts()).toEqual([]);
  });

  it("statusChange to disconnected clears prompts", async () => {
    client.setStatus("connected");
    client.queuePromptPages({ prompts: [prompt("a")] });
    await state.loadPage();
    const changePromise = waitForChange(state);
    client.setStatus("disconnected");
    expect(await changePromise).toEqual([]);
  });

  it("statusChange to error clears prompts (error is terminal, #1490)", async () => {
    client.setStatus("connected");
    client.queuePromptPages({ prompts: [prompt("a")] });
    await state.loadPage();
    const changePromise = waitForChange(state);
    client.setStatus("error");
    expect(await changePromise).toEqual([]);
    expect(state.getPrompts()).toEqual([]);
  });

  it("statusChange to a non-terminal value (connecting) is a no-op", async () => {
    client.setStatus("connected");
    client.queuePromptPages({ prompts: [prompt("a")] });
    await state.loadPage();
    client.setStatus("connecting");
    expect(state.getPrompts().map((p) => p.name)).toEqual(["a"]);
  });

  it("destroy stops listening and clears state", async () => {
    client.setStatus("connected");
    client.queuePromptPages({ prompts: [prompt("a")] });
    await state.loadPage();
    state.destroy();
    expect(state.getPrompts()).toEqual([]);
  });

  it("destroy is idempotent", () => {
    state.destroy();
    expect(() => state.destroy()).not.toThrow();
  });

  it("ignores a concurrent loadPage (double-click guard, #1721)", async () => {
    client.setStatus("connected");
    client.queuePromptPages(
      { prompts: [prompt("a")], nextCursor: "c1" },
      { prompts: [prompt("b")], nextCursor: "c2" },
    );
    await state.loadPage();
    const [r1, r2] = await Promise.all([
      state.loadPage("c1"),
      state.loadPage("c1"),
    ]);
    expect(r1.prompts.map((p) => p.name)).toEqual(["b"]);
    expect(r2.prompts).toEqual([]);
    expect(r2.nextCursor).toBe("c1");
    expect(state.getPrompts().map((p) => p.name)).toEqual(["a", "b"]);
    expect(state.getPagination().pageCount).toBe(2);
  });

  describe("pagination progress + connect auto-load (#1721)", () => {
    it("tracks nextCursor/page count and dispatches paginationChange", async () => {
      client.setStatus("connected");
      client.queuePromptPages(
        { prompts: [prompt("a")], nextCursor: "c1" },
        { prompts: [prompt("b")] },
      );
      const onLoad = new Promise<{ nextCursor?: string; pageCount: number }>(
        (resolve) => {
          state.addEventListener("paginationChange", (e) => resolve(e.detail), {
            once: true,
          });
        },
      );
      await state.loadPage();
      expect(await onLoad).toEqual({ nextCursor: "c1", pageCount: 1 });
      await state.loadPage("c1");
      expect(state.getPagination()).toEqual({
        nextCursor: undefined,
        pageCount: 2,
      });
    });

    it("resets pagination on disconnect and clear", async () => {
      client.setStatus("connected");
      client.queuePromptPages({ prompts: [prompt("a")], nextCursor: "c1" });
      await state.loadPage();
      state.clear();
      expect(state.getPagination()).toEqual({
        nextCursor: undefined,
        pageCount: 0,
      });
      await state.loadPage();
      client.setStatus("disconnected");
      expect(state.getPagination()).toEqual({
        nextCursor: undefined,
        pageCount: 0,
      });
    });

    it("loads page 1 on connect in paginated mode, not otherwise", async () => {
      const spClient = new FakeInspectorClient({
        serverSettings: PAGINATED_SETTINGS,
      });
      spClient.setStatus("connected");
      const spState = new PagedPromptsState(spClient);
      spClient.queuePromptPages({ prompts: [prompt("a")] });
      const changed = waitForChange(spState);
      spClient.dispatchTypedEvent("connect");
      expect((await changed).map((p) => p.name)).toEqual(["a"]);
      spState.destroy();

      client.setStatus("connected");
      client.dispatchTypedEvent("connect");
      await Promise.resolve();
      expect(client.listPrompts).not.toHaveBeenCalled();
    });
  });

  // #1998: in paginated mode this store — not the managed one — drives the
  // sidebar, so a failed page must surface here or the panel renders empty
  // with no alert and no Retry.
  describe("load errors (#1998)", () => {
    it("records the failure, dispatches errorChange, and re-throws", async () => {
      client.setStatus("connected");
      const boom = new Error("list failed");
      client.listPrompts.mockRejectedValueOnce(boom);
      const errorPromise = waitForError(state);
      await expect(state.loadPage()).rejects.toThrow("list failed");
      expect(await errorPromise).toBe(boom);
      expect(state.getError()).toBe(boom);
    });

    it("wraps a non-Error rejection", async () => {
      client.setStatus("connected");
      client.listPrompts.mockRejectedValueOnce("plain string");
      await expect(state.loadPage()).rejects.toBe("plain string");
      expect(state.getError()?.message).toBe("plain string");
    });

    it("clears the error on the next successful load", async () => {
      client.setStatus("connected");
      client.listPrompts.mockRejectedValueOnce(new Error("list failed"));
      await expect(state.loadPage()).rejects.toThrow();
      client.queuePromptPages({ prompts: [prompt("a")] });
      const cleared = waitForError(state);
      await state.loadPage();
      expect(await cleared).toBeNull();
      expect(state.getError()).toBeNull();
    });

    it("clears the error on disconnect", async () => {
      client.setStatus("connected");
      client.listPrompts.mockRejectedValueOnce(new Error("list failed"));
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
      const spState = new PagedPromptsState(spClient);
      const boom = new Error("connect-time list failed");
      spClient.listPrompts.mockRejectedValueOnce(boom);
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
      return { spClient, spState: new PagedPromptsState(spClient) };
    }

    /** Hold the next page request open until the test settles it. */
    function holdNextPage(spClient: FakeInspectorClient) {
      const held: { resolve: (item: Prompt) => void; reject: () => void } = {
        resolve: () => {},
        reject: () => {},
      };
      spClient.listPrompts.mockImplementationOnce(
        () =>
          new Promise((resolve, reject) => {
            held.resolve = (item) => resolve({ prompts: [item] });
            held.reject = () => reject(new Error("old grant"));
          }),
      );
      return held;
    }

    it("reloads page 1, dropping the old grant's pages and cursor", async () => {
      const { spClient, spState } = connected(PAGINATED_SETTINGS);
      spClient.queuePromptPages(
        { prompts: [prompt("a")], nextCursor: "old-2" },
        { prompts: [prompt("b")], nextCursor: "old-3" },
        { prompts: [prompt("granted")], nextCursor: "new-2" },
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
        expect(spState.getPrompts()).toEqual([prompt("granted")]),
      );
      expect(spClient.listPrompts).toHaveBeenLastCalledWith(
        undefined,
        undefined,
      );
      expect(spState.getPagination()).toEqual({
        nextCursor: "new-2",
        pageCount: 1,
      });
      expect(errors).toEqual([]);
    });

    it("leaves the store alone when paginated mode is off", async () => {
      const { spClient, spState } = connected();
      spClient.queuePromptPages({ prompts: [prompt("a")] });
      await spState.loadPage();
      spClient.dispatchTypedEvent("sessionReauthorized");
      expect(spClient.listPrompts).toHaveBeenCalledTimes(1);
      expect(spState.getPrompts()).toEqual([prompt("a")]);
    });

    it("is neither held up nor overwritten by a page requested before it", async () => {
      const { spClient, spState } = connected(PAGINATED_SETTINGS);
      const held = holdNextPage(spClient);
      const stale = spState.loadPage();
      spClient.queuePromptPages({ prompts: [prompt("granted")] });
      spClient.dispatchTypedEvent("sessionReauthorized");
      await vi.waitFor(() =>
        expect(spState.getPrompts()).toEqual([prompt("granted")]),
      );

      held.resolve(prompt("stale"));
      expect(await stale).toEqual({ prompts: [], nextCursor: undefined });
      expect(spState.getPrompts()).toEqual([prompt("granted")]);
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
      expect(spClient.listPrompts).toHaveBeenCalledTimes(2);

      current.resolve(prompt("granted"));
      await vi.waitFor(() =>
        expect(spState.getPrompts()).toEqual([prompt("granted")]),
      );
    });

    it("stops listening once destroyed", () => {
      const { spClient, spState } = connected(PAGINATED_SETTINGS);
      spState.destroy();
      spClient.dispatchTypedEvent("sessionReauthorized");
      expect(spClient.listPrompts).not.toHaveBeenCalled();
    });
  });
});
