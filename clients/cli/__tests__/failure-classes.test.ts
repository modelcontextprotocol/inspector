import { describe, it, expect, afterAll } from "vitest";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { runCli } from "./helpers/cli-runner.js";
import { getTestMcpServerCommand } from "@modelcontextprotocol/inspector-test-server";

/**
 * The failure classes #3070 split out of the catch-all, end to end through the
 * CLI: each used to exit `1` (the usage code) or `4` (retryable), which left a
 * CI job unable to tell a misconfigured job from a server that said no, a
 * server that never came up, or a network fault worth retrying.
 */

type Envelope = {
  error: { code: string; message: string; jsonRpcCode?: number };
};

function envelopeOf(stderr: string): Envelope {
  const lines = stderr.trim().split("\n");
  return JSON.parse(lines[lines.length - 1]!) as Envelope;
}

describe("CLI failure classes (#3070)", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "cli-3070-"));
  afterAll(() => fs.rmSync(dir, { recursive: true, force: true }));

  it("exits 5 with server_error and the JSON-RPC code for an unknown prompt", async () => {
    const { command, args } = getTestMcpServerCommand();
    const result = await runCli([
      command,
      ...args,
      "--cli",
      "--method",
      "prompts/get",
      "--prompt-name",
      "no_such_prompt",
    ]);
    expect(result.exitCode).toBe(5);
    const { error } = envelopeOf(result.stderr);
    expect(error.code).toBe("server_error");
    expect(error.jsonRpcCode).toBe(-32602);
  });

  it("exits 14 with server_exited for a stdio command that does not exist", async () => {
    const result = await runCli([
      "inspector-no-such-binary-3070",
      "--cli",
      "--method",
      "tools/list",
    ]);
    expect(result.exitCode).toBe(14);
    expect(envelopeOf(result.stderr).error.code).toBe("server_exited");
  });

  it("exits 14 with server_exited for a stdio server that exits on startup", async () => {
    // A script file rather than `node -e`: `-e` is the CLI's own env flag.
    const script = path.join(dir, "exit3.mjs");
    fs.writeFileSync(script, "process.exit(3);\n");
    const result = await runCli([
      process.execPath,
      script,
      "--cli",
      "--quiet",
      "--method",
      "tools/list",
    ]);
    expect(result.exitCode).toBe(14);
    expect(envelopeOf(result.stderr).error.code).toBe("server_exited");
  });

  it("refuses an unsupported URL scheme as a usage error, not as unreachable", async () => {
    const result = await runCli([
      "--cli",
      "--server-url",
      "ftp://x/mcp",
      "--method",
      "tools/list",
    ]);
    expect(result.exitCode).toBe(1);
    const { error } = envelopeOf(result.stderr);
    expect(error.code).toBe("error");
    expect(error.message).toMatch(/Unsupported server URL scheme: ftp:/);
  });
});
