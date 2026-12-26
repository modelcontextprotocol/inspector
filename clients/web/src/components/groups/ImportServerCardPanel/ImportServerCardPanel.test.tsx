import { describe, it, expect, vi } from "vitest";
import userEvent from "@testing-library/user-event";
import {
  renderWithMantine,
  screen,
  waitFor,
} from "../../../test/renderWithMantine";
import type { CatalogRow } from "@inspector/core/extension/server-card/importCard.js";
import { SERVER_CARD_SCHEMA_URL } from "@inspector/core/extension/server-card/constants.js";
import type { FoundCard } from "@inspector/core/extension/server-card/importCard.js";
import type {
  CardImportConfigure,
  CardImportStep,
} from "../../../hooks/useServerCardImport";
import {
  ImportServerCardPanel,
  type ImportServerCardPanelProps,
} from "./ImportServerCardPanel";

const FOUND: FoundCard = {
  card: {
    $schema: SERVER_CARD_SCHEMA_URL,
    name: "acme/docs",
    version: "1.0.0",
    description: "Docs.",
    remotes: [{ type: "sse", url: "https://acme.test/sse" }],
  },
  cardUrl: "https://acme.test/server-card",
  viaReserved: false,
  source: { kind: "url", cardUrl: "https://acme.test/server-card" },
};

const CONFIGURE: CardImportConfigure = {
  found: FOUND,
  title: "Docs",
  sourceLabel: "from https://acme.test/server-card",
  cardJson: '{ "name": "acme/docs" }',
  validation: [{ type: "success", message: "Valid Server Card (v1 schema)" }],
  remotes: [
    "sse  https://acme.test/sse",
    "streamable-http  https://acme.test/mcp",
  ],
  selectedRemoteIndex: 0,
  remoteInputs: {
    fields: [
      {
        key: "X-Key",
        path: "headers.X-Key",
        section: "header",
        label: "X-Key",
        control: "text",
        required: true,
        secret: false,
        initialValue: "",
        value: "",
      },
    ],
    fixedVariables: [],
    fixedHeaders: [],
    warnings: [],
  },
  launchPreview: { kind: "url", value: "https://acme.test/sse", env: [] },
  defaultServerName: "docs",
  nameOverride: "",
  canAdd: false,
  nameBlocked: false,
};

const ROWS: CatalogRow[] = [
  {
    identifier: "docs",
    title: "Docs Search",
    description: "Search docs",
    version: "1.1.0",
    listedBy: "acme.test",
    hostedBy: "saas.test",
    otherDomain: true,
    found: FOUND,
  },
  {
    identifier: "ci",
    title: "CI/CD",
    listedBy: "acme.test",
    otherDomain: false,
    error: "Card could not be fetched: HTTP 404",
  },
];

function renderPanel(
  view: CardImportStep,
  over: Partial<ImportServerCardPanelProps> = {},
) {
  const props: ImportServerCardPanelProps = {
    input: "",
    view,
    canRetry: true,
    onInputChange: vi.fn(),
    onFetch: vi.fn(),
    onRetry: vi.fn(),
    onBack: vi.fn(),
    onSelectRow: vi.fn(),
    onContinue: vi.fn(),
    onSelectRemote: vi.fn(),
    onRemoteInputChange: vi.fn(),
    onServerNameChange: vi.fn(),
    onAddServer: vi.fn(),
    ...over,
  };
  renderWithMantine(<ImportServerCardPanel {...props} />);
  return props;
}

