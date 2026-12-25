import { describe, it, expect, vi } from "vitest";
import userEvent from "@testing-library/user-event";
import { renderWithMantine, screen } from "../../../test/renderWithMantine";
import { RemoteInputFields, type RemoteFieldView } from "./RemoteInputFields";

function field(over: Partial<RemoteFieldView>): RemoteFieldView {
  return {
    key: "k",
    path: "variables.k",
    section: "variable",
    label: "k",
    control: "text",
    required: false,
    secret: false,
    initialValue: "",
    value: "",
    ...over,
  };
}

const FIELDS: RemoteFieldView[] = [
  field({
    key: "region",
    label: "region",
    control: "select",
    required: true,
    choices: ["us-east", "eu-west"],
    value: "us-east",
    description: "Data residency region",
  }),
  field({
    key: "tenant",
    label: "X-Tenant",
    path: "headers.X-Tenant",
    section: "header",
    placeholder: "e.g. acme-prod",
  }),
  field({
    key: "key",
    label: "X-Api-Key",
    path: "headers.X-Api-Key",
    section: "header",
    control: "password",
    secret: true,
  }),
  field({
    key: "retries",
    label: "X-Retries",
    path: "headers.X-Retries",
    section: "header",
    control: "number",
    value: "3",
  }),
  field({
    key: "debug",
    label: "X-Debug",
    path: "headers.X-Debug",
    section: "header",
    control: "boolean",
    value: "true",
  }),
];

function renderFields(onChange = vi.fn()) {
  renderWithMantine(
    <RemoteInputFields
      fields={FIELDS}
      fixedVariables={[]}
      fixedHeaders={[{ name: "X-Client", value: "inspector" }]}
      warnings={["X-Cert is declared as a file path"]}
      onChange={onChange}
    />,
  );
  return onChange;
}

describe("RemoteInputFields", () => {
  it("groups fields into URL variables and headers, with fixed headers read-only", () => {
    renderFields();
    expect(screen.getByText("URL Variables:")).toBeInTheDocument();
    expect(screen.getByText("Headers:")).toBeInTheDocument();
    expect(screen.getByText("X-Client: inspector")).toBeInTheDocument();
    expect(screen.getByText("(fixed by the card)")).toBeInTheDocument();
    expect(
      screen.getByText("X-Cert is declared as a file path"),
    ).toBeInTheDocument();
    expect(screen.getByText("Data residency region")).toBeInTheDocument();
  });

  it("reports text, secret and number edits by key", async () => {
    const user = userEvent.setup();
    const onChange = renderFields();
    await user.type(screen.getByLabelText("X-Tenant"), "a");
    expect(onChange).toHaveBeenLastCalledWith("tenant", "a");
    await user.type(screen.getByLabelText("X-Api-Key"), "s");
    expect(onChange).toHaveBeenLastCalledWith("key", "s");
    await user.type(screen.getByLabelText("X-Retries"), "4");
    expect(onChange).toHaveBeenLastCalledWith("retries", "34");
  });

  it("reports a switch as true or false", async () => {
    const user = userEvent.setup();
    const onChange = renderFields();
    await user.click(screen.getByLabelText("X-Debug"));
    expect(onChange).toHaveBeenLastCalledWith("debug", "false");
  });

  it("restricts a select to its choices", async () => {
    const user = userEvent.setup();
    const onChange = renderFields();
    await user.click(screen.getByRole("textbox", { name: /region/ }));
    await user.click(screen.getByRole("option", { name: "eu-west" }));
    expect(onChange).toHaveBeenLastCalledWith("region", "eu-west");
  });

  it("shows an empty select as unselected, and a select without choices as empty", () => {
    renderWithMantine(
      <RemoteInputFields
        fields={[field({ key: "v", label: "v", control: "select" })]}
        fixedVariables={[]}
        fixedHeaders={[]}
        warnings={[]}
        onChange={vi.fn()}
      />,
    );
    expect(screen.getByRole("textbox", { name: "v" })).toHaveValue("");
    expect(screen.queryByText("Headers:")).not.toBeInTheDocument();
  });

  it("renders a headers section for fixed headers alone", () => {
    renderWithMantine(
      <RemoteInputFields
        fields={[]}
        fixedVariables={[]}
        fixedHeaders={[{ name: "X-Fixed", value: "1" }]}
        warnings={[]}
        onChange={vi.fn()}
      />,
    );
    expect(screen.getByText("Headers:")).toBeInTheDocument();
    expect(screen.queryByText("URL Variables:")).not.toBeInTheDocument();
  });

  it("renders a URL variables section for fixed variables alone", () => {
    renderWithMantine(
      <RemoteInputFields
        fields={[]}
        fixedVariables={[{ name: "env", value: "prod", section: "variable" }]}
        fixedHeaders={[]}
        warnings={[]}
        onChange={vi.fn()}
      />,
    );
    expect(screen.getByText("URL Variables:")).toBeInTheDocument();
    expect(screen.getByText("env: prod")).toBeInTheDocument();
    expect(screen.queryByText("Headers:")).not.toBeInTheDocument();
  });

  it("lists a fixed variable only a header uses with the headers (#3401)", () => {
    renderWithMantine(
      <RemoteInputFields
        fields={[]}
        fixedVariables={[
          { name: "token", value: "fixed-token", section: "header" },
        ]}
        fixedHeaders={[]}
        warnings={[]}
        onChange={vi.fn()}
      />,
    );
    expect(screen.getByText("Headers:")).toBeInTheDocument();
    expect(screen.getByText("token: fixed-token")).toBeInTheDocument();
    expect(screen.queryByText("URL Variables:")).not.toBeInTheDocument();
  });
});
