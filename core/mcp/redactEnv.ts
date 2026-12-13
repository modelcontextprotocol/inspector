/**
 * Masks a stdio server's environment variables for display. Every value is
 * masked, not only those with a sensitive-looking name: an env var's name is
 * not a reliable signal of whether it holds a secret. `servers/show` and the
 * TUI's Info tab share this, so the two cannot disagree (#3229).
 */

/** What `servers/show` and the TUI's Info tab print in place of a secret. */
export const REDACTED_CONFIG_VALUE = "[redacted]";

/** A copy of `env` with its names kept and every value masked. */
export function redactEnv(env: Record<string, string>): Record<string, string> {
  return Object.fromEntries(
    Object.keys(env).map((name) => [name, REDACTED_CONFIG_VALUE]),
  );
}
