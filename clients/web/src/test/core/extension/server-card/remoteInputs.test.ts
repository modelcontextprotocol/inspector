import { describe, it, expect } from "vitest";
import {
  remoteForm,
  resolveRemoteImport,
  secretHeaderNames,
} from "@inspector/core/extension/server-card/remoteInputs.js";
import type { ServerCardRemote } from "@inspector/core/extension/server-card/sdkShim.js";

const REMOTE: ServerCardRemote = {
  type: "streamable-http",
  url: "https://host.test/{region}/mcp",
  variables: {
    region: {
      description: "Data residency region",
      isRequired: true,
      choices: ["us-east", "eu-west"],
      default: "us-east",
    },
  },
  headers: [
    {
      name: "X-Tenant",
      isRequired: true,
      placeholder: "e.g. acme-prod",
    },
    { name: "X-Api-Key", isRequired: true, isSecret: true },
    { name: "X-Client", value: "inspector" },
    {
      name: "Authorization",
      value: "Bearer {token}",
      variables: { token: { isRequired: true, isSecret: true } },
    },
    { name: "X-Retries", format: "number", default: "3" },
    { name: "X-Debug", format: "boolean" },
    { name: "X-Cert", format: "filepath" },
  ],
};

describe("remoteForm", () => {
  it("maps each promptable input to the control its declaration asks for", () => {
    const form = remoteForm(REMOTE);
    expect(
      form.fields.map((field) => [field.key, field.section, field.control]),
    ).toEqual([
      ["region", "variable", "select"],
      ["X-Tenant", "header", "text"],
      ["X-Api-Key", "header", "password"],
      ["token", "header", "password"],
      ["X-Retries", "header", "number"],
      ["X-Debug", "header", "boolean"],
      ["X-Cert", "header", "text"],
    ]);
  });

  it("carries the declaration's help, placeholder, choices and default", () => {
    const [region, tenant] = remoteForm(REMOTE).fields;
    expect(region).toMatchObject({
      label: "region",
      required: true,
      description: "Data residency region",
      choices: ["us-east", "eu-west"],
      initialValue: "us-east",
    });
    expect(tenant).toMatchObject({
      placeholder: "e.g. acme-prod",
      initialValue: "",
    });
    expect(tenant).not.toHaveProperty("choices");
    expect(tenant).not.toHaveProperty("description");
  });

  it("labels a header's nested variable with its header", () => {
    const token = remoteForm(REMOTE).fields.find(
      (field) => field.key === "token",
    );
    expect(token?.label).toBe("token (in Authorization)");
    expect(token?.secret).toBe(true);
  });

  it("lists fixed headers read-only, with their templates", () => {
    expect(remoteForm(REMOTE).fixedHeaders).toEqual([
      { name: "X-Client", value: "inspector" },
      { name: "Authorization", value: "Bearer {token}" },
    ]);
  });

  it("warns about a file-path header, which has no file to read", () => {
    expect(remoteForm(REMOTE).warnings).toEqual([
      expect.stringContaining("X-Cert is declared as a file path"),
    ]);
  });

  it("treats empty choices as a plain field", () => {
    const form = remoteForm({
      type: "sse",
      url: "https://host.test/{v}",
      variables: { v: { choices: [] } },
    });
    expect(form.fields[0]?.control).toBe("text");
    expect(form.fields[0]).not.toHaveProperty("choices");
  });

  it("gives a remote with no inputs an empty form", () => {
    expect(remoteForm({ type: "sse", url: "https://host.test/sse" })).toEqual({
      fields: [],
      fixedHeaders: [],
      warnings: [],
    });
  });
});

describe("secretHeaderNames", () => {
  it("names secret headers and fixed headers fed by a secret variable", () => {
    expect([...secretHeaderNames(REMOTE)]).toEqual([
      "X-Api-Key",
      "Authorization",
    ]);
  });

  it("is empty for a remote without headers", () => {
    expect(secretHeaderNames({ type: "sse", url: "https://h.test" }).size).toBe(
      0,
    );
  });
});

describe("resolveRemoteImport", () => {
  it("resolves the URL and headers from the entered values", () => {
    const resolution = resolveRemoteImport(REMOTE, {
      region: "eu-west",
      "X-Tenant": "acme",
      "X-Api-Key": "k-123",
      token: "t-456",
      "X-Debug": "",
    });
    expect(resolution).toEqual({
      ok: true,
      config: {
        type: "streamable-http",
        url: "https://host.test/eu-west/mcp",
      },
      headers: {
        "X-Tenant": "acme",
        "X-Api-Key": "k-123",
        "X-Client": "inspector",
        Authorization: "Bearer t-456",
        "X-Retries": "3",
      },
    });
  });

  it("treats an empty value as not entered, so required inputs are reported", () => {
    const resolution = resolveRemoteImport(REMOTE, {
      region: "us-east",
      "X-Tenant": "",
    });
    expect(resolution).toMatchObject({
      ok: false,
      missing: ["X-Tenant", "X-Api-Key", "token"],
    });
  });

  it("reports an invalid choice without a missing list", () => {
    const resolution = resolveRemoteImport(REMOTE, { region: "mars" });
    expect(resolution).toEqual({
      ok: false,
      missing: [],
      message: expect.stringContaining("must be one of"),
    });
  });
});
