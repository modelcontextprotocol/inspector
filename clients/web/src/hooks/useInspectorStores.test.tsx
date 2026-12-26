import { describe, it, expect, beforeEach, vi } from "vitest";
import { act } from "react";
import type { InspectorClient } from "@inspector/core/mcp/index.js";
import type { ExcludedTool } from "@inspector/core/mcp/types.js";
import type { EventType } from "@inspector/core/extension/events/schemas.js";
import type { ManagedEventsState } from "@inspector/core/mcp/state/managedEventsState.js";
import type { PagedEventsState } from "@inspector/core/mcp/state/pagedEventsState.js";
import { renderWithMantine } from "../test/renderWithMantine";
import { TypedEventTarget } from "@inspector/core/mcp/typedEventTarget.js";
import {
  relistEvents,
  useInspectorStores,
  type UseInspectorStoresResult,
} from "./useInspectorStores";
import { partialMock } from "@inspector/core/__tests__/partialMock.js";

// Every state manager is replaced by a no-op constructor that records its
// arguments, so these tests are about the *lifecycle* the hook owns — who is
// built, with what, and who is torn down — rather than about the stores.
const { built, destroyed, fakeState, listHook, pagedHook } = vi.hoisted(() => {
  const built: {
    name: string;
    args: unknown[];
    destroy: () => void;
    refresh: () => Promise<unknown>;
  }[] = [];
  const destroyed: string[] = [];
  /** A no-op state manager that records how it was constructed. */
  const fakeState = (name: string) =>
    vi.fn(function (...args: unknown[]) {
      const instance = {
        destroy: vi.fn(() => destroyed.push(name)),
        // Read only by the events subscription store's `relist` (#3030).
        refresh: vi.fn().mockResolvedValue([]),
      };
      built.push({
        name,
        args,
        destroy: instance.destroy,
        refresh: instance.refresh,
      });
      return instance;
    });
  /** An aggregate-list `core/react` hook returning a fixed list. */
  const listHook = (key: string, items: unknown[]) => () => ({
    [key]: items,
    error: null,
    listChanged: false,
    refresh: vi.fn().mockResolvedValue(undefined),
    clearListChanged: vi.fn(),
  });
  /** A paged-list `core/react` hook returning a fixed page. */
  const pagedHook = (key: string, items: unknown[]) => () => ({
    [key]: items,
    nextCursor: undefined,
    pageCount: 1,
    error: null,
    loadPage: vi.fn().mockResolvedValue(undefined),
  });
  return { built, destroyed, fakeState, listHook, pagedHook };
});

vi.mock("@inspector/core/mcp/state/managedToolsState.js", () => ({
  ManagedToolsState: fakeState("managedToolsState"),
}));
vi.mock("@inspector/core/mcp/state/managedPromptsState.js", () => ({
  ManagedPromptsState: fakeState("managedPromptsState"),
}));
vi.mock("@inspector/core/mcp/state/managedResourcesState.js", () => ({
  ManagedResourcesState: fakeState("managedResourcesState"),
}));
vi.mock("@inspector/core/mcp/state/pagedToolsState.js", () => ({
  PagedToolsState: fakeState("pagedToolsState"),
}));
vi.mock("@inspector/core/mcp/state/pagedPromptsState.js", () => ({
  PagedPromptsState: fakeState("pagedPromptsState"),
}));
vi.mock("@inspector/core/mcp/state/pagedResourcesState.js", () => ({
  PagedResourcesState: fakeState("pagedResourcesState"),
}));
vi.mock("@inspector/core/mcp/state/managedResourceTemplatesState.js", () => ({
  ManagedResourceTemplatesState: fakeState("managedResourceTemplatesState"),
}));
vi.mock("@inspector/core/mcp/state/managedRequestorTasksState.js", () => ({
  ManagedRequestorTasksState: fakeState("managedRequestorTasksState"),
}));
vi.mock("@inspector/core/mcp/state/managedSkillsState.js", () => ({
  ManagedSkillsState: fakeState("managedSkillsState"),
}));
vi.mock("@inspector/core/mcp/state/managedEventsState.js", () => ({
  ManagedEventsState: fakeState("managedEventsState"),
}));
vi.mock("@inspector/core/mcp/state/pagedEventsState.js", () => ({
  PagedEventsState: fakeState("pagedEventsState"),
}));
vi.mock("@inspector/core/mcp/state/eventSubscriptionsState.js", () => ({
  EventSubscriptionsState: fakeState("eventSubscriptionsState"),
}));
vi.mock("@inspector/core/mcp/state/resourceSubscriptionsState.js", () => ({
  ResourceSubscriptionsState: fakeState("resourceSubscriptionsState"),
}));
vi.mock("@inspector/core/mcp/state/messageLogState.js", () => ({
  MessageLogState: fakeState("messageLogState"),
}));
vi.mock("@inspector/core/mcp/state/fetchRequestLogState.js", () => ({
  FetchRequestLogState: fakeState("fetchRequestLogState"),
}));
vi.mock("@inspector/core/mcp/state/stderrLogState.js", () => ({
  StderrLogState: fakeState("stderrLogState"),
}));

