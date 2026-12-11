import { describe, it, expect, vi } from "vitest";
import { selectIfChanged } from "./listSelection";

describe("selectIfChanged", () => {
  it("selects a row that is not the current selection", () => {
    const onSelect = vi.fn();
    selectIfChanged("b", "a", onSelect);
    expect(onSelect).toHaveBeenCalledWith("b");
  });

  it("selects when nothing is selected yet", () => {
    const onSelect = vi.fn();
    selectIfChanged("a", undefined, onSelect);
    expect(onSelect).toHaveBeenCalledWith("a");
  });

  it("ignores a click on the row that is already selected", () => {
    const onSelect = vi.fn();
    selectIfChanged("a", "a", onSelect);
    expect(onSelect).not.toHaveBeenCalled();
  });
});
