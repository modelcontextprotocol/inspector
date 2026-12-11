import { describe, it, expect, vi } from "vitest";
import { render } from "./helpers/renderTui";
import type { Tool } from "@modelcontextprotocol/client";
import { partialMock } from "@inspector/core/__tests__/partialMock.js";

// MUST mock ink-scroll-view: the real ScrollView renders a placeholder minimap
// in the non-TTY test env and never mounts its children. This passthrough
// renders children directly and stubs scrollBy/scrollTo/getViewportHeight.
vi.mock("ink-scroll-view", () => import("./helpers/inkScrollViewMock.js"));

import { ToolsTab, schemaMarker } from "../src/components/ToolsTab.js";

// Ink processes stdin keypresses asynchronously — await this after stdin.write
// and after rerender() before asserting.
const tick = async () => {
  // Flush several macrotask cycles so an effect -> setState -> re-render chain
  // settles before assertions, even on slow/loaded CI (a single tick can race).
  for (let i = 0; i < 8; i++)
    await new Promise((resolve) => setTimeout(resolve, 4));
};

// Real terminal escape sequences so ink parses them as arrow / page keys.
const ESC = String.fromCharCode(27);
const UP = `${ESC}[A`;
const DOWN = `${ESC}[B`;
const PAGE_UP = `${ESC}[5~`;
const PAGE_DOWN = `${ESC}[6~`;

const makeTool = (over: Partial<Tool> = {}): Tool => ({
  name: "alpha",
  description: "First tool",
  inputSchema: { type: "object", properties: {} },
  ...over,
});

// t0: full tool with multi-line description + input schema
// t1: tool with no description and no input schema (absent branches)
// t2: tool with empty name (fallback label + index key)
// t3: trailing tool used for scroll-down coverage
const tools: Tool[] = [
  makeTool({ name: "alpha", description: "Line one\nLine two" }),
  makeTool(
    partialMock<Tool>({
      name: "beta",
      description: undefined,
      inputSchema: undefined,
    }),
  ),
  makeTool({ name: "", description: "gamma desc" }),
  makeTool({ name: "delta", description: "Delta desc" }),
];

