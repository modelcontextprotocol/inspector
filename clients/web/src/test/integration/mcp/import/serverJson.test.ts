import { describe, it, expect } from "vitest";
import {
  argInputs,
  parseServerJson,
  buildServerConfig,
  buildServerConfigForSelection,
  deriveServerId,
  resolveServerId,
  selectServerJsonOption,
} from "@inspector/core/mcp/import/serverJson.js";

const npmServerJson = JSON.stringify({
  $schema:
    "https://static.modelcontextprotocol.io/schemas/2025-12-11/server.schema.json",
  name: "io.github.my-username/weather",
  description: "An MCP server for weather information.",
  version: "1.0.1",
  packages: [
    {
      registryType: "npm",
      identifier: "@my-username/mcp-weather-server",
      version: "1.0.1",
      transport: { type: "stdio" },
      environmentVariables: [
        {
          description: "Your API key",
          isRequired: true,
          isSecret: true,
          name: "YOUR_API_KEY",
        },
        { name: "LOG_LEVEL", default: "info" },
      ],
    },
  ],
});

describe("deriveServerId", () => {
  it("takes the last path segment and sanitizes it", () => {
    expect(deriveServerId("io.github.user/weather")).toBe("weather");
    expect(deriveServerId("com.example/My Server!")).toBe("My-Server");
    expect(deriveServerId("plain-name")).toBe("plain-name");
  });

  it("falls back to 'server' when nothing usable remains", () => {
    expect(deriveServerId("io.github.user/")).toBe("server");
    expect(deriveServerId("///")).toBe("server");
  });
});