// The `core/react` hooks are the store→React bridge and are tested in core;
// here they are stubs returning fixed lists, so the assertions about *which*
// list surfaces are about this hook's mode selection.
vi.mock("@inspector/core/react/useManagedTools.js", () => ({
  useManagedTools: listHook("tools", [{ name: "aggregate-tool" }]),
}));
vi.mock("@inspector/core/react/useManagedPrompts.js", () => ({
  useManagedPrompts: listHook("prompts", [{ name: "aggregate-prompt" }]),
}));
vi.mock("@inspector/core/react/useManagedResources.js", () => ({
  useManagedResources: listHook("resources", [{ uri: "aggregate://r" }]),
}));
vi.mock("@inspector/core/react/usePagedTools.js", () => ({
  usePagedTools: () => ({
    ...pagedHook("tools", [{ name: "paged-tool" }])(),
    excluded: [{ tool: { name: "paged-bad-tool" }, reason: "invalid" }],
  }),
}));
vi.mock("@inspector/core/react/usePagedPrompts.js", () => ({
  usePagedPrompts: pagedHook("prompts", [{ name: "paged-prompt" }]),
}));
vi.mock("@inspector/core/react/usePagedResources.js", () => ({
  usePagedResources: pagedHook("resources", [{ uri: "paged://r" }]),
}));
vi.mock("@inspector/core/react/useManagedResourceTemplates.js", () => ({
  useManagedResourceTemplates: () => ({
    resourceTemplates: [{ uriTemplate: "x://{id}" }],
    error: null,
    refresh: vi.fn().mockResolvedValue(undefined),
  }),
}));
vi.mock("@inspector/core/react/useManagedRequestorTasks.js", () => ({
  useManagedRequestorTasks: () => ({
    tasks: [{ taskId: "t1" }],
    refresh: vi.fn().mockResolvedValue(undefined),
    clearCompleted: vi.fn(),
  }),
}));
vi.mock("@inspector/core/react/useManagedSkills.js", () => ({
  useManagedSkills: () => ({
    skills: [{ uri: "skill://s/SKILL.md" }],
    pageCount: 1,
    error: null,
    refresh: vi.fn().mockResolvedValue(undefined),
  }),
}));
vi.mock("@inspector/core/react/useManagedEvents.js", () => ({
  useManagedEvents: () => ({
    ...listHook("eventTypes", [{ name: "aggregate.event" }])(),
    loaded: true,
  }),
}));
vi.mock("@inspector/core/react/usePagedEvents.js", () => ({
  usePagedEvents: () => ({
    ...pagedHook("eventTypes", [{ name: "paged.event" }])(),
    excluded: [{ eventType: { name: "paged.bad" }, reason: "invalid" }],
  }),
}));
vi.mock("@inspector/core/react/useEventSubscriptions.js", () => ({
  useEventSubscriptions: () => [{ id: "sub-1" }],
  useEventLog: () => [{ seq: 1 }],
}));
vi.mock("@inspector/core/react/useResourceSubscriptions.js", () => ({
  useResourceSubscriptions: () => ({
    subscriptions: [{ uri: "sub://r" }],
    streamState: "listening",
  }),
}));
vi.mock("@inspector/core/react/useMessageLog.js", () => ({
  useMessageLog: () => ({ messages: [{ id: "m1" }] }),
}));
vi.mock("@inspector/core/react/useFetchRequestLog.js", () => ({
  useFetchRequestLog: () => ({ fetchRequests: [{ id: "f1" }] }),
}));
vi.mock("@inspector/core/react/useStderrLog.js", () => ({
  useStderrLog: () => ({ stderrLogs: [{ id: "s1" }] }),
}));

