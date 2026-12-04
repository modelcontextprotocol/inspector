/**
 * Every one-shot CLI sink that writes server-controlled text keeps terminal
 * control characters out of the terminal (security).
 *
 * `JSON.stringify` escapes C0 controls (so a 7-bit `ESC [` / `ESC ]` is
 * already inert in JSON) but writes C1 controls — the 8-bit CSI U+009B and
 * OSC U+009D among them — literally. Each sink below gets the same payload,
 * one of each kind, and must emit none of them raw. JSON sinks must also
 * still parse back to the original value, since the escape is meant to be
 * lossless.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { sanitizeText, stringifySafe } from "@inspector/core/cli/sanitize.js";
import { writeFormattedResult } from "@inspector/core/cli/handlers/format-output.js";
import { formatErrorOutput } from "@inspector/core/cli/error-handler.js";
import { renderResultForFile } from "@inspector/core/cli/handlers/output-file.js";
import { openLoadSampleFile } from "@inspector/core/cli/handlers/load-samples.js";
import { writeFetchRefusalWarning } from "@inspector/core/cli/fetchRefusalWarning.js";
import {
  oauthDebugNavigationHook,
  traceCliOAuthFetch,
} from "@inspector/core/cli/oauth-debug.js";
import { promptStepUpConfirm } from "@inspector/core/cli/cliOAuth.js";
import { emitResult } from "../src/handlers/emit-result.js";
import { consumeMethodOutcome } from "../src/handlers/consume-outcome.js";
import { writeSchemaLintReport } from "../src/handlers/schema-lint-report.js";

const ESC_CSI = "\u001b[2J"; // C0: 7-bit CSI (erase screen)
const C1_CSI = "\u009b2J"; // 8-bit CSI
const C1_OSC = "\u009d0;spoofed\u0007"; // 8-bit OSC (window title)
const ESC_OSC = "\u001b]52;c;cHduZWQ=\u0007"; // 7-bit OSC 52 (clipboard)
const PAYLOAD = `a${ESC_CSI}b${C1_CSI}c${C1_OSC}d${ESC_OSC}e`;

// eslint-disable-next-line no-control-regex -- matching control characters is the point
const RAW_CONTROL = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/;

/** No raw control character other than `\n` / `\t` in `text`. */
function expectInert(text: string): void {
  expect(text).not.toMatch(RAW_CONTROL);
}

