import { useState } from "react";
import { afterEach, describe, it, expect, vi } from "vitest";
import userEvent from "@testing-library/user-event";
import type { Tool } from "@modelcontextprotocol/client";
import {
  renderWithMantine,
  screen,
  within,
} from "../../../test/renderWithMantine";
import { setAceTextByLabel } from "../../../test/aceEditor";
import { noopPagination } from "../../../test/fixtures/pagination";
import {
  TOOLS_STACKED_LAYOUT_BELOW,
  ToolsScreen,
  type ToolsScreenProps,
  type ToolsUiState,
} from "./ToolsScreen";
import { EMPTY_TOOLS_UI } from "../screenUiState";
import type { ToolRun, ToolRunHistory } from "../../../utils/toolRunHistory";

// happy-dom does no layout, so the screen's measured width is driven here. The
// default of 0 is the "not measured" case, which keeps the side-by-side layout
// every other test in this file expects (#3172).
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

const tools: Tool[] = [
  { name: "alpha", inputSchema: { type: "object" } },
  { name: "beta", inputSchema: { type: "object" } },
  {
    name: "gamma",
    inputSchema: {
      type: "object",
      properties: { mode: { type: "string", default: "fast" } },
    },
  },
  {
    name: "delta",
    inputSchema: { type: "object" },
    execution: { taskSupport: "optional" },
  },
];

const baseProps = {
  tools,
  listChanged: false,
  serverSupportsTaskToolCalls: false,
  ui: EMPTY_TOOLS_UI,
  onUiChange: vi.fn(),
  onRefreshList: vi.fn(),
  pagination: noopPagination,
  onCallTool: vi.fn(),
};

// ToolsScreen is controlled: selection + form values live in the parent (App)
// as one `ui` object so they persist across tab navigation (#1414). This host
// holds that state so clicking a tool drives the detail panel, mirroring how
// App owns it. Props passed in override defaults; the stateful `ui` wiring is
// applied last so callers can still observe selections via the rendered state.
function ControlledToolsScreen(props: Partial<ToolsScreenProps>) {
  const [ui, setUi] = useState<ToolsUiState>({
    ...EMPTY_TOOLS_UI,
    ...props.ui,
  });
  return (
    <ToolsScreen
      {...baseProps}
      {...props}
      ui={ui}
      onUiChange={(next) => {
        setUi(next);
        props.onUiChange?.(next);
      }}
    />
  );
}