describe("ToolsTab", () => {
  it("renders empty state when there are no tools", () => {
    const { lastFrame } = render(
      <ToolsTab tools={[]} isConnected={false} width={120} height={30} />,
    );
    const frame = lastFrame() ?? "";
    expect(frame).toContain("Tools (0)");
    expect(frame).toContain("No tools available");
    expect(frame).toContain("Select a tool to view details");
  });

  it("renders a populated list with the first tool selected (unfocused)", () => {
    const { lastFrame } = render(
      <ToolsTab tools={tools} isConnected={false} width={120} height={30} />,
    );
    const frame = lastFrame() ?? "";
    expect(frame).toContain("Tools (4)");
    expect(frame).toContain("alpha");
    expect(frame).toContain("beta");
    // empty-name tool falls back to "Tool N"
    expect(frame).toContain("Tool 3");
    expect(frame).toContain("▶ ");
    // selected tool details (cyan branch since not focused on details)
    expect(frame).toContain("Line one");
    expect(frame).toContain("Line two");
    expect(frame).toContain("Input Schema:");
    // not connected → no Enter-to-Test affordance
    expect(frame).not.toContain("[Enter to Test]");
  });

  it("shows the Enter-to-Test affordance when connected", () => {
    const { lastFrame } = render(
      <ToolsTab tools={tools} isConnected={true} width={120} height={30} />,
    );
    expect(lastFrame() ?? "").toContain("[Enter to Test]");
  });

  it("moves selection down/up with arrow keys when the list is focused", async () => {
    const { lastFrame, stdin } = render(
      <ToolsTab
        tools={tools}
        isConnected={false}
        width={120}
        height={30}
        focusedPane="list"
      />,
    );
    // up at the top boundary: no movement
    stdin.write(UP);
    await tick();
    // down moves selection to "beta" and renders its (empty) details
    stdin.write(DOWN);
    await tick();
    let frame = lastFrame() ?? "";
    expect(frame).toContain("beta");
    // beta has no description and no input schema
    expect(frame).not.toContain("Input Schema:");
    // back up to alpha
    stdin.write(UP);
    await tick();
    frame = lastFrame() ?? "";
    expect(frame).toContain("Line one");
  });

  it("scrolls the visible window when navigating past the viewport", async () => {
    // height 9 → visibleCount = 2; 4 tools forces firstVisible to advance
    const { lastFrame, stdin } = render(
      <ToolsTab
        tools={tools}
        isConnected={false}
        width={120}
        height={9}
        focusedPane="list"
      />,
    );
    // Overshoot: the downArrow guard clamps at the last index, so extra
    // presses are harmless and absorb any dropped first keypress.
    stdin.write(DOWN);
    await tick();
    stdin.write(DOWN);
    await tick();
    stdin.write(DOWN);
    await tick();
    stdin.write(DOWN);
    await tick();
    const frame = lastFrame() ?? "";
    expect(frame).toContain("delta");
    // down boundary: pressing down again does nothing
    stdin.write(DOWN);
    await tick();
    expect(lastFrame() ?? "").toContain("delta");
  });

  it("calls onTestTool when Enter is pressed while focused and connected", async () => {
    const onTestTool = vi.fn();
    const { stdin } = render(
      <ToolsTab
        tools={tools}
        isConnected={true}
        width={120}
        height={30}
        focusedPane="list"
        onTestTool={onTestTool}
      />,
    );
    stdin.write("\r");
    await tick();
    expect(onTestTool).toHaveBeenCalledWith(tools[0]);
  });

  it("does not fire input handlers when a modal is open", async () => {
    const onTestTool = vi.fn();
    const { stdin } = render(
      <ToolsTab
        tools={tools}
        isConnected={true}
        width={120}
        height={30}
        focusedPane="list"
        onTestTool={onTestTool}
        modalOpen={true}
      />,
    );
    stdin.write("\r");
    await tick();
    expect(onTestTool).not.toHaveBeenCalled();
  });

  it("handles details-pane scrolling, footer, and zoom shortcut", async () => {
    const onViewDetails = vi.fn();
    const { lastFrame, stdin } = render(
      <ToolsTab
        tools={tools}
        isConnected={true}
        width={120}
        height={30}
        focusedPane="details"
        onViewDetails={onViewDetails}
      />,
    );
    // footer only shows while the details pane is focused
    expect(lastFrame() ?? "").toContain("↑/↓ to scroll, + to zoom");
    // scroll keys (exercise scrollBy / pageUp / pageDown branches)
    stdin.write(UP);
    await tick();
    stdin.write(DOWN);
    await tick();
    stdin.write(PAGE_UP);
    await tick();
    stdin.write(PAGE_DOWN);
    await tick();
    // "+" opens the full-screen modal
    stdin.write("+");
    await tick();
    expect(onViewDetails).toHaveBeenCalledWith(tools[0]);
  });

  describe("schema portability (#1005)", () => {
    it("marks nothing when every tool's schema is portable", () => {
      const { lastFrame } = render(
        <ToolsTab tools={tools} isConnected={true} width={120} height={30} />,
      );
      const frame = lastFrame() ?? "";
      expect(frame).not.toContain("Schema Portability");
    });

    it("flags an offending tool in the list and details it in the pane", () => {
      const dirty = makeTool({
        name: "info",
        description: undefined,
        outputSchema: { type: "object", properties: { data: true } },
      } as Partial<Tool>);
      const { lastFrame } = render(
        <ToolsTab tools={[dirty]} isConnected={true} width={140} height={30} />,
      );
      const frame = lastFrame() ?? "";
      // List row carries the error glyph…
      expect(frame).toContain("info !");
      // …and the detail pane names the path, issue and fix.
      expect(frame).toContain("Schema Portability (1)");
      expect(frame).toContain("outputSchema.properties.data");
      expect(frame).toContain("Fix:");
    });

    it("uses the warning glyph when nothing is error-severity", () => {
      const warned = makeTool({
        name: "warned",
        description: undefined,
        inputSchema: {
          type: "object",
          properties: { a: { type: ["null", "boolean"] } },
        },
      } as Partial<Tool>);
      const { lastFrame } = render(
        <ToolsTab
          tools={[warned]}
          isConnected={true}
          width={140}
          height={30}
        />,
      );
      const frame = lastFrame() ?? "";
      expect(frame).toContain("warned ?");
      expect(frame).toContain("Schema Portability (1)");
    });
  });
});

