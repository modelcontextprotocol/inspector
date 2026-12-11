import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { emitResult, collectAppInfo } from "../src/cli.js";
import { CliExitCodeError } from "@inspector/core/cli/error-handler.js";
import type { InspectorClient } from "@inspector/core/mcp/index.js";
import { partialMock } from "@inspector/core/__tests__/partialMock.js";

/**
 * Direct unit coverage for the two output-side branches that the end-to-end
 * CLI tests can't reach with the default stdio fixture: a tool that returns
 * `isError:true` (exit 5), and a UI-resource read that fails during an
 * `--app-info` probe (`resourceError`). Both functions are exported from
 * `cli.ts` purely for this test, mirroring the `withConnectTimeout` pattern.
 */
describe("emitResult", () => {
  let stdout: string;
  let originalWrite: typeof process.stdout.write;

  beforeEach(() => {
    stdout = "";
    originalWrite = process.stdout.write;
    process.stdout.write = ((chunk: unknown, ...rest: unknown[]): boolean => {
      stdout += typeof chunk === "string" ? chunk : String(chunk);
      const cb = rest.find((r) => typeof r === "function") as
        | (() => void)
        | undefined;
      cb?.();
      return true;
    }) as typeof process.stdout.write;
  });

  afterEach(() => {
    process.stdout.write = originalWrite;
  });

  it("uses a default appInfo shell when --app-info has no collected info", async () => {
    const promise = emitResult(undefined as never, undefined, {
      appInfo: true,
      toolName: "missing-app",
      format: "text",
    });
    await expect(promise).rejects.toBeInstanceOf(CliExitCodeError);
    await promise.catch((e: CliExitCodeError) => {
      expect(e.exitCode).toBe(2);
    });
    expect(JSON.parse(stdout.trim())).toMatchObject({
      hasApp: false,
      toolName: "missing-app",
    });
  });

  it("throws TOOL_ERROR (code:tool_is_error) when the result has isError:true", async () => {
    const promise = emitResult({ isError: true }, undefined, {
      toolName: "boom",
    });
    await expect(promise).rejects.toBeInstanceOf(CliExitCodeError);
    await promise.catch((e: CliExitCodeError) => {
      expect(e.exitCode).toBe(5);
      expect(e.envelope?.code).toBe("tool_is_error");
    });
    // The payload is still printed before the throw.
    expect(stdout).toContain("isError");
  });

  it("does not throw for a successful result (text mode)", async () => {
    await expect(
      emitResult({ ok: true }, undefined, { format: "text" }),
    ).resolves.toBeUndefined();
    expect(JSON.parse(stdout.trim())).toEqual({ ok: true });
  });

  it("wraps result + appInfo under a json envelope", async () => {
    await emitResult(
      { value: 1 },
      { hasApp: true, toolName: "t", resourceUri: "ui://x" },
      { format: "json" },
    );
    expect(JSON.parse(stdout.trim())).toEqual({
      result: { value: 1 },
      appInfo: { hasApp: true, toolName: "t", resourceUri: "ui://x" },
    });
  });
});

/**
 * `--output` in text mode confirms the write with a status line on stderr,
 * which `-q` must suppress like every other status line (#2614).
 */
