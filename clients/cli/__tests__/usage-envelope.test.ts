import { describe, it, expect, afterAll } from "vitest";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { runCli } from "./helpers/cli-runner.js";
import { createSampleTestConfig } from "./helpers/fixtures.js";
import { getTestMcpServerCommand } from "@modelcontextprotocol/inspector-test-server";
import {
  classifyError,
  CliExitCodeError,
  EXIT_CODES,
  UsageError,
  USAGE_ERROR_CODE,
} from "@inspector/core/cli/error-handler.js";

/**
 * Every refusal of the command line itself carries envelope `code: "usage"`
 * (#3138), whichever flag spelled the mistake. Before, a refused `--tool-arg`
 * said `usage` while the same mistake through `--tool-args-json`,
 * `--metadata` or a bad flag value said `error`, the catch-all for failures
 * nobody expected — so a caller branching on `code` had to know both
 * spellings for one failure class.
 *
 * One case per refusal path, so a new plain `throw new Error(...)` on a usage
 * path cannot quietly revert it to `error`.
 */

type Envelope = { error: { code: string; message: string } };

function envelopeOf(stderr: string): Envelope {
  const lines = stderr.trim().split("\n");
  return JSON.parse(lines[lines.length - 1]!) as Envelope;
}

const server = getTestMcpServerCommand();
const target = [server.command, ...server.args];

describe("UsageError (#3138)", () => {
  it("is a CliExitCodeError with exit 1 and code usage", () => {
    const cause = new Error("inner");
    const err = new UsageError("bad flag", { cause });
    expect(err).toBeInstanceOf(CliExitCodeError);
    expect(err.name).toBe("UsageError");
    expect(err.cause).toBe(cause);
    const { exitCode, envelope } = classifyError(err);
    expect(exitCode).toBe(EXIT_CODES.USAGE);
    expect(envelope.code).toBe(USAGE_ERROR_CODE);
    expect(envelope.message).toBe("bad flag");
  });

  it("leaves an unexpected failure on the error catch-all", () => {
    const { exitCode, envelope } = classifyError(new Error("kaboom"));
    expect(exitCode).toBe(EXIT_CODES.USAGE);
    expect(envelope.code).toBe("error");
  });
});