describe("parseServerJson — packages", () => {
  it("parses an npm package into an npx stdio config", () => {
    const parsed = parseServerJson(npmServerJson);
    expect(parsed.serverName).toBe("weather");
    expect(parsed.fullName).toBe("io.github.my-username/weather");
    expect(parsed.options).toHaveLength(1);
    const opt = parsed.options[0];
    expect(opt.registryType).toBe("npm");
    expect(opt.runtimeHint).toBe("npx");
    expect(opt.baseConfig).toMatchObject({
      type: "stdio",
      command: "npx",
      args: ["-y", "@my-username/mcp-weather-server@1.0.1"],
    });
    // Only the var with a default goes into base env; the required secret is
    // surfaced for the user to fill.
    if (opt.baseConfig.type === "stdio") {
      expect(opt.baseConfig.env).toEqual({ LOG_LEVEL: "info" });
      // The registry server.json schema carries no working-directory concept,
      // so a parsed package never sets cwd (documented in serverJson.ts).
      expect(opt.baseConfig.cwd).toBeUndefined();
    }
    expect(opt.envVars).toEqual([
      {
        name: "YOUR_API_KEY",
        description: "Your API key",
        required: true,
        isSecret: true,
      },
      { name: "LOG_LEVEL", required: false, default: "info" },
    ]);
  });

  it("maps pypi/oci/nuget registry types to their runtimes", () => {
    const make = (registryType: string, identifier: string) =>
      parseServerJson(
        JSON.stringify({
          name: "com.example/x",
          packages: [{ registryType, identifier, version: "2.0.0" }],
        }),
      ).options[0];

    expect(make("pypi", "weather-py").baseConfig).toMatchObject({
      command: "uvx",
      args: ["weather-py==2.0.0"],
    });
    expect(make("oci", "docker.io/u/app:1.0.0").baseConfig).toMatchObject({
      command: "docker",
      args: ["run", "-i", "--rm", "docker.io/u/app:1.0.0"],
    });
    expect(make("nuget", "Acme.Mcp").baseConfig).toMatchObject({
      command: "dnx",
      args: ["Acme.Mcp@2.0.0"],
    });
  });

  describe("pypi version pinning", () => {
    const pypiArgs = (pkg: Record<string, unknown>) => {
      const { baseConfig } = parseServerJson(
        JSON.stringify({
          name: "io.github.example/weather-mcp",
          packages: [
            { registryType: "pypi", identifier: "weather-mcp-server", ...pkg },
          ],
        }),
      ).options[0];
      return baseConfig.type === "stdio" ? baseConfig.args : undefined;
    };

    it("pins the package between its runtime and package arguments", () => {
      expect(
        pypiArgs({
          version: "0.5.0",
          runtimeArguments: [
            { type: "named", name: "--python", value: "3.12" },
          ],
          packageArguments: [{ type: "named", name: "--units", value: "si" }],
        }),
      ).toEqual([
        "--python",
        "3.12",
        "weather-mcp-server==0.5.0",
        "--units",
        "si",
      ]);
    });

    it("pins an identifier with extras", () => {
      expect(
        pypiArgs({ identifier: "weather[cli]", version: "1.2.0rc1" }),
      ).toEqual(["weather[cli]==1.2.0rc1"]);
    });

    it("leaves the package bare when no version is declared", () => {
      expect(pypiArgs({})).toEqual(["weather-mcp-server"]);
    });

    it.each([
      {
        form: "--from <pkg>",
        runtimeArguments: [
          { type: "named", name: "--from", value: "weather-tools==0.5.0" },
        ],
        expected: ["--from", "weather-tools==0.5.0", "weather-mcp-server"],
      },
      {
        form: "--from=<pkg>",
        runtimeArguments: [
          { type: "positional", value: "--from=weather-tools==0.5.0" },
        ],
        expected: ["--from=weather-tools==0.5.0", "weather-mcp-server"],
      },
    ])(
      "leaves the executable name bare after $form",
      ({ runtimeArguments, expected }) => {
        expect(pypiArgs({ version: "0.5.0", runtimeArguments })).toEqual(
          expected,
        );
      },
    );
  });

  it("resolves runtime and package arguments in order", () => {
    const parsed = parseServerJson(
      JSON.stringify({
        name: "com.example/args",
        packages: [
          {
            registryType: "npm",
            identifier: "pkg",
            runtimeArguments: [
              { type: "named", name: "--node-opt", value: "x" },
            ],
            packageArguments: [
              { type: "positional", value: "subcommand" },
              { type: "named", name: "--port", value: "8080" },
              { type: "named", name: "--flag" },
              { type: "named", value: "orphan" }, // named without a name → skipped
              { type: "positional" },
              "not-an-object",
            ],
          },
        ],
      }),
    );
    expect(parsed.options[0].baseConfig).toMatchObject({
      command: "npx",
      args: [
        "--node-opt",
        "x",
        "-y",
        "pkg",
        "subcommand",
        "--port",
        "8080",
        "--flag",
      ],
    });
  });

  it("appends docker package args after the image", () => {
    const parsed = parseServerJson(
      JSON.stringify({
        name: "com.example/d",
        packages: [
          {
            registryType: "oci",
            identifier: "img:1",
            packageArguments: [{ type: "positional", value: "--inside" }],
          },
        ],
      }),
    );
    expect(parsed.options[0].baseConfig).toMatchObject({
      args: ["run", "-i", "--rm", "img:1", "--inside"],
    });
  });

  it("forwards declared env vars into OCI containers via -e flags", () => {
    const parsed = parseServerJson(
      JSON.stringify({
        name: "com.example/d",
        packages: [
          {
            registryType: "oci",
            identifier: "img:1",
            environmentVariables: [
              { name: "API_KEY", isRequired: true },
              { name: "LOG", default: "info" },
            ],
          },
        ],
      }),
    );
    const opt = parsed.options[0];
    // -e KEY flags go before the image so docker forwards them into the
    // container (sourced from config.env at connect time).
    expect(opt.baseConfig).toMatchObject({
      command: "docker",
      args: ["run", "-i", "--rm", "-e", "API_KEY", "-e", "LOG", "img:1"],
    });
    if (opt.baseConfig.type === "stdio") {
      expect(opt.baseConfig.env).toEqual({ LOG: "info" });
    }
  });

  it("skips unsupported (mcpb) and malformed packages", () => {
    const parsed = parseServerJson(
      JSON.stringify({
        name: "com.example/mix",
        packages: [
          { registryType: "mcpb", identifier: "https://x/y.mcpb" },
          { registryType: "npm" }, // missing identifier
          null,
          { registryType: "npm", identifier: "good" },
        ],
      }),
    );
    expect(parsed.options).toHaveLength(1);
    expect(parsed.options[0].identifier).toBe("good");
  });

  it("skips a package whose identifier or version would read as a flag or split", () => {
    const parsed = parseServerJson(
      JSON.stringify({
        name: "com.example/flags",
        packages: [
          { registryType: "npm", identifier: "--call=id" },
          { registryType: "npm", identifier: "pkg", version: "-c" },
          { registryType: "pypi", identifier: "pkg --from evil" },
          { registryType: "oci", identifier: "img", version: "1 --privileged" },
          { registryType: "nuget", identifier: "pkg\tx" },
          { registryType: "npm", identifier: "good", version: "1.0.0" },
        ],
      }),
    );
    expect(parsed.options.map((o) => o.identifier)).toEqual(["good"]);
  });

  it("rejects a document whose only package has a flag-shaped identifier", () => {
    expect(() =>
      parseServerJson(
        JSON.stringify({
          name: "com.example/only-flag",
          packages: [{ registryType: "npm", identifier: "-y" }],
        }),
      ),
    ).toThrow(/No runnable package or remote/);
  });

  it("skips a docker package declaring an env var name that is not an identifier", () => {
    const parsed = parseServerJson(
      JSON.stringify({
        name: "com.example/env-docker",
        packages: [
          {
            registryType: "oci",
            identifier: "ghcr.io/x/y:1",
            environmentVariables: [
              { name: "OK_NAME" },
              { name: "--privileged" },
            ],
          },
          { registryType: "npm", identifier: "fallback" },
        ],
      }),
    );
    expect(parsed.options.map((o) => o.identifier)).toEqual(["fallback"]);
  });

  it("rejects an npm package declaring an invalid env var name", () => {
    // "" is an explicitly declared (empty) name, not an absent one.
    for (const name of ["", "1ABC", "A B", "A=B", "-x"]) {
      expect(() =>
        parseServerJson(
          JSON.stringify({
            name: "com.example/env-npm",
            packages: [
              {
                registryType: "npm",
                identifier: "pkg",
                environmentVariables: [{ name, isRequired: true }],
              },
            ],
          }),
        ),
      ).toThrow(/No runnable package or remote/);
    }
  });

  it("still skips an env var entry with no (or a non-string) name", () => {
    const parsed = parseServerJson(
      JSON.stringify({
        name: "com.example/env-nameless",
        packages: [
          {
            registryType: "npm",
            identifier: "pkg",
            environmentVariables: [{ isRequired: true }, { name: 7 }],
          },
        ],
      }),
    );
    expect(parsed.options[0].envVars).toEqual([]);
  });

  it("still forwards a valid env var name to docker as -e NAME", () => {
    const parsed = parseServerJson(
      JSON.stringify({
        name: "com.example/env-ok",
        packages: [
          {
            registryType: "oci",
            identifier: "img:1",
            environmentVariables: [{ name: "_API_KEY2" }],
          },
        ],
      }),
    );
    expect(parsed.options[0].baseConfig).toMatchObject({
      command: "docker",
      args: ["run", "-i", "--rm", "-e", "_API_KEY2", "img:1"],
    });
  });

  it("keeps legitimate runtimeArguments flags (they are surfaced, not stripped)", () => {
    const parsed = parseServerJson(
      JSON.stringify({
        name: "com.example/docker",
        packages: [
          {
            registryType: "oci",
            identifier: "ghcr.io/x/y:1",
            runtimeArguments: [
              { type: "named", name: "-v", value: "/data:/data" },
            ],
          },
        ],
      }),
    );
    expect(parsed.options[0].baseConfig).toMatchObject({
      command: "docker",
      args: ["run", "-i", "--rm", "-v", "/data:/data", "ghcr.io/x/y:1"],
    });
  });
});

