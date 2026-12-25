import { describe, it, expect } from "vitest";
import {
  maskSecretValues,
  remoteForm,
  resolveRemoteImport,
  secretHeaderNames,
  secretValueForms,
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
      fixedVariables: [],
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
      displayUrl: "https://host.test/eu-west/mcp",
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
      // The URL's own variable is invalid, so the template is shown.
      displayUrl: "https://host.test/{region}/mcp",
    });
  });
});

describe("review fixes (#3379)", () => {
  it("masks a secret input even when it declares choices", () => {
    const [field] = remoteForm({
      type: "streamable-http",
      url: "https://host.test/mcp",
      headers: [{ name: "X-Key", isSecret: true, choices: ["alpha", "beta"] }],
    }).fields;
    expect(field).toMatchObject({ control: "password", secret: true });
  });

  it("shows a fixed variable read-only and resolves it, never the default", () => {
    const remote: ServerCardRemote = {
      type: "streamable-http",
      url: "https://host.test/{env}/mcp",
      variables: { env: { value: "prod", default: "staging" } },
      headers: [
        {
          name: "Authorization",
          value: "Bearer {token}",
          variables: { token: { value: "fixed-token" } },
        },
      ],
    };
    const form = remoteForm(remote);
    expect(form.fields).toEqual([]);
    expect(form.fixedVariables).toEqual([
      { name: "env", value: "prod", section: "variable" },
      {
        name: "token (in Authorization)",
        value: "fixed-token",
        section: "header",
      },
    ]);
    const resolution = resolveRemoteImport(remote, {});
    expect(resolution).toMatchObject({
      ok: true,
      config: { url: "https://host.test/prod/mcp" },
    });
  });

  it("places a fixed remote-level variable by what references it (#3401)", () => {
    const remote: ServerCardRemote = {
      type: "streamable-http",
      url: "https://host.test/{env}/mcp",
      variables: {
        env: { value: "prod" },
        token: { value: "fixed-token" },
        unused: { value: "spare" },
      },
      headers: [
        { name: "X-Client", isRequired: false },
        { name: "Authorization", value: "Bearer {token}" },
      ],
    };
    expect(remoteForm(remote).fixedVariables).toEqual([
      { name: "env", value: "prod", section: "variable" },
      { name: "token", value: "fixed-token", section: "header" },
      { name: "unused", value: "spare", section: "variable" },
    ]);
    expect(
      remoteForm({ ...remote, headers: undefined }).fixedVariables.map(
        (fixed) => fixed.section,
      ),
    ).toEqual(["variable", "variable", "variable"]);
  });

  it("starts a boolean with no default as false, so a required one resolves", () => {
    const remote: ServerCardRemote = {
      type: "streamable-http",
      url: "https://host.test/mcp",
      headers: [{ name: "X-Debug", format: "boolean", isRequired: true }],
    };
    const [field] = remoteForm(remote).fields;
    expect(field.initialValue).toBe("false");
    expect(resolveRemoteImport(remote, { "X-Debug": "false" })).toMatchObject({
      ok: true,
      headers: { "X-Debug": "false" },
    });
  });

  it("masks entered and defaulted secret URL variables in the display URL only", () => {
    const remote: ServerCardRemote = {
      type: "streamable-http",
      url: "https://host.test/{tenant}/{token}/{key}/{pub}",
      variables: {
        tenant: { default: "acme" },
        token: { isSecret: true, isRequired: true },
        key: { isSecret: true, default: "d3f", choices: ["d3f", "x9"] },
        pub: { isSecret: true, value: "published" },
        unused: { isSecret: true },
      },
    };
    const resolution = resolveRemoteImport(remote, { token: "s3 cr/t" });
    expect(resolution).toMatchObject({
      ok: true,
      config: {
        url: "https://host.test/acme/s3%20cr/t/d3f/published",
      },
      displayUrl: "https://host.test/acme/********/********/published",
    });
  });

  it("marks a fixed header secret when it references a secret declared elsewhere", () => {
    const remote: ServerCardRemote = {
      type: "streamable-http",
      url: "https://host.test/{token}/mcp",
      variables: { token: { isSecret: true } },
      headers: [
        { name: "Authorization", value: "Bearer {token}" },
        { name: "X-Plain", value: "static" },
      ],
    };
    expect([...secretHeaderNames(remote)]).toEqual(["Authorization"]);
  });

  it("redacts entered secrets from a resolver error", () => {
    const remote: ServerCardRemote = {
      type: "streamable-http",
      url: "https://{tenant}/mcp",
      variables: { tenant: { isSecret: true, isRequired: true } },
    };
    const resolution = resolveRemoteImport(remote, { tenant: "my secret" });
    expect(resolution.ok).toBe(false);
    if (resolution.ok) return;
    expect(resolution.message).not.toContain("my secret");
    expect(resolution.message).not.toContain("my%20secret");
  });

  it("shows the template when the masked display cannot resolve", () => {
    const remote: ServerCardRemote = {
      type: "streamable-http",
      url: "{endpoint}/mcp",
      variables: { endpoint: { isSecret: true, isRequired: true } },
    };
    const resolution = resolveRemoteImport(remote, {
      endpoint: "https://host.test/private",
    });
    expect(resolution).toMatchObject({
      ok: true,
      config: { url: "https://host.test/private/mcp" },
      displayUrl: "{endpoint}/mcp",
    });
  });

  it("masks a URL reference to a secret declared only on a header", () => {
    const remote: ServerCardRemote = {
      type: "streamable-http",
      url: "https://host.test/{token}/mcp",
      headers: [
        {
          name: "Authorization",
          value: "Bearer {token}",
          variables: { token: { isSecret: true, isRequired: true } },
        },
        { name: "X-Api-Key", isRequired: true },
      ],
    };
    const resolution = resolveRemoteImport(remote, {
      token: "t0ken",
      "X-Api-Key": "k",
    });
    expect(resolution).toMatchObject({
      ok: true,
      config: { url: "https://host.test/t0ken/mcp" },
      displayUrl: "https://host.test/********/mcp",
    });
  });

  it("gives a key declared twice one field, secret if either declaration is", () => {
    const remote: ServerCardRemote = {
      type: "streamable-http",
      url: "https://host.test/{token}/mcp",
      variables: { token: { isSecret: true } },
      headers: [
        {
          name: "Authorization",
          value: "Bearer {token}",
          variables: { token: { isRequired: true } },
        },
        {
          name: "X-Echo",
          value: "{plain}",
          variables: { plain: {} },
        },
      ],
    };
    const fields = remoteForm(remote).fields;
    expect(
      fields.map(({ key, control, secret, required }) => ({
        key,
        control,
        secret,
        required,
      })),
    ).toEqual([
      { key: "token", control: "password", secret: true, required: true },
      { key: "plain", control: "text", secret: false, required: false },
    ]);
  });

  it("masks a promptable header that shares its name with a secret key", () => {
    const remote: ServerCardRemote = {
      type: "streamable-http",
      url: "https://host.test/{token}/mcp",
      variables: { token: { isSecret: true } },
      headers: [{ name: "token" }, { name: "X-Plain" }],
    };
    expect([...secretHeaderNames(remote)]).toEqual(["token"]);
  });
});

