import { describe, expect, it, vi } from "vitest";
import {
  formatIdleTimeout,
  parseIdleTimeout,
} from "../src/connection/idle-timeout.js";
import {
  formatConnectionInfoHuman,
  formatConnectionsListHuman,
} from "../src/connection/format-human.js";
import { runMcp } from "./helpers/mcp-runner.js";

/** The `--idle-timeout` flag itself (#3329): its syntax, and what is sent. */

const callDaemon = vi.fn();

vi.mock("../src/daemon/index.js", () => ({
  callDaemon: (...args: unknown[]) => callDaemon(...args),
  ensureDaemon: async () => ({ socketPath: "/tmp/mcpdo-idle-timeout.sock" }),
  streamDaemon: vi.fn(),
}));

describe("--idle-timeout", () => {
  it.each([
    ["90s", 90_000, "90s"],
    ["10m", 600_000, "10m"],
    ["120s", 120_000, "2m"],
    ["2h", 7_200_000, "2h"],
    ["596h", 2_145_600_000, "596h"],
  ])("reads %s and prints it back", (text, ms, printed) => {
    expect(parseIdleTimeout(text)).toBe(ms);
    expect(formatIdleTimeout(ms)).toBe(printed);
  });

  it.each(["", "10", "0m", "-1m", "1.5h", "10 m", "10min", "soon"])(
    "refuses %j",
    (text) => {
      expect(() => parseIdleTimeout(text)).toThrow(/whole number above zero/);
    },
  );

  it("refuses a delay setTimeout cannot schedule", () => {
    expect(() => parseIdleTimeout("597h")).toThrow(/at most 596h/);
  });

  it("is sent with connect, and left out when not given", async () => {
    callDaemon.mockResolvedValue({ name: "x", serverIdentity: "x" });
    const target = ["connect", "@x", "https://example.com/mcp"];
    expect(await runMcp([...target, "--idle-timeout", "10m"])).toMatchObject({
      exitCode: 0,
    });
    expect(callDaemon.mock.lastCall![1]).toMatchObject({
      idleTimeoutMs: 600_000,
    });
    expect(await runMcp(target)).toMatchObject({ exitCode: 0 });
    expect(callDaemon.mock.lastCall![1]).not.toHaveProperty("idleTimeoutMs");
  });

  it("is shown for a connection that has one", () => {
    const connection = { name: "x", serverIdentity: "node server.js" };
    const limited = { ...connection, idleTimeoutMs: 600_000 };
    expect(formatConnectionInfoHuman(limited)).toContain("Idle timeout: 10m");
    expect(formatConnectionInfoHuman(connection)).not.toContain("Idle");
    expect(formatConnectionsListHuman([limited])).toContain(
      "[idle timeout 10m]",
    );
    expect(formatConnectionsListHuman([connection])).not.toContain("idle");
  });
});