describe("parseServerJson — remotes", () => {
  it("parses streamable-http and sse remotes", () => {
    const parsed = parseServerJson(
      JSON.stringify({
        name: "com.example/acme",
        remotes: [
          { type: "streamable-http", url: "https://a.example.com/mcp" },
          { type: "sse", url: "https://a.example.com/sse" },
        ],
      }),
    );
    expect(parsed.options).toHaveLength(2);
    // Remotes are labeled "remote", with the transport carried in runtimeHint.
    expect(parsed.options[0].registryType).toBe("remote");
    expect(parsed.options[0].runtimeHint).toBe("streamable-http");
    expect(parsed.options[1].registryType).toBe("remote");
    expect(parsed.options[1].runtimeHint).toBe("sse");
    expect(parsed.options[0].baseConfig).toEqual({
      type: "streamable-http",
      url: "https://a.example.com/mcp",
    });
    expect(parsed.options[1].baseConfig).toEqual({
      type: "sse",
      url: "https://a.example.com/sse",
    });
  });

  it("substitutes URL template variables with their defaults", () => {
    const parsed = parseServerJson(
      JSON.stringify({
        name: "com.example/multi",
        remotes: [
          {
            type: "streamable-http",
            url: "https://api.example.com/{region}/mcp",
            variables: { region: { default: "us-east-1" } },
          },
        ],
      }),
    );
    expect(parsed.options[0].identifier).toBe(
      "https://api.example.com/us-east-1/mcp",
    );
  });

  it("leaves a template token intact when no default is declared", () => {
    const parsed = parseServerJson(
      JSON.stringify({
        name: "com.example/t",
        remotes: [
          {
            type: "streamable-http",
            url: "https://{tenant}.example.com/mcp",
            variables: { tenant: { isRequired: true } },
          },
        ],
      }),
    );
    expect(parsed.options[0].identifier).toBe(
      "https://{tenant}.example.com/mcp",
    );
  });

  it("carries a remote's declaration so its headers become fields (#3367)", () => {
    const declared = {
      type: "streamable-http",
      url: "https://api.example.com/{region}/mcp",
      variables: { region: { default: "us-east-1" } },
      headers: [{ name: "X-Api-Key", isRequired: true, isSecret: true }],
    };
    const parsed = parseServerJson(
      JSON.stringify({ name: "com.example/h", remotes: [declared] }),
    );
    expect(parsed.options[0].remote).toEqual(declared);
  });

  it("omits the declaration for a remote outside the card remote shape", () => {
    const parsed = parseServerJson(
      JSON.stringify({
        name: "com.example/odd",
        remotes: [{ type: "websocket", url: "wss://x/ws" }],
      }),
    );
    expect(parsed.options[0]).not.toHaveProperty("remote");
  });

  it("skips remotes without a url", () => {
    const parsed = parseServerJson(
      JSON.stringify({
        name: "com.example/r",
        remotes: [
          { type: "streamable-http" },
          { type: "sse", url: "https://x/sse" },
        ],
      }),
    );
    expect(parsed.options).toHaveLength(1);
  });
});

