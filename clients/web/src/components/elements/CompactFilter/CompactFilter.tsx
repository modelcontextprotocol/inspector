/**
 * Single-button filter dropdown for monitoring panels in the narrow sidebar
 * (#3167), folding the full-size screens' filter controls into one menu. See
 * the comment on `CompactFilter` below.
 */

import { useEffect, useRef, type RefObject } from "react";
import {
  Button,
  CheckIcon,
  Combobox,
  Group,
  ScrollArea,
  Text,
  useCombobox,
  type ComboboxStore,
} from "@mantine/core";
import { TbChevronDown, TbFilter } from "react-icons/tb";
import { accessibleTextColor } from "../accessibleTextColor";

export interface CompactFilterOption {
  /** Stable key for the option; unique within its group. */
  value: string;
  /** Visible label. */
  label: string;
  /** Mantine color name for the label (e.g. "blue", "red", "dimmed");
   *  omitted, the label takes the default text color. */
  color?: string;
}

/** A section where any number of options can be on at once (levels, directions). */
export interface CompactFilterMultiGroup {
  kind: "multi";
  /** Group heading shown in the dropdown (e.g. "Level", "Direction"). */
  label: string;
  options: CompactFilterOption[];
  /** Which options are currently shown, keyed by option value. */
  selected: Record<string, boolean>;
  /** Receives the option's next visible state when it is clicked. */
  onToggle: (value: string, visible: boolean) => void;
  /** Select every option, or deselect every option when all are selected. */
  onToggleAll: () => void;
}

/** A section where at most one option is chosen, or none for "all" (method). */
export interface CompactFilterSingleGroup {
  kind: "single";
  /** Group heading shown in the dropdown (e.g. "Method"). */
  label: string;
  options: CompactFilterOption[];
  /** The chosen option's value, or undefined when nothing narrows the list. */
  value: string | undefined;
  /** Receives the newly chosen value, or undefined when the choice is cleared
   *  (by Deselect, or by clicking the chosen option again). */
  onChange: (value: string | undefined) => void;
}

export type CompactFilterGroup =
  | CompactFilterMultiGroup
  | CompactFilterSingleGroup;

export interface CompactFilterProps {
  /** Accessible name for the trigger (e.g. "Filter log levels"). */
  "aria-label": string;
  groups: CompactFilterGroup[];
}

// Separator between the group index and the option value in a combobox option
// key, so two groups may reuse a value without their options colliding.
const KEY_SEPARATOR = "::";

// Option value of each group's leading group-wide entry: a multi group's
// Select All / Deselect All, a single group's Deselect. No real option (a level,
// a category, a direction, a JSON-RPC method) has an empty value.
const ALL_VALUE = "";

const TriggerButton = Button.withProps({
  variant: "default",
  size: "sm",
  miw: 0,
  leftSection: <TbFilter size={16} />,
  rightSection: <TbChevronDown size={14} />,
});

// Select All / Deselect All / Deselect reads as a link rather than as a filter
// value. It is an option, not a button, because a listbox may contain only
// options.
const GroupActionLabel = Text.withProps({
  size: "xs",
  fw: 600,
  c: accessibleTextColor("blue"),
});

const OptionRow = Group.withProps({
  gap: "xs",
  wrap: "nowrap",
});

const OptionLabel = Text.withProps({
  size: "sm",
  fw: 500,
  truncate: "end",
});

// Keeps the check column a fixed width so unchecked labels stay aligned with
// checked ones.
const CheckSlot = Group.withProps({
  w: 12,
  justify: "center",
  flex: "0 0 auto",
});

// A long method list scrolls inside the dropdown rather than running off the
// screen.
const OptionsScroll = ScrollArea.Autosize.withProps({
  mah: 360,
  type: "scroll",
});

function optionKey(groupIndex: number, value: string): string {
  return `${groupIndex}${KEY_SEPARATOR}${value}`;
}

function parseOptionKey(key: string): { groupIndex: number; value: string } {
  const at = key.indexOf(KEY_SEPARATOR);
  return {
    groupIndex: Number(key.slice(0, at)),
    value: key.slice(at + KEY_SEPARATOR.length),
  };
}

