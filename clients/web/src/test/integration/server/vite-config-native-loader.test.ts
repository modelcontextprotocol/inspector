/**
 * `vite.config.ts` loads under Vite's `configLoader: 'native'` (#3298).
 *
 * That loader is plain Node type stripping and is planned to become Vite's
 * default in a future major. The default `bundle` loader accepts extensionless
 * imports, `__dirname` and the rest, so nothing else in this repo notices when
 * one comes back.
 *
 * Each load runs in a child process. In this one, V8 would also record coverage
 * for the natively loaded copies of `server/` and `core/`, whose type-stripped
 * offsets do not match Vitest's and would corrupt the per-file gate.
 */

import { execFile } from "node:child_process";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { describe, expect, it } from "vitest";

const CLIENT_DIR = fileURLToPath(new URL("../../../../", import.meta.url));
const MARKER = "LOADED:";

// Runs in the child: loads the config and prints its plugin names and warnings.
const SCRIPT = `
import { createLogger, loadConfigFromFile } from "vite";
const [command, loader] = process.argv.slice(1);
const warnings = [];
const logger = { ...createLogger("silent"), warn: (m) => warnings.push(m) };
const { config } = await loadConfigFromFile(
  { command, mode: "production" }, "vite.config.ts", undefined, undefined, logger, loader,
);
const plugins = config.plugins.flat().map((p) => p?.name);
process.stdout.write("\\n${MARKER}" + JSON.stringify({ plugins, warnings }) + "\\n", () => process.exit(0));
`;

interface Loaded {
  plugins: string[];
  warnings: string[];
}

async function load(
  command: "build" | "serve",
  configLoader: "native" | "bundle",
): Promise<Loaded> {
  const env = { ...process.env };
  // The config treats a run under Vitest as "not serving".
  delete env.VITEST;
  delete env.VITE_CONFIG_NATIVE_IGNORE_WARNING;
  const { stdout } = await promisify(execFile)(
    process.execPath,
    ["--input-type=module", "-e", SCRIPT, command, configLoader],
    { cwd: CLIENT_DIR, env },
  );
  const line = stdout.split("\n").find((l) => l.startsWith(MARKER));
  return JSON.parse(line?.slice(MARKER.length) ?? "null") as Loaded;
}

describe("vite.config.ts", () => {
  it("loads natively for a build, without the dev backend", async () => {
    const { plugins } = await load("build", "native");
    expect(plugins).toContain("inspector:fail-on-browser-externalized-builtin");
    expect(plugins).not.toContain("hono-api-middleware");
  });

  it("loads natively for the dev server, backend included", async () => {
    const { plugins } = await load("serve", "native");
    expect(plugins).toContain("hono-api-middleware");
  });

  it("bundles without Vite's native-compatibility warning", async () => {
    expect((await load("build", "bundle")).warnings).toEqual([]);
  });
});
