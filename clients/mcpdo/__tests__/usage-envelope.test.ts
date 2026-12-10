import { describe, it, expect, afterAll, beforeAll } from "vitest";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { getTestMcpServerCommand } from "@modelcontextprotocol/inspector-test-server";
import { runMcp } from "./helpers/mcp-runner.js";
import {
  createSampleTestConfig,
  deleteConfigFile,
} from "../../cli/__tests__/helpers/fixtures.js";
import { expectCliSuccess } from "../../cli/__tests__/helpers/assertions.js";
import { resolveDaemonScriptPath } from "../src/daemon/ensure.js";
import { removeDaemonDir, stopDaemonIn } from "./helpers/daemon-endpoint.js";

/**
 * mcpdo's half of #3138: every refusal of the command line itself carries
 * envelope `code: "usage"`, the same code the one-shot CLI reports for the
 * same mistake (the two share `core/cli/`). One case per refusal path, so a
 * new plain `throw new Error(...)` on a usage path cannot quietly revert it to
 * the `error` catch-all.
 */

type Envelope = { error: { code: string; message: string } };

function envelopeOf(stderr: string): Envelope {
  const lines = stderr.trim().split("\n");
  return JSON.parse(lines[lines.length - 1]!) as Envelope;
}

const { command, args } = getTestMcpServerCommand();

/**
 * Outer budget for a daemon-backed case: strictly above the runner's own
 * 20s, so a stalled command fails in the runner (which restores stdout,
 * stderr and the environment) rather than in Vitest first (Copilot, #3177).
 */
const LIVE_RUNNER_TIMEOUT_MS = 20_000;
const LIVE_CASE_TIMEOUT_MS = 30_000;

