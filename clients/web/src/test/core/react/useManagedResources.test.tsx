import { describe, it, expect, beforeEach, vi } from "vitest";
import { act, renderHook, waitFor } from "@testing-library/react";
import type { Resource } from "@modelcontextprotocol/client";
import { FakeInspectorClient } from "@inspector/core/mcp/__tests__/fakeInspectorClient";
import { ManagedResourcesState } from "@inspector/core/mcp/state/managedResourcesState";
import { useManagedResources } from "@inspector/core/react/useManagedResources";

function resource(uri: string): Resource {
  return { uri, name: uri };
}

describe("useManagedResources", () => {
  let client: FakeInspectorClient;
  let state: ManagedResourcesState;

  beforeEach(() => {
    client = new FakeInspectorClient({
      status: "connected",
      capabilities: { resources: {} },
    });
    state = new ManagedResourcesState(client, 0);
  });

  it("returns the initial resources snapshot from the state", async () => {
    client.queueResourcePages({
      resources: [resource("a://1"), resource("a://2")],
    });
    await state.refresh();

    const { result } = renderHook(() => useManagedResources(client, state));
    expect(result.current.resources.map((r) => r.uri)).toEqual([
      "a://1",
      "a://2",
    ]);
  });

  it("returns empty resources when state is null", () => {
    const { result } = renderHook(() => useManagedResources(client, null));
    expect(result.current.resources).toEqual([]);
  });

  // #2607: lets a count tell an in-flight first load from an empty server.
  it("reports loaded only once a fetch has committed the list", async () => {
    const { result } = renderHook(() => useManagedResources(client, state));
    expect(result.current.loaded).toBe(false);

    client.queueResourcePages({ resources: [resource("file:///a")] });
    await act(async () => {
      await state.refresh();
    });
    await waitFor(() => expect(result.current.loaded).toBe(true));

    act(() => client.setStatus("disconnected"));
    await waitFor(() => expect(result.current.loaded).toBe(false));
  });

  it("is not loaded when state is null", () => {
    const { result } = renderHook(() => useManagedResources(client, null));
    expect(result.current.loaded).toBe(false);
  });

  it("updates when state dispatches resourcesChange", async () => {
    const { result } = renderHook(() => useManagedResources(client, state));
    expect(result.current.resources).toEqual([]);

    client.queueResourcePages({ resources: [resource("a://1")] });
    await act(async () => {
      await state.refresh();
    });

    await waitFor(() => {
      expect(result.current.resources.map((r) => r.uri)).toEqual(["a://1"]);
    });
  });

  it("refresh() calls through to state and returns the next resources", async () => {
    client.queueResourcePages({ resources: [resource("x://1")] });
    const { result } = renderHook(() => useManagedResources(client, state));

    let next: Resource[] = [];
    await act(async () => {
      next = await result.current.refresh();
    });

    expect(next.map((r) => r.uri)).toEqual(["x://1"]);
    expect(result.current.resources.map((r) => r.uri)).toEqual(["x://1"]);
  });

  it("refresh() returns [] when state or client is null", async () => {
    const { result } = renderHook(() => useManagedResources(null, state));
    await expect(result.current.refresh()).resolves.toEqual([]);

    const { result: result2 } = renderHook(() =>
      useManagedResources(client, null),
    );
    await expect(result2.current.refresh()).resolves.toEqual([]);
  });

  it("resets to empty resources when the state prop becomes null", async () => {
    client.queueResourcePages({ resources: [resource("a://1")] });
    await state.refresh();

    const { result, rerender } = renderHook(
      ({ s }: { s: ManagedResourcesState | null }) =>
        useManagedResources(client, s),
      { initialProps: { s: state as ManagedResourcesState | null } },
    );
    await waitFor(() => {
      expect(result.current.resources.map((r) => r.uri)).toEqual(["a://1"]);
    });

    rerender({ s: null });
    await waitFor(() => {
      expect(result.current.resources).toEqual([]);
    });
  });

  it("unsubscribes from the state on unmount", async () => {
    const { result, unmount } = renderHook(() =>
      useManagedResources(client, state),
    );

    unmount();

    client.queueResourcePages({ resources: [resource("a://1")] });
    await state.refresh();

    expect(result.current.resources).toEqual([]);
  });

  describe("listChanged (#1402)", () => {
    it("starts false and reflects listChangedChange from the state", async () => {
      const { result } = renderHook(() => useManagedResources(client, state));
      expect(result.current.listChanged).toBe(false);

      client.queueResourcePages({ resources: [resource("a://1")] });
      act(() => {
        client.dispatchTypedEvent("resourcesListChanged");
      });
      await waitFor(() => {
        expect(result.current.listChanged).toBe(true);
      });
    });

    it("refresh() clears the indicator", async () => {
      const { result } = renderHook(() => useManagedResources(client, state));
      client.queueResourcePages({ resources: [resource("a://1")] });
      act(() => {
        client.dispatchTypedEvent("resourcesListChanged");
      });
      await waitFor(() => expect(result.current.listChanged).toBe(true));

      client.queueResourcePages({ resources: [resource("a://1")] });
      await act(async () => {
        await result.current.refresh();
      });
      await waitFor(() => {
        expect(result.current.listChanged).toBe(false);
      });
    });

    it("defaults to false when state is null", () => {
      const { result } = renderHook(() => useManagedResources(client, null));
      expect(result.current.listChanged).toBe(false);
    });

    it("clearListChanged() acknowledges the indicator without fetching (#1721)", async () => {
      const { result } = renderHook(() => useManagedResources(client, state));
      act(() => {
        client.dispatchTypedEvent("resourcesListChanged");
      });
      await waitFor(() => expect(result.current.listChanged).toBe(true));
      act(() => {
        result.current.clearListChanged();
      });
      await waitFor(() => expect(result.current.listChanged).toBe(false));
      expect(client.listAllResources).not.toHaveBeenCalled();
    });

    it("clearListChanged() is a no-op when state is null", () => {
      const { result } = renderHook(() => useManagedResources(client, null));
      expect(() => result.current.clearListChanged()).not.toThrow();
    });
  });

  // #3364: read through on the same change event as `loaded`.
  it("reports whether the list spans more than one page", () => {
    vi.spyOn(state, "isMultiPage").mockReturnValue(true);
    const { result } = renderHook(() => useManagedResources(client, state));
    expect(result.current.multiPage).toBe(true);
  });

  it("reports a single page when state is null", () => {
    const { result } = renderHook(() => useManagedResources(client, null));
    expect(result.current.multiPage).toBe(false);
  });
});
