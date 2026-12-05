import { describe, expect, it, vi } from "vitest";
import { act, renderHook } from "@testing-library/react";
import { TabEventChannel } from "@inspector/core/mcp/remote/index.js";
import { useTabStarved } from "./useTabStarved";

describe("useTabStarved", () => {
  it("reads the channel's starvation and re-renders when it changes", () => {
    const channel = new TabEventChannel({ baseUrl: "http://h" });
    let starved = false;
    let notify: ((value: boolean) => void) | undefined;
    vi.spyOn(channel, "isStarved").mockImplementation(() => starved);
    const unsubscribe = vi.fn();
    vi.spyOn(channel, "onStarvedChange").mockImplementation((listener) => {
      notify = listener;
      return unsubscribe;
    });
    const { result, unmount } = renderHook(() => useTabStarved(channel));
    expect(result.current).toBe(false);
    act(() => {
      starved = true;
      notify!(true);
    });
    expect(result.current).toBe(true);
    unmount();
    expect(unsubscribe).toHaveBeenCalledTimes(1);
  });
});