describe("emitResult --output status line", () => {
  let dir: string;
  let stderr: string;
  let originalWrite: typeof process.stderr.write;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "inspector-cli-emit-"));
    stderr = "";
    originalWrite = process.stderr.write;
    process.stderr.write = ((chunk: unknown, ...rest: unknown[]): boolean => {
      stderr += typeof chunk === "string" ? chunk : String(chunk);
      const cb = rest.find((r) => typeof r === "function") as
        | (() => void)
        | undefined;
      cb?.();
      return true;
    }) as typeof process.stderr.write;
  });

  afterEach(() => {
    process.stderr.write = originalWrite;
    rmSync(dir, { recursive: true, force: true });
  });

  it("prints the Wrote line to stderr without -q", async () => {
    const path = join(dir, "out.json");
    await emitResult({ ok: true }, undefined, {
      method: "tools/call",
      format: "text",
      output: path,
    });
    expect(stderr).toMatch(/^Wrote \d+ bytes \(json\) to .*out\.json\n$/);
    expect(JSON.parse(readFileSync(path, "utf8"))).toEqual({ ok: true });
  });

  it("suppresses the Wrote line under -q but still writes the file", async () => {
    const path = join(dir, "out.json");
    await emitResult({ ok: true }, undefined, {
      method: "tools/call",
      format: "text",
      output: path,
      quiet: true,
    });
    expect(stderr).toBe("");
    expect(JSON.parse(readFileSync(path, "utf8"))).toEqual({ ok: true });
  });
});

describe("collectAppInfo", () => {
  it("returns base info for a non-App tool without reading a resource", async () => {
    const client = partialMock<Pick<InspectorClient, "readResource">>({
      readResource: vi.fn(),
    });
    const info = await collectAppInfo(
      client,
      { name: "plain", inputSchema: { type: "object" as const } },
      undefined,
    );
    expect(info).toEqual({ hasApp: false, toolName: "plain" });
    expect(
      (client.readResource as ReturnType<typeof vi.fn>).mock.calls.length,
    ).toBe(0);
  });

  it("captures resourceError when the UI resource read fails", async () => {
    const client = partialMock<Pick<InspectorClient, "readResource">>({
      readResource: vi.fn().mockRejectedValue(new Error("unreadable")),
    });
    const tool = {
      name: "app",
      inputSchema: { type: "object" as const },
      _meta: { ui: { resourceUri: "ui://app/widget.html" } },
    };
    const info = await collectAppInfo(client, tool, undefined);
    expect(info.hasApp).toBe(true);
    expect(info.resourceUri).toBe("ui://app/widget.html");
    expect(info.resourceError).toBe("unreadable");
  });

  it("stringifies a non-Error rejection into resourceError", async () => {
    const client = partialMock<Pick<InspectorClient, "readResource">>({
      readResource: vi.fn().mockRejectedValue("string failure"),
    });
    const tool = {
      name: "app",
      inputSchema: { type: "object" as const },
      _meta: { ui: { resourceUri: "ui://app/widget.html" } },
    };
    const info = await collectAppInfo(client, tool, undefined);
    expect(info.resourceError).toBe("string failure");
  });

  it("stringifies a non-Error throw from extractAppInfo", async () => {
    const extract = await import("@inspector/core/mcp/apps.js");
    const spy = vi
      .spyOn(extract, "extractAppInfo")
      .mockImplementationOnce(() => {
        throw "boom-string";
      });
    try {
      const info = await collectAppInfo(
        { readResource: vi.fn() } as never,
        { name: "t", inputSchema: { type: "object" as const } },
        undefined,
      );
      expect(info.resourceError).toBe("boom-string");
    } finally {
      spy.mockRestore();
    }
  });

  it("folds a malformed _meta.ui.resourceUri into {hasApp:false, resourceError} instead of throwing", async () => {
    // extractAppInfo throws when the advertised UI URI is not a `ui://` string;
    // collectAppInfo must tolerate that so the tools/list --app-info NDJSON loop
    // stays per-tool robust. readResource must never be reached here.
    const readResource = vi.fn();
    const client = partialMock<Pick<InspectorClient, "readResource">>({
      readResource,
    });
    const tool = {
      name: "bad-app",
      inputSchema: { type: "object" as const },
      _meta: { ui: { resourceUri: "http://not-a-ui-uri" } },
    };
    const info = await collectAppInfo(client, tool, undefined);
    expect(info.hasApp).toBe(false);
    expect(info.toolName).toBe("bad-app");
    expect(typeof info.resourceError).toBe("string");
    expect(info.resourceError!.length).toBeGreaterThan(0);
    expect(readResource.mock.calls.length).toBe(0);
  });
});