describe("ToolsScreen", () => {
  it("opens the load panel on the selected tool and its arguments (#2911)", async () => {
    const user = userEvent.setup();
    const onRunLoadTest = vi.fn(() => new Promise<never>(() => {}));
    renderWithMantine(
      <ControlledToolsScreen
        onRunLoadTest={onRunLoadTest}
        ui={{ ...EMPTY_TOOLS_UI, selectedToolKey: "2:gamma" }}
      />,
    );
    await user.click(screen.getByRole("button", { name: "Load test" }));
    expect(screen.getByText("Tool: gamma")).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Start" }));
    expect(onRunLoadTest).toHaveBeenCalledWith(
      expect.objectContaining({ toolName: "gamma" }),
      expect.anything(),
    );
    await user.click(screen.getByRole("button", { name: "Close" }));
    expect(screen.queryByRole("button", { name: "Start" })).toBeNull();
  });

  it("offers no load test without a load engine", () => {
    renderWithMantine(
      <ControlledToolsScreen
        ui={{ ...EMPTY_TOOLS_UI, selectedToolKey: "0:alpha" }}
      />,
    );
    expect(screen.queryByRole("button", { name: "Load test" })).toBeNull();
  });

  it("renders the empty selection state", () => {
    renderWithMantine(<ToolsScreen {...baseProps} />);
    expect(
      screen.getByText("Select a tool to view details"),
    ).toBeInTheDocument();
    // There is no separate results placeholder pane anymore (#1661) — results
    // replace the input form in the single content pane when they exist.
    expect(screen.queryByText("Results will appear here")).toBeNull();
  });

  it("shows the detail panel when a tool is selected", async () => {
    const user = userEvent.setup();
    renderWithMantine(<ControlledToolsScreen />);
    await user.click(screen.getByText("alpha"));
    expect(
      screen.queryByText("Select a tool to view details"),
    ).not.toBeInTheDocument();
  });

  it("drops an enlarged field when switching between duplicated tool names", async () => {
    // The panel is reused across selections, so SchemaForm resets per-field
    // state on `resetKey`. That key must be the ROW identity: two rows sharing
    // a name would otherwise look like the same entity, and the first copy's
    // enlarged field would stay enlarged over the second copy's (#2042/#1957).
    const user = userEvent.setup();
    const duplicated: Tool[] = [
      {
        name: "get_weather",
        inputSchema: {
          type: "object",
          properties: { city: { type: "string", title: "City" } },
        },
      },
      {
        name: "get_weather",
        inputSchema: {
          type: "object",
          properties: { city: { type: "string", title: "City" } },
        },
      },
    ];
    renderWithMantine(<ControlledToolsScreen tools={duplicated} />);
    const rows = screen.getAllByText("get_weather");

    await user.click(rows[0] as HTMLElement);
    await user.click(screen.getByRole("button", { name: "Enlarge City" }));
    expect(screen.getByRole("textbox", { name: /City/ }).tagName).toBe(
      "TEXTAREA",
    );

    await user.click(rows[1] as HTMLElement);
    expect(screen.getByRole("textbox", { name: /City/ }).tagName).toBe("INPUT");
  });

  it("opens the second copy of a duplicated tool name and calls it by its protocol name", async () => {
    // A `tools/list` may repeat a name with a different schema. Selection is
    // keyed by row identity, so the later copy is reachable and the detail
    // panel shows *its* schema — a name-based lookup always resolved the first
    // (#2001). The wire identity stays the duplicated name.
    const user = userEvent.setup();
    const onCallTool = vi.fn();
    const duplicated: Tool[] = [
      {
        name: "get_weather",
        inputSchema: {
          type: "object",
          properties: { city: { type: "string" } },
        },
      },
      {
        name: "get_weather",
        inputSchema: {
          type: "object",
          properties: { zip: { type: "string", default: "94103" } },
        },
      },
    ];
    renderWithMantine(
      <ControlledToolsScreen tools={duplicated} onCallTool={onCallTool} />,
    );
    const rows = screen.getAllByText("get_weather");
    await user.click(rows[1] as HTMLElement);
    // The second copy's own field renders — the first copy's does not.
    expect(screen.getByRole("textbox", { name: /zip/i })).toBeInTheDocument();
    expect(screen.queryByLabelText(/city/i)).toBeNull();

    await user.click(screen.getByRole("button", { name: /Execute/ }));
    expect(onCallTool).toHaveBeenCalledWith(
      "get_weather",
      { zip: "94103" },
      false,
    );
  });

  // #2171's acceptance asks for a test that pins the WIRE rather than the form
  // state. Under the refusal answer the wire claim is that nothing is sent, and
  // `onCallTool` is where a dispatch would begin — so a screen that flagged the
  // draft but still fired the callback would satisfy every other test here.
  //
  // The plain and "Run as task" paths need no separate case: the split between
  // `callTool` and `callToolStream` happens in `App.tsx`, downstream of this
  // callback, so a gate that stops the callback stops both.
  it("dispatches nothing for a draft the schema would retype", async () => {
    const user = userEvent.setup();
    const onCallTool = vi.fn();
    const numeric: Tool[] = [
      {
        name: "add",
        inputSchema: {
          type: "object",
          properties: { count: { type: "number" } },
        },
      },
    ];
    renderWithMantine(
      <ControlledToolsScreen tools={numeric} onCallTool={onCallTool} />,
    );
    await user.click(screen.getByText("add"));
    await user.click(screen.getByLabelText("Edit as JSON"));
    await setAceTextByLabel(/Arguments JSON/, '{"count":"01"}');
    await user.click(screen.getByRole("button", { name: /Execute/ }));

    expect(onCallTool).not.toHaveBeenCalled();

    // And it is the draft that blocks it, not the screen: rewritten with the
    // declared type, the very same click dispatches.
    await setAceTextByLabel(/Arguments JSON/, '{"count":1}');
    await user.click(screen.getByRole("button", { name: /Execute/ }));
    expect(onCallTool).toHaveBeenCalledWith("add", { count: 1 }, false);
  });

  it("filters the sidebar list as the search text changes", async () => {
    const user = userEvent.setup();
    renderWithMantine(<ControlledToolsScreen />);
    expect(screen.getByText("beta")).toBeInTheDocument();
    await user.type(screen.getByPlaceholderText("Search tools..."), "alpha");
    expect(screen.getByText("alpha")).toBeInTheDocument();
    expect(screen.queryByText("beta")).not.toBeInTheDocument();
  });

  it("carries edited form values through to Execute", async () => {
    const user = userEvent.setup();
    const onCallTool = vi.fn();
    renderWithMantine(<ControlledToolsScreen onCallTool={onCallTool} />);
    await user.click(screen.getByText("gamma"));
    // gamma seeds { mode: "fast" }; editing the field flows through onUiChange.
    const field = screen.getByRole("textbox", { name: /mode/i });
    await user.clear(field);
    await user.type(field, "slow");
    await user.click(screen.getByRole("button", { name: /Execute/ }));
    expect(onCallTool).toHaveBeenCalledWith("gamma", { mode: "slow" }, false);
  });

  it("shows the result beside the form when a selected tool has a result", () => {
    // App owns selection + result, so a remount after a tab switch re-renders
    // with both still set. The input form stays visible beside the result
    // (#2830), so the tool can be re-run without dismissing it first.
    renderWithMantine(
      <ToolsScreen
        {...baseProps}
        ui={{ ...EMPTY_TOOLS_UI, selectedToolKey: "0:alpha" }}
        callState={{
          status: "ok",
          result: { content: [{ type: "text", text: "ok" }] },
        }}
      />,
    );
    expect(
      screen.queryByText("Select a tool to view details"),
    ).not.toBeInTheDocument();
    expect(screen.getByText("Tool Response")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /Execute/ })).toBeInTheDocument();
  });

  it("keeps the input form when the result is dismissed", async () => {
    // App owns both `ui` and `callState`; this host mirrors that so dismissing
    // the result (onClearResult → callState cleared) drops only the result
    // pane, leaving the input form (and its selection) in place (#1661, #2830).
    function Host() {
      const [ui, setUi] = useState<ToolsUiState>({
        ...EMPTY_TOOLS_UI,
        selectedToolKey: "0:alpha",
      });
      const [callState, setCallState] = useState<ToolsScreenProps["callState"]>(
        {
          status: "ok",
          result: { content: [{ type: "text", text: "ok" }] },
        },
      );
      return (
        <ToolsScreen
          {...baseProps}
          ui={ui}
          onUiChange={setUi}
          callState={callState}
          onClearResult={() => setCallState(undefined)}
        />
      );
    }
    const user = userEvent.setup();
    renderWithMantine(<Host />);
    expect(screen.getByText("Tool Response")).toBeInTheDocument();
    await user.click(
      screen.getByRole("button", { name: "Close tool response" }),
    );
    expect(
      await screen.findByRole("button", { name: /Execute/ }),
    ).toBeInTheDocument();
    expect(screen.queryByText("Tool Response")).toBeNull();
  });

  it("renders a content-sized result card for a plain text result", () => {
    renderWithMantine(
      <ToolsScreen
        {...baseProps}
        callState={{
          status: "ok",
          result: { content: [{ type: "text", text: "ok" }] },
        }}
      />,
    );
    expect(screen.getByText("Tool Response")).toBeInTheDocument();
    // No links → the result card is NOT flex-filled (sizes to content).
    const card = screen
      .getByText("Tool Response")
      .closest(".mantine-Card-root");
    expect(card).not.toHaveStyle({ flex: "1" });
  });

  it("fills the result card with a Resource Links box when the result has links", () => {
    // A resource_link result takes the full-height (`flex={1}`) card branch so
    // the Resource Links box can grow and scroll within.
    renderWithMantine(
      <ToolsScreen
        {...baseProps}
        callState={{
          status: "ok",
          result: {
            content: [
              { type: "resource_link", uri: "demo://r/1", name: "Linked" },
            ],
          },
        }}
      />,
    );
    expect(
      screen.getByRole("heading", { name: "Resource Links" }),
    ).toBeInTheDocument();
    // Links → the result card fills the pane (`flex: 1`), distinguishing this
    // branch from the content-sized text-result card above.
    const card = screen
      .getByText("Tool Response")
      .closest(".mantine-Card-root");
    expect(card).toHaveStyle({ flex: "1" });
  });

  it("invokes onCallTool with form values on Execute", async () => {
    const user = userEvent.setup();
    const onCallTool = vi.fn();
    renderWithMantine(<ControlledToolsScreen onCallTool={onCallTool} />);
    await user.click(screen.getByText("alpha"));
    await user.click(screen.getByRole("button", { name: /Execute/ }));
    expect(onCallTool).toHaveBeenCalledWith("alpha", {}, false);
  });

  it("seeds schema defaults so untouched fields are sent on Execute", async () => {
    const user = userEvent.setup();
    const onCallTool = vi.fn();
    renderWithMantine(<ControlledToolsScreen onCallTool={onCallTool} />);
    await user.click(screen.getByText("gamma"));
    // Execute without editing the form: the default must still be sent.
    await user.click(screen.getByRole("button", { name: /Execute/ }));
    expect(onCallTool).toHaveBeenCalledWith("gamma", { mode: "fast" }, false);
  });

  it("invokes onClearResult when the result close button is clicked", async () => {
    const user = userEvent.setup();
    const onClearResult = vi.fn();
    renderWithMantine(
      <ToolsScreen
        {...baseProps}
        onClearResult={onClearResult}
        callState={{
          status: "ok",
          result: { content: [{ type: "text", text: "ok" }] },
        }}
      />,
    );
    await user.click(
      screen.getByRole("button", { name: "Close tool response" }),
    );
    expect(onClearResult).toHaveBeenCalledTimes(1);
  });

  it("does not clear the result when the screen unmounts", () => {
    // The result is owned by App and must survive a tab switch (which unmounts
    // the screen), so unmounting must NOT call onClearResult — see #1414.
    const onClearResult = vi.fn();
    const { unmount } = renderWithMantine(
      <ToolsScreen
        {...baseProps}
        onClearResult={onClearResult}
        callState={{
          status: "ok",
          result: { content: [{ type: "text", text: "ok" }] },
        }}
      />,
    );
    unmount();
    expect(onClearResult).not.toHaveBeenCalled();
  });

  it("treats pending callState as executing", () => {
    renderWithMantine(
      <ToolsScreen
        {...baseProps}
        ui={{ ...EMPTY_TOOLS_UI, selectedToolKey: "0:alpha" }}
        callState={{ status: "pending" }}
      />,
    );
    expect(screen.getByRole("button", { name: /Cancel/ })).toBeInTheDocument();
  });

  it("invokes onCancelCall when Cancel is clicked", async () => {
    const user = userEvent.setup();
    const onCancelCall = vi.fn();
    renderWithMantine(
      <ToolsScreen
        {...baseProps}
        ui={{ ...EMPTY_TOOLS_UI, selectedToolKey: "0:alpha" }}
        onCancelCall={onCancelCall}
        callState={{ status: "pending" }}
      />,
    );
    await user.click(screen.getByRole("button", { name: /Cancel/ }));
    expect(onCancelCall).toHaveBeenCalledTimes(1);
  });

  it("threads the Run-as-task toggle through onUiChange", async () => {
    const user = userEvent.setup();
    const onUiChange = vi.fn();
    renderWithMantine(
      <ControlledToolsScreen
        serverSupportsTaskToolCalls
        onUiChange={onUiChange}
      />,
    );
    // delta advertises optional task support, so the switch renders.
    await user.click(screen.getByText("delta"));
    await user.click(screen.getByLabelText("Run as task"));
    expect(onUiChange).toHaveBeenCalled();
    const last = onUiChange.mock.calls.at(-1)?.[0] as ToolsUiState;
    expect(last.runAsTask).toBe(true);
  });

  it("does not crash when onClearResult/onCancelCall are undefined", async () => {
    const user = userEvent.setup();
    renderWithMantine(
      <ToolsScreen
        {...baseProps}
        onCancelCall={undefined}
        onClearResult={undefined}
        callState={{
          status: "ok",
          result: { content: [{ type: "text", text: "ok" }] },
        }}
      />,
    );
    await user.click(
      screen.getByRole("button", { name: "Close tool response" }),
    );
    expect(screen.getByText("Tool Response")).toBeInTheDocument();
  });

  it("renders a thrown error (no result) as an error panel (#1632)", () => {
    renderWithMantine(
      <ToolsScreen
        {...baseProps}
        callState={{ status: "error", error: "boom", errorCode: -32603 }}
      />,
    );
    expect(screen.getByText("Tool Call Failed")).toBeInTheDocument();
    expect(screen.getByText("boom")).toBeInTheDocument();
  });

  it("renders the unknown-tool hint for a -32602 rejection (#1632)", async () => {
    const user = userEvent.setup();
    const onClearResult = vi.fn();
    renderWithMantine(
      <ToolsScreen
        {...baseProps}
        onClearResult={onClearResult}
        callState={{
          status: "error",
          error: "MCP error -32602: Tool ghost_tool not found",
          errorCode: -32602,
        }}
      />,
    );
    expect(screen.getByText("Unknown Tool")).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Close error" }));
    expect(onClearResult).toHaveBeenCalledTimes(1);
  });

  it("renders excluded tools in the sidebar with the reason (#1632)", () => {
    renderWithMantine(
      <ToolsScreen
        {...baseProps}
        excludedTools={[
          {
            tool: {
              name: "invalid_header_tool",
              inputSchema: { type: "object" },
            },
            reason:
              "value: x-mcp-header 'Bad Header' is not a valid RFC 9110 token",
          },
        ]}
      />,
    );
    expect(screen.getByText("Excluded (SEP-2243)")).toBeInTheDocument();
    expect(screen.getByText("invalid_header_tool")).toBeInTheDocument();
  });
});

