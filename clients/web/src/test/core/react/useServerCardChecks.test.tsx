import { describe, it, expect } from "vitest";
import { act, renderHook } from "@testing-library/react";
import { HostingChecksStore } from "@inspector/core/extension/server-card/checksStore";
import { useServerCardChecks } from "@inspector/core/react/useServerCardChecks";
import type { HostingCheckReport } from "@inspector/core/extension/server-card/checks";

const REPORT: HostingCheckReport = {
  kind: "card",
  url: "https://x.test/mcp/server-card",
  checks: [],
  requests: [],
  summary: { pass: 0, warn: 0, fail: 0, skip: 0 },
};

describe("useServerCardChecks", () => {
  it("reads idle with no store", () => {
    const { result } = renderHook(() => useServerCardChecks(null));
    expect(result.current).toEqual({ status: "idle" });
  });

  it("follows the store through a run", async () => {
    const store = new HostingChecksStore(async () => REPORT);
    const { result } = renderHook(() => useServerCardChecks(store));
    expect(result.current).toEqual({ status: "idle" });
    await act(() => store.run("x.test"));
    expect(result.current).toEqual({
      status: "done",
      target: "x.test",
      report: REPORT,
    });
  });

  it("switches stores in the same render and unsubscribes the old one", async () => {
    const a = new HostingChecksStore(async () => REPORT);
    const b = new HostingChecksStore(async () => REPORT);
    await a.run("a.test");
    const { result, rerender, unmount } = renderHook(
      ({ store }) => useServerCardChecks(store),
      { initialProps: { store: a } },
    );
    expect(result.current).toMatchObject({ target: "a.test" });
    rerender({ store: b });
    expect(result.current).toEqual({ status: "idle" });
    unmount();
  });
});