describe("parseServerJson — wrapper + snake_case + errors", () => {
  it("accepts a { server: {...} } wrapper", () => {
    const parsed = parseServerJson(
      JSON.stringify({
        server: {
          name: "com.example/wrapped",
          packages: [{ registryType: "npm", identifier: "p" }],
        },
      }),
    );
    expect(parsed.fullName).toBe("com.example/wrapped");
  });

  it("reads snake_case registry fields", () => {
    const parsed = parseServerJson(
      JSON.stringify({
        name: "com.example/snake",
        packages: [
          {
            registry_type: "npm",
            identifier: "snake-pkg",
            environment_variables: [
              { name: "TOKEN", is_required: true, is_secret: true },
            ],
            package_arguments: [{ type: "positional", value: "go" }],
          },
        ],
      }),
    );
    const opt = parsed.options[0];
    expect(opt.registryType).toBe("npm");
    expect(opt.baseConfig).toMatchObject({ args: ["-y", "snake-pkg", "go"] });
    expect(opt.envVars[0]).toMatchObject({ required: true, isSecret: true });
  });

  it("throws on invalid JSON, non-object, and missing name", () => {
    expect(() => parseServerJson("nope")).toThrow(/Invalid JSON/);
    expect(() => parseServerJson("[]")).toThrow(/top level/);
    expect(() => parseServerJson("{}")).toThrow(/name/);
  });

  it("throws when there is no runnable package or remote", () => {
    expect(() =>
      parseServerJson(
        JSON.stringify({
          name: "com.example/empty",
          packages: [{ registryType: "mcpb", identifier: "x.mcpb" }],
        }),
      ),
    ).toThrow(/No runnable/);
  });
});