describe("ImportServerCardPanel", () => {
  describe("step 1", () => {
    it("disables Fetch until something is typed, and reports edits", async () => {
      const user = userEvent.setup();
      const props = renderPanel({ step: "target" });
      expect(screen.getByRole("button", { name: "Fetch" })).toBeDisabled();
      await user.type(
        screen.getByLabelText("Card URL, MCP server URL, or domain"),
        "a",
      );
      expect(props.onInputChange).toHaveBeenCalledWith("a");
      // Without onCheckCard the button is a plain submit, not a dropdown.
      expect(screen.getByRole("button", { name: "Fetch" })).toHaveAttribute(
        "type",
        "submit",
      );
    });

    it("runs the selected action from a Fetch / Check split button (#3398)", async () => {
      const user = userEvent.setup();
      const onCheckCard = vi.fn();
      const props = renderPanel(
        { step: "target" },
        { input: "acme.test", onCheckCard },
      );
      // The main part runs the selected action, Fetch by default.
      await user.click(screen.getByRole("button", { name: "Fetch" }));
      expect(props.onFetch).toHaveBeenCalledTimes(1);
      // The arrow only chooses; it runs nothing.
      await user.click(screen.getByRole("button", { name: "Choose action" }));
      // The selected action is exposed by aria-current, not just a checkmark.
      expect(
        await screen.findByRole("menuitem", { name: "Fetch" }),
      ).toHaveAttribute("aria-current", "true");
      expect(
        screen.getByRole("menuitem", { name: "Check" }),
      ).not.toHaveAttribute("aria-current");
      await user.click(screen.getByRole("menuitem", { name: "Check" }));
      expect(onCheckCard).not.toHaveBeenCalled();
      await user.click(screen.getByRole("button", { name: "Check" }));
      expect(onCheckCard).toHaveBeenCalledWith("acme.test");
      expect(props.onFetch).toHaveBeenCalledTimes(1);
    });

    it("runs the selected action on Enter", async () => {
      const user = userEvent.setup();
      const onCheckCard = vi.fn();
      const props = renderPanel(
        { step: "target" },
        { input: "acme.test", onCheckCard },
      );
      const field = screen.getByLabelText(
        "Card URL, MCP server URL, or domain",
      );
      await user.type(field, "{Enter}");
      expect(props.onFetch).toHaveBeenCalledTimes(1);
      const chooser = screen.getByRole("button", { name: "Choose action" });
      await user.click(chooser);
      await user.click(await screen.findByRole("menuitem", { name: "Check" }));
      // The menu returns focus to its target after it closes; wait for that,
      // or it can land on the arrow after the Enter below is typed.
      await waitFor(() => expect(chooser).toHaveFocus());
      await user.type(field, "{Enter}");
      expect(onCheckCard).toHaveBeenCalledWith("acme.test");
      expect(props.onFetch).toHaveBeenCalledTimes(1);
    });

    it("enables the action only for a target it would accept (#3398)", () => {
      renderPanel({ step: "target" }, { input: "exa", onCheckCard: vi.fn() });
      expect(screen.getByRole("button", { name: "Fetch" })).toBeDisabled();
      // The arrow stays usable, so a refused target never traps the choice.
      expect(
        screen.getByRole("button", { name: "Choose action" }),
      ).toBeEnabled();
    });

    it("links the registry import from the hint when wired (#3398)", async () => {
      const user = userEvent.setup();
      const onOpenRegistryImport = vi.fn();
      renderPanel({ step: "target" }, { onOpenRegistryImport });
      await user.click(
        screen.getByRole("button", { name: "Import from registry config" }),
      );
      expect(onOpenRegistryImport).toHaveBeenCalledTimes(1);
    });

    it("names the registry import as plain text when not wired", () => {
      renderPanel({ step: "target" });
      expect(
        screen.queryByRole("button", { name: "Import from registry config" }),
      ).not.toBeInTheDocument();
      expect(
        screen.getByText(/Paste it in Import from registry config\./),
      ).toBeInTheDocument();
    });

    it("asks for what the selected action accepts (#3400)", async () => {
      const user = userEvent.setup();
      renderPanel({ step: "target" }, { onCheckCard: vi.fn() });
      const fetchField = screen.getByLabelText(
        "Card URL, MCP server URL, or domain",
      );
      expect(fetchField).toHaveAttribute(
        "placeholder",
        "https://example.com/mcp",
      );
      expect(
        screen.getByText(
          /An MCP server URL is looked up at <url>\/server-card\./,
        ),
      ).toBeInTheDocument();
      await user.click(screen.getByRole("button", { name: "Choose action" }));
      await user.click(await screen.findByRole("menuitem", { name: "Check" }));
      const checkField = screen.getByLabelText(
        "Card URL, catalog URL, or domain",
      );
      expect(checkField).toHaveAttribute(
        "placeholder",
        "https://example.com/mcp/server-card",
      );
      expect(
        screen.getByText(/give the card's URL, not the MCP server's\./),
      ).toBeInTheDocument();
      expect(screen.queryByText(/looked up at <url>/)).not.toBeInTheDocument();
      await user.click(screen.getByRole("button", { name: "Choose action" }));
      await user.click(await screen.findByRole("menuitem", { name: "Fetch" }));
      expect(
        screen.getByLabelText("Card URL, MCP server URL, or domain"),
      ).toBeInTheDocument();
    });

    it("judges the target by the selected action", async () => {
      const user = userEvent.setup();
      const onCheckCard = vi.fn();
      renderPanel(
        { step: "target" },
        { input: "example.com/mcp", onCheckCard },
      );
      expect(screen.getByRole("button", { name: "Fetch" })).toBeEnabled();
      await user.click(screen.getByRole("button", { name: "Choose action" }));
      await user.click(await screen.findByRole("menuitem", { name: "Check" }));
      expect(screen.getByRole("button", { name: "Check" })).toBeDisabled();
      // Enter does nothing while the action would refuse the target.
      await user.type(
        screen.getByLabelText("Card URL, catalog URL, or domain"),
        "{Enter}",
      );
      expect(onCheckCard).not.toHaveBeenCalled();
    });
  });

  it("shows the loading message", () => {
    renderPanel({ step: "loading", message: "Fetching x…" });
    expect(screen.getByRole("status")).toHaveTextContent("Fetching x…");
  });

  describe("step 2", () => {
    it("lists each row with where it is listed and hosted, failures disabled", async () => {
      const user = userEvent.setup();
      const props = renderPanel({
        step: "catalog",
        catalog: {
          catalogUrl: "https://acme.test/.well-known/ai-catalog.json",
          domain: "acme.test",
          rows: ROWS,
        },
      });
      expect(
        screen.getByText("acme.test · AI Catalog · 2 Server Cards"),
      ).toBeInTheDocument();
      expect(
        screen.getByText("Listed by acme.test · Hosted by saas.test"),
      ).toBeInTheDocument();
      expect(
        screen.getByText("Listed by acme.test · Hosted by —"),
      ).toBeInTheDocument();
      expect(screen.getByText("Other domain")).toBeInTheDocument();
      expect(
        screen.getByText("✗ Card could not be fetched: HTTP 404"),
      ).toBeInTheDocument();
      expect(screen.getByRole("radio", { name: /CI\/CD/ })).toBeDisabled();
      expect(screen.getByRole("button", { name: "Continue →" })).toBeDisabled();

      await user.click(screen.getByRole("radio", { name: /Docs Search/ }));
      expect(props.onSelectRow).toHaveBeenCalledWith("docs");
      await user.click(screen.getByRole("button", { name: "Refresh" }));
      expect(props.onRetry).toHaveBeenCalled();
      await user.click(screen.getByRole("button", { name: "← Back" }));
      expect(props.onBack).toHaveBeenCalled();
    });

    it("enables Continue for a selected row with a card", async () => {
      const user = userEvent.setup();
      const props = renderPanel({
        step: "catalog",
        catalog: {
          catalogUrl: "x",
          domain: "acme.test",
          rows: [ROWS[0] as CatalogRow],
          selectedIdentifier: "docs",
        },
      });
      expect(
        screen.getByText("acme.test · AI Catalog · 1 Server Card"),
      ).toBeInTheDocument();
      await user.click(screen.getByRole("button", { name: "Continue →" }));
      expect(props.onContinue).toHaveBeenCalled();
    });
  });

  describe("step 3", () => {
    it("lays step 3 out as one accordion, in workflow order (#3398)", () => {
      renderPanel({ step: "configure", configure: CONFIGURE });
      const pleats = screen
        .getAllByRole("button")
        .filter((button) => button.hasAttribute("aria-expanded"))
        .map((button) => [
          button.textContent,
          button.getAttribute("aria-expanded"),
        ]);
      expect(pleats).toEqual([
        ["Validation1 passed", "true"],
        ["Remote2 offered", "true"],
        ["Headers", "true"],
        ["What will be saved", "true"],
        ["Server namedocs", "false"],
        ["Card JSON", "false"],
      ]);
    });

    it("summarises the validation by kind and names an overridden server", () => {
      renderPanel({
        step: "configure",
        configure: {
          ...CONFIGURE,
          validation: [
            { type: "error", message: "e" },
            { type: "warning", message: "w1" },
            { type: "warning", message: "w2" },
            { type: "info", message: "i" },
          ],
          nameOverride: "mine",
          remoteInputs: {
            ...CONFIGURE.remoteInputs,
            fixedVariables: [
              { name: "region", value: "eu", section: "variable" },
            ],
          },
        },
      });
      expect(
        screen.getByRole("button", { name: /Validation/ }),
      ).toHaveTextContent("1 error, 2 warnings, 1 note");
      expect(
        screen.getByRole("button", { name: "URL variables and headers" }),
      ).toBeInTheDocument();
      expect(
        screen.getByRole("button", { name: /Server name/ }),
      ).toHaveTextContent("mine");
    });

    it("says beside a disabled Add Server what blocks it (#3398)", () => {
      renderPanel({
        step: "configure",
        configure: {
          ...CONFIGURE,
          validation: [
            { type: "warning", message: "Fetched over plain HTTP" },
            { type: "error", message: "Missing required input: X-Key" },
          ],
        },
      });
      expect(screen.getByRole("button", { name: "Add Server" })).toBeDisabled();
      // Once in the Validation list, once beside the button.
      expect(screen.getAllByText("Missing required input: X-Key")).toHaveLength(
        2,
      );
    });

    it("opens the Server name pleat when the id blocks Add Server (#3398)", () => {
      renderPanel({
        step: "configure",
        configure: { ...CONFIGURE, nameOverride: "taken", nameBlocked: true },
      });
      expect(
        screen.getByRole("button", { name: /^Server name/ }),
      ).toHaveAttribute("aria-expanded", "true");
    });

    it("names the default server when the override is only whitespace", () => {
      renderPanel({
        step: "configure",
        configure: { ...CONFIGURE, nameOverride: "   " },
      });
      expect(
        screen.getByRole("button", { name: /Server name/ }),
      ).toHaveTextContent("Server namedocs");
    });

    it("names a variables-only inputs pleat", () => {
      renderPanel({
        step: "configure",
        configure: {
          ...CONFIGURE,
          remoteInputs: {
            fields: [],
            fixedVariables: [
              { name: "region", value: "eu", section: "variable" },
            ],
            fixedHeaders: [],
            warnings: [],
          },
        },
      });
      expect(
        screen.getByRole("button", { name: "URL variables" }),
      ).toBeInTheDocument();
    });

    it("shows the card, its validation, the remote picker, inputs and preview", async () => {
      const user = userEvent.setup();
      const props = renderPanel({ step: "configure", configure: CONFIGURE });
      expect(
        screen.getByText("Docs · from https://acme.test/server-card"),
      ).toBeInTheDocument();
      expect(
        screen.getByText("Valid Server Card (v1 schema)"),
      ).toBeInTheDocument();
      expect(screen.getAllByRole("radio")).toHaveLength(2);
      expect(screen.getByLabelText("Resolved launch")).toHaveTextContent(
        "https://acme.test/sse",
      );
      expect(screen.getByRole("button", { name: "Add Server" })).toBeDisabled();

      await user.click(screen.getByRole("radio", { name: /streamable-http/ }));
      expect(props.onSelectRemote).toHaveBeenCalledWith(1);
      await user.type(screen.getByLabelText(/X-Key/), "v");
      expect(props.onRemoteInputChange).toHaveBeenCalledWith("X-Key", "v");
      await user.click(screen.getByRole("button", { name: /Server name/ }));
      await user.type(screen.getByLabelText(/Override/), "n");
      expect(props.onServerNameChange).toHaveBeenCalledWith("n");
      await user.click(screen.getByRole("button", { name: "Card JSON" }));
      // Shown in the content viewer as JSON, with a copy button (#3398).
      // (Ace renders no text under happy-dom; the label marks the JSON view.)
      expect(screen.getByLabelText(/Server Card JSON/)).toBeInTheDocument();
      expect(screen.getByRole("button", { name: /copy/i })).toBeInTheDocument();
    });

    it("keeps Back at its own width beside a long header (#3395)", () => {
      renderPanel({ step: "configure", configure: CONFIGURE });
      expect(screen.getByRole("button", { name: "← Back" })).toHaveStyle({
        flex: "none",
      });
    });

    it("adds, shows a submit error, and clears an override", async () => {
      const user = userEvent.setup();
      const props = renderPanel(
        {
          step: "configure",
          configure: {
            ...CONFIGURE,
            remotes: ["sse  https://acme.test/sse"],
            remoteInputs: {
              fields: [],
              fixedVariables: [],
              fixedHeaders: [],
              warnings: [],
            },
            nameOverride: "custom",
            canAdd: true,
          },
        },
        { submitError: "disk full" },
      );
      expect(
        screen.queryByRole("button", { name: /Remote/ }),
      ).not.toBeInTheDocument();
      expect(
        screen.queryByRole("button", { name: /Headers/ }),
      ).not.toBeInTheDocument();
      expect(screen.getByText("disk full")).toBeInTheDocument();
      await user.click(screen.getByRole("button", { name: "Add Server" }));
      expect(props.onAddServer).toHaveBeenCalled();
      await user.click(screen.getByRole("button", { name: /Server name/ }));
      await user.click(screen.getByRole("button", { name: /clear/i }));
      expect(props.onServerNameChange).toHaveBeenCalledWith("");
    });
  });

  describe("error state", () => {
    it("shows the message and the URLs tried, with Back and Retry", async () => {
      const user = userEvent.setup();
      const props = renderPanel({
        step: "error",
        error: {
          message: "No Server Card at a or at b.",
          details: ["a: HTTP 404", "b: HTTP 404"],
        },
      });
      expect(
        screen.getByText("No Server Card at a or at b."),
      ).toBeInTheDocument();
      expect(screen.getByText("b: HTTP 404")).toBeInTheDocument();
      await user.click(screen.getByRole("button", { name: "Retry" }));
      expect(props.onRetry).toHaveBeenCalled();
      await user.click(screen.getByRole("button", { name: "Back" }));
      expect(props.onBack).toHaveBeenCalled();
    });

    it("hides Retry when there is nothing to repeat", () => {
      renderPanel(
        { step: "error", error: { message: "Enter a URL.", details: [] } },
        { canRetry: false },
      );
      expect(
        screen.queryByRole("button", { name: "Retry" }),
      ).not.toBeInTheDocument();
    });
  });
});
