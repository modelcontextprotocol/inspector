/**
 * Server-controlled text never reaches the terminal with raw control
 * characters (security).
 *
 * `JSON.stringify` escapes C0 controls but writes C1 controls — the 8-bit CSI
 * U+009B and OSC U+009D among them — literally, and terminals that honor C1
 * act on them. The unit tests pin the helpers; the end-to-end tests run the
 * built CLI against the stdio test server, whose `echo` tool returns the
 * message it is given, so the payload comes back as a real server result.
 */
import { describe, it, expect } from "vitest";
import { runCli } from "./helpers/cli-runner.js";
import { expectCliSuccess, expectCliFailure } from "./helpers/assertions.js";
import { getTestMcpServerCommand } from "./helpers/test-server-stdio.js";
import { sanitizeText, stringifySafe } from "../src/utils/terminal-safe.js";

const ESC_CSI = "\u001b[2J"; // 7-bit CSI (erase screen)
const C1_CSI = "\u009b2J"; // 8-bit CSI
const C1_OSC = "\u009d0;spoofed\u0007"; // 8-bit OSC (window title)
const ESC_OSC = "\u001b]52;c;cHduZWQ=\u0007"; // 7-bit OSC 52 (clipboard)
const PAYLOAD = `a${ESC_CSI}b${C1_CSI}c${C1_OSC}d${ESC_OSC}e`;

// eslint-disable-next-line no-control-regex -- matching control characters is the point
const RAW_CONTROL = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/;

describe("stringifySafe", () => {
  it("escapes the C1 controls JSON.stringify leaves raw", () => {
    expect(JSON.stringify(PAYLOAD)).toMatch(/[\u009b\u009d]/);
    const out = stringifySafe({ text: PAYLOAD, [C1_CSI]: 1 }, 2);
    expect(out).not.toMatch(RAW_CONTROL);
    expect(out).toContain("\\u009b2J");
    expect(out).toContain("\\u009d0;spoofed");
  });

  it("parses back to the identical value", () => {
    const value = { text: PAYLOAD, list: [PAYLOAD, { [C1_OSC]: PAYLOAD }] };
    expect(JSON.parse(stringifySafe(value))).toEqual(value);
  });

  it("matches JSON.stringify when there is nothing to escape", () => {
    const value = { a: "plain é ✓", b: [1, true, null] };
    expect(stringifySafe(value, 2)).toBe(JSON.stringify(value, null, 2));
  });

  it("serializes an unrepresentable top-level value as null", () => {
    expect(stringifySafe(undefined)).toBe("null");
  });
});

describe("sanitizeText", () => {
  it("escapes C0 (bar newline and tab), DEL and C1 as visible text", () => {
    expect(sanitizeText(`x${ESC_CSI}\u007f${C1_CSI}\n\ty`)).toBe(
      "x\\u001b[2J\\u007f\\u009b2J\n\ty",
    );
    expect(sanitizeText(PAYLOAD)).not.toMatch(RAW_CONTROL);
  });
});

describe("CLI output of a hostile server", () => {
  it("prints a tool result with its control characters escaped", async () => {
    const { command, args } = getTestMcpServerCommand();
    const result = await runCli([
      command,
      ...args,
      "--cli",
      "--method",
      "tools/call",
      "--tool-name",
      "echo",
      "--tool-arg",
      `message=${PAYLOAD}`,
    ]);

    expectCliSuccess(result);
    expect(result.stdout).not.toMatch(RAW_CONTROL);
    const json = JSON.parse(result.stdout);
    expect(json.content[0].text).toBe(`Echo: ${PAYLOAD}`);
  });

  it("prints a server error message with its control characters escaped", async () => {
    const { command, args } = getTestMcpServerCommand();
    const result = await runCli([
      command,
      ...args,
      "--cli",
      "--method",
      "prompts/get",
      "--prompt-name",
      PAYLOAD,
    ]);

    expectCliFailure(result);
    // The server's "not found" message quotes the name it was asked for.
    expect(result.stderr).toContain("spoofed");
    expect(result.stderr).not.toMatch(RAW_CONTROL);
  });
});
