/**
 * The resolve hook that lets a natively loaded `vite.config.ts` reach the dev
 * backend's TypeScript source (#3298). The whole-graph proof is
 * `vite-config-native-loader.test.ts`; these pin which requests it redirects.
 */

import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import type { ResolveHookContext } from "node:module";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import {
  importTsSource,
  resolveJsToTsSource,
} from "../../../../server/import-ts-source.ts";

let dir: string;

beforeAll(() => {
  dir = mkdtempSync(path.join(tmpdir(), "inspector-ts-source-"));
  writeFileSync(path.join(dir, "only-ts.ts"), "export {};");
});

afterAll(() => {
  rmSync(dir, { recursive: true, force: true });
});

/** The specifier the hook hands on when `parent` imports `specifier`. */
function forwarded(specifier: string, parent: string | undefined) {
  const next = vi.fn((s: string) => ({ url: s }));
  const context: ResolveHookContext = {
    conditions: [],
    importAttributes: {},
    parentURL: parent,
  };
  resolveJsToTsSource(specifier, context, next);
  expect(next).toHaveBeenCalledExactlyOnceWith(expect.any(String), context);
  return next.mock.calls[0]?.[0];
}

describe("resolveJsToTsSource", () => {
  const inDir = (name: string) => pathToFileURL(path.join(dir, name)).href;

  it("sends a .js request from a TypeScript file to the .ts that exists", () => {
    expect(forwarded("./only-ts.js", inDir("a.ts"))).toBe("./only-ts.ts");
  });

  it("ignores the query Vite tags a natively loaded module with", () => {
    expect(forwarded("./only-ts.js", `${inDir("a.ts")}?fresh=0,x`)).toBe(
      "./only-ts.ts",
    );
  });

  it.each([
    ["no .ts file exists", "./missing.js", "a.ts"],
    ["the importer is JavaScript", "./only-ts.js", "a.js"],
    ["the specifier is a package", "only-ts.js", "a.ts"],
    ["the extension is not .js", "./only-ts.ts", "a.ts"],
  ])("leaves the request alone when %s", (_case, specifier, parent) => {
    expect(forwarded(specifier, inDir(parent))).toBe(specifier);
  });

  it("leaves a request with no file importer alone", () => {
    expect(forwarded("./only-ts.js", undefined)).toBe("./only-ts.js");
    expect(forwarded("./only-ts.js", "data:text/javascript,")).toBe(
      "./only-ts.js",
    );
  });
});

describe("importTsSource", () => {
  // `require` from a .ts path goes through the same hooks an import does,
  // without Vitest's own loader in between. Each call needs its own file: Node
  // caches a resolved request, so a repeat would not reach the hook.
  function requireAsJs(name: string): unknown {
    writeFileSync(path.join(dir, `${name}.ts`), `export const id = "${name}";`);
    return createRequire(path.join(dir, "a.ts"))(`./${name}.js`);
  }

  it("installs the hook only while the import runs", async () => {
    await expect(
      importTsSource(async () => requireAsJs("during")),
    ).resolves.toMatchObject({ id: "during" });
    expect(() => requireAsJs("after")).toThrow(/Cannot find module/);
  });

  it("removes the hook when the import fails", async () => {
    await expect(
      importTsSource(() => Promise.reject(new Error("boom"))),
    ).rejects.toThrow("boom");
    expect(() => requireAsJs("after-failure")).toThrow(/Cannot find module/);
  });
});