/**
 * A per-call identity token standing in for the client. Every store
 * constructor is mocked away below, so nothing here ever reads a property off
 * it — the assertions only check *which* value each constructor received, and
 * that a second `createStores` passes a different one. Building a real
 * `InspectorClient` would drag in a transport and an environment to assert on
 * object identity, and each call's fresh object literal is identity enough.
 */
const client = () =>
  partialMock<InspectorClient>({
    // Read only by the events re-list (#3030): all-pages mode.
    getServerSettings: () => undefined,
  });

const fetchLogOptions = {
  maxFetchRequests: 42,
  sessionId: "sess-1",
};

const AGGREGATE_EXCLUDED_TOOLS: ExcludedTool[] = [
  {
    tool: { name: "aggregate-bad-tool", inputSchema: { type: "object" } },
    reason: "invalid",
  },
];

function harness(
  paginatedLists = false,
  inspectorClient: InspectorClient | null = null,
) {
  let latest: UseInspectorStoresResult | undefined;
  let renders = 0;
  function Probe({ paginated }: { paginated: boolean }) {
    latest = useInspectorStores({
      inspectorClient,
      connected: true,
      paginatedLists: paginated,
      aggregateExcludedTools: AGGREGATE_EXCLUDED_TOOLS,
    });
    renders += 1;
    return null;
  }
  const { rerender } = renderWithMantine(<Probe paginated={paginatedLists} />);
  return {
    api: () => {
      if (!latest) throw new Error("hook did not render");
      return latest;
    },
    renders: () => renders,
    run: (fn: (api: UseInspectorStoresResult) => void) =>
      act(() => {
        if (!latest) throw new Error("hook did not render");
        fn(latest);
      }),
    setPaginated: (next: boolean) =>
      act(() => rerender(<Probe paginated={next} />)),
  };
}

const STORE_NAMES = [
  "managedToolsState",
  "managedPromptsState",
  "managedResourcesState",
  "pagedToolsState",
  "pagedPromptsState",
  "pagedResourcesState",
  "managedResourceTemplatesState",
  "managedRequestorTasksState",
  "managedSkillsState",
  "managedEventsState",
  "pagedEventsState",
  "eventSubscriptionsState",
  "resourceSubscriptionsState",
  "messageLogState",
  "fetchRequestLogState",
  "stderrLogState",
];

describe("relistEvents (#3030)", () => {
  // Structural stand-ins for the three collaborators: the function calls
  // only these methods on each.
  const managed = (types: EventType[]) =>
    partialMock<ManagedEventsState>({
      refresh: vi.fn().mockResolvedValue(types),
    });
  const paged = (load: PagedEventsState["loadPage"]) =>
    partialMock<PagedEventsState>({ loadPage: vi.fn(load), clear: vi.fn() });
  const A: EventType = { name: "a", delivery: ["poll"], inputSchema: {} };
  const clientWith = (paginatedLists: boolean) =>
    ({
      getServerSettings: () => ({ paginatedLists }),
    }) as InspectorClient;

  it("returns the full list and leaves the paged store alone in all-pages mode", async () => {
    const p = paged(() => Promise.resolve({ events: [] }));
    await expect(
      relistEvents(clientWith(false), managed([A]), p),
    ).resolves.toEqual([A]);
    expect(p.loadPage).not.toHaveBeenCalled();
    expect(p.clear).not.toHaveBeenCalled();
  });

  it("reloads page 1 in paginated mode, and a failed reload does not fail the re-list", async () => {
    const p = paged(() => Promise.reject(new Error("page failed")));
    await expect(
      relistEvents(clientWith(true), managed([A]), p),
    ).resolves.toEqual([A]);
    expect(p.loadPage).toHaveBeenCalledWith(undefined);
    // Cleared first, so an in-flight Load-more cannot commit a stale page.
    expect(p.clear).toHaveBeenCalled();
  });
});

