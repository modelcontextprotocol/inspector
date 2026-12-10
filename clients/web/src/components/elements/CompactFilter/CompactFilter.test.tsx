import { describe, it, expect, vi } from "vitest";
import userEvent from "@testing-library/user-event";
import { renderWithMantine, screen } from "../../../test/renderWithMantine";
import {
  CompactFilter,
  type CompactFilterMultiGroup,
  type CompactFilterSingleGroup,
} from "./CompactFilter";

function levels(
  selected: Record<string, boolean>,
  overrides: Partial<CompactFilterMultiGroup> = {},
): CompactFilterMultiGroup {
  return {
    kind: "multi",
    label: "Level",
    options: [
      { value: "debug", label: "debug", color: "dimmed" },
      { value: "info", label: "info", color: "blue" },
      { value: "error", label: "error", color: "red" },
    ],
    selected,
    onToggle: vi.fn(),
    onToggleAll: vi.fn(),
    ...overrides,
  };
}

function methods(
  value: string | undefined,
  overrides: Partial<CompactFilterSingleGroup> = {},
): CompactFilterSingleGroup {
  return {
    kind: "single",
    label: "Method",
    // No color: the label takes the default text color.
    options: [
      { value: "tools/call", label: "tools/call" },
      { value: "tools/list", label: "tools/list" },
    ],
    value,
    onChange: vi.fn(),
    ...overrides,
  };
}

const ALL = { debug: true, info: true, error: true };
const NONE = { debug: false, info: false, error: false };

function trigger() {
  return screen.getByRole("button", { name: "Filter" });
}