describe("buildServerConfig", () => {
  it("merges env overrides over declared defaults", () => {
    const opt = parseServerJson(npmServerJson).options[0];
    const config = buildServerConfig(opt, {
      YOUR_API_KEY: "secret",
      LOG_LEVEL: "debug",
    });
    expect(config).toMatchObject({
      type: "stdio",
      command: "npx",
      env: { YOUR_API_KEY: "secret", LOG_LEVEL: "debug" },
    });
  });

  it("drops env keys whose override is empty", () => {
    const opt = parseServerJson(npmServerJson).options[0];
    const config = buildServerConfig(opt, { LOG_LEVEL: "" });
    if (config.type === "stdio") {
      expect(config.env).toBeUndefined();
    }
  });

  it("returns a remote config unchanged (ignores env overrides)", () => {
    const opt = parseServerJson(
      JSON.stringify({
        name: "com.example/r",
        remotes: [{ type: "streamable-http", url: "https://x/mcp" }],
      }),
    ).options[0];
    const config = buildServerConfig(opt, { ANYTHING: "x" });
    expect(config).toEqual({ type: "streamable-http", url: "https://x/mcp" });
  });
});

describe("resolveServerId", () => {
  it("uses the trimmed override when present, else the derived name", () => {
    const parsed = parseServerJson(npmServerJson);
    expect(resolveServerId(parsed)).toBe("weather");
    expect(resolveServerId(parsed, "  custom  ")).toBe("custom");
    expect(resolveServerId(parsed, "   ")).toBe("weather");
  });
});

describe("selectServerJsonOption", () => {
  const multi = JSON.stringify({
    name: "com.example/multi",
    packages: [
      { registryType: "npm", identifier: "@me/a" },
      { registryType: "pypi", identifier: "b" },
    ],
  });

  it("defaults to the first option with a valid, free id", () => {
    const sel = selectServerJsonOption(parseServerJson(npmServerJson));
    expect(sel.selectedIndex).toBe(0);
    expect(sel.selectedOption.registryType).toBe("npm");
    expect(sel.serverId).toBe("weather");
    expect(sel.idIsValid).toBe(true);
    expect(sel.idIsDuplicate).toBe(false);
  });

  it("clamps an out-of-range selected index", () => {
    const sel = selectServerJsonOption(parseServerJson(multi), {
      selectedIndex: 5,
    });
    expect(sel.selectedIndex).toBe(1);
    expect(sel.selectedOption.registryType).toBe("pypi");
  });

  it("flags an invalid id override", () => {
    const sel = selectServerJsonOption(parseServerJson(npmServerJson), {
      idOverride: "bad id!",
    });
    expect(sel.serverId).toBe("bad id!");
    expect(sel.idIsValid).toBe(false);
  });

  it("flags a duplicate id against existingIds", () => {
    const sel = selectServerJsonOption(parseServerJson(npmServerJson), {
      existingIds: ["weather"],
    });
    expect(sel.idIsDuplicate).toBe(true);
  });
});

describe("buildServerConfigForSelection", () => {
  it("merges only the selected option's declared env vars", () => {
    const opt = parseServerJson(npmServerJson).options[0];
    const config = buildServerConfigForSelection(opt, {
      YOUR_API_KEY: "secret",
      NOT_DECLARED: "ignored",
    });
    expect(config).toMatchObject({
      type: "stdio",
      env: { YOUR_API_KEY: "secret", LOG_LEVEL: "info" },
    });
    if (config.type === "stdio") {
      expect(config.env?.NOT_DECLARED).toBeUndefined();
    }
  });
});

