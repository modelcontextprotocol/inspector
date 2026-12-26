/**
 * What `tools/call` puts on the wire when an argument conflicts with the
 * tool's `inputSchema` (#3328): the value the caller typed, never one the
 * client derived from it. Asserted on the requests the server recorded, since
 * the server's own validation rejects most of these calls.
 */
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it, expect } from "vitest";
import { z } from "zod";
import {
  createTestServerHttp,
  createTestServerInfo,
} from "@modelcontextprotocol/inspector-test-server";
import { runCli } from "./helpers/cli-runner.js";

const TOOL = "echo_typed";

/** The `arguments` of every `tools/call` one CLI run sent. */
async function sentArguments(...flags: string[]): Promise<unknown[]> {
  const server = createTestServerHttp({
    serverInfo: createTestServerInfo("verbatim-args", "1.0.0"),
    tools: [
      {
        name: TOOL,
        description: "Accepts typed arguments",
        inputSchema: {
          count: z.number().int().optional(),
          enabled: z.boolean().optional(),
          limit: z.number().int().nullable().optional(),
        },
        handler: async () => ({
          content: [{ type: "text" as const, text: "ok" }],
        }),
      },
    ],
  });
  try {
    await server.start();
    await runCli([
      server.url,
      "--cli",
      "--transport",
      "http",
      "--method",
      "tools/call",
      ...flags,
    ]);
    return server
      .getRecordedRequests()
      .filter((r) => r.method === "tools/call")
      .map((r) => r.params?.arguments);
  } finally {
    await server.stop();
  }
}

const callTool = (...flags: string[]) =>
  sentArguments("--tool-name", TOOL, ...flags);

describe("tools/call sends typed arguments verbatim (#3328)", () => {
  it.each([
    { count: "01", enabled: "yes" },
    { count: "abc" },
    { limit: "abc" },
    // Past 2^53: retyping it as a number would change the last digit.
    { count: "9007199254740993" },
    { count: 3, enabled: true, limit: null },
  ])("--tool-args-json %j", async (args) => {
    expect(await callTool("--tool-args-json", JSON.stringify(args))).toEqual([
      args,
    ]);
  });

  it.each([
    ["limit=abc", { limit: "abc" }],
    ['limit="9007199254740993"', { limit: "9007199254740993" }],
    ["limit=5", { limit: 5 }],
    ["limit=null", { limit: null }],
  ])("--tool-arg %s on a nullable integer", async (pair, args) => {
    expect(await callTool("--tool-arg", pair)).toEqual([args]);
  });

  it("--load, for flag arguments and --load-args-file rows", async () => {
    const dir = mkdtempSync(join(tmpdir(), "verbatim-args-"));
    try {
      const rows = join(dir, "rows.ndjson");
      writeFileSync(rows, '{"limit":"abc"}\n');
      expect(
        await callTool(
          "--tool-args-json",
          '{"count":"01"}',
          "--load",
          "--load-requests",
          "1",
          "--load-args-file",
          rows,
        ),
      ).toEqual([{ count: "01", limit: "abc" }]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("--load-scenario step args", async () => {
    const dir = mkdtempSync(join(tmpdir(), "verbatim-args-"));
    try {
      const scenario = join(dir, "scenario.json");
      writeFileSync(
        scenario,
        JSON.stringify([
          {
            method: "tools/call",
            tool: TOOL,
            args: { count: "01", enabled: "yes" },
          },
        ]),
      );
      expect(
        await sentArguments(
          "--load",
          "--load-requests",
          "1",
          "--load-scenario",
          scenario,
        ),
      ).toEqual([{ count: "01", enabled: "yes" }]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
