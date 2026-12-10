import { describe, it, expect } from "vitest";
import { getTestMcpServerCommand } from "@modelcontextprotocol/inspector-test-server";
import { runCli } from "./helpers/cli-runner.js";
import {
  expectCliSuccess,
  expectCliFailure,
  expectJsonStructure,
  expectOutputContains,
} from "./helpers/assertions.js";

/**
 * Covers the CLI method and option-validation branches that the broader
 * integration suites don't reach, keeping `src/cli.ts` above the per-file
 * coverage gate (#1484). All connect to the bundled stdio test server, whose
 * default config advertises resource templates, prompts, and logging.
 */
describe("CLI method coverage", () => {
  const { command, args } = getTestMcpServerCommand();

  it("lists resource templates", async () => {
    const result = await runCli([
      command,
      ...args,
      "--cli",
      "--method",
      "resources/templates/list",
    ]);

    expectCliSuccess(result);
    const json = expectJsonStructure(result, ["resourceTemplates"]);
    expect(Array.isArray(json.resourceTemplates)).toBe(true);
    expect(json.resourceTemplates.length).toBeGreaterThan(0);
  });

  it("rejects logging/setLevel without a --log-level", async () => {
    const result = await runCli([
      command,
      ...args,
      "--cli",
      "--method",
      "logging/setLevel",
    ]);

    expectCliFailure(result);
    expectOutputContains(result, "Log level is required");
  });

  it("treats args before a `--` separator as the server target", async () => {
    const result = await runCli([
      command,
      ...args,
      "--",
      "--method",
      "tools/list",
    ]);

    expectCliSuccess(result);
    const json = expectJsonStructure(result, ["tools"]);
    expect(Array.isArray(json.tools)).toBe(true);
  });

  it("rejects unsupported and stream methods before connecting", async () => {
    const unknown = await runCli([
      command,
      ...args,
      "--cli",
      "--method",
      "definitely/not-a-real-method",
    ]);
    expectCliFailure(unknown);
    expectOutputContains(unknown, "Unsupported method");
    expectOutputContains(unknown, "definitely/not-a-real-method");

    // Long-lived / stream methods are rejected by the CLI method allowlist.
    const tail = await runCli([
      command,
      ...args,
      "--cli",
      "--method",
      "logging/tail",
    ]);
    expectCliFailure(tail);
    expectOutputContains(tail, "Unsupported method");
    expectOutputContains(tail, "logging/tail");
  });

  // #3133: the method-specific flag checks (#3073) ran first, so a flag the
  // unsupported method happens to read on its streaming twin was named as the
  // mistake ("--uri … has no effect with --method resources/subscribe").
  it.each([
    ["resources/subscribe", "--uri", "file:///x"],
    ["events/stream", "--event-name", "x"],
    ["nope/nope", "--tool-name", "x"],
  ])(
    "reports %s as unsupported even with %s given",
    async (method, flag, value) => {
      const result = await runCli([
        command,
        ...args,
        "--cli",
        "--method",
        method,
        flag,
        value,
      ]);
      expectCliFailure(result);
      expectOutputContains(result, `Unsupported method: ${method}`);
      expect(result.stderr).not.toContain("applies only to");
    },
  );

  it("still refuses a method flag beside --list-stored-auth, whatever --method says", async () => {
    // --list-stored-auth runs no method, so --method is ignored there and the
    // flag is what gets refused — the order fix leaves that path alone.
    const result = await runCli([
      "--list-stored-auth",
      "--method",
      "nope/nope",
      "--uri",
      "file:///x",
    ]);
    expectCliFailure(result);
    expectOutputContains(
      result,
      "--uri cannot be combined with --list-stored-auth",
    );
  });

  it("rejects bad methods before --use-stored-auth network work", async () => {
    // No oauth.json / refresh — must fail on allowlist, not no_stored_token.
    const result = await runCli([
      "--method",
      "logging/tail",
      "--use-stored-auth",
      "--server-url",
      "https://example.com/mcp",
    ]);
    expectCliFailure(result);
    expectOutputContains(result, "Unsupported method");
    expect(result.stderr).not.toMatch(/No stored OAuth token/);
  });

  it("rejects an invalid --transport value before connecting", async () => {
    const result = await runCli([
      command,
      ...args,
      "--cli",
      "--method",
      "tools/list",
      "--transport",
      "carrier-pigeon",
    ]);

    expectCliFailure(result);
    expectOutputContains(result, "Invalid transport type");
  });

  it("surfaces a commander usage error (missing option argument) as a failure", async () => {
    // `--method` with no value makes commander call its own error-exit path;
    // exitOverride re-throws it (exitCode !== 0) so the in-process runner can
    // catch it instead of the worker being torn down.
    const result = await runCli([command, ...args, "--method"]);

    expectCliFailure(result);
    expectOutputContains(result, "argument missing");
  });
});
