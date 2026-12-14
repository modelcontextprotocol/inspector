import { describe, it, expect, beforeEach } from "vitest";
import type { SkillEntry } from "@inspector/core/extension/skills/schemas";
import {
  ManagedSkillsState,
  REPEATED_CURSOR_MESSAGE,
  SKILLS_MAX_PAGES,
  SKILLS_PAGE_LIMIT_MESSAGE,
} from "@inspector/core/mcp/state/managedSkillsState";
import { SdkError, SdkErrorCode } from "@modelcontextprotocol/client";
import { FakeInspectorClient } from "@inspector/core/mcp/__tests__/fakeInspectorClient";

function skill(name: string): SkillEntry {
  return {
    uri: `skill://${name}/SKILL.md`,
    frontmatter: { name, description: `${name} skill` },
    resources: [],
  };
}

function waitFor<T>(
  state: ManagedSkillsState,
  event: "skillsChange" | "errorChange" | "paginationChange",
): Promise<T> {
  return new Promise((resolve) => {
    state.addEventListener(
      event,
      // The union of detail types across the three events is wider than any one
      // caller wants, so the resolve is typed at the call site.
      (e) => resolve(e.detail as T),
      { once: true },
    );
  });
}

describe("ManagedSkillsState", () => {
  let client: FakeInspectorClient;
  let state: ManagedSkillsState;

  beforeEach(() => {
    client = new FakeInspectorClient();
    client.skillsExtension = { directoryRead: false };
    state = new ManagedSkillsState(client);
  });

  it("starts empty and returns defensive copies", () => {
    expect(state.getSkills()).toEqual([]);
    expect(state.getSkills()).not.toBe(state.getSkills());
    expect(state.getPagination()).toEqual({ pageCount: 0 });
    expect(state.getError()).toBeNull();
  });

  it("refresh no-ops while disconnected", async () => {
    await state.refresh();
    expect(client.listSkills).not.toHaveBeenCalled();
  });

  it("returns an empty list without calling the server when the extension is absent", async () => {
    // Calling `skills/list` against a server that never declared the extension
    // gets -32601 and spams the console for a question already answered.
    client.setStatus("connected");
    client.skillsExtension = undefined;
    await state.refresh();
    expect(client.listSkills).not.toHaveBeenCalled();
    expect(state.getSkills()).toEqual([]);
  });

  it("walks every page and reports how many it took", async () => {
    client.setStatus("connected");
    client.skillPages = [
      { skills: [skill("a"), skill("b")], nextCursor: "2" },
      { skills: [skill("c")], nextCursor: undefined },
    ];
    const skills = await state.refresh();
    expect(skills.map((s) => s.frontmatter.name)).toEqual(["a", "b", "c"]);
    expect(state.getPagination()).toEqual({ pageCount: 2 });
    expect(client.listSkills).toHaveBeenCalledTimes(2);
  });

  it("dispatches skillsChange and paginationChange on a successful walk", async () => {
    client.setStatus("connected");
    client.skillPages = [{ skills: [skill("a")] }];
    const skillsEvent = waitFor<SkillEntry[]>(state, "skillsChange");
    const paginationEvent = waitFor<{ pageCount: number }>(
      state,
      "paginationChange",
    );
    await state.refresh();
    expect(await skillsEvent).toHaveLength(1);
    expect(await paginationEvent).toEqual({ pageCount: 1 });
  });

  it("loads on connect", async () => {
    client.skillPages = [{ skills: [skill("a")] }];
    const skillsEvent = waitFor<SkillEntry[]>(state, "skillsChange");
    await client.connect();
    expect(await skillsEvent).toHaveLength(1);
  });

  it("loads again when a sign-in gives the session a new grant (#3322)", async () => {
    client.setStatus("connected");
    client.skillPages = [{ skills: [skill("a")] }];
    const skillsEvent = waitFor<SkillEntry[]>(state, "skillsChange");
    client.dispatchTypedEvent("sessionReauthorized");
    expect(await skillsEvent).toHaveLength(1);
  });

  it("does not let a walk begun before the sign-in hold up or replace that load", async () => {
    client.setStatus("connected");
    let release: ((value: { skills: SkillEntry[] }) => void) | undefined;
    client.listSkills.mockImplementationOnce(
      async () =>
        new Promise((resolve) => {
          release = resolve;
        }),
    );
    const stale = state.refresh();
    client.skillPages = [{ skills: [skill("granted")] }];
    const loaded = waitFor<SkillEntry[]>(state, "skillsChange");
    client.dispatchTypedEvent("sessionReauthorized");
    await loaded;
    release?.({ skills: [skill("stale")] });
    await stale;
    expect(state.getSkills().map((s) => s.frontmatter.name)).toEqual([
      "granted",
    ]);
  });

  it("stops and reports when the server repeats a cursor", async () => {
    client.setStatus("connected");
    // A server stuck on one cursor would otherwise walk forever, so the guard
    // is what keeps a server bug from becoming a hang.
    client.listSkills.mockResolvedValue({
      skills: [skill("a")],
      nextCursor: "same",
    });
    await expect(state.refresh()).rejects.toThrow(REPEATED_CURSOR_MESSAGE);
    expect(state.getError()?.message).toBe(REPEATED_CURSOR_MESSAGE);
  });

  it("stops and reports when a server hands back endlessly unique cursors", async () => {
    client.setStatus("connected");
    // The repeated-cursor guard cannot see this shape: every cursor is new, so
    // the walk would grow without bound. The cap raises rather than truncating
    // — returning what we have would present a partial list as a complete one.
    let n = 0;
    client.listSkills.mockImplementation(async () => ({
      skills: [skill(`s${n}`)],
      nextCursor: String(++n),
    }));
    await expect(state.refresh()).rejects.toThrow(SKILLS_PAGE_LIMIT_MESSAGE);
    expect(client.listSkills).toHaveBeenCalledTimes(SKILLS_MAX_PAGES);
    // The truncated list is NOT committed.
    expect(state.getSkills()).toEqual([]);
  });

  it("abandons a walk whose session ended mid-flight", async () => {
    client.setStatus("connected");
    let release: ((value: { skills: SkillEntry[] }) => void) | undefined;
    client.listSkills.mockImplementationOnce(
      async () =>
        new Promise((resolve) => {
          release = resolve;
        }),
    );
    const walk = state.refresh();
    // A disconnect lands while the request is still out.
    await client.disconnect();
    release?.({ skills: [skill("stale")] });
    await walk;
    // The continuation must not repopulate a store the disconnect cleared.
    expect(state.getSkills()).toEqual([]);
    expect(state.getPagination()).toEqual({ pageCount: 0 });
  });

  it("lets a reconnect load its skills while a stale walk is still hanging", async () => {
    client.setStatus("connected");
    // The first walk never settles. A boolean overlap guard would stay set,
    // so the reconnect's own load would no-op and never be retried — the
    // reconnect would show an empty Skills tab forever.
    client.listSkills.mockImplementationOnce(() => new Promise(() => {}));
    void state.refresh().catch(() => {});
    await client.disconnect();

    client.skillPages = [{ skills: [skill("fresh")] }];
    await client.connect();
    expect(state.getSkills().map((s) => s.frontmatter.name)).toEqual(["fresh"]);
  });

  it("a stale walk settling later cannot release the live session's guard", async () => {
    client.setStatus("connected");
    let release: ((value: { skills: SkillEntry[] }) => void) | undefined;
    client.listSkills.mockImplementationOnce(
      async () =>
        new Promise((resolve) => {
          release = resolve;
        }),
    );
    const stale = state.refresh();
    await client.disconnect();
    client.setStatus("connected");

    // A live walk is now in flight under the new generation.
    let releaseLive: ((value: { skills: SkillEntry[] }) => void) | undefined;
    client.listSkills.mockImplementationOnce(
      async () =>
        new Promise((resolve) => {
          releaseLive = resolve;
        }),
    );
    const live = state.refresh();
    // The stale one settles first; its `finally` must not free the guard.
    release?.({ skills: [] });
    await stale;
    const blocked = await state.refresh();
    expect(blocked).toEqual([]);
    releaseLive?.({ skills: [skill("live")] });
    await live;
    expect(state.getSkills().map((s) => s.frontmatter.name)).toEqual(["live"]);
  });

  it("does not surface a dead session's failure in the live one", async () => {
    client.setStatus("connected");
    let fail: ((err: Error) => void) | undefined;
    client.listSkills.mockImplementationOnce(
      async () =>
        new Promise((_resolve, reject) => {
          fail = reject;
        }),
    );
    const walk = state.refresh();
    await client.disconnect();
    fail?.(new Error("from the old session"));
    // Still rejected — the caller's auth-recovery wrapper keys off that — but
    // the store's observable error is left alone.
    await expect(walk).rejects.toThrow("from the old session");
    expect(state.getError()).toBeNull();
  });

  it("records a failure as observable state and re-throws it", async () => {
    client.setStatus("connected");
    const failure = new Error("boom");
    client.listSkills.mockRejectedValueOnce(failure);
    const errorEvent = waitFor<Error | null>(state, "errorChange");
    await expect(state.refresh()).rejects.toThrow("boom");
    expect(await errorEvent).toBe(failure);
    expect(state.getError()).toBe(failure);
  });

  describe("Protocol-entry attribution", () => {
    it("attributes a decode rejection to its skills/list Protocol entry", async () => {
      // Without this the Protocol tab renders an invalid `skills/list` result
      // as a clean success — the same gap every managed list closed in #1953.
      client.setStatus("connected");
      const rejection = new SdkError(
        SdkErrorCode.InvalidResult,
        "Invalid result for skills/list: skills required",
      );
      client.listSkills.mockRejectedValueOnce(rejection);
      await expect(state.refresh()).rejects.toThrow(rejection);
      expect(client.markResponseRejected).toHaveBeenCalledWith(
        "skills/list",
        rejection.message,
      );
    });

    it("does NOT attribute a transport failure", async () => {
      // No response frame arrived, so the last-answered id still points at an
      // EARLIER successful call; marking it would stamp "Rejected by the
      // Inspector" onto an exchange that worked.
      client.setStatus("connected");
      client.listSkills.mockRejectedValueOnce(
        new SdkError(SdkErrorCode.ConnectionClosed, "Connection closed"),
      );
      await expect(state.refresh()).rejects.toThrow();
      expect(client.markResponseRejected).not.toHaveBeenCalled();
    });
  });

  it("wraps a non-Error rejection", async () => {
    client.setStatus("connected");
    client.listSkills.mockRejectedValueOnce("just a string");
    await expect(state.refresh()).rejects.toBeDefined();
    expect(state.getError()?.message).toBe("just a string");
  });

  it("clears the error once a later walk succeeds", async () => {
    client.setStatus("connected");
    client.listSkills.mockRejectedValueOnce(new Error("boom"));
    await expect(state.refresh()).rejects.toThrow();
    client.skillPages = [{ skills: [skill("a")] }];
    await state.refresh();
    expect(state.getError()).toBeNull();
  });

  it("swallows the connect-time load's rejection rather than leaking it", async () => {
    // Nobody awaits the connect-time load, so an unhandled rejection would
    // fail an unrelated test file. The failure still lands on `getError`.
    client.listSkills.mockRejectedValueOnce(new Error("connect boom"));
    const errorEvent = waitFor<Error | null>(state, "errorChange");
    await client.connect();
    expect((await errorEvent)?.message).toBe("connect boom");
  });

  it("makes a second refresh a no-op while one is in flight", async () => {
    client.setStatus("connected");
    let release: (() => void) | undefined;
    client.listSkills.mockImplementationOnce(
      async () =>
        new Promise((resolve) => {
          release = () => resolve({ skills: [skill("a")] });
        }),
    );
    const first = state.refresh();
    const second = await state.refresh();
    expect(second).toEqual([]);
    expect(client.listSkills).toHaveBeenCalledTimes(1);
    release?.();
    await first;
    expect(state.getSkills()).toHaveLength(1);
  });

  it("clears the list and the error on disconnect", async () => {
    client.setStatus("connected");
    client.skillPages = [{ skills: [skill("a")] }];
    await state.refresh();
    await client.disconnect();
    expect(state.getSkills()).toEqual([]);
    expect(state.getPagination()).toEqual({ pageCount: 0 });
    expect(state.getError()).toBeNull();
  });

  it("destroy unsubscribes so a later connect does not refetch", async () => {
    state.destroy();
    await client.connect();
    expect(client.listSkills).not.toHaveBeenCalled();
    // Idempotent.
    state.destroy();
  });
});
