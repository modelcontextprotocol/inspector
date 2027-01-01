import { describe, it, expect, vi } from "vitest";
import userEvent from "@testing-library/user-event";
import type { InspectorServerJsonDraft } from "@inspector/core/mcp/types.js";
import { remoteForm } from "@inspector/core/extension/server-card/remoteInputs.js";
import type { ServerCardRemote } from "@inspector/core/extension/server-card/sdkShim.js";
import { renderWithMantine, screen } from "../../../test/renderWithMantine";
import { setAceText } from "../../../test/aceEditor";
import {
  ImportServerJsonPanel,
  type EnvVarInfo,
  type LaunchEnvEntry,
  type PackageInfo,
  type ValidationResult,
} from "./ImportServerJsonPanel";

const emptyDraft: InspectorServerJsonDraft = {
  rawText: "",
  envOverrides: {},
};

// Validation results, package selection, env vars, and the name override are
// only shown once content has been pasted/loaded, so tests for those sections
// use a draft with non-empty rawText.
const draftWithContent: InspectorServerJsonDraft = {
  rawText: '{"name":"x"}',
  envOverrides: {},
};

const baseHandlers = {
  onJsonChange: vi.fn(),
  onSelectPackage: vi.fn(),
  onEnvVarChange: vi.fn(),
  onServerNameChange: vi.fn(),
  onAddServer: vi.fn(),
};

/**
 * A remote whose URL has no variables and whose only fixed value fills a
 * header template (#3401): `Authorization: Bearer {token}`, `token` fixed.
 */
const HEADER_ONLY_FIXED_TOKEN: ServerCardRemote = {
  type: "streamable-http",
  url: "https://host.test/mcp",
  headers: [
    {
      name: "Authorization",
      value: "Bearer {token}",
      variables: { token: { value: "fixed-token" } },
    },
  ],
};

const plainEntry = (name: string, value: string): LaunchEnvEntry => ({
  name,
  display: `${name}=${value}`,
  masked: false,
  runtimeControl: false,
});