// The `data-*` readiness contract the headless tab smoke drives (#2148). It is
// a documented public contract (clients/web/README.md), and a smoke asserting
// it fails as an opaque 45s timeout rather than a mismatch — so the attribute
// names are pinned here, where a rename fails loudly instead.
describe("automation contract (#2148)", () => {
  it("reports the tool count and an idle call status", () => {
    renderWithMantine(<ToolsScreen {...baseProps} />);
    const root = screen.getByTestId("tools-screen");
    expect(root).toHaveAttribute("data-tool-count", String(tools.length));
    // Absent call state reads `idle`, not empty: the smoke waits on a value.
    expect(root).toHaveAttribute("data-call-status", "idle");
  });

  it("reports an empty list distinctly from a missing one", () => {
    renderWithMantine(<ToolsScreen {...baseProps} tools={[]} />);
    expect(screen.getByTestId("tools-screen")).toHaveAttribute(
      "data-tool-count",
      "0",
    );
  });

  it("tracks the call status through to a result", () => {
    renderWithMantine(
      <ToolsScreen
        {...baseProps}
        callState={{
          status: "ok",
          result: { content: [{ type: "text", text: "done" }] },
        }}
      />,
    );
    expect(screen.getByTestId("tools-screen")).toHaveAttribute(
      "data-call-status",
      "ok",
    );
  });

  describe("run history (#2830)", () => {
    const run = (sequence: number, args: Record<string, unknown>): ToolRun => ({
      id: `r${sequence}`,
      sequence,
      toolName: "alpha",
      args,
      startedAt: 0,
      durationMs: 5,
      status: "ok",
      result: { content: [{ type: "text", text: `run ${sequence}` }] },
    });
    const history: ToolRunHistory = {
      alpha: [run(2, { n: 2 }), run(1, { n: 1 })],
    };

    it("lists the selected tool's runs beside the form", () => {
      renderWithMantine(
        <ToolsScreen
          {...baseProps}
          runHistory={history}
          ui={{ ...EMPTY_TOOLS_UI, selectedToolKey: "0:alpha" }}
        />,
      );
      expect(screen.getByText("Call History")).toBeInTheDocument();
      expect(screen.getAllByTestId("tool-run")).toHaveLength(2);
      expect(
        screen.getByRole("button", { name: /Execute/ }),
      ).toBeInTheDocument();
    });

    it("shows no history for a tool that has not run", () => {
      renderWithMantine(
        <ToolsScreen
          {...baseProps}
          runHistory={history}
          ui={{ ...EMPTY_TOOLS_UI, selectedToolKey: "1:beta" }}
        />,
      );
      expect(screen.queryByText("Call History")).toBeNull();
    });

    it("re-runs a run with its arguments and loads them into the form", async () => {
      const onCallTool = vi.fn();
      const onUiChange = vi.fn();
      const user = userEvent.setup();
      renderWithMantine(
        <ToolsScreen
          {...baseProps}
          runHistory={history}
          onCallTool={onCallTool}
          onUiChange={onUiChange}
          serverSupportsTaskToolCalls
          ui={{
            ...EMPTY_TOOLS_UI,
            selectedToolKey: "0:alpha",
            runAsTask: true,
          }}
        />,
      );
      await user.click(screen.getByRole("button", { name: "Re-run Run #1" }));
      expect(onUiChange).toHaveBeenCalledWith(
        expect.objectContaining({ formValues: { n: 1 } }),
      );
      // `alpha` declares no task support, so the screen-wide "Run as task"
      // toggle must not route its re-run through the task path.
      expect(onCallTool).toHaveBeenCalledWith("alpha", { n: 1 }, false);
    });

    it("re-runs an optional-task tool as a task when the toggle is on", async () => {
      const onCallTool = vi.fn();
      const user = userEvent.setup();
      renderWithMantine(
        <ToolsScreen
          {...baseProps}
          runHistory={{
            delta: [{ ...run(1, { n: 1 }), toolName: "delta" }],
          }}
          onCallTool={onCallTool}
          serverSupportsTaskToolCalls
          ui={{
            ...EMPTY_TOOLS_UI,
            selectedToolKey: "3:delta",
            runAsTask: true,
          }}
        />,
      );
      await user.click(screen.getByRole("button", { name: "Re-run Run #1" }));
      expect(onCallTool).toHaveBeenCalledWith("delta", { n: 1 }, true);
    });

    it("shows the latest call's duration and arguments on its result", async () => {
      const user = userEvent.setup();
      renderWithMantine(
        <ToolsScreen
          {...baseProps}
          ui={{ ...EMPTY_TOOLS_UI, selectedToolKey: "0:alpha" }}
          callState={{
            status: "ok",
            result: { content: [{ type: "text", text: "ok" }] },
            durationMs: 1500,
            args: { n: 3 },
          }}
        />,
      );
      expect(screen.getByText("1.50 s")).toBeInTheDocument();
      await user.click(
        screen.getByRole("button", { name: "Expand arguments" }),
      );
      expect(
        screen.getByRole("button", { name: "Collapse arguments" }),
      ).toBeInTheDocument();
    });
  });
});

