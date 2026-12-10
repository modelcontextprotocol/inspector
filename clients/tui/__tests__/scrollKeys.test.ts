/**
 * Tests for `scrollByKey` (`src/utils/scrollKeys.ts`, #3145), the scroll-key
 * chain every details pane and full-screen modal now shares.
 */
import { describe, it, expect, vi } from "vitest";
import type { ScrollViewRef } from "ink-scroll-view";
import { scrollByKey } from "../src/utils/scrollKeys.js";

const NO_KEY = {
  upArrow: false,
  downArrow: false,
  pageUp: false,
  pageDown: false,
};

function fakeView(viewportHeight: number) {
  const scrollBy = vi.fn();
  // Only the two methods scrollByKey calls are needed; the rest of the handle
  // is never reached.
  const view = {
    scrollBy,
    getViewportHeight: () => viewportHeight,
  } as Pick<ScrollViewRef, "scrollBy" | "getViewportHeight"> as ScrollViewRef;
  return { view, scrollBy };
}

describe("scrollByKey", () => {
  it("moves one line for the arrows", () => {
    const { view, scrollBy } = fakeView(10);
    expect(scrollByKey(view, { ...NO_KEY, upArrow: true })).toBe(true);
    expect(scrollByKey(view, { ...NO_KEY, downArrow: true })).toBe(true);
    expect(scrollBy.mock.calls).toEqual([[-1], [1]]);
  });

  it("moves one viewport for the page keys", () => {
    const { view, scrollBy } = fakeView(7);
    expect(scrollByKey(view, { ...NO_KEY, pageUp: true })).toBe(true);
    expect(scrollByKey(view, { ...NO_KEY, pageDown: true })).toBe(true);
    expect(scrollBy.mock.calls).toEqual([[-7], [7]]);
  });

  it("pages by one line before the view has measured itself", () => {
    const { view, scrollBy } = fakeView(0);
    scrollByKey(view, { ...NO_KEY, pageUp: true });
    scrollByKey(view, { ...NO_KEY, pageDown: true });
    expect(scrollBy.mock.calls).toEqual([[-1], [1]]);
  });

  it("consumes a scroll key even with no view mounted", () => {
    for (const k of ["upArrow", "downArrow", "pageUp", "pageDown"] as const) {
      expect(scrollByKey(null, { ...NO_KEY, [k]: true })).toBe(true);
    }
  });

  it("leaves any other key alone", () => {
    const { view, scrollBy } = fakeView(5);
    expect(scrollByKey(view, NO_KEY)).toBe(false);
    expect(scrollBy).not.toHaveBeenCalled();
  });
});
