/**
 * "Did you mean …?" for a flag the CLI forwards rather than parses (#3074).
 *
 * The one-shot CLI forwards every flag it does not define to an ad-hoc stdio
 * target (#2631), so a one-letter typo in an Inspector option
 * (`--tool-agr a=1`) reaches the server as an argument and the run still
 * exits 0, with the tool called on `{}`. Forwarding is intentional and stays
 * as is; this module only answers whether a forwarded token is close enough
 * to a known option that it was probably meant as one, so the caller can say
 * so on stderr.
 *
 * Commander has the same logic (`suggestSimilar`) but does not export it —
 * its package `exports` map exposes only the root — so it is reimplemented
 * here rather than deep-imported. The thresholds follow Commander's: an edit
 * distance of at most 2, and only when the candidate shares enough of the
 * name to be a plausible slip rather than a different word.
 *
 * Node-free and pure, so mcpdo's positional forwarding can reuse it.
 */

/** The largest edit distance still read as a typo. */
const MAX_DISTANCE = 2;

/**
 * Below this similarity (1 - distance / length) a match is a different word,
 * not a slip: `--cx` is two edits from `--cwd`, but that is two thirds of the name. Same
 * cut-off as Commander's `suggestSimilar`.
 */
const MIN_SIMILARITY = 0.4;

/**
 * Optimal-string-alignment distance: Levenshtein plus adjacent transposition,
 * so `agr` → `arg` costs 1 — the commonest typing slip — rather than 2.
 */
export function editDistance(a: string, b: string): number {
  const rows = a.length + 1;
  const cols = b.length + 1;
  const d: number[][] = Array.from({ length: rows }, (_, i) =>
    Array.from({ length: cols }, (_, j) => (i === 0 ? j : j === 0 ? i : 0)),
  );
  for (let i = 1; i < rows; i++) {
    for (let j = 1; j < cols; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      let best = Math.min(
        d[i - 1]![j]! + 1,
        d[i]![j - 1]! + 1,
        d[i - 1]![j - 1]! + cost,
      );
      if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) {
        best = Math.min(best, d[i - 2]![j - 2]! + 1);
      }
      d[i]![j] = best;
    }
  }
  return d[a.length]![b.length]!;
}

/**
 * The known `--long` flag `token` most plausibly misspells, or `undefined`.
 *
 * Only `--name` tokens are considered (a forwarded single-dash flag is too
 * short to judge), an `=value` suffix is ignored, and an exact match is not a
 * suggestion — a token that IS a known flag was forwarded on purpose (it sat
 * on the far side of a `--`). Ties go to the first candidate in `known`.
 */
export function suggestFlag(
  token: string,
  known: readonly string[],
): string | undefined {
  if (!token.startsWith("--") || token.length < 3) return undefined;
  const name = token.split("=", 1)[0]!.slice(2);
  let best: { flag: string; distance: number } | undefined;
  for (const flag of known) {
    if (!flag.startsWith("--")) continue;
    const candidate = flag.slice(2);
    if (candidate === name) return undefined;
    const distance = editDistance(name, candidate);
    if (distance > MAX_DISTANCE) continue;
    const similarity = 1 - distance / Math.max(name.length, candidate.length);
    if (similarity <= MIN_SIMILARITY) continue;
    if (best === undefined || distance < best.distance) {
      best = { flag, distance };
    }
  }
  return best?.flag;
}

/**
 * One warning line per distinct forwarded token that looks like a misspelled
 * known flag, in the order the tokens appear.
 */
export function misspelledFlagWarnings(
  forwarded: readonly string[],
  known: readonly string[],
): string[] {
  const seen = new Set<string>();
  const warnings: string[] = [];
  for (const token of forwarded) {
    const flag = token.split("=", 1)[0]!;
    if (seen.has(flag)) continue;
    seen.add(flag);
    const suggestion = suggestFlag(flag, known);
    if (suggestion !== undefined) {
      warnings.push(
        `warning: ${flag} was passed to the server; did you mean ${suggestion}?`,
      );
    }
  }
  return warnings;
}
