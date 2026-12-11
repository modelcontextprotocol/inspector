/**
 * Pins the shared console filter (`EXPECTED_CONSOLE_NOISE` in
 * `vitest.setup.shared.mts`, #3215) from both sides.
 *
 * It must match what the product really prints — so the Inspector's own
 * entries are checked against the code that emits them, and a reworded
 * warning fails here instead of quietly turning the filter into a dead entry.
 * And it must match nothing else: each entry is exact, so a near miss (another
 * caveat, another tool, another host, extra text) has to stay visible. Lives
 * in the CLI suite because it is a node project that already loads both the
 * shared setup module and `core/`.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  EXPECTED_CONSOLE_NOISE,
  filterExpectedConsoleNoise,
  isExpectedConsoleNoise,
} from "../../../vitest.setup.shared.mts";
import { warnAboutSecretStorage } from "@inspector/core/auth/node/secret-store-selection.js";
import { ConsoleNavigation } from "@inspector/core/auth/providers.js";

afterEach(() => {
  vi.restoreAllMocks();
});

describe("expected console noise filter (#3215)", () => {
  it("matches every line the memory secret store warns with", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    warnAboutSecretStorage({
      kind: "memory",
      reason: "configured",
      durable: false,
    });
    const calls = warn.mock.calls;
    expect(calls).toHaveLength(2);
    for (const args of calls) expect(isExpectedConsoleNoise(args)).toBe(true);
  });

  it("does not match the secret store's other caveats", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    warnAboutSecretStorage({
      kind: "file",
      reason: "configured",
      durable: true,
      path: "/tmp/secrets.json",
      plaintext: true,
    });
    const [caveat] = warn.mock.calls;
    expect(caveat).toBeDefined();
    expect(isExpectedConsoleNoise(caveat!)).toBe(false);
  });

  it("matches the console navigation line for a loopback test server", () => {
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    new ConsoleNavigation().navigateToAuthorization(
      new URL(
        "http://localhost:60055/oauth/authorize?response_type=code&client_id=test",
      ),
    );
    expect(log.mock.calls).toHaveLength(1);
    expect(isExpectedConsoleNoise(log.mock.calls[0]!)).toBe(true);
  });

  it.each([
    ["a non-loopback host", "Please navigate to: https://as.example/authorize"],
    [
      "a different path",
      "Please navigate to: http://localhost:60055/somewhere?x=1",
    ],
    [
      "trailing text",
      "Please navigate to: http://localhost:60055/oauth/authorize?x=1 now",
    ],
  ])("does not match a navigation line with %s", (_label, line) => {
    expect(isExpectedConsoleNoise([line])).toBe(false);
  });

  it("matches each exact entry only as a call's sole argument", () => {
    for (const entry of EXPECTED_CONSOLE_NOISE) {
      if (typeof entry !== "string") continue;
      expect(isExpectedConsoleNoise([entry])).toBe(true);
      expect(isExpectedConsoleNoise([entry, "more"])).toBe(false);
      expect(isExpectedConsoleNoise([`${entry}\n`])).toBe(false);
    }
    expect(isExpectedConsoleNoise([new Error("boom")])).toBe(false);
  });

  it.each([
    [
      "the same warning about another tool",
      "[mcp-sdk] excluding tool 'other_tool' from tools/list: invalid x-mcp-header declaration — value: x-mcp-header 'Bad Header' is not a valid RFC 9110 token (no spaces, control characters or HTTP delimiters)",
    ],
    [
      "an entry embedded in a longer line",
      "boom: [mcp-inspector] Secrets are not written anywhere and are lost on exit.",
    ],
    ["an unrelated warning", "[mcp-sdk] something new went wrong"],
  ])("does not match %s", (_label, line) => {
    expect(isExpectedConsoleNoise([line])).toBe(false);
  });

  it("drops an expected call and passes every other one through", () => {
    const log = vi.fn();
    const warn = vi.fn();
    const target = { log, warn };
    filterExpectedConsoleNoise(target);
    filterExpectedConsoleNoise(target);
    target.warn(
      "[mcp-inspector] Secrets are not written anywhere and are lost on exit.",
    );
    target.warn("an unexpected warning", 1);
    target.log("Please navigate to: http://localhost:1/oauth/authorize?a=b");
    target.log("plain output");
    expect(warn.mock.calls).toEqual([["an unexpected warning", 1]]);
    expect(log.mock.calls).toEqual([["plain output"]]);
  });

  it("is installed on the test process's console", () => {
    // Re-wrapping the already-filtered global console is a no-op, which is
    // what proves the setup file installed it.
    const before = console.warn;
    filterExpectedConsoleNoise(console);
    expect(console.warn).toBe(before);
  });
});