describe("review fixes (#3391)", () => {
  it("masks an entered override of a fixed secret URL variable", () => {
    // The URL fixes `token`, but a header's nested variable of the same key is
    // promptable, and an entered value overrides the fixed one (one flat
    // namespace, entered values first), so it is no longer public.
    const remote: ServerCardRemote = {
      type: "streamable-http",
      url: "https://host.test/mcp?t={token}",
      variables: { token: { isSecret: true, value: "published" } },
      headers: [
        {
          name: "Authorization",
          value: "Bearer {token}",
          variables: { token: { isRequired: true } },
        },
      ],
    };
    const field = remoteForm(remote).fields.find((f) => f.key === "token");
    expect(field?.control).toBe("password");
    const result = resolveRemoteImport(remote, { token: "s3cret" });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.config.url).toBe("https://host.test/mcp?t=s3cret");
    expect(result.displayUrl).not.toContain("s3cret");
    expect(result.displayUrl).toBe("https://host.test/mcp?t=********");
  });

  it("masks a defaulted secret in the URL shown while a header is missing", () => {
    const remote: ServerCardRemote = {
      type: "streamable-http",
      url: "https://host.test/mcp?key={key}",
      variables: { key: { isSecret: true, default: "doc-secret" } },
      headers: [{ name: "X-Tenant", isRequired: true }],
    };
    const result = resolveRemoteImport(remote, {});
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.missing).toEqual(["X-Tenant"]);
    expect(result.displayUrl).toBe("https://host.test/mcp?key=********");
  });

  it("still shows a fixed secret URL variable nobody overrides", () => {
    const remote: ServerCardRemote = {
      type: "streamable-http",
      url: "https://host.test/mcp?t={token}",
      variables: { token: { isSecret: true, value: "published" } },
    };
    const result = resolveRemoteImport(remote, {});
    expect(result.ok && result.displayUrl).toBe(
      "https://host.test/mcp?t=published",
    );
  });
});