describe("useInspectorStores", () => {
  beforeEach(() => {
    built.length = 0;
    destroyed.length = 0;
  });

  describe("the lifecycle", () => {
    it("holds no stores before the first connect", () => {
      const h = harness();
      expect(h.api().stores).toBeNull();
      expect(h.api().fetchLogRef.current).toBeNull();
      expect(built).toHaveLength(0);
    });

    it("builds every store against the client", () => {
      const h = harness();
      const c = client();
      h.run((api) => api.createStores(c, fetchLogOptions));
      expect(built.map((b) => b.name).sort()).toEqual([...STORE_NAMES].sort());
      for (const b of built) {
        expect(b.args[0]).toBe(c);
      }
      expect(Object.keys(h.api().stores ?? {}).sort()).toEqual(
        [...STORE_NAMES].sort(),
      );
    });

    it("hands the subscription store the resources state it just built", () => {
      const h = harness();
      h.run((api) => api.createStores(client(), fetchLogOptions));
      const subs = built.find((b) => b.name === "resourceSubscriptionsState");
      expect(subs?.args[1]).toBe(h.api().stores?.managedResourcesState);
    });

    it("re-lists through the managed events store on a termination (#3030)", async () => {
      const h = harness();
      h.run((api) => api.createStores(client(), fetchLogOptions));
      const engine = built.find((b) => b.name === "eventSubscriptionsState");
      const options = engine?.args[1] as { relist: () => Promise<unknown> };
      await options.relist();
      const managed = built.find((b) => b.name === "managedEventsState");
      expect(managed?.refresh).toHaveBeenCalled();
    });

    it("passes the per-connect fetch-log options straight through", () => {
      const h = harness();
      h.run((api) => api.createStores(client(), fetchLogOptions));
      const log = built.find((b) => b.name === "fetchRequestLogState");
      expect(log?.args[1]).toBe(fetchLogOptions);
    });

    it("points fetchLogRef at the live fetch log", () => {
      const h = harness();
      h.run((api) => api.createStores(client(), fetchLogOptions));
      expect(h.api().fetchLogRef.current).toBe(
        h.api().stores?.fetchRequestLogState,
      );
    });

    it("tears the previous set down before building the next", () => {
      const h = harness();
      h.run((api) => api.createStores(client(), fetchLogOptions));
      const first = h.api().stores;
      h.run((api) => api.createStores(client(), fetchLogOptions));
      expect(destroyed.sort()).toEqual([...STORE_NAMES].sort());
      expect(h.api().stores).not.toBe(first);
    });

    it("advances the session nonce on both create and destroy", () => {
      // It names one connected session and must never repeat across a
      // reconnect — `SkillsScreen` keys async verification state on it, and a
      // repeated value would let one session's result land in another.
      const h = harness();
      const seen = new Set<number>([h.api().sessionNonce]);
      h.run((api) => api.createStores(client(), fetchLogOptions));
      seen.add(h.api().sessionNonce);
      h.run((api) => api.destroyStores());
      seen.add(h.api().sessionNonce);
      h.run((api) => api.createStores(client(), fetchLogOptions));
      seen.add(h.api().sessionNonce);
      expect(seen.size).toBe(4);
    });

    it("destroys and clears on destroyStores", () => {
      const h = harness();
      h.run((api) => api.createStores(client(), fetchLogOptions));
      h.run((api) => api.destroyStores());
      expect(destroyed.sort()).toEqual([...STORE_NAMES].sort());
      expect(h.api().stores).toBeNull();
      expect(h.api().fetchLogRef.current).toBeNull();
    });

    it("no-ops when destroyStores runs with nothing live", () => {
      const h = harness();
      h.run((api) => api.destroyStores());
      expect(destroyed).toHaveLength(0);
      expect(h.api().stores).toBeNull();
    });

    it("keeps createStores and destroyStores stable across renders", () => {
      const h = harness();
      const create = h.api().createStores;
      const destroy = h.api().destroyStores;
      h.run((api) => api.createStores(client(), fetchLogOptions));
      expect(h.renders()).toBeGreaterThan(1);
      expect(h.api().createStores).toBe(create);
      expect(h.api().destroyStores).toBe(destroy);
    });
  });

  describe("the display source", () => {
    it("reads the aggregate lists in all-pages mode", () => {
      const h = harness(false);
      expect(h.api().toolsPagination.items).toEqual([
        { name: "aggregate-tool" },
      ]);
      expect(h.api().promptsPagination.items).toEqual([
        { name: "aggregate-prompt" },
      ]);
      expect(h.api().resourcesPagination.items).toEqual([
        { uri: "aggregate://r" },
      ]);
      expect(h.api().eventsPagination.items).toEqual([
        { name: "aggregate.event" },
      ]);
      expect(h.api().excludedTools).toBe(AGGREGATE_EXCLUDED_TOOLS);
      // The aggregate walk's exclusions live on the client, absent here.
      expect(h.api().excludedEventTypes).toEqual([]);
    });

    it("reads the aggregate walk's exclusions off the live client (#3030)", () => {
      const excluded = [{ eventType: { name: "bad" }, reason: "invalid" }];
      // Only the Events exclusions are read off the client here (every store
      // and hook is mocked), so a real event target carrying that one getter
      // is the whole surface this needs.
      class ExcludingClient extends TypedEventTarget<{
        excludedEventTypesChange: unknown[];
      }> {
        getExcludedEventTypes() {
          return excluded;
        }
      }
      // The double cast stands in for a full InspectorClient, which would drag
      // in a transport for a test that reads one getter.
      const c = new ExcludingClient() as InspectorClient;
      const h = harness(false, c);
      expect(h.api().excludedEventTypes).toBe(excluded);
    });

    it("switches to the paged lists when pagination is on", () => {
      const h = harness(false);
      h.setPaginated(true);
      expect(h.api().toolsPagination.items).toEqual([{ name: "paged-tool" }]);
      expect(h.api().excludedTools).toEqual([
        { tool: { name: "paged-bad-tool" }, reason: "invalid" },
      ]);
      expect(h.api().promptsPagination.items).toEqual([
        { name: "paged-prompt" },
      ]);
      expect(h.api().resourcesPagination.items).toEqual([{ uri: "paged://r" }]);
      expect(h.api().eventsPagination.items).toEqual([{ name: "paged.event" }]);
      expect(h.api().excludedEventTypes).toEqual([
        { eventType: { name: "paged.bad" }, reason: "invalid" },
      ]);
    });

    it("surfaces the remaining store-backed views", () => {
      const h = harness();
      const api = h.api();
      expect(api.resourceTemplates).toEqual([{ uriTemplate: "x://{id}" }]);
      expect(api.tasks).toEqual([{ taskId: "t1" }]);
      expect(api.subscriptions).toEqual([{ uri: "sub://r" }]);
      expect(api.subscriptionStreamState).toBe("listening");
      expect(api.messages).toEqual([{ id: "m1" }]);
      expect(api.fetchRequests).toEqual([{ id: "f1" }]);
      expect(api.stderrLogs).toEqual([{ id: "s1" }]);
      expect(api.eventSubscriptions).toEqual([{ id: "sub-1" }]);
      expect(api.eventLog).toEqual([{ seq: 1 }]);
    });
  });
});
