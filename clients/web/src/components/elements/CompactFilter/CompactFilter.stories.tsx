import { useState } from "react";
import type { Meta, StoryObj } from "@storybook/react-vite";
import { expect, userEvent, within, screen } from "storybook/test";
import {
  CompactFilter,
  type CompactFilterOption,
  type CompactFilterGroup,
} from "./CompactFilter";

const LEVEL_OPTIONS: CompactFilterOption[] = [
  { value: "debug", label: "debug", color: "dimmed" },
  { value: "info", label: "info", color: "blue" },
  { value: "notice", label: "notice", color: "teal" },
  { value: "warning", label: "warning", color: "yellow" },
  { value: "error", label: "error", color: "red" },
  { value: "critical", label: "critical", color: "red" },
  { value: "alert", label: "alert", color: "red" },
  { value: "emergency", label: "emergency", color: "red" },
];

const CATEGORY_OPTIONS: CompactFilterOption[] = [
  { value: "auth", label: "auth", color: "violet" },
  { value: "transport", label: "transport", color: "blue" },
];

const DIRECTION_OPTIONS: CompactFilterOption[] = [
  { value: "client", label: "client → server", color: "green" },
  { value: "server", label: "server → client", color: "violet" },
];

function allOn(options: CompactFilterOption[]): Record<string, boolean> {
  return Object.fromEntries(options.map((o) => [o.value, true]));
}

function allOff(options: CompactFilterOption[]): Record<string, boolean> {
  return Object.fromEntries(options.map((o) => [o.value, false]));
}

// A stateful group so the story behaves like the real wiring: toggling an
// option or Select All updates the shown selection.
function useGroup(
  label: string,
  options: CompactFilterOption[],
  initial: Record<string, boolean> = allOn(options),
): CompactFilterGroup {
  const [selected, setSelected] = useState(initial);
  return {
    kind: "multi",
    label,
    options,
    selected,
    onToggle: (value, visible) =>
      setSelected((prev) => ({ ...prev, [value]: visible })),
    onToggleAll: () =>
      setSelected((prev) =>
        options.every((o) => prev[o.value]) ? allOff(options) : allOn(options),
      ),
  };
}

function LogLevelsDemo({ initial }: { initial?: Record<string, boolean> }) {
  const group = useGroup("Level", LEVEL_OPTIONS, initial);
  return <CompactFilter aria-label="Filter log levels" groups={[group]} />;
}

function NetworkDemo() {
  const group = useGroup("Category", CATEGORY_OPTIONS);
  return (
    <CompactFilter aria-label="Filter request categories" groups={[group]} />
  );
}

const METHOD_OPTIONS: CompactFilterOption[] = [
  "initialize",
  "notifications/initialized",
  "prompts/list",
  "resources/list",
  "resources/read",
  "tools/call",
  "tools/list",
].map((method) => ({ value: method, label: method }));

function ProtocolDemo({ initialMethod }: { initialMethod?: string }) {
  const directions = useGroup("Direction", DIRECTION_OPTIONS);
  const [method, setMethod] = useState(initialMethod);
  return (
    <CompactFilter
      aria-label="Filter messages"
      groups={[
        directions,
        {
          kind: "single",
          label: "Method",
          allLabel: "All methods",
          options: METHOD_OPTIONS,
          value: method,
          onChange: setMethod,
        },
      ]}
    />
  );
}

const meta: Meta<typeof CompactFilter> = {
  title: "Elements/CompactFilter",
  component: CompactFilter,
};

export default meta;
type Story = StoryObj<typeof CompactFilter>;

// Logs: all eight levels shown.
export const LogLevels: Story = {
  render: () => <LogLevelsDemo />,
};

// Logs with a partial selection — the trigger reads "n of m".
export const LogLevelsPartial: Story = {
  render: () => (
    <LogLevelsDemo
      initial={{
        ...allOn(LEVEL_OPTIONS),
        debug: false,
        info: false,
      }}
    />
  ),
};

// Network: request categories.
export const NetworkCategories: Story = {
  render: () => <NetworkDemo />,
};

// Protocol: message directions (multi-choice) and method (single-choice).
export const ProtocolDirectionsAndMethod: Story = {
  render: () => <ProtocolDemo />,
};

// Protocol with a method chosen — the trigger names it.
export const ProtocolMethodChosen: Story = {
  render: () => <ProtocolDemo initialMethod="tools/call" />,
};

// Opening the dropdown and clicking an option hides it, and the trigger's
// summary follows.
export const TogglesAnOption: Story = {
  render: () => <LogLevelsDemo />,
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    const trigger = await canvas.findByRole("button", {
      name: "Filter log levels",
    });
    await expect(trigger).toHaveTextContent("All");
    await userEvent.click(trigger);
    await userEvent.click(await screen.findByRole("option", { name: "debug" }));
    await expect(trigger).toHaveTextContent("7 of 8");
  },
};