describe("secretValueForms (#3394)", () => {
  const remote: ServerCardRemote = {
    type: "streamable-http",
    url: "https://mcp.example.com/{tenant}/{token}",
    variables: {
      tenant: {},
      token: { isSecret: true, default: "fallback" },
      pinned: { isSecret: true, value: "published" },
    },
    headers: [
      { name: "X-Api-Key", isSecret: true },
      {
        name: "Authorization",
        value: "Bearer {bearer}",
        variables: { bearer: { isSecret: true, default: "anon" } },
      },
    ],
  };

  it("lists entered secret values with their encoded forms, longest first", () => {
    const forms = secretValueForms(remote, {
      tenant: "acme",
      token: "a b/c",
      "X-Api-Key": "k1",
    });
    expect(forms).toEqual([
      "a%20b%2Fc",
      "a%20b/c",
      "a+b%2Fc",
      "a b/c",
      "anon",
      "k1",
    ]);
  });

  it("includes the text the resolved URL holds for a secret", () => {
    const forms = secretValueForms(remote, { tenant: "acme", token: "a b[c]" });
    expect(forms).toContain("a%20b[c]");
  });

  it("reads each occurrence when a secret appears in two URL components", () => {
    const twice: ServerCardRemote = {
      type: "streamable-http",
      url: "https://mcp.example.com/{t}/x?q={t}",
      variables: { t: { isSecret: true } },
    };
    const forms = secretValueForms(twice, { t: "a'b" });
    // A path keeps `'`, a query percent-encodes it.
    expect(forms).toEqual(expect.arrayContaining(["a'b", "a%27b"]));
  });

  it("keeps every default when two declarations of a key differ", () => {
    const repeated: ServerCardRemote = {
      type: "streamable-http",
      url: "https://mcp.example.com/mcp",
      headers: [
        {
          name: "X-One",
          value: "{token}",
          variables: { token: { isSecret: true, default: "one-secret" } },
        },
        {
          name: "X-Two",
          value: "{token}",
          variables: { token: { isSecret: true, default: "two-secret" } },
        },
      ],
    };
    expect(secretValueForms(repeated, {})).toEqual(
      expect.arrayContaining(["one-secret", "two-secret"]),
    );
  });

  it("masks the resolved URL whole when a secret supplies the endpoint", () => {
    const endpoint: ServerCardRemote = {
      type: "streamable-http",
      url: "{token}/mcp",
      variables: { token: { isSecret: true } },
    };
    expect(
      secretValueForms(endpoint, { token: "https://EXAMPLE.com/a b[c]" }),
    ).toContain("https://example.com/a%20b[c]/mcp");
  });

  it("includes how query redaction re-serializes an encoded secret", () => {
    const query: ServerCardRemote = {
      type: "streamable-http",
      url: "https://mcp.example.com/mcp?key={token}",
      variables: { token: { isSecret: true } },
    };
    expect(secretValueForms(query, { token: "a%20b" })).toContain("a+b");
  });

  it.each([
    ["a Punycode host", "https://pré{token}.example/mcp", "bücher"],
    [
      "a normalized path",
      "https://mcp.example.com/one/two/three/{token}",
      "../../../a b[c]",
    ],
  ])(
    "masks the resolved URL whole when %s moves the text around a secret",
    (_, url, token) => {
      const remote: ServerCardRemote = {
        type: "streamable-http",
        url,
        variables: { token: { isSecret: true } },
      };
      const forms = secretValueForms(remote, { token });
      const resolved = resolveRemoteImport(remote, { token });
      const href = resolved.ok ? resolved.config.url : "unresolved";
      expect(forms).toContain(href);
    },
  );

  it("masks the URL whole, query-redacted too, when a secret adds query structure", () => {
    const remote: ServerCardRemote = {
      type: "streamable-http",
      url: "https://mcp.example.com/mcp?note={token}",
      variables: { token: { isSecret: true } },
    };
    const text = maskSecretValues(
      "https://mcp.example.com/mcp?note=s3cr3t&code=%5BREDACTED%5D",
      secretValueForms(remote, { token: "s3cr3t&code=abc" }),
    );
    expect(text).not.toContain("s3cr3t");
  });

  it("adds no resolved form when the URL does not resolve", () => {
    const broken: ServerCardRemote = {
      type: "streamable-http",
      url: "{token}",
      variables: { token: { isSecret: true } },
    };
    expect(secretValueForms(broken, { token: "zz" })).toEqual(["zz"]);
  });

  it("falls back to a secret's default, and leaves fixed and public values out", () => {
    const forms = secretValueForms(remote, { tenant: "acme" });
    expect(forms).toContain("fallback");
    expect(forms).not.toContain("published");
    expect(forms).not.toContain("acme");
  });

  it("includes a fixed value an entered one overrides", () => {
    expect(secretValueForms(remote, { pinned: "mine" })).toContain("mine");
  });

  it("masks every form in text", () => {
    expect(
      maskSecretValues(
        "https://mcp.example.com/acme/a%20b%2Fc and a b/c",
        secretValueForms(remote, { token: "a b/c" }),
      ),
    ).toBe("https://mcp.example.com/acme/******** and ********");
  });
});
