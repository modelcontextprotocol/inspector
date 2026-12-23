import { describe, it, expect, beforeEach } from "vitest";
import { SdkError, SdkErrorCode } from "@modelcontextprotocol/client";
import type { Tool } from "@modelcontextprotocol/client";
import type { InspectorServerSettings } from "@inspector/core/mcp/types.js";
import { ManagedToolsState } from "@inspector/core/mcp/state/managedToolsState";
import { FakeInspectorClient } from "@inspector/core/mcp/__tests__/fakeInspectorClient";
import { waitForChangeEvent } from "./waitForChangeEvent";

function tool(name: string): Tool {
  return { name, inputSchema: { type: "object" } };
}

const AUTO_REFRESH_SETTINGS: InspectorServerSettings = {
  headers: [],
  env: [],
  metadata: {},
  connectionTimeout: 0,
  requestTimeout: 0,
  taskTtl: 60000,
  maxFetchRequests: 1000,
  autoRefreshOnListChanged: true,
  roots: [],
};

// Paginated mode on, plus auto-refresh on — paginated must win so the
// aggregate walk never runs (#1721).
const PAGINATED_SETTINGS: InspectorServerSettings = {
  ...AUTO_REFRESH_SETTINGS,
  paginatedLists: true,
};

function waitForToolsChange(state: ManagedToolsState): Promise<Tool[]> {
  return waitForChangeEvent(state, "toolsChange");
}

function waitForListChanged(state: ManagedToolsState): Promise<boolean> {
  return waitForChangeEvent(state, "listChangedChange");
}