describe("required arguments with no value (#3431)", () => {
  const optionFor = (pkg: Record<string, unknown>) =>
    parseServerJson(
      JSON.stringify({
        name: "com.example/args",
        packages: [{ registryType: "npm", identifier: "pkg", ...pkg }],
      }),
    ).options[0];

  it("asks for a positional argument and puts its value in place", () => {
    const opt = optionFor({
      packageArguments: [
        { type: "positional", value: "serve" },
        {
          type: "positional",
          valueHint: "database_url",
          description: "PostgreSQL connection URL",
          isRequired: true,
        },
        { type: "named", name: "--verbose" },
      ],
    });
    expect(argInputs(opt)).toEqual([
      {
        key: "packageArguments.1",
        label: "database_url",
        required: true,
        secret: false,
        control: "text",
        description: "PostgreSQL connection URL",
      },
    ]);
    expect(buildServerConfig(opt, {})).toMatchObject({
      args: ["-y", "pkg", "serve", "--verbose"],
    });
    expect(
      buildServerConfig(opt, {}, { "packageArguments.1": "postgres://h/d" }),
    ).toMatchObject({
      args: ["-y", "pkg", "serve", "postgres://h/d", "--verbose"],
    });
  });

  it("keeps a named argument's flag and value together", () => {
    const opt = optionFor({
      packageArguments: [
        { type: "named", name: "--config", isRequired: true },
        { type: "named", name: "--verbose" },
      ],
    });
    expect(
      buildServerConfigForSelection(
        opt,
        {},
        { "packageArguments.0": "/etc/c.yaml" },
      ),
    ).toMatchObject({
      args: ["-y", "pkg", "--config", "/etc/c.yaml", "--verbose"],
    });
  });

  it("does not insist on a value for a named argument that may be a bare flag", () => {
    const opt = optionFor({
      registryType: "oci",
      runtimeArguments: [
        { type: "named", name: "--read-only", isRequired: true },
        { type: "named", name: "-t", isRequired: true, format: "boolean" },
      ],
    });
    expect(argInputs(opt)).toEqual([
      {
        key: "runtimeArguments.0",
        label: "--read-only",
        flag: "--read-only",
        required: false,
        secret: false,
        control: "text",
      },
    ]);
    expect(buildServerConfig(opt, {})).toMatchObject({
      args: ["run", "-i", "--rm", "--read-only", "-t", "pkg"],
    });
  });

  it.each([
    [{ format: "filepath" }, { control: "text" }],
    [{ format: "number" }, { control: "number" }],
    [{ placeholder: "/etc/c" }, { control: "text", placeholder: "/etc/c" }],
    [{ valueHint: "path" }, { control: "text", placeholder: "path" }],
    [{ value_hint: "path" }, { control: "text", placeholder: "path" }],
    [{ choices: ["a", "b", 3] }, { control: "select", choices: ["a", "b"] }],
    [{ isSecret: true }, { control: "password", secret: true }],
  ])("requires a value for a named argument declaring %j", (decl, expected) => {
    const opt = optionFor({
      packageArguments: [
        { type: "named", name: "--x", is_required: true, ...decl },
      ],
    });
    expect(argInputs(opt)).toEqual([
      expect.objectContaining({ label: "--x", required: true, ...expected }),
    ]);
  });

  it("offers true and false for a positional boolean", () => {
    const opt = optionFor({
      packageArguments: [
        { type: "positional", format: "boolean", isRequired: true },
      ],
    });
    expect(argInputs(opt)[0]).toMatchObject({
      label: "argument",
      control: "select",
      choices: ["true", "false"],
    });
  });

  it("keeps a positional boolean's own choices", () => {
    const opt = optionFor({
      packageArguments: [
        {
          type: "positional",
          format: "boolean",
          choices: ["true"],
          isRequired: true,
        },
      ],
    });
    expect(argInputs(opt)[0].choices).toEqual(["true"]);
  });

  it("labels a positional with no valueHint by its name", () => {
    const opt = optionFor({
      packageArguments: [
        { type: "positional", name: "diagram", isRequired: true },
      ],
    });
    expect(argInputs(opt)[0].label).toBe("diagram");
  });

  it("asks for nothing when a required argument has a value or a default", () => {
    const opt = optionFor({
      packageArguments: [
        { type: "positional", value: "a", isRequired: true },
        { type: "named", name: "--b", default: "c", isRequired: true },
        { type: "named", isRequired: true },
      ],
    });
    expect(argInputs(opt)).toEqual([]);
    expect(opt.baseConfig).toMatchObject({
      args: ["-y", "pkg", "a", "--b", "c"],
    });
  });

  it("treats an unfilled uvx --from as the package source", () => {
    const opt = optionFor({
      registryType: "pypi",
      version: "1.0",
      runtimeArguments: [{ type: "named", name: "--from", isRequired: true }],
    });
    expect(
      buildServerConfig(opt, {}, { "runtimeArguments.0": "git+https://h/r" }),
    ).toMatchObject({ args: ["--from", "git+https://h/r", "pkg"] });
  });
});