/** Capture writes to stdout and stderr, completing each write's callback. */
function captureStreams(): {
  stdout: () => string;
  stderr: () => string;
} {
  let out = "";
  let err = "";
  const fake =
    (append: (chunk: string) => void) =>
    (chunk: unknown, ...rest: unknown[]): boolean => {
      append(String(chunk));
      const cb = rest.find((r) => typeof r === "function") as
        | (() => void)
        | undefined;
      cb?.();
      return true;
    };
  vi.spyOn(process.stdout, "write").mockImplementation(
    fake((c) => (out += c)) as typeof process.stdout.write,
  );
  vi.spyOn(process.stderr, "write").mockImplementation(
    fake((c) => (err += c)) as typeof process.stderr.write,
  );
  return { stdout: () => out, stderr: () => err };
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe("stringifySafe", () => {
  it("escapes C1 controls that JSON.stringify leaves raw", () => {
    expect(JSON.stringify(PAYLOAD)).toMatch(/[\u009b\u009d]/);
    const out = stringifySafe({ text: PAYLOAD, [C1_CSI]: 1 }, 2);
    expectInert(out);
    expect(out).toContain("\\u009b2J");
    expect(out).toContain("\\u009d0;spoofed");
  });

  it("parses back to the identical value", () => {
    const value = { text: PAYLOAD, nested: [PAYLOAD, { [C1_OSC]: PAYLOAD }] };
    expect(JSON.parse(stringifySafe(value))).toEqual(value);
  });

  it("matches JSON.stringify for text with no C1 controls", () => {
    const value = { a: "plain", b: [1, true, null], c: "é ✓  " };
    expect(stringifySafe(value, 2)).toBe(JSON.stringify(value, null, 2));
  });

  it("writes an unrepresentable top-level value as JSON.stringify + '' did", () => {
    expect(stringifySafe(undefined)).toBe(`${JSON.stringify(undefined)}`);
  });
});

describe("stdout result sinks", () => {
  let io: ReturnType<typeof captureStreams>;
  beforeEach(() => {
    io = captureStreams();
  });

  it.each(["text", "json"] as const)(
    "writeFormattedResult (%s)",
    async (format) => {
      await writeFormattedResult({ text: PAYLOAD }, format);
      expectInert(io.stdout());
      const parsed = JSON.parse(io.stdout()) as Record<string, unknown>;
      expect(format === "json" ? parsed.result : parsed).toEqual({
        text: PAYLOAD,
      });
    },
  );

  it.each(["text", "json"] as const)(
    "emitResult tools/call result (%s)",
    async (format) => {
      await emitResult(
        { content: [{ type: "text", text: PAYLOAD }] },
        undefined,
        { method: "tools/call", toolName: "t", format },
      );
      expectInert(io.stdout());
      const parsed = JSON.parse(io.stdout()) as Record<string, unknown>;
      const result = format === "json" ? parsed.result : parsed;
      expect(result).toEqual({ content: [{ type: "text", text: PAYLOAD }] });
    },
  );

  it("emitResult --app-info", async () => {
    await emitResult(
      {},
      { hasApp: true, toolName: PAYLOAD, resourceUri: "ui://x" },
      { appInfo: true, toolName: "t", format: "json" },
    );
    expectInert(io.stdout());
    expect(JSON.parse(io.stdout())).toMatchObject({
      appInfo: { toolName: PAYLOAD },
    });
  });

  it("consumeMethodOutcome NDJSON lines and stderr summary", async () => {
    await consumeMethodOutcome(
      { kind: "ndjson", lines: [{ name: PAYLOAD }], summary: PAYLOAD },
      { format: "json" },
    );
    expectInert(io.stdout());
    expect(JSON.parse(io.stdout())).toEqual({ name: PAYLOAD });
    expectInert(io.stderr());
    expect(io.stderr()).toContain("spoofed");
  });

  it("consumeMethodOutcome stream lines", async () => {
    const before = new Set(process.listeners("SIGINT"));
    const done = consumeMethodOutcome(
      {
        kind: "stream",
        label: "events",
        start: (emit) => {
          emit({ data: PAYLOAD });
          return () => {};
        },
      },
      { format: "json" },
    );
    // End the stream by calling its SIGINT listener directly: a process-wide
    // SIGINT would also reach the worker's own exit handler (see
    // consume-outcome-stream.test.ts).
    const onSignal = process
      .listeners("SIGINT")
      .find((listener) => !before.has(listener));
    expect(onSignal).toBeDefined();
    (onSignal as () => void)();
    await done;
    expectInert(io.stdout());
    expect(JSON.parse(io.stdout())).toEqual({ data: PAYLOAD });
  });
});

describe("stderr sinks", () => {
  it("the error envelope", () => {
    const { stderr } = formatErrorOutput(new Error(`MCP error: ${PAYLOAD}`));
    expectInert(stderr);
    const parsed = JSON.parse(stderr) as { error: { message: string } };
    expect(parsed.error.message).toContain(PAYLOAD);
  });

  it.each([true, false])(
    "the schema-lint report names a hostile tool inertly (strict=%s)",
    async (strict) => {
      const io = captureStreams();
      await writeSchemaLintReport(
        [
          {
            toolName: PAYLOAD,
            findings: [
              {
                schema: "outputSchema",
                path: `/properties/${C1_OSC}`,
                severity: "error",
                rule: "boolean-schema",
                issue: "issue",
                suggestion: "suggestion",
              },
            ],
          },
        ],
        strict,
      );
      expectInert(io.stderr());
      if (strict) expect(io.stderr()).toContain("spoofed");
    },
  );

  it("the fetch-refusal warning", () => {
    const lines: string[] = [];
    writeFetchRefusalWarning(
      { url: `https://as.example/${C1_CSI}`, reason: PAYLOAD },
      (line) => lines.push(line),
    );
    expectInert(lines.join(""));
    expect(lines.join("")).toMatch(/^Warning: Refused to fetch/);
  });

  it("the --oauth-debug trace", async () => {
    const lines: string[] = [];
    // A reason phrase may carry obs-text bytes 0x80-0xFF, which decode to C1;
    // the JSON body is the authorization server's to choose outright.
    const fetchFn = vi.fn(
      async () =>
        new Response(JSON.stringify({ error: PAYLOAD }), {
          status: 400,
          // A reason phrase cannot carry BEL, but it can carry C1.
          statusText: `Bad ${C1_CSI}\u009d0;spoofed`,
        }),
    );
    const traced = traceCliOAuthFetch(fetchFn as typeof fetch, true, (l) =>
      lines.push(l),
    );
    await traced("https://as.example/token", { method: "POST" });
    expect(lines.join("")).toContain("Bad");
    expectInert(lines.join(""));

    const hook = oauthDebugNavigationHook(true, (l) => lines.push(l));
    hook?.(new URL("https://as.example/authorize?scope=a"));
    expectInert(lines.join(""));
  });

  it("the step-up confirmation prompt", async () => {
    const io = captureStreams();
    const confirmed = await promptStepUpConfirm(
      { reason: "insufficient_scope", requiredScopes: [PAYLOAD] },
      async () => false,
    );
    expect(confirmed).toBe(false);
    expectInert(io.stderr());
    expect(io.stderr()).toContain("Proceed with step-up authorization?");
  });
});

describe("file sinks", () => {
  let dir: string | undefined;
  afterEach(() => {
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
    dir = undefined;
  });

  it("--output json", () => {
    const rendered = renderResultForFile(
      { content: [{ type: "text", text: PAYLOAD }] },
      "tools/call",
      "json",
    );
    expect(typeof rendered).toBe("string");
    expectInert(String(rendered));
    expect(JSON.parse(String(rendered))).toEqual({
      content: [{ type: "text", text: PAYLOAD }],
    });
  });

  it("--load sample lines", async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "terminal-controls-"));
    const file = path.join(dir, "samples.ndjson");
    const out = openLoadSampleFile(file);
    out.write({
      seq: 1,
      worker: 0,
      startMs: 0,
      latencyMs: 1,
      outcome: "error",
      message: PAYLOAD,
    });
    await out.close();
    const text = fs.readFileSync(file, "utf8");
    expectInert(text.replace(/\n$/, ""));
    expect((JSON.parse(text) as { message: string }).message).toBe(PAYLOAD);
  });
});

describe("sanitizeText", () => {
  it("leaves no raw control for any of the payload's sequences", () => {
    expectInert(sanitizeText(PAYLOAD));
  });
});
