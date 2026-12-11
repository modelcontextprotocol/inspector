import { describe, it, expect, beforeEach } from "vitest";
import type { Task } from "@modelcontextprotocol/client";
import { PagedRequestorTasksState } from "@inspector/core/mcp/state/pagedRequestorTasksState";
import { FakeInspectorClient } from "@inspector/core/mcp/__tests__/fakeInspectorClient";

function task(taskId: string, status: Task["status"] = "working"): Task {
  return {
    taskId,
    status,
    ttl: null,
    createdAt: "2026-05-13T00:00:00Z",
    lastUpdatedAt: "2026-05-13T00:00:00Z",
  };
}

function waitForChange(state: PagedRequestorTasksState): Promise<Task[]> {
  return new Promise((resolve) => {
    state.addEventListener("tasksChange", (e) => resolve(e.detail), {
      once: true,
    });
  });
}

describe("PagedRequestorTasksState", () => {
  let client: FakeInspectorClient;
  let state: PagedRequestorTasksState;

  beforeEach(() => {
    client = new FakeInspectorClient();
    state = new PagedRequestorTasksState(client);
  });

  it("starts empty and exposes nextCursor", () => {
    expect(state.getTasks()).toEqual([]);
    expect(state.getNextCursor()).toBeUndefined();
  });

  it("loadPage no-ops when disconnected", async () => {
    const result = await state.loadPage();
    expect(result).toEqual({ tasks: [], nextCursor: undefined });
    expect(client.listRequestorTasks).not.toHaveBeenCalled();
  });

  it("loadPage without cursor replaces tasks and stores nextCursor", async () => {
    client.setStatus("connected");
    client.queueTaskPages({ tasks: [task("t1")], nextCursor: "c1" });
    const changePromise = waitForChange(state);
    const result = await state.loadPage();
    expect(result.tasks.map((t) => t.taskId)).toEqual(["t1"]);
    expect(result.nextCursor).toBe("c1");
    expect(state.getNextCursor()).toBe("c1");
    expect(await changePromise).toEqual(result.tasks);
  });

  it("loadPage with cursor appends tasks and updates nextCursor", async () => {
    client.setStatus("connected");
    client.queueTaskPages(
      { tasks: [task("t1")], nextCursor: "c1" },
      { tasks: [task("t2")] },
    );
    await state.loadPage();
    await state.loadPage("c1");
    expect(state.getTasks().map((t) => t.taskId)).toEqual(["t1", "t2"]);
    expect(state.getNextCursor()).toBeUndefined();
  });

  it("clear empties tasks, resets nextCursor, and dispatches", async () => {
    client.setStatus("connected");
    client.queueTaskPages({ tasks: [task("t1")], nextCursor: "c1" });
    await state.loadPage();
    const changePromise = waitForChange(state);
    state.clear();
    expect(await changePromise).toEqual([]);
    expect(state.getTasks()).toEqual([]);
    expect(state.getNextCursor()).toBeUndefined();
  });

  it("tasksListChanged refetches the first page", async () => {
    client.setStatus("connected");
    client.queueTaskPages({ tasks: [task("t1"), task("t2")] });
    const changePromise = waitForChange(state);
    client.dispatchTypedEvent("tasksListChanged");
    const next = await changePromise;
    expect(next.map((t) => t.taskId)).toEqual(["t1", "t2"]);
  });

  it("records a failed tasksListChanged refetch instead of leaving it unhandled (#3190)", async () => {
    client.setStatus("connected");
    const failure = new Error("tasks/list boom");
    client.listRequestorTasks.mockRejectedValueOnce(failure);
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => {
      unhandled.push(reason);
    };
    process.on("unhandledRejection", onUnhandled);
    try {
      const errorPromise = new Promise<Error | null>((resolve) => {
        state.addEventListener("errorChange", (e) => resolve(e.detail), {
          once: true,
        });
      });
      client.dispatchTypedEvent("tasksListChanged");
      expect(await errorPromise).toBe(failure);
      expect(state.getError()).toBe(failure);
      // Node reports an unhandled rejection at the end of the turn.
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(unhandled).toEqual([]);
    } finally {
      process.off("unhandledRejection", onUnhandled);
    }
  });

  it("loadPage records a non-Error rejection, re-throws it, and clears it on success", async () => {
    client.setStatus("connected");
    client.listRequestorTasks.mockRejectedValueOnce("plain failure");
    await expect(state.loadPage()).rejects.toBe("plain failure");
    expect(state.getError()?.message).toBe("plain failure");
    client.queueTaskPages({ tasks: [task("t1")] });
    await state.loadPage();
    expect(state.getError()).toBeNull();
  });

  it("clear and a terminal status drop a recorded error", async () => {
    client.setStatus("connected");
    client.listRequestorTasks.mockRejectedValueOnce(new Error("x"));
    await expect(state.loadPage()).rejects.toThrow("x");
    state.clear();
    expect(state.getError()).toBeNull();
    client.listRequestorTasks.mockRejectedValueOnce(new Error("y"));
    await expect(state.loadPage()).rejects.toThrow("y");
    client.setStatus("disconnected");
    expect(state.getError()).toBeNull();
  });

  it("taskStatusChange merges a known task", async () => {
    client.setStatus("connected");
    client.queueTaskPages({ tasks: [task("t1", "working")] });
    await state.loadPage();

    const changePromise = waitForChange(state);
    client.dispatchTypedEvent("taskStatusChange", {
      taskId: "t1",
      task: task("t1", "completed"),
    });
    const next = await changePromise;
    expect(next[0]!.status).toBe("completed");
  });

  it("requestorTaskUpdated inserts an unknown task at the front", async () => {
    client.setStatus("connected");
    const changePromise = waitForChange(state);
    client.dispatchTypedEvent("requestorTaskUpdated", {
      taskId: "tx",
      task: {
        taskId: "tx",
        status: "working",
        ttl: null,
        lastUpdatedAt: "2026-05-13T03:00:00Z",
      },
    });
    const next = await changePromise;
    expect(next.map((t) => t.taskId)).toEqual(["tx"]);
    expect(next[0]!.createdAt).toBe("2026-05-13T03:00:00Z");
  });

  it("taskCancelled flips status when the task is known", async () => {
    client.setStatus("connected");
    client.queueTaskPages({ tasks: [task("t1", "working")] });
    await state.loadPage();
    const changePromise = waitForChange(state);
    client.dispatchTypedEvent("taskCancelled", { taskId: "t1" });
    const next = await changePromise;
    expect(next[0]!.status).toBe("cancelled");
  });

  it("taskCancelled is a no-op when the task is unknown", async () => {
    client.setStatus("connected");
    client.queueTaskPages({ tasks: [task("t1")] });
    await state.loadPage();
    let dispatched = false;
    state.addEventListener("tasksChange", () => {
      dispatched = true;
    });
    client.dispatchTypedEvent("taskCancelled", { taskId: "missing" });
    expect(dispatched).toBe(false);
    expect(state.getTasks().map((t) => t.taskId)).toEqual(["t1"]);
  });

  it("statusChange to disconnected clears tasks and nextCursor", async () => {
    client.setStatus("connected");
    client.queueTaskPages({ tasks: [task("t1")], nextCursor: "c1" });
    await state.loadPage();
    const changePromise = waitForChange(state);
    client.setStatus("disconnected");
    expect(await changePromise).toEqual([]);
    expect(state.getNextCursor()).toBeUndefined();
  });

  it("statusChange to error clears tasks and nextCursor (error is terminal, #1490)", async () => {
    client.setStatus("connected");
    client.queueTaskPages({ tasks: [task("t1")], nextCursor: "c1" });
    await state.loadPage();
    const changePromise = waitForChange(state);
    client.setStatus("error");
    expect(await changePromise).toEqual([]);
    expect(state.getNextCursor()).toBeUndefined();
  });

  it("destroy stops listening and clears state", async () => {
    client.setStatus("connected");
    client.queueTaskPages({ tasks: [task("t1")] });
    await state.loadPage();
    state.destroy();
    expect(state.getTasks()).toEqual([]);
    expect(state.getNextCursor()).toBeUndefined();
  });

  it("destroy is idempotent", () => {
    state.destroy();
    expect(() => state.destroy()).not.toThrow();
  });
});