describe("responsive layout (#3172)", () => {
  afterEach(() => {
    measured.width = 0;
  });

  const history: ToolRunHistory = {
    alpha: [
      {
        id: "r1",
        sequence: 1,
        toolName: "alpha",
        args: {},
        startedAt: 0,
        durationMs: 5,
        status: "ok",
        result: { content: [{ type: "text", text: "run 1" }] },
      },
    ],
  };
  const withResult = {
    ...baseProps,
    runHistory: history,
    ui: { ...EMPTY_TOOLS_UI, selectedToolKey: "0:alpha" },
    callState: {
      status: "ok" as const,
      result: { content: [{ type: "text" as const, text: "ok" }] },
    },
  };

  it("keeps form and result side by side on a wide screen", () => {
    measured.width = TOOLS_STACKED_LAYOUT_BELOW;
    renderWithMantine(<ToolsScreen {...withResult} />);
    expect(screen.getByTestId("tools-screen")).toHaveAttribute(
      "data-layout",
      "side-by-side",
    );
    expect(screen.queryByTestId("tools-stacked-column")).toBeNull();
    // The grid places the form top left, the history under it, and the
    // result down the right — in form, result, history DOM order.
    const execute = screen.getByRole("button", { name: /Execute/ });
    const results = screen.getByText("Tool Response");
    const historyTitle = screen.getByText("Call History");
    expect(execute.closest('[data-variant="gridLead"]')).not.toBeNull();
    expect(results.closest('[data-variant="gridSide"]')).not.toBeNull();
    expect(historyTitle.closest('[data-variant="gridFollow"]')).not.toBeNull();
    expect(
      results.compareDocumentPosition(historyTitle) &
        Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
  });

  it("stacks the form, then the result, then the history on a narrow screen", () => {
    measured.width = 900;
    renderWithMantine(<ToolsScreen {...withResult} />);
    expect(screen.getByTestId("tools-screen")).toHaveAttribute(
      "data-layout",
      "stacked",
    );
    const column = screen.getByTestId("tools-stacked-column");
    const execute = within(column).getByRole("button", { name: /Execute/ });
    const results = within(column).getByText("Tool Response");
    const historyTitle = within(column).getByText("Call History");
    expect(
      execute.compareDocumentPosition(results) &
        Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
    // DOM order is the visual order, which is the order keyboard and
    // screen-reader users meet the panels in.
    expect(
      results.compareDocumentPosition(historyTitle) &
        Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
  });

  it("shows a result with no selected tool alone on a narrow screen", () => {
    measured.width = 900;
    renderWithMantine(
      <ToolsScreen {...withResult} ui={EMPTY_TOOLS_UI} runHistory={{}} />,
    );
    expect(screen.getByTestId("tools-screen")).toHaveAttribute(
      "data-layout",
      "stacked",
    );
    expect(screen.getByText("Tool Response")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /Execute/ })).toBeNull();
  });

  it("shows the empty state on a narrow screen with nothing selected", () => {
    measured.width = 900;
    renderWithMantine(<ToolsScreen {...baseProps} />);
    expect(
      screen.getByText("Select a tool to view details"),
    ).toBeInTheDocument();
    expect(screen.queryByTestId("tools-stacked-column")).toBeNull();
  });

  it("keeps the form, result and history mounted across the breakpoint", () => {
    // A remount would drop each panel's local state — the form's unfinished
    // JSON draft, the result's expanded resource links, the history's compare
    // selection — so every one must keep its DOM node.
    const nodes = () => ({
      execute: screen.getByRole("button", { name: /Execute/ }),
      results: screen.getByText("Tool Response"),
      history: screen.getByText("Call History"),
    });
    measured.width = TOOLS_STACKED_LAYOUT_BELOW;
    const { rerender } = renderWithMantine(<ToolsScreen {...withResult} />);
    const before = nodes();
    measured.width = 900;
    rerender(<ToolsScreen {...withResult} />);
    expect(screen.getByTestId("tools-screen")).toHaveAttribute(
      "data-layout",
      "stacked",
    );
    const stackedNodes = nodes();
    expect(stackedNodes.execute).toBe(before.execute);
    expect(stackedNodes.results).toBe(before.results);
    expect(stackedNodes.history).toBe(before.history);
    measured.width = TOOLS_STACKED_LAYOUT_BELOW;
    rerender(<ToolsScreen {...withResult} />);
    const wideAgain = nodes();
    expect(wideAgain.execute).toBe(before.execute);
    expect(wideAgain.results).toBe(before.results);
    expect(wideAgain.history).toBe(before.history);
  });

  it("filters the list from a hint count and restores it (#3333)", async () => {
    const annotated = tools.map((tool, index) =>
      index === 0 ? { ...tool, annotations: { readOnlyHint: true } } : tool,
    );
    const onUiChange = vi.fn();
    renderWithMantine(
      <ControlledToolsScreen tools={annotated} onUiChange={onUiChange} />,
    );
    await userEvent.click(screen.getByRole("button", { name: "Hint Counts" }));
    const cell = screen.getByRole("button", {
      name: "readOnlyHint: true, 1 tool",
    });
    await userEvent.click(cell);
    expect(onUiChange).toHaveBeenLastCalledWith(
      expect.objectContaining({
        hintCountsOpen: true,
        hintFilter: { hint: "readOnlyHint", state: "true" },
      }),
    );
    expect(
      screen.getByText(`Showing 1 of ${annotated.length} · readOnlyHint: true`),
    ).toBeInTheDocument();
    await userEvent.click(cell);
    expect(screen.queryByText(/^Showing 1 of/)).not.toBeInTheDocument();
  });
});