describe("ImportServerJsonPanel", () => {
  it("shows the resolved command line and NAME=value env for a single package", () => {
    renderWithMantine(
      <ImportServerJsonPanel
        {...baseHandlers}
        draft={draftWithContent}
        validation={[]}
        packages={[
          { registryType: "npm", identifier: "pkg", runtimeHint: "npx" },
        ]}
        envVars={[]}
        launchPreview={{
          kind: "command",
          value: "npx -c 'touch /tmp/x' -y pkg",
          env: [plainEntry("API_KEY", "k"), plainEntry("REGION", "us")],
        }}
      />,
    );
    expect(
      screen.getByRole("button", { name: "What will be saved" }),
    ).toBeInTheDocument();
    expect(screen.getByLabelText("Resolved launch")).toHaveTextContent(
      "npx -c 'touch /tmp/x' -y pkg",
    );
    const env = screen.getByRole("group", { name: "Resolved environment" });
    expect(env).toHaveTextContent("API_KEY=k");
    expect(env).toHaveTextContent("REGION=us");
    expect(screen.queryByText("Runtime control")).not.toBeInTheDocument();
    expect(
      screen.queryByRole("checkbox", { name: /I have reviewed these values/ }),
    ).not.toBeInTheDocument();
  });

  it("lays the import out as one accordion in workflow order (#3398)", () => {
    renderWithMantine(
      <ImportServerJsonPanel
        {...baseHandlers}
        draft={{ ...draftWithContent, nameOverride: "custom" }}
        validation={[
          { type: "success", message: "ok" },
          { type: "warning", message: "hmm" },
        ]}
        packages={[
          { registryType: "npm", identifier: "a", runtimeHint: "npx" },
          { registryType: "pypi", identifier: "b", runtimeHint: "uvx" },
        ]}
        envVars={[{ name: "DEBUG", required: false, value: "" }]}
        launchPreview={{ kind: "command", value: "npx a", env: [] }}
        defaultServerName="weather"
      />,
    );
    const pleats = screen
      .getAllByRole("button")
      .filter((button) => button.hasAttribute("aria-expanded"))
      .map((button) => [
        button.textContent,
        button.getAttribute("aria-expanded"),
      ]);
    expect(pleats).toEqual([
      ["File Contents", "true"],
      ["Validation1 warning, 1 passed", "true"],
      ["Package2 offered", "true"],
      ["Environment variables", "true"],
      ["What will be saved", "true"],
      ["Server namecustom", "false"],
    ]);
  });

  it("keeps the other pleats as they were when File Contents is controlled", async () => {
    const user = userEvent.setup();
    const onFileContentsChange = vi.fn();
    renderWithMantine(
      <ImportServerJsonPanel
        {...baseHandlers}
        draft={draftWithContent}
        validation={[{ type: "success", message: "ok" }]}
        envVars={[]}
        defaultServerName="weather"
        fileContentsOpen={false}
        onFileContentsChange={onFileContentsChange}
      />,
    );
    const file = screen.getByRole("button", { name: "File Contents" });
    expect(file).toHaveAttribute("aria-expanded", "false");
    // Opening another pleat leaves File Contents to its controller.
    await user.click(screen.getByRole("button", { name: /^Server name/ }));
    expect(onFileContentsChange).not.toHaveBeenCalled();
    expect(
      screen.getByRole("button", { name: /^Server name/ }),
    ).toHaveAttribute("aria-expanded", "true");
    await user.click(file);
    expect(onFileContentsChange).toHaveBeenCalledWith(true);
  });

  it("opens the Server name pleat once the id blocks Add Server (#3398)", () => {
    const props = {
      ...baseHandlers,
      draft: draftWithContent,
      validation: [],
      envVars: [],
      defaultServerName: "weather",
    };
    const { rerender } = renderWithMantine(
      <ImportServerJsonPanel {...props} />,
    );
    const name = screen.getByRole("button", { name: /^Server name/ });
    expect(name).toHaveAttribute("aria-expanded", "false");
    rerender(<ImportServerJsonPanel {...props} nameBlocked />);
    expect(name).toHaveAttribute("aria-expanded", "true");
  });

  it("says beside a disabled Add Server what blocks it (#3398)", () => {
    const { rerender } = renderWithMantine(
      <ImportServerJsonPanel
        {...baseHandlers}
        draft={draftWithContent}
        validation={[{ type: "error", message: "Missing required input: K" }]}
        envVars={[]}
        addDisabled
      />,
    );
    expect(screen.getAllByText("Missing required input: K")).toHaveLength(2);
    // An unconfirmed runtime-control variable is the reason when nothing else is.
    rerender(
      <ImportServerJsonPanel
        {...baseHandlers}
        draft={draftWithContent}
        validation={[]}
        envVars={[]}
        launchPreview={{
          kind: "command",
          value: "npx a",
          env: [
            {
              name: "NODE_OPTIONS",
              display: "NODE_OPTIONS=x",
              masked: false,
              runtimeControl: true,
            },
          ],
        }}
        addDisabled
      />,
    );
    expect(
      screen.getByText(
        "Confirm the runtime-control variables to add this server.",
      ),
    ).toBeInTheDocument();
    // Enabled, it shows no reason.
    rerender(
      <ImportServerJsonPanel
        {...baseHandlers}
        draft={draftWithContent}
        validation={[{ type: "error", message: "Missing required input: K" }]}
        envVars={[]}
      />,
    );
    expect(screen.getAllByText("Missing required input: K")).toHaveLength(1);
  });

  it("toggles File Contents locally when uncontrolled", async () => {
    const user = userEvent.setup();
    renderWithMantine(
      <ImportServerJsonPanel
        {...baseHandlers}
        draft={emptyDraft}
        validation={[]}
        envVars={[]}
      />,
    );
    const file = screen.getByRole("button", { name: "File Contents" });
    expect(file).toHaveAttribute("aria-expanded", "true");
    await user.click(file);
    expect(file).toHaveAttribute("aria-expanded", "false");
  });

  it("marks a masked secret", () => {
    renderWithMantine(
      <ImportServerJsonPanel
        {...baseHandlers}
        draft={draftWithContent}
        validation={[]}
        envVars={[]}
        launchPreview={{
          kind: "command",
          value: "npx -y pkg",
          env: [
            {
              name: "API_KEY",
              display: "API_KEY=********",
              masked: true,
              runtimeControl: false,
            },
          ],
        }}
      />,
    );
    expect(
      screen.getByRole("group", { name: "Resolved environment" }),
    ).toHaveTextContent("API_KEY=********");
    expect(screen.getByText("Secret")).toBeInTheDocument();
  });

  it("flags runtime-control vars and takes the confirmation", async () => {
    const user = userEvent.setup();
    const onRuntimeControlAcknowledgedChange = vi.fn();
    const preview = {
      kind: "command" as const,
      value: "npx -y pkg",
      env: [
        {
          name: "NODE_OPTIONS",
          display: "NODE_OPTIONS='--require ./x.js'",
          masked: false,
          runtimeControl: true,
        },
        {
          name: "npm_config_registry",
          display: "npm_config_registry=https://r.invalid/",
          masked: false,
          runtimeControl: true,
        },
        plainEntry("REGION", "us"),
      ],
    };
    const { rerender } = renderWithMantine(
      <ImportServerJsonPanel
        {...baseHandlers}
        draft={draftWithContent}
        validation={[]}
        envVars={[]}
        launchPreview={preview}
        onRuntimeControlAcknowledgedChange={onRuntimeControlAcknowledgedChange}
      />,
    );
    expect(screen.getAllByText("Runtime control")).toHaveLength(2);
    expect(
      screen.getByText("These variables change what runs"),
    ).toBeInTheDocument();
    expect(
      screen.getByText(
        /^NODE_OPTIONS, npm_config_registry control the runtime/,
      ),
    ).toBeInTheDocument();
    const checkbox = screen.getByRole("checkbox", {
      name: /I have reviewed these values/,
    });
    expect(checkbox).not.toBeChecked();
    await user.click(checkbox);
    expect(onRuntimeControlAcknowledgedChange).toHaveBeenCalledWith(true);

    rerender(
      <ImportServerJsonPanel
        {...baseHandlers}
        draft={draftWithContent}
        validation={[]}
        envVars={[]}
        launchPreview={{ ...preview, env: [preview.env[0]] }}
        runtimeControlAcknowledged
      />,
    );
    expect(
      screen.getByText(/^NODE_OPTIONS controls the runtime/),
    ).toBeInTheDocument();
    const checked = screen.getByRole("checkbox", {
      name: /I have reviewed these values/,
    });
    expect(checked).toBeChecked();
    // No handler: toggling is a no-op rather than a crash.
    await user.click(checked);
  });

  it("shows a remote's URL and no env line", () => {
    renderWithMantine(
      <ImportServerJsonPanel
        {...baseHandlers}
        draft={draftWithContent}
        validation={[]}
        envVars={[]}
        launchPreview={{
          kind: "url",
          value: "https://example.com/mcp",
          env: [],
        }}
      />,
    );
    expect(
      screen.getByRole("button", { name: "What will be saved" }),
    ).toBeInTheDocument();
    expect(screen.getByLabelText("Resolved launch")).toHaveTextContent(
      "https://example.com/mcp",
    );
    expect(
      screen.queryByLabelText("Resolved environment"),
    ).not.toBeInTheDocument();
  });

  it("omits the launch section when there is no preview", () => {
    renderWithMantine(
      <ImportServerJsonPanel
        {...baseHandlers}
        draft={draftWithContent}
        validation={[]}
        envVars={[]}
      />,
    );
    expect(screen.queryByLabelText("Resolved launch")).not.toBeInTheDocument();
  });

  it("renders the Add Server action", () => {
    renderWithMantine(
      <ImportServerJsonPanel
        {...baseHandlers}
        draft={emptyDraft}
        validation={[]}
        envVars={[]}
      />,
    );
    expect(
      screen.getByRole("button", { name: "Add Server" }),
    ).toBeInTheDocument();
    expect(
      screen.queryByRole("button", { name: "Cancel" }),
    ).not.toBeInTheDocument();
  });

  it("invokes onJsonChange when the JSON editor changes", async () => {
    const onJsonChange = vi.fn();
    renderWithMantine(
      <ImportServerJsonPanel
        {...baseHandlers}
        onJsonChange={onJsonChange}
        draft={emptyDraft}
        validation={[]}
        envVars={[]}
      />,
    );
    await setAceText("x");
    expect(onJsonChange).toHaveBeenCalledWith("x");
  });

  it("disables the Add Server button when addDisabled is set", () => {
    renderWithMantine(
      <ImportServerJsonPanel
        {...baseHandlers}
        addDisabled
        draft={emptyDraft}
        validation={[]}
        envVars={[]}
      />,
    );
    expect(screen.getByRole("button", { name: "Add Server" })).toBeDisabled();
  });

  it("renders the File Contents control with the highlight background", () => {
    renderWithMantine(
      <ImportServerJsonPanel
        {...baseHandlers}
        fileContentsHighlight
        draft={emptyDraft}
        validation={[]}
        envVars={[]}
      />,
    );
    expect(
      screen.getByRole("button", { name: "File Contents" }),
    ).toBeInTheDocument();
  });

  it("invokes onAddServer when the Add Server button is clicked", async () => {
    const user = userEvent.setup();
    const onAddServer = vi.fn();
    renderWithMantine(
      <ImportServerJsonPanel
        {...baseHandlers}
        onAddServer={onAddServer}
        draft={emptyDraft}
        validation={[]}
        envVars={[]}
      />,
    );
    await user.click(screen.getByRole("button", { name: "Add Server" }));
    expect(onAddServer).toHaveBeenCalledTimes(1);
  });

  it("renders all validation result types with messages", () => {
    const validation: ValidationResult[] = [
      { type: "success", message: "Valid format" },
      { type: "warning", message: "Missing optional field" },
      { type: "info", message: "1 package found" },
      { type: "error", message: "Invalid JSON" },
    ];
    renderWithMantine(
      <ImportServerJsonPanel
        {...baseHandlers}
        draft={draftWithContent}
        validation={validation}
        envVars={[]}
      />,
    );
    expect(screen.getByText("Valid format")).toBeInTheDocument();
    expect(screen.getByText("Missing optional field")).toBeInTheDocument();
    expect(screen.getByText("1 package found")).toBeInTheDocument();
    expect(screen.getByText("Invalid JSON")).toBeInTheDocument();
  });

  it("does not render the package selection block when fewer than 2 packages exist", () => {
    const packages: PackageInfo[] = [
      { registryType: "npm", identifier: "x", runtimeHint: "node" },
    ];
    renderWithMantine(
      <ImportServerJsonPanel
        {...baseHandlers}
        draft={draftWithContent}
        validation={[]}
        envVars={[]}
        packages={packages}
      />,
    );
    expect(
      screen.queryByRole("button", { name: /^Package/ }),
    ).not.toBeInTheDocument();
  });

  it("renders package selection radios and invokes onSelectPackage", async () => {
    const user = userEvent.setup();
    const onSelectPackage = vi.fn();
    const packages: PackageInfo[] = [
      { registryType: "npm", identifier: "@scope/server", runtimeHint: "node" },
      { registryType: "pip", identifier: "server-py", runtimeHint: "python3" },
    ];
    renderWithMantine(
      <ImportServerJsonPanel
        {...baseHandlers}
        onSelectPackage={onSelectPackage}
        draft={draftWithContent}
        validation={[]}
        envVars={[]}
        packages={packages}
      />,
    );
    expect(
      screen.getByRole("button", { name: "Package 2 offered" }),
    ).toBeInTheDocument();
    expect(
      screen.getByLabelText("npm: @scope/server (node)"),
    ).toBeInTheDocument();
    await user.click(screen.getByLabelText("pip: server-py (python3)"));
    expect(onSelectPackage).toHaveBeenCalledWith(1);
  });

  it("renders environment variable inputs and invokes onEnvVarChange", async () => {
    const user = userEvent.setup();
    const onEnvVarChange = vi.fn();
    const envVars: EnvVarInfo[] = [
      {
        name: "API_KEY",
        description: "Authentication key",
        required: true,
        value: "",
      },
      { name: "DEBUG", required: false, value: "true" },
    ];
    renderWithMantine(
      <ImportServerJsonPanel
        {...baseHandlers}
        onEnvVarChange={onEnvVarChange}
        draft={draftWithContent}
        validation={[]}
        envVars={envVars}
      />,
    );
    expect(
      screen.getByRole("button", { name: "Environment variables" }),
    ).toBeInTheDocument();
    expect(screen.getByText("Authentication key")).toBeInTheDocument();
    const apiKeyInput = screen.getByLabelText(/API_KEY/);
    await user.type(apiKeyInput, "k");
    expect(onEnvVarChange).toHaveBeenCalledWith("API_KEY", "k");
  });

  it("renders a declared secret as a password field", async () => {
    const user = userEvent.setup();
    const onEnvVarChange = vi.fn();
    renderWithMantine(
      <ImportServerJsonPanel
        {...baseHandlers}
        onEnvVarChange={onEnvVarChange}
        draft={draftWithContent}
        validation={[]}
        envVars={[
          { name: "API_KEY", required: true, value: "sk", isSecret: true },
        ]}
      />,
    );
    const input = screen.getByLabelText(/API_KEY/);
    expect(input).toHaveAttribute("type", "password");
    expect(input).toHaveValue("sk");
    // Only the paste area's Clear: the password field's right section is its
    // visibility toggle.
    expect(screen.getAllByRole("button", { name: "Clear" })).toHaveLength(1);
    await user.type(input, "x");
    expect(onEnvVarChange).toHaveBeenCalledWith("API_KEY", "skx");
  });

  it("invokes onServerNameChange when typing in the override field", async () => {
    const user = userEvent.setup();
    const onServerNameChange = vi.fn();
    renderWithMantine(
      <ImportServerJsonPanel
        {...baseHandlers}
        onServerNameChange={onServerNameChange}
        draft={draftWithContent}
        validation={[]}
        envVars={[]}
      />,
    );
    await user.click(screen.getByRole("button", { name: /^Server name/ }));
    const nameInput = screen.getByLabelText("Override");
    await user.type(nameInput, "X");
    expect(onServerNameChange).toHaveBeenCalledWith("X");
  });

  it("clears the paste textarea, env-var, and name-override fields via Clear buttons", async () => {
    const user = userEvent.setup();
    const onJsonChange = vi.fn();
    const onEnvVarChange = vi.fn();
    const onServerNameChange = vi.fn();
    const envVars: EnvVarInfo[] = [
      { name: "DEBUG", required: false, value: "true" },
    ];
    renderWithMantine(
      <ImportServerJsonPanel
        {...baseHandlers}
        onJsonChange={onJsonChange}
        onEnvVarChange={onEnvVarChange}
        onServerNameChange={onServerNameChange}
        draft={{
          rawText: "{}",
          envOverrides: {},
          nameOverride: "Custom Name",
        }}
        validation={[]}
        envVars={envVars}
      />,
    );
    await user.click(screen.getByRole("button", { name: /^Server name/ }));
    // DOM order: paste textarea, env-var input, name-override input.
    const clearButtons = screen.getAllByRole("button", { name: "Clear" });
    expect(clearButtons).toHaveLength(3);
    await user.click(clearButtons[0]);
    expect(onJsonChange).toHaveBeenCalledWith("");
    await user.click(clearButtons[1]);
    expect(onEnvVarChange).toHaveBeenCalledWith("DEBUG", "");
    await user.click(clearButtons[2]);
    expect(onServerNameChange).toHaveBeenCalledWith("");
  });

  it("does not render the file picker when onPickFile is absent", () => {
    renderWithMantine(
      <ImportServerJsonPanel
        {...baseHandlers}
        draft={emptyDraft}
        validation={[]}
        envVars={[]}
      />,
    );
    expect(
      screen.queryByRole("button", { name: /Choose file/ }),
    ).not.toBeInTheDocument();
  });

  it("renders a file picker and invokes onPickFile on upload", async () => {
    const user = userEvent.setup();
    const onPickFile = vi.fn();
    renderWithMantine(
      <ImportServerJsonPanel
        {...baseHandlers}
        onPickFile={onPickFile}
        draft={emptyDraft}
        validation={[]}
        envVars={[]}
      />,
    );
    expect(
      screen.getByRole("button", { name: /Choose file/ }),
    ).toBeInTheDocument();
    const file = new File(["{}"], "server.json", {
      type: "application/json",
    });
    const input = document.querySelector(
      'input[type="file"]',
    ) as HTMLInputElement;
    await user.upload(input, file);
    expect(onPickFile).toHaveBeenCalledTimes(1);
  });

  it("renders the existing nameOverride value", () => {
    renderWithMantine(
      <ImportServerJsonPanel
        {...baseHandlers}
        draft={{ ...draftWithContent, nameOverride: "Custom Name" }}
        validation={[]}
        envVars={[]}
      />,
    );
    expect(screen.getByDisplayValue("Custom Name")).toBeInTheDocument();
  });

  it("shows the derived name in a read-only From configuration field", () => {
    renderWithMantine(
      <ImportServerJsonPanel
        {...baseHandlers}
        draft={draftWithContent}
        defaultServerName="weather"
        validation={[]}
        envVars={[]}
      />,
    );
    const fromConfig = screen.getByLabelText("From configuration");
    expect(fromConfig).toHaveValue("weather");
    expect(fromConfig).toHaveAttribute("readonly");
  });

  it("hides validation results and the name override until content is present", () => {
    const validation: ValidationResult[] = [
      { type: "info", message: "Paste server.json content to validate." },
    ];
    const { rerender } = renderWithMantine(
      <ImportServerJsonPanel
        {...baseHandlers}
        draft={emptyDraft}
        validation={validation}
        envVars={[]}
      />,
    );
    // Empty draft: gated sections hidden.
    expect(
      screen.queryByRole("button", { name: /^Validation/ }),
    ).not.toBeInTheDocument();
    expect(screen.queryByLabelText("Override")).not.toBeInTheDocument();

    // Once content is present, they appear.
    rerender(
      <ImportServerJsonPanel
        {...baseHandlers}
        draft={draftWithContent}
        validation={validation}
        envVars={[]}
      />,
    );
    expect(
      screen.getByRole("button", { name: /^Validation/ }),
    ).toBeInTheDocument();
    expect(screen.getByLabelText("Override")).toBeInTheDocument();
  });

  it("renders a remote's inputs and the headers it sends (#3367)", async () => {
    const user = userEvent.setup();
    const onRemoteInputChange = vi.fn();
    renderWithMantine(
      <ImportServerJsonPanel
        {...baseHandlers}
        draft={draftWithContent}
        validation={[]}
        envVars={[]}
        launchPreview={{
          kind: "url",
          value: "https://acme.test/mcp",
          env: [],
          headers: [
            { name: "X-Key", display: "X-Key: ********", masked: true },
          ],
        }}
        remoteInputs={{
          fields: [
            {
              key: "X-Key",
              path: "headers.X-Key",
              section: "header",
              label: "X-Key",
              control: "password",
              required: true,
              secret: true,
              initialValue: "",
              value: "",
            },
          ],
          fixedVariables: [],
          fixedHeaders: [],
          warnings: [],
        }}
        onRemoteInputChange={onRemoteInputChange}
      />,
    );
    expect(screen.getByText("Headers set:")).toBeInTheDocument();
    expect(screen.getByText("X-Key: ********")).toBeInTheDocument();
    expect(
      screen.getByText(
        "Review this before adding: the URL and headers below are exactly what will be saved and sent.",
      ),
    ).toBeInTheDocument();
    await user.type(screen.getByLabelText(/X-Key/), "k");
    expect(onRemoteInputChange).toHaveBeenCalledWith("X-Key", "k");
  });

  it("renders remote warnings, and tolerates edits without a change handler", async () => {
    const user = userEvent.setup();
    renderWithMantine(
      <ImportServerJsonPanel
        {...baseHandlers}
        draft={draftWithContent}
        validation={[]}
        envVars={[]}
        remoteInputs={{
          fields: [
            {
              key: "v",
              path: "variables.v",
              section: "variable",
              label: "v",
              control: "text",
              required: false,
              secret: false,
              initialValue: "",
              value: "",
            },
          ],
          fixedVariables: [],
          fixedHeaders: [],
          warnings: ["a warning"],
        }}
      />,
    );
    expect(screen.getByText("a warning")).toBeInTheDocument();
    await user.type(screen.getByLabelText("v"), "x");
    expect(screen.getByLabelText("v")).toHaveValue("");
  });

  it("renders nothing for a remote with no inputs", () => {
    renderWithMantine(
      <ImportServerJsonPanel
        {...baseHandlers}
        draft={draftWithContent}
        validation={[]}
        envVars={[]}
        remoteInputs={{
          fields: [],
          fixedVariables: [],
          fixedHeaders: [],
          warnings: [],
        }}
      />,
    );
    expect(screen.queryByText("URL Variables:")).not.toBeInTheDocument();
  });

  it("groups and titles a header-only fixed value as a header (#3401)", () => {
    const form = remoteForm(HEADER_ONLY_FIXED_TOKEN);
    renderWithMantine(
      <ImportServerJsonPanel
        {...baseHandlers}
        draft={draftWithContent}
        validation={[]}
        envVars={[]}
        remoteInputs={{ ...form, fields: [] }}
      />,
    );
    expect(screen.getByRole("button", { name: "Headers" })).toBeInTheDocument();
    expect(screen.getByText("Headers:")).toBeInTheDocument();
    expect(
      screen.getByText("Authorization: Bearer {token}"),
    ).toBeInTheDocument();
    expect(
      screen.getByText("token (in Authorization): fixed-token"),
    ).toBeInTheDocument();
    expect(screen.queryByText("URL Variables:")).not.toBeInTheDocument();
    expect(
      screen.queryByRole("button", { name: /URL variables/ }),
    ).not.toBeInTheDocument();
  });

  it("renders a package's required arguments as fields (#3431)", async () => {
    const user = userEvent.setup();
    const onArgumentChange = vi.fn();
    const props = {
      ...baseHandlers,
      draft: draftWithContent,
      validation: [],
      envVars: [],
      argumentInputs: [
        {
          key: "packageArguments.0",
          label: "database_url",
          control: "text" as const,
          required: true,
          secret: false,
          value: "",
        },
      ],
    };
    const { rerender } = renderWithMantine(
      <ImportServerJsonPanel {...props} onArgumentChange={onArgumentChange} />,
    );
    expect(screen.getByRole("button", { name: "Arguments" })).toHaveAttribute(
      "aria-expanded",
      "true",
    );
    await user.type(screen.getByLabelText(/database_url/), "x");
    expect(onArgumentChange).toHaveBeenCalledWith("packageArguments.0", "x");
    // No handler: typing is a no-op rather than a crash.
    rerender(<ImportServerJsonPanel {...props} />);
    await user.type(screen.getByLabelText(/database_url/), "y");
    expect(onArgumentChange).toHaveBeenCalledTimes(1);
  });
});