describe("mcpdo command-line refusals carry code usage (#3138)", () => {
  // Refused while parsing, before any daemon or connection is involved.
  const parseTime: Array<[string, string[], string]> = [
    ["--format", ["connections/list", "--format", "xml"], "--format must be"],
    [
      "--transport",
      ["connect", "--transport", "carrier-pigeon", command, ...args],
      "Invalid transport type",
    ],
    [
      "--connect-timeout",
      ["connect", "--connect-timeout", "-1", command, ...args],
      "--connect-timeout must be",
    ],
    [
      "--era",
      ["connect", "--era", "future", command, ...args],
      "Invalid --era",
    ],
    [
      "--elicit",
      ["connect", "--elicit", "loud", command, ...args],
      "Invalid --elicit",
    ],
    [
      "-e without =",
      ["connect", "-e", "NOVALUE", command, ...args],
      "Invalid parameter format",
    ],
    [
      "--header without a colon",
      ["connect", "--header", "nocolon", "http://127.0.0.1:1/mcp"],
      "Invalid header format",
    ],
    [
      "a malformed server URL",
      ["connect", "--transport", "http", "http://["],
      "Invalid server URL",
    ],
    [
      "unknown option",
      ["connections/list", "--no-such-flag"],
      "unknown option",
    ],
  ];

  it.each(parseTime)("%s", async (_label, argv, fragment) => {
    const result = await runMcp(argv);
    expect(result.exitCode).toBe(1);
    const { error } = envelopeOf(result.stderr);
    expect(error.message).toContain(fragment);
    expect(error.code).toBe("usage");
  });

  describe("over a live connection", () => {
    let storageDir: string;
    let configPath: string;
    let env: Record<string, string>;

    beforeAll(async () => {
      expect(fs.existsSync(resolveDaemonScriptPath())).toBe(true);
      configPath = createSampleTestConfig();
      storageDir = fs.mkdtempSync(path.join(os.tmpdir(), "mcpdo-3138-"));
      env = {
        MCP_STORAGE_DIR: storageDir,
        MCP_INSPECTOR_DAEMON_DIR: storageDir,
        MCP_ALLOW_DEFAULT_CONNECTION: "1",
      };
      const connected = await runMcp(
        ["connect", "test-stdio", "--config", configPath, "--format", "json"],
        { env, timeout: LIVE_RUNNER_TIMEOUT_MS },
      );
      expectCliSuccess(connected);
    }, LIVE_CASE_TIMEOUT_MS);

    afterAll(async () => {
      await stopDaemonIn(storageDir);
      await removeDaemonDir(storageDir);
      deleteConfigFile(configPath);
    });

    const connected: Array<[string, string[], string]> = [
      [
        "--tool-arg without =",
        ["tools/call", "--tool-name", "echo", "--tool-arg", "novalue"],
        "Invalid parameter format",
      ],
      [
        "--tool-args-json not JSON",
        ["tools/call", "--tool-name", "echo", "--tool-args-json", "nope"],
        "--tool-args-json is not valid JSON",
      ],
      [
        "--tool-args-json not an object",
        ["tools/call", "--tool-name", "echo", "--tool-args-json", "[1]"],
        "--tool-args-json must be a JSON object",
      ],
      [
        "--tool-args-json non-finite number",
        [
          "tools/call",
          "--tool-name",
          "echo",
          "--tool-args-json",
          '{"n":1e400}',
        ],
        "has no JSON representation",
      ],
      [
        "--tool-args-json imprecise integer",
        [
          "tools/call",
          "--tool-name",
          "echo",
          "--tool-args-json",
          '{"n":12345678901234567890}',
        ],
        "Invalid --tool-args-json",
      ],
      [
        "inline JSON not JSON",
        ["tools/call", "echo", "{nope"],
        "Invalid JSON tool arguments",
      ],
      [
        "inline JSON not an object",
        ["tools/call", "echo", "[1]"],
        "Inline JSON tool arguments must be a JSON object",
      ],
      [
        "inline JSON with a second argument",
        ["tools/call", "echo", '{"a":1}', "b:=2"],
        "only one argument is allowed",
      ],
      [
        "key:=value pair without :=",
        ["tools/call", "echo", "message"],
        "Use key:=value pairs",
      ],
      [
        "key:=value pair without a key",
        ["tools/call", "echo", ":=x"],
        "missing key before :=",
      ],
      [
        "mixed argument styles",
        ["tools/call", "echo", "message:=hi", "--tool-arg", "a=1"],
        "Tool arguments must use one style",
      ],
      [
        "--metadata without =",
        ["tools/list", "--metadata", "novalue"],
        "Invalid parameter format",
      ],
      [
        "--metadata imprecise integer",
        ["tools/list", "--metadata", "n=12345678901234567890"],
        'Invalid value for "n"',
      ],
      // run-method's own refusals, which the daemon relays (Copilot, #3177).
      [
        "roots/set without --roots-json",
        ["roots/set"],
        "roots/set requires --roots-json",
      ],
      [
        "roots/set with a non-array",
        ["roots/set", "--roots-json", "{}"],
        "--roots-json is invalid",
      ],
      [
        "tasks/update without a task id",
        ["tasks/update"],
        "Task id is required",
      ],
      [
        "tasks/update without --input-responses",
        ["tasks/update", "t1"],
        "tasks/update requires --input-responses",
      ],
      [
        "tasks/update with a non-object",
        ["tasks/update", "t1", "--input-responses", "[1]"],
        "--input-responses is invalid",
      ],
      [
        "--log-level",
        ["logging/setLevel", "--log-level", "loud"],
        "Invalid log level",
      ],
      [
        "--prompt-args without =",
        ["prompts/get", "p", "--prompt-args", "novalue"],
        "Invalid parameter format",
      ],
    ];

    it.each(connected)(
      "%s",
      async (_label, argv, fragment) => {
        const result = await runMcp(argv, {
          env,
          timeout: LIVE_RUNNER_TIMEOUT_MS,
        });
        expect(result.exitCode).toBe(1);
        const { error } = envelopeOf(result.stderr);
        expect(error.message).toContain(fragment);
        expect(error.code).toBe("usage");
      },
      LIVE_CASE_TIMEOUT_MS,
    );

    // Server selection, through the shared core/mcp/node/servers.ts.
    const selection: Array<[string, () => string[], string]> = [
      [
        "an unknown server name",
        () => ["connect", "ghost", "--config", configPath],
        "not found",
      ],
      [
        "--catalog with --config",
        () => ["servers/list", "--catalog", configPath, "--config", configPath],
        "--catalog",
      ],
    ];

    it.each(selection)(
      "%s",
      async (_label, argv, fragment) => {
        const result = await runMcp(argv(), {
          env,
          timeout: LIVE_RUNNER_TIMEOUT_MS,
        });
        expect(result.exitCode).toBe(1);
        const { error } = envelopeOf(result.stderr);
        expect(error.message).toContain(fragment);
        expect(error.code).toBe("usage");
      },
      LIVE_CASE_TIMEOUT_MS,
    );
  });
});
