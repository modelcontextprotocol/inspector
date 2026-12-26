import { describe, it, expect } from "vitest";
import type { Tool } from "@modelcontextprotocol/client";
import {
  countToolHints,
  formatToolHintFilter,
  isSameToolHintFilter,
  matchesToolHint,
  toolHintState,
} from "./toolHints";

const tool = (name: string, annotations?: Tool["annotations"]): Tool => ({
  name,
  inputSchema: { type: "object" },
  annotations,
});

const tools = [
  tool("yes", { readOnlyHint: true }),
  tool("no", { readOnlyHint: false, destructiveHint: true }),
  tool("none"),
];

describe("toolHints", () => {
  it("tells false apart from omitted", () => {
    expect(tools.map((t) => toolHintState(t, "readOnlyHint"))).toEqual([
      "true",
      "false",
      "omitted",
    ]);
  });

  it("counts an annotations object without the hint as omitted", () => {
    expect(toolHintState(tool("t", { title: "T" }), "openWorldHint")).toBe(
      "omitted",
    );
  });

  it("counts every hint, without applying the spec defaults", () => {
    expect(countToolHints(tools)).toEqual({
      readOnlyHint: { true: 1, false: 1, omitted: 1 },
      destructiveHint: { true: 1, false: 0, omitted: 2 },
      idempotentHint: { true: 0, false: 0, omitted: 3 },
      openWorldHint: { true: 0, false: 0, omitted: 3 },
    });
  });

  it("matches the tools in one cell", () => {
    const filter = { hint: "readOnlyHint", state: "omitted" } as const;
    expect(
      tools.filter((t) => matchesToolHint(t, filter)).map((t) => t.name),
    ).toEqual(["none"]);
    expect(formatToolHintFilter(filter)).toBe("readOnlyHint: omitted");
  });

  it("compares filters by hint and state", () => {
    const filter = { hint: "readOnlyHint", state: "true" } as const;
    expect(isSameToolHintFilter({ ...filter }, filter)).toBe(true);
    expect(isSameToolHintFilter({ ...filter, state: "false" }, filter)).toBe(
      false,
    );
    expect(
      isSameToolHintFilter({ ...filter, hint: "openWorldHint" }, filter),
    ).toBe(false);
    expect(isSameToolHintFilter(undefined, filter)).toBe(false);
  });
});
