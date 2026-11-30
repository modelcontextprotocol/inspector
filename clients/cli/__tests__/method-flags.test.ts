import { describe, it, expect } from "vitest";
import {
  METHOD_FLAG_METHODS,
  assertMethodFlagsApply,
  givenMethodFlags,
  type MethodFlagOptions,
} from "../src/method-flags.js";
import { runCli as runCliInProcess } from "../src/cli.js";
import { ONE_SHOT_METHODS } from "@inspector/core/cli/handlers/method-types.js";

/**
 * Method-specific flags given to a method that does not read them are a usage
 * error, not silently ignored (#3073).
 */

/** One option bag per flag, each setting just that flag. */
const ONLY: Record<keyof typeof METHOD_FLAG_METHODS, MethodFlagOptions> = {
  "--tool-name": { toolName: "echo" },
  "--tool-arg": { toolArg: { a: 1 } },
  "--tool-args-json": { toolArgsJson: "{}" },
  "--tool-metadata": { toolMetadata: { k: "v" } },
  "--prompt-name": { promptName: "p" },
  "--prompt-args": { promptArgs: { a: "1" } },
  "--uri": { uri: "file:///x" },
  "--cursor": { cursor: "abc" },
  "--event-name": { eventName: "e" },
  "--event-arg": { eventArg: { a: 1 } },
  "--log-level": { logLevel: "debug" },
};

describe("method-flags table (#3073)", () => {
  it("names only one-shot --cli methods", () => {
    for (const methods of Object.values(METHOD_FLAG_METHODS)) {
      for (const method of methods) {
        expect(ONE_SHOT_METHODS as readonly string[]).toContain(method);
      }
    }
  });

  it("treats empty key=value defaults as not given", () => {
    expect(
      givenMethodFlags({
        toolArg: {},
        toolMetadata: {},
        promptArgs: {},
        eventArg: {},
      }),
    ).toEqual([]);
  });

  it("lists every given flag in table order", () => {
    expect(
      givenMethodFlags({ cursor: "c", toolName: "t", logLevel: "info" }),
    ).toEqual(["--tool-name", "--cursor", "--log-level"]);
  });

  for (const [flag, methods] of Object.entries(METHOD_FLAG_METHODS) as Array<
    [keyof typeof METHOD_FLAG_METHODS, readonly string[]]
  >) {
    it(`${flag} is accepted on ${methods.join(", ")}`, () => {
      for (const method of methods) {
        expect(() =>
          assertMethodFlagsApply({ ...ONLY[flag], method }),
        ).not.toThrow();
      }
    });

    it(`${flag} is rejected on every other one-shot method`, () => {
      for (const method of ONE_SHOT_METHODS) {
        if (methods.includes(method)) continue;
        expect(() => assertMethodFlagsApply({ ...ONLY[flag], method })).toThrow(
          `${flag} applies only to`,
        );
      }
    });
  }

  it("names a single method", () => {
    expect(() =>
      assertMethodFlagsApply({ method: "tools/list", toolArg: { a: 1 } }),
    ).toThrow(
      "--tool-arg applies only to --method tools/call; it has no effect with --method tools/list.",
    );
  });

  it("names two methods", () => {
    expect(() =>
      assertMethodFlagsApply({ method: "tools/list", cursor: "abc" }),
    ).toThrow(
      "--cursor applies only to --method resources/directory/read or --method events/poll; it has no effect with --method tools/list.",
    );
  });

  it("names three methods", () => {
    expect(() =>
      assertMethodFlagsApply({ method: "prompts/get", uri: "x" }),
    ).toThrow(
      "--uri applies only to --method resources/read, --method resources/directory/read or --method skills/get; it has no effect with --method prompts/get.",
    );
  });

  it("says so when no --method was given", () => {
    expect(() => assertMethodFlagsApply({ promptName: "p" })).toThrow(
      "--prompt-name applies only to --method prompts/get; no --method was given.",
    );
  });

  it.each([
    [{ listStoredAuth: true }, "--list-stored-auth"],
    [{ printHandoff: true }, "--print-handoff"],
    [{ listStoredAuth: true, printHandoff: true }, "--list-stored-auth"],
  ] as const)(
    "refuses a flag even on its own method when %j runs no method",
    (shortCircuit, name) => {
      expect(() =>
        assertMethodFlagsApply({
          ...shortCircuit,
          method: "tools/call",
          toolName: "echo",
        }),
      ).toThrow(
        `--tool-name cannot be combined with ${name}, which runs no method.`,
      );
    },
  );

  it("accepts --list-stored-auth with no method-specific flags", () => {
    expect(() =>
      assertMethodFlagsApply({ listStoredAuth: true, method: "tools/call" }),
    ).not.toThrow();
  });

  it("accepts a command with no method-specific flags", () => {
    expect(() =>
      assertMethodFlagsApply({ method: "tools/list" }),
    ).not.toThrow();
    expect(() => assertMethodFlagsApply({})).not.toThrow();
  });
});

describe("runCli rejects misplaced method flags before connecting (#3073)", () => {
  // No server target is given: each case must fail on the flag, ahead of any
  // connection (or the short-circuit return that would otherwise ignore it).
  it.each([
    [["--method", "tools/list", "--cursor", "abc"], "--cursor applies only to"],
    [
      ["--method", "tools/list", "--tool-arg", "a=1"],
      "--tool-arg applies only to",
    ],
    [
      ["--method", "resources/list", "--uri", "file:///x"],
      "--uri applies only to",
    ],
    [
      ["--method", "servers/list", "--tool-name", "echo"],
      "--tool-name applies only to",
    ],
    [
      ["--list-stored-auth", "--log-level", "debug"],
      "--log-level cannot be combined with --list-stored-auth",
    ],
    [
      ["--list-stored-auth", "--method", "tools/call", "--tool-name", "echo"],
      "--tool-name cannot be combined with --list-stored-auth",
    ],
    [
      [
        "--print-handoff",
        "--server-url",
        "https://example.com/mcp",
        "--method",
        "events/poll",
        "--cursor",
        "abc",
      ],
      "--cursor cannot be combined with --print-handoff",
    ],
  ])("%j", async (extra, message) => {
    await expect(
      runCliInProcess(["node", "cli", "--cli", ...extra]),
    ).rejects.toThrow(message);
  });
});