describe("ManagedToolsState", () => {
  let client: FakeInspectorClient;
  let state: ManagedToolsState;

  beforeEach(() => {
    // Default to a server that advertises `tools` so the existing flow tests
    // exercise the live `listAllTools` path; capability-absent tests below
    // override this.
    client = new FakeInspectorClient({ capabilities: { tools: {} } });
    state = new ManagedToolsState(client, 0);
  });

  it("starts with empty tools", () => {
    expect(state.getTools()).toEqual([]);
  });

  it("getTools returns a defensive copy", () => {
    const a = state.getTools();
    const b = state.getTools();
    expect(a).not.toBe(b);
  });

  it("refresh returns early and does not call listAllTools when disconnected", async () => {
    const result = await state.refresh();
    expect(result).toEqual([]);
    expect(client.listAllTools).not.toHaveBeenCalled();
  });

  it("refresh skips listAllTools when the server doesn't advertise tools capability", async () => {
    // Regression (#1350): a tools-less server replied to tools/list with
    // -32601 "Method not found", surfacing in the console on every connect.
    const toolless = new FakeInspectorClient({
      capabilities: { prompts: {}, resources: {} },
    });
    toolless.setStatus("connected");
    const toollessState = new ManagedToolsState(toolless, 0);

    const result = await toollessState.refresh();
    expect(result).toEqual([]);
    expect(toolless.listAllTools).not.toHaveBeenCalled();
  });

  it("connect against a tools-less server doesn't fire listAllTools", async () => {
    // The connect event runs refresh; the capability gate must also catch it
    // there, not only the publicly-callable refresh().
    const toolless = new FakeInspectorClient({ capabilities: { prompts: {} } });
    toolless.setStatus("connected");
    const toollessState = new ManagedToolsState(toolless, 0);

    const changePromise = waitForToolsChange(toollessState);
    toolless.dispatchTypedEvent("connect");
    await changePromise;
    expect(toolless.listAllTools).not.toHaveBeenCalled();
    expect(toollessState.getTools()).toEqual([]);
  });

  it("refresh fetches the full list and dispatches toolsChange", async () => {
    client.setStatus("connected");
    client.queueToolPages({ tools: [tool("a"), tool("b")] });

    const changePromise = waitForToolsChange(state);
    const result = await state.refresh();

    expect(result.map((t) => t.name)).toEqual(["a", "b"]);
    expect(await changePromise).toEqual(result);
    expect(state.getTools().map((t) => t.name)).toEqual(["a", "b"]);
  });

  it("refresh delegates all-page aggregation to listAllTools (one call)", async () => {
    // The SDK's high-level verb walks every page; the managed state makes a
    // single `listAllTools` call rather than looping single pages itself.
    client.setStatus("connected");
    client.queueToolPages(
      { tools: [tool("a")], nextCursor: "c1" },
      { tools: [tool("b")], nextCursor: "c2" },
      { tools: [tool("c")] },
    );

    const result = await state.refresh();
    expect(result.map((t) => t.name)).toEqual(["a", "b", "c"]);
    expect(client.listAllTools).toHaveBeenCalledTimes(1);
  });

  it("refresh passes setMetadata-supplied metadata to listAllTools", async () => {
    client.setStatus("connected");
    state.setMetadata({ k: "v" });
    client.queueToolPages({ tools: [tool("a")] });
    await state.refresh();
    expect(client.listAllTools).toHaveBeenCalledWith({
      cacheMode: undefined,
      metadata: { k: "v" },
    });
  });

  it("refresh argument overrides setMetadata", async () => {
    client.setStatus("connected");
    state.setMetadata({ k: "default" });
    client.queueToolPages({ tools: [tool("a")] });
    await state.refresh({ k: "override" });
    expect(client.listAllTools).toHaveBeenCalledWith({
      cacheMode: undefined,
      metadata: { k: "override" },
    });
  });

  it("refresh forwards an explicit cacheMode to listAllTools", async () => {
    // A user-initiated refresh (via the hook) passes cacheMode:"refresh" to
    // force a cache-bypassing round trip on modern servers (#1721).
    client.setStatus("connected");
    client.queueToolPages({ tools: [tool("a")] });
    await state.refresh(undefined, "refresh");
    expect(client.listAllTools).toHaveBeenCalledWith({
      cacheMode: "refresh",
      metadata: undefined,
    });
  });

  it("connect does NOT fetch in paginated mode (#1721)", async () => {
    // The aggregate list isn't the display source in paginated mode, so the
    // connect-time all-page walk is skipped (the defensive point of the setting).
    const spClient = new FakeInspectorClient({
      capabilities: { tools: {} },
      serverSettings: PAGINATED_SETTINGS,
    });
    spClient.setStatus("connected");
    const spState = new ManagedToolsState(spClient, 0);
    spClient.queueToolPages({ tools: [tool("a")] });
    spClient.dispatchTypedEvent("connect");
    await new Promise((r) => setTimeout(r, 0));
    expect(spClient.listAllTools).not.toHaveBeenCalled();
    expect(spState.getTools()).toEqual([]);
    spState.destroy();
  });

  it("list_changed only lights the indicator in paginated mode, never aggregates (#1721)", async () => {
    // Paginated wins over autoRefreshOnListChanged: the indicator lights but
    // the aggregate walk never runs.
    const spClient = new FakeInspectorClient({
      capabilities: { tools: {} },
      serverSettings: PAGINATED_SETTINGS,
    });
    spClient.setStatus("connected");
    const spState = new ManagedToolsState(spClient, 0);
    const changed = waitForListChanged(spState);
    spClient.dispatchTypedEvent("toolsListChanged");
    expect(await changed).toBe(true);
    expect(spClient.listAllTools).not.toHaveBeenCalled();
    spState.destroy();
  });

  it("connect event triggers a refresh", async () => {
    client.setStatus("connected");
    client.queueToolPages({ tools: [tool("a")] });
    const changePromise = waitForToolsChange(state);
    client.dispatchTypedEvent("connect");
    const next = await changePromise;
    expect(next.map((t) => t.name)).toEqual(["a"]);
  });

  describe("a sign-in that gives the session a new grant (#3322)", () => {
    /** A fetch under the old grant, still out when the reload has landed. */
    async function reloadPastSlowFetch() {
      client.setStatus("connected");
      let settle!: { resolve: (tools: Tool[]) => void; reject: () => void };
      client.listAllTools.mockImplementationOnce(
        () =>
          new Promise((resolve, reject) => {
            settle = {
              resolve: (tools) => resolve({ tools }),
              reject: () => reject(new Error("old grant")),
            };
          }),
      );
      const slow = state.refresh();
      client.listAllTools.mockResolvedValueOnce({ tools: [tool("granted")] });
      const reloaded = waitForToolsChange(state);
      client.dispatchTypedEvent("sessionReauthorized");
      expect(await reloaded).toEqual([tool("granted")]);
      return { slow, settle };
    }

    it("reloads, past the cache, and keeps an older fetch's list out", async () => {
      const { slow, settle } = await reloadPastSlowFetch();
      expect(client.listAllTools).toHaveBeenLastCalledWith(
        expect.objectContaining({ cacheMode: "refresh" }),
      );
      client.listAllTools.mockClear();
      client.listAllTools.mockResolvedValueOnce({ tools: [tool("granted")] });
      settle.resolve([tool("stale")]);
      expect(await slow).toEqual([tool("granted")]);
      // The SDK cached the stale list, so it is fetched over.
      expect(client.listAllTools).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ cacheMode: "refresh" }),
      );
      expect(state.getTools()).toEqual([tool("granted")]);
    });

    it("keeps an older fetch's failure out too", async () => {
      const { slow, settle } = await reloadPastSlowFetch();
      settle.reject();
      await expect(slow).rejects.toThrow("old grant");
      expect(state.getError()).toBeNull();
    });
  });

  it("toolsListChanged lights the indicator without fetching by default (#1444)", async () => {
    // Auto-refresh off: a list_changed lights the indicator with NO list call;
    // the user pulls the new list via Refresh.
    client.setStatus("connected");
    const changed = waitForListChanged(state);
    client.dispatchTypedEvent("toolsListChanged");
    expect(await changed).toBe(true);
    expect(client.listAllTools).not.toHaveBeenCalled(); // no automatic fetch
    expect(state.getTools()).toEqual([]); // displayed list untouched
  });

  it("debounces a burst of list_changed into a single indicator light, no fetch (#1444)", async () => {
    // The everything-server case: a rapid burst collapses to one indicator
    // light once it settles, and never fetches in flag-only mode.
    client.setStatus("connected");
    let fired = 0;
    state.addEventListener("listChangedChange", () => {
      fired++;
    });
    client.dispatchTypedEvent("toolsListChanged");
    client.dispatchTypedEvent("toolsListChanged");
    client.dispatchTypedEvent("toolsListChanged");
    await new Promise((r) => setTimeout(r, 0));
    expect(fired).toBe(1); // one debounced flip
    expect(state.getListChanged()).toBe(true);
    expect(client.listAllTools).not.toHaveBeenCalled();
  });

  it("coalesces an auto-refresh that fires while an earlier one is still fetching (#1444)", async () => {
    // The guard covers the auto-refresh path too, so a slow refresh can't be
    // clobbered by an overlapping one from a later notification.
    const autoClient = new FakeInspectorClient({
      capabilities: { tools: {} },
      serverSettings: AUTO_REFRESH_SETTINGS,
    });
    autoClient.setStatus("connected");
    const autoState = new ManagedToolsState(autoClient, 0);
    let release: (value: { tools: Tool[] }) => void = () => {};
    autoClient.listAllTools.mockImplementationOnce(
      () =>
        new Promise<{ tools: Tool[] }>((resolve) => {
          release = resolve;
        }),
    );
    autoClient.queueToolPages({ tools: [tool("a")] });

    autoClient.dispatchTypedEvent("toolsListChanged");
    await new Promise((r) => setTimeout(r, 0));
    expect(autoClient.listAllTools).toHaveBeenCalledTimes(1);

    autoClient.dispatchTypedEvent("toolsListChanged");
    await new Promise((r) => setTimeout(r, 0));
    expect(autoClient.listAllTools).toHaveBeenCalledTimes(1); // coalesced

    release({ tools: [tool("a")] });
    await new Promise((r) => setTimeout(r, 0));
    expect(autoClient.listAllTools).toHaveBeenCalledTimes(2);
    // The (coalesced) auto-refresh applied the new list.
    expect(autoState.getTools().map((t) => t.name)).toEqual(["a"]);
  });

  it("toolsListChanged auto-refreshes (cacheMode:refresh) when the server opts in", async () => {
    const autoClient = new FakeInspectorClient({
      capabilities: { tools: {} },
      serverSettings: AUTO_REFRESH_SETTINGS,
    });
    autoClient.setStatus("connected");
    const autoState = new ManagedToolsState(autoClient, 0);
    autoClient.queueToolPages({ tools: [tool("a")] });
    const changed = waitForToolsChange(autoState);
    autoClient.dispatchTypedEvent("toolsListChanged");
    expect((await changed).map((t) => t.name)).toEqual(["a"]);
    // A list_changed means the prior list is stale → bypass the cache.
    expect(autoClient.listAllTools).toHaveBeenCalledWith({
      cacheMode: "refresh",
      metadata: undefined,
    });
  });

  it("honors a live setServerSettings toggle without a reconnect (#1444)", async () => {
    // Starts in flag-only mode (no settings); flip auto-refresh on live.
    client.setStatus("connected");
    client.setServerSettings(AUTO_REFRESH_SETTINGS);
    client.queueToolPages({ tools: [tool("a")] });
    const changed = waitForToolsChange(state);
    client.dispatchTypedEvent("toolsListChanged");
    // The list is applied (auto-refresh), proving the manager read the new
    // setting at notification time rather than a connect-time snapshot.
    expect((await changed).map((t) => t.name)).toEqual(["a"]);
  });

  it("statusChange to disconnected clears tools and dispatches toolsChange", async () => {
    client.setStatus("connected");
    client.queueToolPages({ tools: [tool("a")] });
    await state.refresh();
    expect(state.getTools()).toHaveLength(1);

    const changePromise = waitForToolsChange(state);
    client.setStatus("disconnected");
    const next = await changePromise;
    expect(next).toEqual([]);
    expect(state.getTools()).toEqual([]);
  });

  it("statusChange to error clears tools (error is terminal, #1490)", async () => {
    client.setStatus("connected");
    client.queueToolPages({ tools: [tool("a")] });
    await state.refresh();
    expect(state.getTools()).toHaveLength(1);

    const changePromise = waitForToolsChange(state);
    client.setStatus("error");
    const next = await changePromise;
    expect(next).toEqual([]);
    expect(state.getTools()).toEqual([]);
  });

  it("statusChange to a non-terminal value (connecting) does not clear tools", async () => {
    client.setStatus("connected");
    client.queueToolPages({ tools: [tool("a")] });
    await state.refresh();
    client.setStatus("connecting");
    expect(state.getTools().map((t) => t.name)).toEqual(["a"]);
  });

  it("clears a pending list_changed debounce timer when the connection goes terminal", async () => {
    // A non-zero debounce leaves the timer pending; a terminal statusChange must
    // clear it so no stale indicator/fetch fires after disconnect.
    client.setStatus("connected");
    const debounced = new ManagedToolsState(client, 1000);
    client.dispatchTypedEvent("toolsListChanged"); // schedules the debounce timer
    client.setStatus("disconnected"); // terminal → clears the pending timer
    await new Promise((r) => setTimeout(r, 5));
    expect(debounced.getListChanged()).toBe(false);
    debounced.destroy();
  });

  it("clears a pending list_changed debounce timer on destroy", async () => {
    client.setStatus("connected");
    const debounced = new ManagedToolsState(client, 1000);
    client.dispatchTypedEvent("toolsListChanged"); // schedules the debounce timer
    debounced.destroy(); // unsubscribe clears the pending timer
    await new Promise((r) => setTimeout(r, 5));
    // No indicator lit and the list stays empty — the timer never fired.
    expect(debounced.getListChanged()).toBe(false);
    expect(debounced.getTools()).toEqual([]);
  });

  it("destroy unsubscribes from client events and clears state", async () => {
    client.setStatus("connected");
    client.queueToolPages({ tools: [tool("a")] });
    await state.refresh();
    expect(state.getTools()).toHaveLength(1);

    state.destroy();
    expect(state.getTools()).toEqual([]);

    // No further refreshes after destroy(): events on client should be ignored.
    client.queueToolPages({ tools: [tool("b")] });
    client.dispatchTypedEvent("toolsListChanged");
    // Give microtasks a chance to flush so a stray refresh would have landed.
    await Promise.resolve();
    expect(state.getTools()).toEqual([]);
  });

  describe("listChanged (#1402)", () => {
    it("starts cleared", () => {
      expect(state.getListChanged()).toBe(false);
    });

    it("toolsListChanged sets the flag and dispatches listChangedChange", async () => {
      client.setStatus("connected");
      client.queueToolPages({ tools: [tool("a")] });
      const changed = waitForListChanged(state);
      client.dispatchTypedEvent("toolsListChanged");
      expect(await changed).toBe(true);
      expect(state.getListChanged()).toBe(true);
    });

    it("clearListChanged resets the flag and dispatches false", async () => {
      client.setStatus("connected");
      client.queueToolPages({ tools: [tool("a")] });
      const set = waitForListChanged(state);
      client.dispatchTypedEvent("toolsListChanged");
      await set; // wait for the debounced notification to set the flag
      expect(state.getListChanged()).toBe(true);

      const changed = waitForListChanged(state);
      state.clearListChanged();
      expect(await changed).toBe(false);
      expect(state.getListChanged()).toBe(false);
    });

    it("clearListChanged is a no-op (no event) when already cleared", () => {
      let fired = false;
      state.addEventListener("listChangedChange", () => {
        fired = true;
      });
      state.clearListChanged();
      expect(fired).toBe(false);
    });

    it("disconnect clears the flag", async () => {
      client.setStatus("connected");
      client.queueToolPages({ tools: [tool("a")] });
      const set = waitForListChanged(state);
      client.dispatchTypedEvent("toolsListChanged");
      await set; // wait for the debounced notification to set the flag
      expect(state.getListChanged()).toBe(true);

      const changed = waitForListChanged(state);
      client.setStatus("disconnected");
      expect(await changed).toBe(false);
      expect(state.getListChanged()).toBe(false);
    });
  });

  // A failed load used to vanish: the connect-time refresh is fired with no
  // caller to await it, so its rejection became an unhandled rejection and the
  // panel just rendered an empty list — indistinguishable from a server with no
  // tools (#1953).
  // #2607: an empty list before the first load is "not loaded yet", not "the
  // server has none" — `isLoaded` is what lets a count tell the two apart.
  describe("loaded (#2607)", () => {
    it("starts not loaded", () => {
      expect(state.isLoaded()).toBe(false);
    });

    it("is loaded once a refresh commits a list, even an empty one", async () => {
      client.setStatus("connected");
      client.queueToolPages({ tools: [] });
      await state.refresh();
      expect(state.isLoaded()).toBe(true);
    });

    it("is already loaded when toolsChange fires", async () => {
      client.setStatus("connected");
      client.queueToolPages({ tools: [tool("a")] });
      let loadedAtDispatch: boolean | undefined;
      state.addEventListener("toolsChange", () => {
        loadedAtDispatch = state.isLoaded();
      });
      await state.refresh();
      expect(loadedAtDispatch).toBe(true);
    });

    it("stays not loaded when a refresh has nothing to commit", async () => {
      // Disconnected: fetchItems returns null and the list is left alone.
      await state.refresh();
      expect(state.isLoaded()).toBe(false);
    });

    it("stays not loaded when the first refresh fails", async () => {
      client.setStatus("connected");
      client.listAllTools.mockRejectedValueOnce(new Error("boom"));
      await expect(state.refresh()).rejects.toThrow("boom");
      expect(state.isLoaded()).toBe(false);
    });

    it("is cleared by a disconnect, before toolsChange fires", async () => {
      client.setStatus("connected");
      client.queueToolPages({ tools: [tool("a")] });
      await state.refresh();
      let loadedAtDispatch: boolean | undefined;
      state.addEventListener("toolsChange", () => {
        loadedAtDispatch = state.isLoaded();
      });
      client.setStatus("disconnected");
      expect(loadedAtDispatch).toBe(false);
      expect(state.isLoaded()).toBe(false);
    });

    it("is cleared by destroy", async () => {
      client.setStatus("connected");
      client.queueToolPages({ tools: [tool("a")] });
      await state.refresh();
      state.destroy();
      expect(state.isLoaded()).toBe(false);
    });
  });

  // #3364: the sidebar offers the Paginated switch only for a list that spans
  // more than one page. The SDK walks the pages inside `listAllTools`, so the
  // state reads the count off the requests the walk sends; these tests have the
  // fake's `listAllTools` emit those requests the way the real walk does.
  describe("multiPage (#3364)", () => {
    let nextId = 0;
    function sendRequest(
      method: string,
      params?: Record<string, unknown>,
      origin: "client" | "server" = "client",
    ): void {
      nextId += 1;
      client.dispatchTypedEvent("message", {
        id: `m${nextId}`,
        timestamp: new Date(),
        direction: "request",
        origin,
        message: { jsonrpc: "2.0", id: nextId, method, params },
      });
    }
    // One `listAllTools` call that sends `cursors.length` requests: page one
    // with no cursor, then one per cursor after it (`undefined` = page one).
    function walk(...cursors: Array<string | undefined>): void {
      client.listAllTools.mockImplementationOnce(async () => {
        for (const cursor of cursors) {
          sendRequest("tools/list", cursor === undefined ? {} : { cursor });
        }
        return { tools: [tool("a")] };
      });
    }

    beforeEach(() => {
      client.setStatus("connected");
    });

    it("starts false", () => {
      expect(state.isMultiPage()).toBe(false);
    });

    it("stays false for a walk that ends on page one", async () => {
      walk(undefined);
      await state.refresh();
      expect(state.isMultiPage()).toBe(false);
    });

    it("is true for a walk that asks for a page by cursor", async () => {
      walk(undefined, "c1", "c2");
      await state.refresh();
      expect(state.isMultiPage()).toBe(true);
    });

    it("is already true when toolsChange fires", async () => {
      walk(undefined, "c1");
      let atDispatch: boolean | undefined;
      state.addEventListener("toolsChange", () => {
        atDispatch = state.isMultiPage();
      });
      await state.refresh();
      expect(atDispatch).toBe(true);
    });

    it("counts an empty-string cursor, which is a valid one", async () => {
      walk(undefined, "");
      await state.refresh();
      expect(state.isMultiPage()).toBe(true);
    });

    it("drops back to false when a later walk ends on page one", async () => {
      walk(undefined, "c1");
      await state.refresh();
      walk(undefined);
      await state.refresh();
      expect(state.isMultiPage()).toBe(false);
    });

    it("keeps the last answer when the SDK serves the list from its cache", async () => {
      walk(undefined, "c1");
      await state.refresh();
      // No request at all: the aggregate came from the response cache.
      client.listAllTools.mockResolvedValueOnce({ tools: [tool("a")] });
      await state.refresh();
      expect(state.isMultiPage()).toBe(true);
    });

    it("ignores cursors on other methods and on the server's own requests", async () => {
      client.listAllTools.mockImplementationOnce(async () => {
        sendRequest("tools/list", {});
        sendRequest("prompts/list", { cursor: "p1" });
        sendRequest("tools/list", { cursor: "s1" }, "server");
        client.dispatchTypedEvent("message", {
          id: "n1",
          timestamp: new Date(),
          direction: "notification",
          origin: "client",
          message: {
            jsonrpc: "2.0",
            method: "notifications/cancelled",
            params: {},
          },
        });
        return { tools: [tool("a")] };
      });
      await state.refresh();
      expect(state.isMultiPage()).toBe(false);
    });

    it("ignores requests sent after the walk finished", async () => {
      walk(undefined);
      await state.refresh();
      sendRequest("tools/list", { cursor: "late" });
      client.listAllTools.mockResolvedValueOnce({ tools: [tool("a")] });
      await state.refresh();
      expect(state.isMultiPage()).toBe(false);
    });

    it("keeps the last answer when a walk fails", async () => {
      walk(undefined, "c1");
      await state.refresh();
      client.listAllTools.mockImplementationOnce(async () => {
        sendRequest("tools/list", {});
        throw new Error("boom");
      });
      await expect(state.refresh()).rejects.toThrow("boom");
      expect(state.isMultiPage()).toBe(true);
    });

    it("is false for a server without the capability", async () => {
      const toolless = new FakeInspectorClient({ capabilities: {} });
      toolless.setStatus("connected");
      const toollessState = new ManagedToolsState(toolless, 0);
      await toollessState.refresh();
      expect(toollessState.isMultiPage()).toBe(false);
    });

    it("is cleared by a disconnect, before toolsChange fires", async () => {
      walk(undefined, "c1");
      await state.refresh();
      let atDispatch: boolean | undefined;
      state.addEventListener("toolsChange", () => {
        atDispatch = state.isMultiPage();
      });
      client.setStatus("disconnected");
      expect(atDispatch).toBe(false);
      expect(state.isMultiPage()).toBe(false);
    });

    it("is cleared by destroy", async () => {
      walk(undefined, "c1");
      await state.refresh();
      state.destroy();
      expect(state.isMultiPage()).toBe(false);
    });
  });

  describe("load errors", () => {
    const boom = new Error("Invalid result for tools/list: ttlMs required");

    function waitForError(state: ManagedToolsState): Promise<Error | null> {
      return waitForChangeEvent(state, "errorChange");
    }

    it("starts with no error", () => {
      expect(state.getError()).toBeNull();
    });

    it("records a failed refresh as state AND re-throws", async () => {
      client.setStatus("connected");
      client.listAllTools.mockRejectedValueOnce(boom);

      // The rejection still propagates: App's auth-recovery wrapper keys off it
      // to detect a 401 and start a re-authorization.
      await expect(state.refresh()).rejects.toThrow(boom);
      expect(state.getError()).toBe(boom);
    });

    it("dispatches errorChange with the error", async () => {
      client.setStatus("connected");
      client.listAllTools.mockRejectedValueOnce(boom);
      const changed = waitForError(state);
      await expect(state.refresh()).rejects.toThrow(boom);
      expect(await changed).toBe(boom);
    });

    it("wraps a non-Error rejection", async () => {
      client.setStatus("connected");
      client.listAllTools.mockRejectedValueOnce("just a string");
      await expect(state.refresh()).rejects.toBe("just a string");
      expect(state.getError()).toBeInstanceOf(Error);
      expect(state.getError()?.message).toBe("just a string");
    });

    // Only a decode rejection may be attributed to a Protocol entry. The id is
    // recovered as "the last response for this method", which is the failing
    // exchange ONLY when a response actually arrived and was refused — see
    // isClientDecodeRejection.
    describe("Protocol-entry attribution", () => {
      const decodeRejection = new SdkError(
        SdkErrorCode.InvalidResult,
        "Invalid result for tools/list: ttlMs required",
      );

      it("attributes a decode rejection to its Protocol entry", async () => {
        client.setStatus("connected");
        client.listAllTools.mockRejectedValueOnce(decodeRejection);
        await expect(state.refresh()).rejects.toThrow(decodeRejection);
        expect(client.markResponseRejected).toHaveBeenCalledWith(
          "tools/list",
          decodeRejection.message,
        );
      });

      it("attributes an unsupported resultType too", async () => {
        client.setStatus("connected");
        client.listAllTools.mockRejectedValueOnce(
          new SdkError(SdkErrorCode.UnsupportedResultType, "unknown type"),
        );
        await expect(state.refresh()).rejects.toThrow();
        expect(client.markResponseRejected).toHaveBeenCalledWith(
          "tools/list",
          "unknown type",
        );
      });

      // The regression this guard exists for: no response frame arrived, so the
      // last-answered id still points at an EARLIER successful call. Marking it
      // would stamp "Rejected by the Inspector" onto an exchange that worked.
      it("does NOT attribute a transport failure", async () => {
        client.setStatus("connected");
        client.listAllTools.mockRejectedValueOnce(
          new SdkError(SdkErrorCode.ConnectionClosed, "Connection closed"),
        );
        await expect(state.refresh()).rejects.toThrow();
        expect(client.markResponseRejected).not.toHaveBeenCalled();
      });

      it("does NOT attribute a request timeout", async () => {
        client.setStatus("connected");
        client.listAllTools.mockRejectedValueOnce(
          new SdkError(SdkErrorCode.RequestTimeout, "Request timed out"),
        );
        await expect(state.refresh()).rejects.toThrow();
        expect(client.markResponseRejected).not.toHaveBeenCalled();
      });

      // A real response, so the id would be right — but the failure is the
      // server's, and its entry already renders as an error from the error
      // frame. Blaming the Inspector would misattribute the cause.
      it("does NOT attribute a plain (non-SDK) error", async () => {
        client.setStatus("connected");
        client.listAllTools.mockRejectedValueOnce(boom);
        await expect(state.refresh()).rejects.toThrow(boom);
        expect(client.markResponseRejected).not.toHaveBeenCalled();
      });

      it("still records every failure as state, attributed or not", async () => {
        client.setStatus("connected");
        client.listAllTools.mockRejectedValueOnce(boom);
        await expect(state.refresh()).rejects.toThrow(boom);
        expect(state.getError()).toBe(boom);
        expect(client.markResponseRejected).not.toHaveBeenCalled();
      });
    });

    it("clears the error once a refresh succeeds", async () => {
      client.setStatus("connected");
      client.listAllTools.mockRejectedValueOnce(boom);
      await expect(state.refresh()).rejects.toThrow(boom);

      const cleared = waitForError(state);
      client.queueToolPages({ tools: [tool("a")] });
      await state.refresh();
      expect(await cleared).toBeNull();
      expect(state.getError()).toBeNull();
    });

    it("keeps the connect-time failure in state instead of rejecting unobserved", async () => {
      client.listAllTools.mockRejectedValueOnce(boom);
      const changed = waitForError(state);
      await client.connect();
      expect(await changed).toBe(boom);
    });

    it("keeps the auto-refresh failure in state instead of rejecting unobserved", async () => {
      client.setServerSettings(AUTO_REFRESH_SETTINGS);
      client.setStatus("connected");
      client.listAllTools.mockRejectedValueOnce(boom);
      const changed = waitForError(state);
      client.dispatchTypedEvent("toolsListChanged");
      expect(await changed).toBe(boom);
    });

    it("clears the error on disconnect so it can't outlive its session", async () => {
      client.setStatus("connected");
      client.listAllTools.mockRejectedValueOnce(boom);
      await expect(state.refresh()).rejects.toThrow(boom);

      const cleared = waitForError(state);
      client.setStatus("disconnected");
      expect(await cleared).toBeNull();
      expect(state.getError()).toBeNull();
    });

    it("does not re-dispatch when the same error is recorded twice", async () => {
      client.setStatus("connected");
      client.listAllTools.mockRejectedValue(boom);
      await expect(state.refresh()).rejects.toThrow(boom);

      let fired = 0;
      state.addEventListener("errorChange", () => {
        fired++;
      });
      await expect(state.refresh()).rejects.toThrow(boom);
      expect(fired).toBe(0);
    });
  });

  it("destroy is idempotent", () => {
    state.destroy();
    expect(() => state.destroy()).not.toThrow();
  });
});