describe("schemaMarker", () => {
  it("returns no glyph for undefined or empty findings", () => {
    expect(schemaMarker(undefined)).toBeUndefined();
    expect(schemaMarker([])).toBeUndefined();
  });

  it("prefers the error glyph when both severities are present", () => {
    expect(
      schemaMarker([
        {
          rule: "type-union",
          severity: "warning",
          schema: "inputSchema",
          path: "",
          issue: "i",
          suggestion: "s",
        },
        {
          rule: "boolean-schema",
          severity: "error",
          schema: "inputSchema",
          path: "",
          issue: "i",
          suggestion: "s",
        },
      ]),
    ).toEqual({ glyph: "!", color: "red" });
  });
});

describe("ToolsTab list filter (#2430)", () => {
  it("narrows the list by name or title, keeps fallback ordinals, and clears", async () => {
    const onFilterEditingChange = vi.fn();
    const filterable: Tool[] = [
      makeTool({ name: "alpha", description: "Alpha desc" }),
      makeTool({ name: "", title: "Gamma Title", description: "Gamma desc" }),
      makeTool({ name: "delta", annotations: { title: "GAMMA-ish" } }),
    ];
    const { lastFrame, stdin } = render(
      <ToolsTab
        tools={filterable}
        isConnected={false}
        width={120}
        height={30}
        focusedPane="list"
        onFilterEditingChange={onFilterEditingChange}
      />,
    );
    await tick();
    expect(lastFrame()).toContain("/ to filter");
    for (const k of ["/", "g", "a", "m"]) {
      stdin.write(k);
      await tick();
    }
    let frame = lastFrame() ?? "";
    expect(onFilterEditingChange).toHaveBeenLastCalledWith(true);
    expect(frame).toContain("Tools (2/3)");
    // The untitled row keeps its unfiltered number.
    expect(frame).toContain("Tool 2");
    expect(frame).toContain("Gamma desc");
    expect(frame).not.toContain("alpha");

    // Enter keeps the filter rather than testing the selected tool; the
    // arrows then move within the narrowed list.
    stdin.write("\r");
    await tick();
    stdin.write(DOWN);
    await tick();
    frame = lastFrame() ?? "";
    expect(frame).toContain("(/ edit · Esc clear)");
    expect(frame).toContain("▶ delta");

    // A query nothing matches.
    for (const k of ["/", "z"]) {
      stdin.write(k);
      await tick();
    }
    expect(lastFrame()).toContain("No tools match the filter");

    stdin.write(ESC);
    await tick();
    frame = lastFrame() ?? "";
    expect(frame).toContain("Tools (3)");
    expect(frame).toContain("alpha");
    expect(onFilterEditingChange).toHaveBeenLastCalledWith(false);
  });
});

describe("ToolsTab list filter — duplicate names (#2430)", () => {
  it("renders both copies of a repeated tool name, filtered or not", async () => {
    const dupes: Tool[] = [
      makeTool({ name: "dup", description: "first copy" }),
      makeTool({ name: "other" }),
      makeTool({ name: "dup", description: "second copy" }),
    ];
    const { lastFrame, stdin } = render(
      <ToolsTab
        tools={dupes}
        isConnected={false}
        width={120}
        height={30}
        focusedPane="list"
      />,
    );
    await tick();
    for (const k of ["/", "d", "u", "p", "\r", DOWN]) {
      stdin.write(k);
      await tick();
    }
    const frame = lastFrame() ?? "";
    expect(frame).toContain("Tools (2/3)");
    expect(frame.match(/dup/g)?.length).toBeGreaterThanOrEqual(2);
    expect(frame).toContain("second copy");
  });
});

