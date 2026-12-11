/**
 * ESLint flat config for clients/tui (Node + Ink/React). See the comments
 * below for why only three react-hooks rules are enabled and why Ink's `Text`
 * import is restricted.
 */

import js from "@eslint/js";
import globals from "globals";
import reactHooks from "eslint-plugin-react-hooks";
import tseslint from "typescript-eslint";
import { defineConfig, globalIgnores } from "eslint/config";

// The TUI is Node + React (Ink) TypeScript. This mirrors the web client's flat
// config minus the browser-only plugins (react-refresh / Storybook).
//
// react-hooks is registered for the two classic rules the Ink components were
// written against (rules-of-hooks + exhaustive-deps, which the source already
// references in inline disable directives), plus `set-state-in-effect`. We
// deliberately do NOT pull in the full react-hooks@7 "recommended" set: its
// other newer error-level rules flag long-standing, intentional patterns in the
// component/hook surface that is itself the interim-excluded one tracked in
// #1501. `set-state-in-effect` is the exception (#3153): the #3148 sweep found
// all 15 of the repo's effect re-syncs here, where nothing caught the shape,
// and fixed them with `useValueChange` (now in `core/react/`). The few effects
// that genuinely publish external state carry a justified disable directive.
export default defineConfig([
  globalIgnores(["build", "coverage"]),
  {
    files: ["**/*.{ts,tsx}"],
    plugins: { "react-hooks": reactHooks },
    extends: [js.configs.recommended, tseslint.configs.recommended],
    languageOptions: {
      ecmaVersion: 2022,
      sourceType: "module",
      globals: globals.node,
    },
    rules: {
      "react-hooks/rules-of-hooks": "error",
      // `error`, not `warn` — see the web config (#2085).
      "react-hooks/exhaustive-deps": "error",
      "react-hooks/set-state-in-effect": "error",
    },
  },
  {
    // Server-supplied text reaches the terminal through `<Text>`, and Ink
    // passes OSC 8 hyperlinks (and anything smuggled inside one) through
    // verbatim. `src/components/Text.tsx` escapes control characters first, so
    // every component imports that one; this rule keeps a new component from
    // reaching for Ink's directly. Tests are exempt: some pin Ink's own
    // behavior on purpose.
    files: ["src/**/*.{ts,tsx}"],
    rules: {
      "no-restricted-imports": [
        "error",
        {
          paths: [
            {
              name: "ink",
              importNames: ["Text"],
              message:
                "Import Text from src/components/Text.tsx, which escapes terminal control characters in server-supplied text.",
            },
          ],
        },
      ],
    },
  },
  {
    // Type-aware pass for `no-floating-promises` (#1959) — see the CLI config
    // for the reasoning. Both tsconfig projects are listed because `src` and
    // `__tests__` live in different ones.
    files: ["**/*.{ts,tsx}"],
    languageOptions: {
      parserOptions: {
        project: ["./tsconfig.json", "./tsconfig.test.json"],
        tsconfigRootDir: import.meta.dirname,
      },
    },
    rules: {
      "@typescript-eslint/no-floating-promises": "error",
    },
  },
]);
