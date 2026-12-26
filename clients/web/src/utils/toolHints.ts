/**
 * Counts and filters tools by how they declare the four MCP behavior hints
 * (#3333). "Omitted" means the server did not send the hint: the spec's default
 * values are deliberately not applied, because a missing declaration is what
 * someone reviewing a catalog is looking for. Pure, so it is `utils`.
 */

import type { Tool } from "@modelcontextprotocol/client";

/** The boolean hints `ToolAnnotations` defines, in the order the spec lists them. */
export const TOOL_HINTS = [
  "readOnlyHint",
  "destructiveHint",
  "idempotentHint",
  "openWorldHint",
] as const;
export type ToolHint = (typeof TOOL_HINTS)[number];

export const TOOL_HINT_STATES = ["true", "false", "omitted"] as const;
export type ToolHintState = (typeof TOOL_HINT_STATES)[number];

/** One cell of the matrix: the tools whose `hint` is declared as `state`. */
export interface ToolHintFilter {
  hint: ToolHint;
  state: ToolHintState;
}

export type ToolHintCounts = Record<ToolHint, Record<ToolHintState, number>>;

export function toolHintState(tool: Tool, hint: ToolHint): ToolHintState {
  const value = tool.annotations?.[hint];
  if (value === undefined) return "omitted";
  return value ? "true" : "false";
}

export function matchesToolHint(
  tool: Tool,
  { hint, state }: ToolHintFilter,
): boolean {
  return toolHintState(tool, hint) === state;
}

/** Every hint's true / false / omitted totals; each row sums to `tools.length`. */
export function countToolHints(tools: readonly Tool[]): ToolHintCounts {
  const emptyRow = () => ({ true: 0, false: 0, omitted: 0 });
  const counts: ToolHintCounts = {
    readOnlyHint: emptyRow(),
    destructiveHint: emptyRow(),
    idempotentHint: emptyRow(),
    openWorldHint: emptyRow(),
  };
  for (const tool of tools) {
    for (const hint of TOOL_HINTS) {
      counts[hint][toolHintState(tool, hint)] += 1;
    }
  }
  return counts;
}

export function isSameToolHintFilter(
  a: ToolHintFilter | undefined,
  b: ToolHintFilter,
): boolean {
  return a?.hint === b.hint && a.state === b.state;
}

/** `"readOnlyHint: omitted"` */
export function formatToolHintFilter({ hint, state }: ToolHintFilter): string {
  return `${hint}: ${state}`;
}