function summarizeMulti(group: CompactFilterMultiGroup): string | null {
  const shown = group.options.filter((o) => group.selected[o.value]);
  if (shown.length === group.options.length) return null;
  if (shown.length === 0) return "None";
  if (shown.length === 1) return shown[0].label;
  return `${shown.length} of ${group.options.length}`;
}

function summarizeSingle(group: CompactFilterSingleGroup): string | null {
  if (group.value === undefined) return null;
  return (
    group.options.find((o) => o.value === group.value)?.label ?? group.value
  );
}

/**
 * Trigger text: "All" when no group narrows the list, otherwise each narrowing
 * group's summary joined with " · " — a multi group as its one shown option,
 * "n of m" or "None"; a single group as its chosen option. Single-choice
 * choices come first: a chosen method is the most specific thing narrowing the
 * list, and the trigger truncates at its end in the narrow sidebar, so leading
 * with it keeps it readable.
 */
function summarize(groups: CompactFilterGroup[]): string {
  const ordered = [
    ...groups.filter((g) => g.kind === "single"),
    ...groups.filter((g) => g.kind === "multi"),
  ];
  const parts = ordered
    .map((g) => (g.kind === "multi" ? summarizeMulti(g) : summarizeSingle(g)))
    .filter((part): part is string => part !== null);
  return parts.length === 0 ? "All" : parts.join(" · ");
}

function allSelected(group: CompactFilterMultiGroup): boolean {
  return group.options.every((o) => group.selected[o.value]);
}

function OptionContent({
  option,
  active,
}: {
  option: CompactFilterOption;
  active: boolean;
}) {
  return (
    <OptionRow>
      <CheckSlot>{active ? <CheckIcon size={12} /> : null}</CheckSlot>
      <OptionLabel c={accessibleTextColor(option.color)}>
        {option.label}
      </OptionLabel>
    </OptionRow>
  );
}

function renderOption(
  groupIndex: number,
  option: CompactFilterOption,
  active: boolean,
) {
  return (
    <Combobox.Option
      key={option.value}
      value={optionKey(groupIndex, option.value)}
      active={active}
      aria-selected={active}
      data-checked={active}
    >
      <OptionContent option={option} active={active} />
    </Combobox.Option>
  );
}

// The group-wide action leading each group, aligned with the option labels.
function renderGroupAction(
  groupIndex: number,
  label: string,
  disabled = false,
) {
  return (
    <Combobox.Option
      value={optionKey(groupIndex, ALL_VALUE)}
      disabled={disabled}
      // Mantine marks a disabled option only with `data-combobox-disabled`,
      // which assistive technology can't see.
      aria-disabled={disabled}
      aria-selected={false}
      data-checked={false}
    >
      <OptionRow>
        <CheckSlot />
        <GroupActionLabel>{label}</GroupActionLabel>
      </OptionRow>
    </Combobox.Option>
  );
}

function renderGroup(group: CompactFilterGroup, groupIndex: number) {
  if (group.kind === "single") {
    return (
      <Combobox.Group key={group.label} label={group.label}>
        {renderGroupAction(groupIndex, "Deselect", group.value === undefined)}
        {group.options.map((option) =>
          renderOption(groupIndex, option, option.value === group.value),
        )}
      </Combobox.Group>
    );
  }
  return (
    <Combobox.Group key={group.label} label={group.label}>
      {renderGroupAction(
        groupIndex,
        allSelected(group) ? "Deselect All" : "Select All",
      )}
      {group.options.map((option) =>
        renderOption(groupIndex, option, Boolean(group.selected[option.value])),
      )}
    </Combobox.Group>
  );
}

// Restores every option's `aria-selected` to its checked state, which each
// option carries in `data-checked`.
function restoreCheckedState(list: HTMLElement | null) {
  list?.querySelectorAll("[data-combobox-option]").forEach((option) => {
    option.setAttribute(
      "aria-selected",
      option.getAttribute("data-checked") === "true" ? "true" : "false",
    );
  });
}

/**
 * Mantine's combobox store (8.3.x) marks the keyboard-highlighted option
 * `aria-selected="true"` and strips the attribute from the option it leaves,
 * because in its own single-choice Select the highlighted option is the one
 * Enter picks. Here `aria-selected` is the filter's checked state, so that
 * would announce an unchecked level as selected, and a checked one as not.
 * The highlight is already announced through the trigger's
 * `aria-activedescendant`, so after every highlight change the checked state
 * is put back (#3167). Only the keyboard moves the highlight; hover does not.
 */
