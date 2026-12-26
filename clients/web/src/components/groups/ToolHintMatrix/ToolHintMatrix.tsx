/**
 * Bordered matrix of how the loaded tools declare each MCP behavior hint
 * (#3333): one row per hint, with true / false / omitted counts. A nonzero
 * count is a toggle that filters the tool list to the tools it counts, since a
 * count alone does not say which tools need review.
 */

import { Card, Stack, Table, Text, UnstyledButton } from "@mantine/core";
import type { Tool } from "@modelcontextprotocol/client";
import {
  TOOL_HINTS,
  TOOL_HINT_STATES,
  countToolHints,
  formatToolHintFilter,
  isSameToolHintFilter,
  type ToolHintFilter,
} from "../../../utils/toolHints";

export interface ToolHintMatrixProps {
  /** Every loaded tool, not the searched or filtered view. */
  tools: Tool[];
  /** True when the server has more pages, so the counts are not the total. */
  partial: boolean;
  filter?: ToolHintFilter;
  /** Emits the clicked cell, or `undefined` when the active cell is clicked. */
  onFilterChange: (filter: ToolHintFilter | undefined) => void;
}

// `flex: 0 0 auto`: Card hides overflow, so as a flex child of the sidebar it
// would otherwise shrink and clip its rows in a short window.
const MatrixCard = Card.withProps({
  withBorder: true,
  padding: "xs",
  variant: "inset",
  flex: "0 0 auto",
});

const HintTable = Table.withProps({
  variant: "manifest",
  verticalSpacing: 4,
  horizontalSpacing: 4,
});

const CountButton = UnstyledButton.withProps({
  variant: "filterToggle",
  fz: "xs",
  ta: "center",
  w: "100%",
});

const NoteText = Text.withProps({
  size: "xs",
  c: "var(--inspector-text-secondary)",
});

function countLabel(filter: ToolHintFilter, count: number): string {
  return `${formatToolHintFilter(filter)}, ${count} ${count === 1 ? "tool" : "tools"}`;
}

export function ToolHintMatrix({
  tools,
  partial,
  filter,
  onFilterChange,
}: ToolHintMatrixProps) {
  const counts = countToolHints(tools);

  function renderCell(cell: ToolHintFilter) {
    const count = counts[cell.hint][cell.state];
    const active = isSameToolHintFilter(filter, cell);
    // An active cell stays a button at zero, which a refresh can bring it to,
    // so the filter can still be cleared from where it was set.
    if (count === 0 && !active) return count;
    return (
      <CountButton
        aria-label={countLabel(cell, count)}
        aria-pressed={active}
        onClick={() => onFilterChange(active ? undefined : cell)}
      >
        {count}
      </CountButton>
    );
  }

  return (
    <MatrixCard>
      <Stack gap="xs">
        <HintTable aria-label="Tool hint counts">
          <Table.Thead>
            <Table.Tr>
              <Table.Th>Hint</Table.Th>
              <Table.Th ta="center">True</Table.Th>
              <Table.Th ta="center">False</Table.Th>
              <Table.Th ta="center">Omitted</Table.Th>
            </Table.Tr>
          </Table.Thead>
          <Table.Tbody>
            {TOOL_HINTS.map((hint) => (
              <Table.Tr key={hint}>
                <Table.Th scope="row">{hint}</Table.Th>
                {TOOL_HINT_STATES.map((state) => (
                  <Table.Td key={state} ta="center">
                    {renderCell({ hint, state })}
                  </Table.Td>
                ))}
              </Table.Tr>
            ))}
          </Table.Tbody>
        </HintTable>
        {partial && (
          <NoteText>
            Loaded tools only. More pages have not been loaded.
          </NoteText>
        )}
      </Stack>
    </MatrixCard>
  );
}
