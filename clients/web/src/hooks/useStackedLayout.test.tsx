import { describe, it, expect, vi, afterEach } from "vitest";
import { renderHook } from "@testing-library/react";
import { isStackedWidth, useStackedLayout } from "./useStackedLayout";

// happy-dom does no layout, so the measured width is driven here.
const measured = vi.hoisted(() => ({ width: 0 }));
vi.mock("@mantine/hooks", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@mantine/hooks")>();
  return {
    ...actual,
    useElementSize: () => ({
      ref: { current: null },
      width: measured.width,
      height: 0,
    }),
  };
});

describe("isStackedWidth", () => {
  it("stacks only a measured width below the threshold", () => {
    expect(isStackedWidth(0, 1000)).toBe(false);
    expect(isStackedWidth(999, 1000)).toBe(true);
    expect(isStackedWidth(1000, 1000)).toBe(false);
  });
});

describe("useStackedLayout", () => {
  afterEach(() => {
    measured.width = 0;
  });

  it("keeps the side-by-side default before the first measurement", () => {
    const { result } = renderHook(() => useStackedLayout(1000));
    expect(result.current.stacked).toBe(false);
  });

  it("stacks when the measured width is below the threshold", () => {
    measured.width = 800;
    const { result } = renderHook(() => useStackedLayout(1000));
    expect(result.current.stacked).toBe(true);
    expect(result.current.ref).toBeDefined();
  });
});
