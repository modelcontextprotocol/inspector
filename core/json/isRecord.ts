/**
 * The one "is this a plain JSON-ish object?" guard the codebase shares (#3145).
 *
 * More than a dozen modules across `core/`, mcpdo and the web client each
 * carried a private copy of the same three-clause check, under four names (`isRecord`,
 * `isObject`, `isPlainObject`, `asRecord`). They agreed on the semantics — an
 * object, not `null`, not an array — so they live here once. Browser-safe:
 * `core/json` is consumed by the web client too.
 *
 * Two look-alikes deliberately stay local because they accept arrays and so
 * mean something else: `core/json/xMcpHeader.ts` (walks schema nodes, arrays
 * included) and `clients/web/src/lib/aceFontMetricsObserver.ts` (probes an
 * Ace internal).
 */

/** Whether `value` is a non-null, non-array object. */
export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