function useCheckedStateCombobox(
  listRef: RefObject<HTMLDivElement | null>,
): ComboboxStore {
  const store = useCombobox({
    // The raw store's reset, so restore here too: the dropdown stays mounted
    // while closed, and React won't rewrite an `aria-selected` prop that hasn't
    // changed when it reopens.
    onDropdownClose: () => {
      store.resetSelectedOption();
      restoreCheckedState(listRef.current);
    },
  });
  function restoringAfter<A extends unknown[], R>(fn: (...args: A) => R) {
    return (...args: A): R => {
      const result = fn(...args);
      restoreCheckedState(listRef.current);
      return result;
    };
  }
  return {
    ...store,
    selectOption: restoringAfter(store.selectOption),
    selectActiveOption: restoringAfter(store.selectActiveOption),
    selectFirstOption: restoringAfter(store.selectFirstOption),
    selectNextOption: restoringAfter(store.selectNextOption),
    selectPreviousOption: restoringAfter(store.selectPreviousOption),
    resetSelectedOption: restoringAfter(store.resetSelectedOption),
  };
}

/**
 * A compact filter dropdown for the narrow monitoring sidebar (#3167). The
 * full-size Logging/Protocol/Network screens show each filter as a stack of
 * `FilterToggleButton`s (and Protocol's method `Select`), which is too tall for
 * the sidebar; this folds the same state into one button whose dropdown lists
 * every option with a check. A multi-choice group (levels, categories,
 * directions) leads with a Select All / Deselect All option; a single-choice
 * group (method) with a Deselect option, disabled while nothing is chosen, and
 * clicking its chosen option again also clears it. The dropdown stays open
 * while options are toggled so several can be changed in one visit.
 */
export function CompactFilter({
  "aria-label": ariaLabel,
  groups,
}: CompactFilterProps) {
  const listRef = useRef<HTMLDivElement>(null);
  const combobox = useCheckedStateCombobox(listRef);
  // Several options can be checked at once whenever a multi-choice group is
  // present, so the listbox must say so (`aria-multiselectable` defaults to
  // false).
  const multiselectable = groups.some((g) => g.kind === "multi");

  // The store keeps the keyboard highlight as a numeric index, so an option
  // added above it while the dropdown is open (Protocol lists each method as it
  // is first logged) would leave Enter acting on whatever now sits at that
  // index. The highlight itself stays on its keyed option, so re-read the index
  // from it whenever the option list changes.
  const optionsSignature = groups
    .map((g) => g.options.map((o) => o.value).join("\n"))
    .join("\n\n");
  const { updateSelectedOptionIndex } = combobox;
  useEffect(() => {
    updateSelectedOptionIndex("selected");
  }, [optionsSignature, updateSelectedOptionIndex]);

  function handleSubmit(key: string) {
    const { groupIndex, value } = parseOptionKey(key);
    const group = groups[groupIndex];
    if (group.kind === "single") {
      // Deselect, or a click on the chosen option, clears the choice.
      const clears = value === ALL_VALUE || value === group.value;
      group.onChange(clears ? undefined : value);
    } else if (value === ALL_VALUE) {
      group.onToggleAll();
    } else {
      group.onToggle(value, !group.selected[value]);
    }
  }

  return (
    // Stays inline: `Combobox` is a compound, non-`factory()` component with no
    // `.withProps` static, so its static props cannot be baked into a constant.
    <Combobox
      store={combobox}
      onOptionSubmit={handleSubmit}
      width={240}
      position="bottom-start"
    >
      <Combobox.Target targetType="button">
        <TriggerButton
          aria-label={ariaLabel}
          onClick={() => combobox.toggleDropdown()}
        >
          {summarize(groups)}
        </TriggerButton>
      </Combobox.Target>
      <Combobox.Dropdown>
        <Combobox.Options
          ref={listRef}
          aria-label={ariaLabel}
          aria-multiselectable={multiselectable}
        >
          <OptionsScroll>{groups.map(renderGroup)}</OptionsScroll>
        </Combobox.Options>
      </Combobox.Dropdown>
    </Combobox>
  );
}
