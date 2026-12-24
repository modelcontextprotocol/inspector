import { describe, it, expect, vi } from "vitest";
import {
  HostingChecksStore,
  type HostingChecksRunner,
} from "@inspector/core/extension/server-card/checksStore.js";
import type { HostingCheckReport } from "@inspector/core/extension/server-card/checks.js";

const REPORT: HostingCheckReport = {
  kind: "card",
  url: "https://x.test/mcp/server-card",
  checks: [],
  requests: [],
  summary: { pass: 0, warn: 0, fail: 0, skip: 0 },
};

/** A runner whose runs settle only when the test says so. */
function deferredRunner() {
  const pending: {
    target: string;
    signal: AbortSignal;
    resolve: (report: HostingCheckReport) => void;
    reject: (error: unknown) => void;
  }[] = [];
  const runner = vi.fn(
    (target: string, signal: AbortSignal) =>
      new Promise<HostingCheckReport>((resolve, reject) => {
        pending.push({ target, signal, resolve, reject });
      }),
  );
  return { runner, pending };
}

describe("HostingChecksStore", () => {
  it("starts idle, runs, and lands the report", async () => {
    const { runner, pending } = deferredRunner();
    const store = new HostingChecksStore(runner);
    const seen: string[] = [];
    store.addEventListener("stateChange", (event) => {
      seen.push(event.detail.status);
    });
    expect(store.getState()).toEqual({ status: "idle" });

    const run = store.run("x.test");
    expect(store.getState()).toEqual({ status: "running", target: "x.test" });
    pending[0]?.resolve(REPORT);
    await run;

    expect(store.getState()).toEqual({
      status: "done",
      target: "x.test",
      report: REPORT,
    });
    expect(seen).toEqual(["running", "done"]);
  });

  it("records a failure as an error state, never a rejection", async () => {
    const store = new HostingChecksStore(async () => {
      throw new Error("Not a URL or a domain: ?");
    });
    await store.run("?");
    expect(store.getState()).toEqual({
      status: "error",
      target: "?",
      message: "Not a URL or a domain: ?",
    });
    const odd = new HostingChecksStore(() => Promise.reject("plain"));
    await odd.run("y");
    expect(odd.getState()).toMatchObject({ message: "plain" });
  });

  it("aborts a superseded run and drops its result", async () => {
    const { runner, pending } = deferredRunner();
    const store = new HostingChecksStore(runner);
    const first = store.run("a.test");
    const second = store.run("b.test");
    expect(pending[0]?.signal.aborted).toBe(true);

    pending[0]?.resolve(REPORT);
    await first;
    expect(store.getState()).toEqual({ status: "running", target: "b.test" });

    pending[1]?.reject(new Error("late"));
    await second;
    expect(store.getState()).toMatchObject({
      status: "error",
      target: "b.test",
    });
  });

  it("drops a superseded run's failure too", async () => {
    const { runner, pending } = deferredRunner();
    const store = new HostingChecksStore(runner);
    const first = store.run("a.test");
    store.reset();
    pending[0]?.reject(new Error("aborted"));
    await first;
    expect(store.getState()).toEqual({ status: "idle" });
  });

  it("reset aborts the run in flight and returns to idle", async () => {
    const { runner, pending } = deferredRunner();
    const store = new HostingChecksStore(runner);
    const run = store.run("a.test");
    store.reset();
    expect(pending[0]?.signal.aborted).toBe(true);
    expect(store.getState()).toEqual({ status: "idle" });
    pending[0]?.resolve(REPORT);
    await run;
    expect(store.getState()).toEqual({ status: "idle" });
    // Reset with nothing running is harmless.
    store.reset();
    expect(store.getState()).toEqual({ status: "idle" });
  });

  it("reruns the last target, and does nothing when idle", async () => {
    const runner = vi.fn(async () => REPORT);
    const store = new HostingChecksStore(runner);
    await store.rerun();
    expect(runner).not.toHaveBeenCalled();
    await store.run("a.test");
    await store.rerun();
    expect(runner).toHaveBeenLastCalledWith(
      "a.test",
      expect.any(AbortSignal),
      undefined,
    );
    expect(runner).toHaveBeenCalledTimes(2);
  });

  it("hands the run's compare to the runner, keeps it for rerun, and drops it on reset", async () => {
    const runner = vi.fn<HostingChecksRunner>(async () => REPORT);
    const store = new HostingChecksStore(runner);
    const compare = () => [];
    await store.run("a.test", compare);
    await store.rerun();
    expect(runner.mock.calls.map((call) => call[2])).toEqual([
      compare,
      compare,
    ]);
    store.reset();
    await store.run("b.test");
    expect(runner.mock.calls[2]?.[2]).toBeUndefined();
  });
});