describe("CompactFilter", () => {
  describe("trigger summary", () => {
    it.each([
      ["All", ALL],
      ["None", NONE],
      ["info", { debug: false, info: true, error: false }],
      ["2 of 3", { debug: false, info: true, error: true }],
    ])("reads %s", (text, selected) => {
      renderWithMantine(
        <CompactFilter aria-label="Filter" groups={[levels(selected)]} />,
      );
      expect(trigger()).toHaveTextContent(text);
    });

    it("leads with a chosen single-choice option, then the multi summary", () => {
      renderWithMantine(
        <CompactFilter
          aria-label="Filter"
          groups={[
            levels({ debug: false, info: true, error: true }),
            methods("tools/call"),
          ]}
        />,
      );
      expect(trigger()).toHaveTextContent("tools/call · 2 of 3");
    });

    it("reads All when every multi option is on and no single choice is made", () => {
      renderWithMantine(
        <CompactFilter
          aria-label="Filter"
          groups={[levels(ALL), methods(undefined)]}
        />,
      );
      expect(trigger()).toHaveTextContent("All");
    });

    it("falls back to the raw value for a choice that is not in the options", () => {
      // A method filter set on the full-size screen can outlive the entries
      // that offered it (they were cleared), so it has no option to name it.
      renderWithMantine(
        <CompactFilter aria-label="Filter" groups={[methods("prompts/get")]} />,
      );
      expect(trigger()).toHaveTextContent("prompts/get");
    });
  });

  it("toggles a multi-choice option off and on", async () => {
    const user = userEvent.setup();
    const group = levels({ debug: true, info: false, error: true });
    renderWithMantine(<CompactFilter aria-label="Filter" groups={[group]} />);
    await user.click(trigger());
    await user.click(await screen.findByRole("option", { name: "debug" }));
    expect(group.onToggle).toHaveBeenLastCalledWith("debug", false);
    await user.click(screen.getByRole("option", { name: "info" }));
    expect(group.onToggle).toHaveBeenLastCalledWith("info", true);
  });

  it("marks the shown options as selected", async () => {
    const user = userEvent.setup();
    renderWithMantine(
      <CompactFilter
        aria-label="Filter"
        groups={[levels({ debug: true, info: false, error: false })]}
      />,
    );
    await user.click(trigger());
    expect(
      await screen.findByRole("option", { name: "debug" }),
    ).toHaveAttribute("aria-selected", "true");
    expect(screen.getByRole("option", { name: "info" })).toHaveAttribute(
      "aria-selected",
      "false",
    );
  });

  it.each([
    ["Deselect All", ALL],
    ["Select All", { debug: true, info: false, error: true }],
  ])("offers %s and calls onToggleAll", async (label, selected) => {
    const user = userEvent.setup();
    const group = levels(selected);
    renderWithMantine(<CompactFilter aria-label="Filter" groups={[group]} />);
    await user.click(trigger());
    await user.click(await screen.findByRole("option", { name: label }));
    expect(group.onToggleAll).toHaveBeenCalledTimes(1);
  });

  it("chooses a single-choice option, and clears it with Deselect", async () => {
    const user = userEvent.setup();
    const group = methods("tools/list");
    renderWithMantine(<CompactFilter aria-label="Filter" groups={[group]} />);
    await user.click(trigger());
    expect(
      await screen.findByRole("option", { name: "tools/list" }),
    ).toHaveAttribute("aria-selected", "true");
    await user.click(screen.getByRole("option", { name: "tools/call" }));
    expect(group.onChange).toHaveBeenLastCalledWith("tools/call");
    const deselect = screen.getByRole("option", { name: "Deselect" });
    expect(deselect).toHaveAttribute("aria-disabled", "false");
    await user.click(deselect);
    expect(group.onChange).toHaveBeenLastCalledWith(undefined);
  });

  it("clears a single-choice option when the chosen one is clicked again", async () => {
    const user = userEvent.setup();
    const group = methods("tools/list");
    renderWithMantine(<CompactFilter aria-label="Filter" groups={[group]} />);
    await user.click(trigger());
    await user.click(await screen.findByRole("option", { name: "tools/list" }));
    expect(group.onChange).toHaveBeenCalledWith(undefined);
  });

  it("disables Deselect while no single-choice option is chosen", async () => {
    const user = userEvent.setup();
    const group = methods(undefined);
    renderWithMantine(<CompactFilter aria-label="Filter" groups={[group]} />);
    await user.click(trigger());
    const deselect = await screen.findByRole("option", { name: "Deselect" });
    expect(deselect).toHaveAttribute("data-combobox-disabled");
    expect(deselect).toHaveAttribute("aria-disabled", "true");
    await user.click(deselect);
    expect(group.onChange).not.toHaveBeenCalled();
  });

  it("keeps two groups' options apart when they share a value", async () => {
    const user = userEvent.setup();
    const first = levels(ALL);
    const second = levels(ALL, {
      label: "Other",
      options: [{ value: "debug", label: "other debug" }],
    });
    renderWithMantine(
      <CompactFilter aria-label="Filter" groups={[first, second]} />,
    );
    await user.click(trigger());
    await user.click(
      await screen.findByRole("option", { name: "other debug" }),
    );
    expect(second.onToggle).toHaveBeenCalledWith("debug", false);
    expect(first.onToggle).not.toHaveBeenCalled();
  });

  it("closes the dropdown when the trigger is clicked again", async () => {
    const user = userEvent.setup();
    renderWithMantine(
      <CompactFilter aria-label="Filter" groups={[levels(ALL)]} />,
    );
    await user.click(trigger());
    expect(await screen.findByRole("option", { name: "debug" })).toBeVisible();
    await user.click(trigger());
    await vi.waitFor(() =>
      expect(screen.queryByRole("option", { name: "debug" })).toBeNull(),
    );
  });

  describe("screen reader semantics (#3167)", () => {
    function selectedStates() {
      return screen
        .getAllByRole("option")
        .map((o) => [o.textContent, o.getAttribute("aria-selected")]);
    }

    it("keeps each option's selected state while the keyboard moves the highlight", async () => {
      const user = userEvent.setup();
      const group = levels({ debug: true, info: false, error: true });
      renderWithMantine(<CompactFilter aria-label="Filter" groups={[group]} />);
      await user.click(trigger());
      await screen.findByRole("option", { name: "debug" });
      const before = selectedStates();
      expect(before).toEqual([
        ["Select All", "false"],
        ["debug", "true"],
        ["info", "false"],
        ["error", "true"],
      ]);
      // Down onto every option and back up again: Mantine marks each
      // highlighted option aria-selected; the filter restores the real state.
      for (let i = 0; i < 4; i++) await user.keyboard("{ArrowDown}");
      expect(selectedStates()).toEqual(before);
      for (let i = 0; i < 2; i++) await user.keyboard("{ArrowUp}");
      expect(selectedStates()).toEqual(before);
      // The highlight itself is still announced, through the trigger.
      expect(trigger()).toHaveAttribute("aria-activedescendant");
      // Four down and two up leaves the highlight on debug: Enter acts on it
      // without disturbing the others' state.
      await user.keyboard("{Enter}");
      expect(group.onToggle).toHaveBeenCalledWith("debug", false);
      expect(selectedStates()).toEqual(before);
    });

    it("declares the listbox multi-selectable only with a multi-choice group", async () => {
      const user = userEvent.setup();
      const { unmount } = renderWithMantine(
        <CompactFilter
          aria-label="Filter"
          groups={[levels(ALL), methods(undefined)]}
        />,
      );
      await user.click(trigger());
      expect(
        await screen.findByRole("listbox", { name: "Filter" }),
      ).toHaveAttribute("aria-multiselectable", "true");
      unmount();
      renderWithMantine(
        <CompactFilter aria-label="Filter" groups={[methods(undefined)]} />,
      );
      await user.click(trigger());
      expect(
        await screen.findByRole("listbox", { name: "Filter" }),
      ).toHaveAttribute("aria-multiselectable", "false");
    });

    it("restores the selected state when Escape closes the dropdown mid-navigation", async () => {
      const user = userEvent.setup();
      const group = levels({ debug: true, info: false, error: true });
      renderWithMantine(<CompactFilter aria-label="Filter" groups={[group]} />);
      await user.click(trigger());
      await screen.findByRole("option", { name: "debug" });
      const before = selectedStates();
      // Highlight debug (checked), then close with Escape and reopen.
      await user.keyboard("{ArrowDown}{ArrowDown}{Escape}");
      await user.click(trigger());
      await screen.findByRole("option", { name: "debug" });
      expect(selectedStates()).toEqual(before);
    });

    it("keeps Enter on the highlighted option when an option is added above it", async () => {
      const user = userEvent.setup();
      const onChange = vi.fn();
      const options = [
        { value: "tools/call", label: "tools/call" },
        { value: "tools/list", label: "tools/list" },
      ];
      const { rerender } = renderWithMantine(
        <CompactFilter
          aria-label="Filter"
          groups={[methods(undefined, { options, onChange })]}
        />,
      );
      await user.click(trigger());
      await screen.findByRole("option", { name: "tools/list" });
      // Deselect is disabled, so two presses land on tools/list.
      await user.keyboard("{ArrowDown}{ArrowDown}");
      // A newly logged method sorts in above the highlight.
      rerender(
        <CompactFilter
          aria-label="Filter"
          groups={[
            methods(undefined, {
              options: [
                { value: "initialize", label: "initialize" },
                ...options,
              ],
              onChange,
            }),
          ]}
        />,
      );
      await screen.findByRole("option", { name: "initialize" });
      await vi.waitFor(async () => {
        await user.keyboard("{Enter}");
        expect(onChange).toHaveBeenLastCalledWith("tools/list");
      });
    });
  });
});
