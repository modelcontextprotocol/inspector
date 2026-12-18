/**
 * Lets `vite.config.ts` import the dev backend when Vite loads the config with
 * Node itself (`--configLoader native`), not only when it bundles it (#3298).
 *
 * The backend is ~85 modules across `server/` and `core/` whose relative
 * imports spell the compiled name (`./types.js` for `types.ts`), as TypeScript
 * and every bundler here expect. That spelling is the one thing Node's type
 * stripping cannot load: `erasableSyntaxOnly` already keeps enums and parameter
 * properties out of the graph. Respelling the imports across `core/` would be a
 * repo-wide change for one entry point, so this answers the `.js` request with
 * the `.ts` file for the duration of one import.
 *
 * Under the default `bundle` loader the graph is already inlined, no such
 * request reaches Node, and this is only a wrapper around the import.
 */

import { existsSync } from "node:fs";
import { registerHooks, type ResolveHookSync } from "node:module";
import { fileURLToPath } from "node:url";

/**
 * Node resolve hook: a relative `./x.js` requested by a TypeScript file
 * resolves to `./x.ts` when that file exists. Everything else passes through.
 */
export const resolveJsToTsSource: ResolveHookSync = (
  specifier,
  context,
  nextResolve,
) => {
  if (
    context.parentURL?.startsWith("file:") &&
    /^\.{1,2}\/.*\.js$/.test(specifier) &&
    // By pathname: Vite tags the URLs of a natively loaded config with a query.
    /\.m?ts$/.test(new URL(context.parentURL).pathname)
  ) {
    const source = specifier.replace(/\.js$/, ".ts");
    if (existsSync(fileURLToPath(new URL(source, context.parentURL)))) {
      return nextResolve(source, context);
    }
  }
  return nextResolve(specifier, context);
};

/**
 * Run `load` (a dynamic import of our own TypeScript source) with
 * {@link resolveJsToTsSource} installed, and remove it again afterwards. A
 * module's static imports are all resolved before its `import()` settles, so
 * the hook need not outlive the call.
 */
export async function importTsSource<T>(load: () => Promise<T>): Promise<T> {
  const hooks = registerHooks({ resolve: resolveJsToTsSource });
  try {
    return await load();
  } finally {
    hooks.deregister();
  }
}
