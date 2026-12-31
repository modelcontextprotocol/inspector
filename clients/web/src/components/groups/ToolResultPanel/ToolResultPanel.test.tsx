import { describe, it, expect, vi } from "vitest";
import userEvent from "@testing-library/user-event";
import type { CallToolResult } from "@modelcontextprotocol/client";
import {
  renderWithMantine,
  screen,
  waitFor,
} from "../../../test/renderWithMantine";
import { getAceEditor, getAceText } from "../../../test/aceEditor";
import { ToolResultPanel } from "./ToolResultPanel";
import { resultHasResourceLinks } from "./toolResultUtils";
import { nestedObject } from "../../../test/fixtures/nestedJson";
import { MAX_JSON_FORMAT_DEPTH } from "../../../utils/jsonFormat";

const okResult: CallToolResult = {
  content: [{ type: "text", text: "ok" }],
  isError: false,
};

const errorResult: CallToolResult = {
  content: [{ type: "text", text: "boom" }],
  isError: true,
};

const emptyResult: CallToolResult = { content: [] };

describe("ToolResultPanel", () => {
  it("renders text content blocks", () => {
    renderWithMantine(<ToolResultPanel result={okResult} onClear={() => {}} />);
    expect(screen.getByText("ok")).toBeInTheDocument();
  });

  it("renders an error alert when isError is true", () => {
    renderWithMantine(
      <ToolResultPanel result={errorResult} onClear={() => {}} />,
    );
    expect(screen.getByText("Tool Error")).toBeInTheDocument();
    expect(screen.getByText("boom")).toBeInTheDocument();
  });

  // #1860: this panel only mounts once a result exists, so an empty result must
  // read as "the call completed and returned nothing" — never as the pre-run
  // "No results yet" placeholder, which denies a call the user watched succeed.
  it("names the outcome when a completed result has no content", () => {
    renderWithMantine(
      <ToolResultPanel result={emptyResult} onClear={() => {}} />,
    );
    expect(screen.getByText("Empty result")).toBeInTheDocument();
    expect(
      screen.getByText(
        "The tool call completed successfully and returned no content.",
      ),
    ).toBeInTheDocument();
    expect(screen.queryByText("No results yet")).not.toBeInTheDocument();
  });

  it("groups resource_link blocks in a scrollable Resource Links box", async () => {
    const user = userEvent.setup();
    const onReadResource = vi.fn().mockResolvedValue({
      contents: [{ uri: "demo://r/1", text: "linked body" }],
    });
    const result: CallToolResult = {
      content: [
        { type: "text", text: "ok" },
        { type: "resource_link", uri: "demo://r/1", name: "Linked" },
      ],
    };
    renderWithMantine(
      <ToolResultPanel
        result={result}
        onClear={() => {}}
        onReadResource={onReadResource}
      />,
    );
    expect(screen.getByText("ok")).toBeInTheDocument();
    // The link sits inside a grouped, labeled box.
    expect(
      screen.getByRole("heading", { name: "Resource Links" }),
    ).toBeInTheDocument();
    await user.click(
      screen.getByRole("button", { name: "Expand resource demo://r/1" }),
    );
    expect(onReadResource).toHaveBeenCalledWith("demo://r/1");
    // The body lands in the read-only JSON editor, whose lines are
    // virtualized — so it is read through the editor, not the DOM.
    await waitFor(() => expect(getAceText()).toContain('"linked body"'));
  });

  it("collapses consecutive resource_link blocks into a single box", () => {
    const result: CallToolResult = {
      content: [
        { type: "text", text: "intro" },
        { type: "resource_link", uri: "demo://r/1", name: "One" },
        { type: "resource_link", uri: "demo://r/2", name: "Two" },
        { type: "resource_link", uri: "demo://r/3", name: "Three" },
      ],
    };
    renderWithMantine(<ToolResultPanel result={result} onClear={() => {}} />);
    // One shared "Resource Links" heading for the whole run of links.
    expect(
      screen.getAllByRole("heading", { name: "Resource Links" }),
    ).toHaveLength(1);
    expect(screen.getByText("One")).toBeInTheDocument();
    expect(screen.getByText("Two")).toBeInTheDocument();
    expect(screen.getByText("Three")).toBeInTheDocument();
  });

  it("renders a separate Resource Links box per non-adjacent run", () => {
    const result: CallToolResult = {
      content: [
        { type: "resource_link", uri: "demo://r/1", name: "One" },
        { type: "text", text: "divider" },
        { type: "resource_link", uri: "demo://r/2", name: "Two" },
      ],
    };
    renderWithMantine(<ToolResultPanel result={result} onClear={() => {}} />);
    // The text block between the two links splits them into two boxes.
    expect(
      screen.getAllByRole("heading", { name: "Resource Links" }),
    ).toHaveLength(2);
    expect(screen.getByText("divider")).toBeInTheDocument();
  });

  // #2525: the panel's ScrollArea already scrolls a long JSON result, so an
  // Ace editor that also stopped at its row cap and scrolled internally put two
  // vertical scrollbars side by side. The editor grows to full height instead.
  describe("long JSON results (#2525)", () => {
    const longJson = JSON.stringify(
      Array.from({ length: 400 }, (_, id) => ({ id })),
      null,
      2,
    );

    it("lets the JSON editor grow so the panel is the only scroller", () => {
      renderWithMantine(
        <ToolResultPanel
          result={{ content: [{ type: "text", text: longJson }] }}
          onClear={() => {}}
        />,
      );
      expect(getAceEditor().getOption("maxLines")).toBe(Infinity);
    });

    it("lets it grow inside the capped block beside Resource Links too", () => {
      renderWithMantine(
        <ToolResultPanel
          result={{
            content: [
              { type: "text", text: longJson },
              { type: "resource_link", uri: "demo://r/1", name: "One" },
            ],
          }}
          onClear={() => {}}
        />,
      );
      expect(getAceEditor().getOption("maxLines")).toBe(Infinity);
    });
  });

  describe("structuredContent (#1908)", () => {
    const structured = { items: [{ id: 1, name: "Item A" }], total: 1 };

    it("renders a Structured Output section alongside the content blocks", () => {
      renderWithMantine(
        <ToolResultPanel
          result={{ ...okResult, structuredContent: structured }}
          onClear={() => {}}
        />,
      );
      expect(screen.getByText("ok")).toBeInTheDocument();
      expect(
        screen.getByRole("heading", { name: "Structured Output" }),
      ).toBeInTheDocument();
    });

    it("omits the section when the result has no structuredContent", () => {
      renderWithMantine(
        <ToolResultPanel result={okResult} onClear={() => {}} />,
      );
      expect(
        screen.queryByRole("heading", { name: "Structured Output" }),
      ).not.toBeInTheDocument();
    });

    it("renders the section instead of the empty state when content is empty", () => {
      renderWithMantine(
        <ToolResultPanel
          result={{ content: [], structuredContent: structured }}
          onClear={() => {}}
        />,
      );
      expect(screen.queryByText("Empty result")).not.toBeInTheDocument();
      expect(
        screen.getByRole("heading", { name: "Structured Output" }),
      ).toBeInTheDocument();
    });

    it("renders the section below the alert on an error result", () => {
      renderWithMantine(
        <ToolResultPanel
          result={{ ...errorResult, structuredContent: structured }}
          onClear={() => {}}
        />,
      );
      expect(screen.getByText("Tool Error")).toBeInTheDocument();
      expect(
        screen.getByRole("heading", { name: "Structured Output" }),
      ).toBeInTheDocument();
    });

    it("renders the section alongside a Resource Links box", () => {
      renderWithMantine(
        <ToolResultPanel
          result={{
            content: [
              { type: "resource_link", uri: "demo://r/1", name: "One" },
            ],
            structuredContent: structured,
          }}
          onClear={() => {}}
        />,
      );
      expect(
        screen.getByRole("heading", { name: "Resource Links" }),
      ).toBeInTheDocument();
      expect(
        screen.getByRole("heading", { name: "Structured Output" }),
      ).toBeInTheDocument();
    });
  });

  // #3362: the panel is the whole tool response, and the result's content
  // blocks sit in their own "Result" box beside "Arguments" and "Structured
  // Output" rather than bare under the panel header.
  describe("Tool Response layout (#3362)", () => {
    it("titles the panel Tool Response and boxes the content under Result", () => {
      renderWithMantine(
        <ToolResultPanel
          result={okResult}
          onClear={() => {}}
          args={{ message: "hi" }}
        />,
      );
      expect(
        screen.getByRole("heading", { level: 2, name: "Tool Response" }),
      ).toBeInTheDocument();
      expect(
        screen.getByRole("heading", { level: 3, name: "Result" }),
      ).toBeInTheDocument();
      expect(screen.getByTestId("tool-result")).toHaveTextContent("ok");
    });

    it("puts the error alert inside the Result box", () => {
      renderWithMantine(
        <ToolResultPanel result={errorResult} onClear={() => {}} />,
      );
      expect(screen.getByTestId("tool-result")).toHaveTextContent("Tool Error");
    });

    it("puts the empty-result alert inside the Result box", () => {
      renderWithMantine(
        <ToolResultPanel result={emptyResult} onClear={() => {}} />,
      );
      expect(screen.getByTestId("tool-result")).toHaveTextContent(
        "Empty result",
      );
    });

    it("shows no Result box when only structured content came back", () => {
      renderWithMantine(
        <ToolResultPanel
          result={{ content: [], structuredContent: { total: 1 } }}
          onClear={() => {}}
        />,
      );
      expect(screen.queryByTestId("tool-result")).not.toBeInTheDocument();
    });

    it("nests the Resource Links heading one level under Result", () => {
      renderWithMantine(
        <ToolResultPanel
          result={{
            content: [{ type: "resource_link", uri: "demo://r/1", name: "A" }],
          }}
          onClear={() => {}}
        />,
      );
      expect(
        screen.getByRole("heading", { level: 4, name: "Resource Links" }),
      ).toBeInTheDocument();
      expect(screen.getByTestId("tool-result")).toHaveTextContent("demo://r/1");
    });

    it("collapses and re-expands the Result box", async () => {
      const user = userEvent.setup();
      renderWithMantine(
        <ToolResultPanel result={okResult} onClear={() => {}} />,
      );
      await user.click(screen.getByRole("button", { name: "Collapse result" }));
      expect(
        screen.getByRole("button", { name: "Expand result" }),
      ).toBeInTheDocument();
      await user.click(screen.getByRole("button", { name: "Expand result" }));
      expect(
        screen.getByRole("button", { name: "Collapse result" }),
      ).toBeInTheDocument();
    });

    // Beside a Resource Links box the body is hidden with `display`, not
    // unmounted, so the links (and their expanded state) survive a toggle.
    it("hides, without unmounting, a filling Result body on collapse", async () => {
      const user = userEvent.setup();
      renderWithMantine(
        <ToolResultPanel
          result={{
            content: [{ type: "resource_link", uri: "demo://r/1", name: "A" }],
          }}
          onClear={() => {}}
        />,
      );
      await user.click(screen.getByRole("button", { name: "Collapse result" }));
      const links = screen.getByRole("heading", {
        hidden: true,
        name: "Resource Links",
      });
      expect(links).toBeInTheDocument();
      expect(links).not.toBeVisible();
      await user.click(screen.getByRole("button", { name: "Expand result" }));
      expect(
        screen.getByRole("heading", { name: "Resource Links" }),
      ).toBeVisible();
    });
  });

  it("invokes onClear when the close button is clicked", async () => {
    const user = userEvent.setup();
    const onClear = vi.fn();
    renderWithMantine(<ToolResultPanel result={okResult} onClear={onClear} />);
    await user.click(
      screen.getByRole("button", { name: "Close tool response" }),
    );
    expect(onClear).toHaveBeenCalledTimes(1);
  });

  describe("resultHasResourceLinks", () => {
    it("is true only for a non-error result containing a resource_link", () => {
      expect(
        resultHasResourceLinks({
          content: [
            { type: "text", text: "ok" },
            { type: "resource_link", uri: "demo://r/1", name: "Linked" },
          ],
        }),
      ).toBe(true);
    });

    it("is false for a text-only result", () => {
      expect(resultHasResourceLinks(okResult)).toBe(false);
    });

    it("is false for an empty result", () => {
      expect(resultHasResourceLinks(emptyResult)).toBe(false);
    });

    it("is false when the result is an error, even with a resource_link", () => {
      expect(
        resultHasResourceLinks({
          isError: true,
          content: [
            { type: "resource_link", uri: "demo://r/1", name: "Linked" },
          ],
        }),
      ).toBe(false);
    });
  });

  it("shows arguments past the depth bound compact", async () => {
    const args = nestedObject(MAX_JSON_FORMAT_DEPTH + 1);
    renderWithMantine(
      <ToolResultPanel result={okResult} args={args} onClear={() => {}} />,
    );
    await userEvent.click(
      screen.getByRole("button", { name: "Expand arguments" }),
    );
    expect(getAceText()).toBe(JSON.stringify(args));
  });
});