describe("ToolsTab in a narrow terminal (#2826)", () => {
  // The issue's own fixture: the stdio test server's eight tools, the last of
  // which is selected at 60x18. A 42-column tab gives a 16-column list (12
  // usable after border and padding) and a 26-column detail pane.
  const names = [
    "echo",
    "get_annotated_message",
    "get_sum",
    "long_running_operation",
    "print_env",
    "send_notification",
    "write_to_stderr",
    "mcp_app_demo",
  ];
  const narrowTools = names.map((name) =>
    makeTool({ name, description: `${name} desc` }),
  );

  it("renders each row on one line, truncated with an ellipsis", () => {
    const { lastFrame } = render(
      <ToolsTab
        tools={narrowTools}
        isConnected={false}
        width={42}
        height={30}
        focusedPane="list"
      />,
    );
    const frame = lastFrame() ?? "";
    // Truncated, not wrapped: the tail never lands on a line of its own.
    expect(frame).toContain("…");
    expect(frame).not.toMatch(/^\s*sage\b/m);
    expect(frame).not.toMatch(/│\s*sage\s/);
    // Every tool still has a row, and the list holds one line per tool.
    const rows = frame
      .split("\n")
      .filter((line) => /^\s*(▶ | {2})[a-z]/.test(line.split("│")[0] ?? ""));
    expect(rows).toHaveLength(names.length);
  });

  it("keeps the selected row visible after moving to the last tool", async () => {
    const { lastFrame, stdin } = render(
      <ToolsTab
        tools={narrowTools}
        isConnected
        width={42}
        height={17}
        focusedPane="list"
      />,
    );
    for (let i = 0; i < names.length - 1; i++) {
      stdin.write(DOWN);
      await tick();
    }
    const frame = lastFrame() ?? "";
    const listColumn = frame.split("\n").map((l) => l.split("│")[0] ?? "");
    expect(listColumn.some((l) => l.includes("▶ mcp_app_d"))).toBe(true);
    // The full name is in the detail pane even though the row truncates it.
    expect(frame).toContain("mcp_app_demo");
  });

  it("keeps the selection in view when the terminal shrinks", async () => {
    const props = {
      tools: narrowTools,
      isConnected: false,
      width: 42,
      focusedPane: "list" as const,
    };
    const { lastFrame, stdin, rerender } = render(
      <ToolsTab {...props} height={30} />,
    );
    for (let i = 0; i < names.length - 1; i++) {
      stdin.write(DOWN);
      await tick();
    }
    rerender(<ToolsTab {...props} height={12} />);
    await tick();
    const listColumn = (lastFrame() ?? "")
      .split("\n")
      .map((l) => l.split("│")[0] ?? "");
    expect(listColumn.some((l) => l.includes("▶ mcp_app_d"))).toBe(true);
  });

  it("drops the Enter-to-Test hint below the title rather than overlapping it", () => {
    const { lastFrame } = render(
      <ToolsTab
        tools={[makeTool({ name: "mcp_app_demo" })]}
        isConnected
        width={42}
        height={17}
      />,
    );
    const lines = (lastFrame() ?? "").split("\n");
    const titleLine = lines.findIndex((l) => l.includes("mcp_app_demo"));
    const hintLine = lines.findIndex((l) => l.includes("[Enter to Test]"));
    expect(titleLine).toBeGreaterThanOrEqual(0);
    expect(hintLine).toBe(titleLine + 1);
  });

  it("keeps the hint beside the title when there is room", () => {
    const { lastFrame } = render(
      <ToolsTab
        tools={[makeTool({ name: "echo" })]}
        isConnected
        width={120}
        height={17}
      />,
    );
    const lines = (lastFrame() ?? "").split("\n");
    expect(
      lines.some((l) => l.includes("echo") && l.includes("[Enter to Test]")),
    ).toBe(true);
  });

  it("keeps a row's schema marker visible when its name is truncated", () => {
    const flagged = makeTool({
      name: "get_annotated_message",
      outputSchema: { type: "object", properties: { data: true } },
    } as Partial<Tool>);
    const { lastFrame } = render(
      <ToolsTab tools={[flagged]} isConnected={false} width={42} height={17} />,
    );
    const frame = lastFrame() ?? "";
    const row =
      frame
        .split("\n")
        .map((l) => l.split("│")[0] ?? "")
        .find((l) => l.includes("▶ get_anno")) ?? "";
    expect(row).toMatch(/… !\s*$/);
  });
});
