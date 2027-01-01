/**
 * A small line diff for comparing two tool runs (#2830). The inputs are
 * pretty-printed JSON, so a line diff over a canonical (key-sorted) rendering
 * reads as a structural diff without pulling a diff library into the bundle.
 *
 * Longest-common-subsequence over the lines that remain once the common prefix
 * and suffix are trimmed. The table is quadratic in that middle, so it is
 * bounded: past {@link MAX_DIFF_CELLS} the diff reports itself as too large
 * rather than stalling the tab.
 */

import { formatJsonValue } from "./jsonFormat";

export interface DiffLine {
  kind: "same" | "added" | "removed";
  text: string;
}

/** Upper bound on the LCS table (rows × columns of the untrimmed middle). */
const MAX_DIFF_CELLS = 4_000_000;

/** Object keys in sorted order at every depth, so key order never reads as a change. */
function sortKeys(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sortKeys);
  if (value !== null && typeof value === "object") {
    // `Object.fromEntries` defines own properties, so a JSON key named
    // `__proto__` survives instead of hitting the prototype setter.
    return Object.fromEntries(
      Object.keys(value)
        .sort()
        .map((key) => [key, sortKeys((value as Record<string, unknown>)[key])]),
    );
  }
  return value;
}

/**
 * JSON with sorted keys, pretty-printed within the bounds of
 * {@link formatJsonValue} and compact past them. `null` when the value is
 * nested too deeply to serialize: sorting recurses as well, so it can run out
 * of stack before the serializer does.
 */
export function canonicalJson(value: unknown): string | null {
  let sorted: unknown;
  try {
    sorted = sortKeys(value);
  } catch {
    return null;
  }
  return formatJsonValue(sorted);
}

/**
 * Line diff of `before` → `after`, in display order. Returns `null` when the
 * changed region is too large to diff within {@link MAX_DIFF_CELLS}.
 */
export function diffLines(
  before: string,
  after: string,
  maxCells: number = MAX_DIFF_CELLS,
): DiffLine[] | null {
  const a = before.split("\n");
  const b = after.split("\n");

  let start = 0;
  while (start < a.length && start < b.length && a[start] === b[start]) {
    start++;
  }
  let endA = a.length;
  let endB = b.length;
  while (endA > start && endB > start && a[endA - 1] === b[endB - 1]) {
    endA--;
    endB--;
  }

  const rows = endA - start;
  const cols = endB - start;
  if (rows * cols > maxCells) return null;

  // lcs[i * (cols + 1) + j] = LCS length of a[start+i..endA) and b[start+j..endB).
  const width = cols + 1;
  const lcs = new Uint32Array((rows + 1) * width);
  for (let i = rows - 1; i >= 0; i--) {
    for (let j = cols - 1; j >= 0; j--) {
      lcs[i * width + j] =
        a[start + i] === b[start + j]
          ? lcs[(i + 1) * width + j + 1] + 1
          : Math.max(lcs[(i + 1) * width + j], lcs[i * width + j + 1]);
    }
  }

  const out: DiffLine[] = [];
  for (let k = 0; k < start; k++) out.push({ kind: "same", text: a[k] });
  let i = 0;
  let j = 0;
  while (i < rows && j < cols) {
    if (a[start + i] === b[start + j]) {
      out.push({ kind: "same", text: a[start + i] });
      i++;
      j++;
    } else if (lcs[(i + 1) * width + j] >= lcs[i * width + j + 1]) {
      out.push({ kind: "removed", text: a[start + i] });
      i++;
    } else {
      out.push({ kind: "added", text: b[start + j] });
      j++;
    }
  }
  for (; i < rows; i++) out.push({ kind: "removed", text: a[start + i] });
  for (; j < cols; j++) out.push({ kind: "added", text: b[start + j] });
  for (let k = endA; k < a.length; k++) out.push({ kind: "same", text: a[k] });
  return out;
}

/** A run of unchanged lines folded out of the rendered diff. */
export interface FoldedLines {
  kind: "folded";
  count: number;
}

export type DiffRow = DiffLine | FoldedLines;

/** Unchanged lines kept on each side of a change. */
const DIFF_CONTEXT_LINES = 3;

/** The most rows a diff renders before the rest is cut off. */
const MAX_DIFF_ROWS = 1000;

/**
 * Shapes a diff for display: unchanged stretches longer than twice
 * `context` fold down to `context` lines either side of the nearest change, and
 * the result is cut at `maxRows`. The rendered rows are not virtualized, so
 * without this a one-line change in a large result would mount every unchanged
 * line, and a wholesale replacement every changed one (#2830).
 */
export function foldDiff(
  lines: DiffLine[],
  context: number = DIFF_CONTEXT_LINES,
  maxRows: number = MAX_DIFF_ROWS,
): { rows: DiffRow[]; omitted: number } {
  const rows: DiffRow[] = [];
  let index = 0;
  while (index < lines.length) {
    if (lines[index].kind !== "same") {
      rows.push(lines[index]);
      index++;
      continue;
    }
    let end = index;
    while (end < lines.length && lines[end].kind === "same") end++;
    // Context is kept only on a side that borders a change.
    const keepBefore = index > 0 ? context : 0;
    const keepAfter = end < lines.length ? context : 0;
    const run = end - index;
    if (run > keepBefore + keepAfter) {
      rows.push(...lines.slice(index, index + keepBefore));
      rows.push({ kind: "folded", count: run - keepBefore - keepAfter });
      rows.push(...lines.slice(end - keepAfter, end));
    } else {
      rows.push(...lines.slice(index, end));
    }
    index = end;
  }
  if (rows.length <= maxRows) return { rows, omitted: 0 };
  return { rows: rows.slice(0, maxRows), omitted: rows.length - maxRows };
}

/** "1 unchanged line" / "4 unchanged lines". */
export function countLabel(count: number, noun: string): string {
  return `${count} ${noun}${count === 1 ? "" : "s"}`;
}