describe("one-shot CLI command-line refusals carry code usage (#3138)", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "cli-3138-"));
  afterAll(() => fs.rmSync(dir, { recursive: true, force: true }));
  const catalog = path.join(dir, "mcp.json");
  // Two entries (test-stdio, test-http), so a run that names none is ambiguous.
  const twoServers = createSampleTestConfig();
  afterAll(() => fs.rmSync(twoServers, { force: true }));

  // [label, argv, a fragment of the expected message]
  const cases: Array<[string, string[], string]> = [
    // Commander's own parse errors.
    ["unknown option", ["--cli", "--method"], "argument missing"],
    // Malformed or wrongly typed tool arguments, through every spelling.
    [
      "--tool-arg without =",
      [
        ...target,
        "--method",
        "tools/call",
        "--tool-name",
        "x",
        "--tool-arg",
        "novalue",
      ],
      "Invalid parameter format",
    ],
    [
      "--tool-args-json not JSON",
      [
        ...target,
        "--method",
        "tools/call",
        "--tool-name",
        "x",
        "--tool-args-json",
        "nope",
      ],
      "--tool-args-json is not valid JSON",
    ],
    [
      "--tool-args-json not an object",
      [
        ...target,
        "--method",
        "tools/call",
        "--tool-name",
        "x",
        "--tool-args-json",
        "[1]",
      ],
      "--tool-args-json must be a JSON object",
    ],
    [
      "--tool-args-json non-finite number",
      [
        ...target,
        "--method",
        "tools/call",
        "--tool-name",
        "x",
        "--tool-args-json",
        '{"n":1e400}',
      ],
      "numbers must be finite",
    ],
    [
      "--tool-args-json imprecise integer",
      [
        ...target,
        "--method",
        "tools/call",
        "--tool-name",
        "x",
        "--tool-args-json",
        '{"n":12345678901234567890}',
      ],
      "Invalid --tool-args-json",
    ],
    [
      "--tool-args-json with --tool-arg",
      [
        ...target,
        "--method",
        "tools/call",
        "--tool-name",
        "x",
        "--tool-arg",
        "a=1",
        "--tool-args-json",
        "{}",
      ],
      "cannot be combined with --tool-arg",
    ],
    [
      "--metadata without =",
      [...target, "--method", "tools/list", "--metadata", "novalue"],
      "Invalid parameter format",
    ],
    [
      "--metadata non-finite number",
      [...target, "--method", "tools/list", "--metadata", "n=1e400"],
      "numbers must be finite",
    ],
    [
      "--metadata imprecise integer",
      [
        ...target,
        "--method",
        "tools/list",
        "--metadata",
        "n=12345678901234567890",
      ],
      'Invalid value for "n"',
    ],
    [
      "--prompt-args without =",
      [
        ...target,
        "--method",
        "prompts/get",
        "--prompt-name",
        "p",
        "--prompt-args",
        "novalue",
      ],
      "Invalid parameter format",
    ],
    [
      "-e without =",
      [...target, "--method", "tools/list", "-e", "NOVALUE"],
      "Invalid parameter format",
    ],
    [
      "--header without a colon",
      [
        "--cli",
        "--server-url",
        "http://127.0.0.1:1/mcp",
        "--method",
        "tools/list",
        "--header",
        "nocolon",
      ],
      "Invalid header format",
    ],
    // Bad flag values.
    [
      "--log-level",
      [...target, "--method", "logging/setLevel", "--log-level", "loud"],
      "Invalid log level",
    ],
    [
      "--transport",
      [...target, "--method", "tools/list", "--transport", "carrier-pigeon"],
      "Invalid transport type",
    ],
    [
      "--protocol-era",
      [...target, "--method", "tools/list", "--protocol-era", "future"],
      "Invalid protocol era",
    ],
    [
      "--connect-timeout",
      [...target, "--method", "tools/list", "--connect-timeout", "-1"],
      "--connect-timeout must be",
    ],
    [
      "--max-response-size",
      [...target, "--method", "tools/list", "--max-response-size", "0"],
      "--max-response-size must be",
    ],
    [
      "--format",
      [...target, "--method", "tools/list", "--format", "xml"],
      "--format must be",
    ],
    [
      "--wait-for-auth",
      [...target, "--method", "tools/list", "--wait-for-auth", "0"],
      "--wait-for-auth must be",
    ],
    [
      "--output-format",
      [...target, "--method", "tools/list", "--output-format", "yaml"],
      "--output-format must be",
    ],
    ["--completion", ["--cli", "--completion", "tcsh"], "Invalid shell"],
    [
      "--skill-catalog-max-skills",
      [
        ...target,
        "--method",
        "skills/list",
        "--verify",
        "--skill-catalog-max-skills",
        "0",
      ],
      "Invalid --skill-catalog-max-skills",
    ],
    [
      "--load-concurrency",
      [
        ...target,
        "--method",
        "tools/call",
        "--tool-name",
        "x",
        "--load",
        "--load-concurrency",
        "1.5",
      ],
      "--load-concurrency must be a positive integer",
    ],
    [
      "--load-rate",
      [
        ...target,
        "--method",
        "tools/call",
        "--tool-name",
        "x",
        "--load",
        "--load-rate",
        "0",
      ],
      "--load-rate must be a positive number",
    ],
    [
      "--load-max-error-rate",
      [
        ...target,
        "--method",
        "tools/call",
        "--tool-name",
        "x",
        "--load",
        "--load-max-error-rate",
        "2",
      ],
      "must be a number from 0 to 1",
    ],
    [
      "--load-max-regression",
      [
        ...target,
        "--method",
        "tools/call",
        "--tool-name",
        "x",
        "--load",
        "--load-max-regression",
        "-5",
      ],
      "--load-max-regression must be",
    ],
    [
      "--load-step-by",
      [
        ...target,
        "--method",
        "tools/call",
        "--tool-name",
        "x",
        "--load",
        "--load-step-by",
        "speed",
      ],
      "--load-step-by must be",
    ],
    [
      "--load-steps",
      [
        ...target,
        "--method",
        "tools/call",
        "--tool-name",
        "x",
        "--load",
        "--load-steps",
        "a,b",
      ],
      "--load-steps must be",
    ],
    [
      "--load-ramp",
      [
        ...target,
        "--method",
        "tools/call",
        "--tool-name",
        "x",
        "--load",
        "--load-ramp",
        "1:2",
      ],
      "--load-ramp must be",
    ],
    [
      "unsupported server URL scheme",
      ["--cli", "--server-url", "ftp://x/mcp", "--method", "tools/list"],
      "Unsupported server URL scheme",
    ],
    // Missing required flags.
    ["no --method", [...target], "Method is required"],
    [
      "--print-handoff without --server-url",
      ["--cli", "--print-handoff"],
      "--print-handoff requires --server-url",
    ],
    [
      "--output-format without --output",
      [...target, "--method", "tools/list", "--output-format", "json"],
      "--output-format requires --output",
    ],
    [
      "--require-digests without --verify",
      [...target, "--method", "skills/list", "--require-digests"],
      "--require-digests requires --verify",
    ],
    [
      "servers/show without --server",
      ["--cli", "--catalog", catalog, "--method", "servers/show"],
      "servers/show requires --server",
    ],
    [
      "servers/add without --server",
      [
        "--cli",
        "--catalog",
        catalog,
        "--method",
        "servers/add",
        "--server-url",
        "http://x/mcp",
      ],
      "servers/add requires --server",
    ],
    [
      "servers/edit of an unknown server",
      [
        "--cli",
        "--catalog",
        catalog,
        "--method",
        "servers/edit",
        "--server",
        "ghost",
        "--rename",
        "x",
      ],
      "not found in catalog",
    ],
    // Unknown or conflicting flags.
    [
      "method flag on the wrong method",
      [...target, "--method", "tools/list", "--cursor", "abc"],
      "--cursor applies only to",
    ],
    [
      "--relogin with --stored-auth-only",
      [...target, "--method", "tools/list", "--relogin", "--stored-auth-only"],
      "--relogin cannot be combined",
    ],
    [
      "--strict off tools/list",
      [...target, "--method", "resources/list", "--strict"],
      "--strict requires --method tools/list",
    ],
    [
      "--app-info on the wrong method",
      [...target, "--method", "resources/list", "--app-info"],
      "--app-info requires --method tools/call",
    ],
    [
      "positional target with --server-url",
      [
        "--cli",
        "node",
        "--server-url",
        "http://x/mcp",
        "--method",
        "tools/list",
      ],
      "Cannot combine a positional target",
    ],
    [
      "--output with --app-info",
      [
        ...target,
        "--method",
        "tools/list",
        "--app-info",
        "--output",
        path.join(dir, "out.json"),
      ],
      "--output cannot be combined",
    ],
  ];

  it.each(cases)("%s", async (_label, argv, fragment) => {
    const result = await runCli(argv);
    expect(result.exitCode).toBe(1);
    const { error } = envelopeOf(result.stderr);
    expect(error.message).toContain(fragment);
    expect(error.code).toBe("usage");
  });

  // Server selection and the OAuth callback, which read their flags after
  // the method checks (Copilot, #3177).
  const selection: Array<[string, () => string[], string]> = [
    [
      "an unknown --server",
      () => [
        "--cli",
        "--config",
        twoServers,
        "--server",
        "ghost",
        "--method",
        "tools/list",
      ],
      "not found",
    ],
    [
      "several servers and no --server",
      () => ["--cli", "--config", twoServers, "--method", "tools/list"],
      "Multiple servers found",
    ],
    [
      "--catalog with --config",
      () => [
        "--cli",
        "--catalog",
        catalog,
        "--config",
        twoServers,
        "--method",
        "tools/list",
      ],
      "--catalog",
    ],
    [
      "a malformed --server-url",
      () => ["--cli", "--server-url", "http://[", "--method", "tools/list"],
      "Invalid server URL",
    ],
    [
      "a malformed --server-url with an explicit --transport",
      () => [
        "--cli",
        "--server-url",
        "http://[",
        "--transport",
        "http",
        "--method",
        "tools/list",
      ],
      "Invalid server URL",
    ],
    [
      "a malformed --callback-url",
      () => [
        ...target,
        "--method",
        "tools/list",
        "--callback-url",
        "not-a-valid-url",
      ],
      "callback",
    ],
  ];

  it("leaves a malformed --server-url out of the message, token and all", async () => {
    const result = await runCli([
      "--cli",
      "--server-url",
      "https//example.com/mcp?access_token=secret",
      "--method",
      "tools/list",
    ]);
    expect(result.exitCode).toBe(1);
    const { error } = envelopeOf(result.stderr);
    expect(error.code).toBe("usage");
    expect(error.message).toContain("Invalid server URL");
    expect(result.stderr).not.toContain("secret");
  });

  it.each(selection)("%s", async (_label, argv, fragment) => {
    const result = await runCli(argv());
    expect(result.exitCode).toBe(1);
    const { error } = envelopeOf(result.stderr);
    expect(error.message.toLowerCase()).toContain(fragment.toLowerCase());
    expect(error.code).toBe("usage");
  });

  // A refusal that already has a more specific code keeps it.
  it("keeps load_flag_conflict on a conflicting --load flag", async () => {
    const result = await runCli([
      ...target,
      "--method",
      "tools/call",
      "--tool-name",
      "x",
      "--load",
      "--load-steps",
      "1,2",
      "--load-ramp",
      "1:2:3",
    ]);
    expect(result.exitCode).toBe(1);
    const { error } = envelopeOf(result.stderr);
    expect(error.message).toContain("--load-steps cannot be combined");
    expect(error.code).toBe("load_flag_conflict");
  });

  // Checked once connected, by the method runner itself.
  const connected: Array<[string, string[], string]> = [
    [
      "tools/call without --tool-name",
      ["--method", "tools/call"],
      "Use --tool-name to specify the tool name.",
    ],
    [
      "resources/read without --uri",
      ["--method", "resources/read"],
      "URI is required",
    ],
    [
      "prompts/get without --prompt-name",
      ["--method", "prompts/get"],
      "Prompt name is required",
    ],
    ["an unsupported method", ["--method", "nope/nope"], "Unsupported method"],
  ];

  it.each(connected)("%s", async (_label, argv, fragment) => {
    const result = await runCli([...target, ...argv]);
    expect(result.exitCode).toBe(1);
    const { error } = envelopeOf(result.stderr);
    expect(error.message).toContain(fragment);
    expect(error.code).toBe("usage");
  });
});
