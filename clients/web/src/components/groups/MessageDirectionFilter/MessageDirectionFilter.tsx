/**
 * The Protocol controls' message-direction filter section. See the comment on
 * `MessageDirectionFilter` below.
 */

import { Button, Group, Stack, Title } from "@mantine/core";
import type { MessageOrigin } from "@inspector/core/mcp/types.js";
import { FilterToggleButton } from "../../elements/FilterToggleButton/FilterToggleButton";
import { MESSAGE_DIRECTIONS } from "../monitorFilterOptions";

const SubtleButton = Button.withProps({
  variant: "subtle",
  size: "xs",
});

// h3 (not h6) to sit one level below the screen's h2 heading (#2827; avoids
// an axe `heading-order` skip); `size="h6"` preserves the visual size.
const SectionTitle = Title.withProps({
  order: 3,
  size: "h6",
});

export interface MessageDirectionFilterProps {
  visibleDirections: Record<MessageOrigin, boolean>;
  onToggleDirection: (direction: MessageOrigin, visible: boolean) => void;
  onToggleAllDirections: () => void;
}

/**
 * "Filter by Message Direction" section — a Select/Deselect All control plus a
 * FilterToggleButton per direction (client → server / server → client). Used by
 * the Protocol controls. (Kept as its own component so the section is testable in
 * isolation and reusable if another screen ever needs a direction filter.)
 */
export function MessageDirectionFilter({
  visibleDirections,
  onToggleDirection,
  onToggleAllDirections,
}: MessageDirectionFilterProps) {
  return (
    <>
      <Group justify="space-between">
        <SectionTitle>Filter by Message Direction</SectionTitle>
        <SubtleButton onClick={onToggleAllDirections}>
          {Object.values(visibleDirections).every(Boolean)
            ? "Deselect All"
            : "Select All"}
        </SubtleButton>
      </Group>
      <Stack gap="xs">
        {MESSAGE_DIRECTIONS.map(({ origin, label, color }) => (
          <FilterToggleButton
            key={origin}
            label={label}
            color={color}
            active={visibleDirections[origin]}
            onToggle={(visible) => onToggleDirection(origin, visible)}
          />
        ))}
      </Stack>
    </>
  );
}
