/**
 * The shared `--load-*` option table (`core/cli/handlers/load-options.ts`,
 * #3216): each client's order list names every option it registers exactly
 * once, the per-client help texts resolve, and `addLoadOptions` registers the
 * options on a commander program in that order with their parsers attached.
 */

import { describe, it, expect } from "vitest";
import { Command } from "commander";
import {
  LOAD_OPTION_KEYS,
  LOAD_OPTION_ORDER,
  addLoadOptions,
  loadOptionDescription,
  type LoadOptionKey,
} from "@inspector/core/cli/handlers/load-options.js";

/** Commander's attribute name for a long flag: `--load-max-p99` → `loadMaxP99`. */
function attributeName(long: string): string {
  return long
    .replace(/^--/, "")
    .replace(/-([a-z0-9])/g, (_m, c: string) => c.toUpperCase());
}

describe("LOAD_OPTION_ORDER", () => {
  it("lists every table option exactly once for the CLI", () => {
    const cli = [...LOAD_OPTION_ORDER.cli];
    expect(new Set(cli).size).toBe(cli.length);
    expect([...cli].sort()).toEqual([...LOAD_OPTION_KEYS].sort());
  });

  it("lists every option but --load-workers exactly once for mcpdo", () => {
    const mcpdo = [...LOAD_OPTION_ORDER.mcpdo];
    expect(new Set(mcpdo).size).toBe(mcpdo.length);
    const expected = LOAD_OPTION_KEYS.filter((k) => k !== "loadWorkers");
    expect([...mcpdo].sort()).toEqual([...expected].sort());
  });
});

describe("loadOptionDescription", () => {
  it("returns the shared text for an option both clients describe alike", () => {
    expect(loadOptionDescription("loadRate", "cli")).toBe(
      loadOptionDescription("loadRate", "mcpdo"),
    );
  });

  it("returns each client's own text where they differ", () => {
    expect(loadOptionDescription("loadProgress", "cli")).toContain("--quiet");
    expect(loadOptionDescription("loadProgress", "mcpdo")).toContain(
      "--format json",
    );
  });
});

describe("addLoadOptions", () => {
  it.each(["cli", "mcpdo"] as const)(
    "registers %s's options in its order with its help texts",
    (client) => {
      const program = new Command();
      expect(addLoadOptions(program, client)).toBe(program);
      const registered = program.options.map((o) => ({
        key: attributeName(o.long ?? ""),
        description: o.description,
      }));
      expect(registered).toEqual(
        LOAD_OPTION_ORDER[client].map((key: LoadOptionKey) => ({
          key,
          description: loadOptionDescription(key, client),
        })),
      );
    },
  );

  it("attaches the parsers, so values are parsed and bad ones refused", () => {
    const program = new Command().exitOverride();
    addLoadOptions(program, "cli");
    program.parse(
      [
        "--load",
        "--load-rate",
        "2.5",
        "--load-concurrency",
        "4",
        "--load-steps",
        "1,2",
        "--load-scenario",
        "s.json",
      ],
      { from: "user" },
    );
    expect(program.opts()).toMatchObject({
      load: true,
      loadRate: 2.5,
      loadConcurrency: 4,
      loadSteps: [1, 2],
      loadScenario: "s.json",
    });

    const refusing = new Command().exitOverride();
    addLoadOptions(refusing, "mcpdo");
    expect(() =>
      refusing.parse(["--load-concurrency", "0"], { from: "user" }),
    ).toThrow("--load-concurrency must be a positive integer.");
  });

  it("gives mcpdo no --load-workers", () => {
    const program = new Command();
    addLoadOptions(program, "mcpdo");
    expect(program.options.some((o) => o.long === "--load-workers")).toBe(
      false,
    );
  });
});
