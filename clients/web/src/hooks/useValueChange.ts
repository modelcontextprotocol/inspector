/**
 * The web client's import path for `useValueChange`, the sanctioned way to
 * re-sync local state from a prop during render. The hook itself lives in
 * `core/react/useValueChange.ts` so the TUI can use the same one (#3148); this
 * re-export keeps every existing web import working unchanged.
 */

export { useValueChange } from "@inspector/core/react/useValueChange";
