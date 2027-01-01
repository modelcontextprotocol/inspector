/**
 * How deeply a JSON value nests, for code that has to know before it walks or
 * converts the value. A server chooses how deep its schemas go, and the depth
 * that overflows the stack varies between engines and between runs, so callers
 * stop at a fixed bound instead of catching the overflow.
 */

import { MAX_DEPTH } from "./localRefs.js";

/**
 * Whether `value` nests more than {@link MAX_DEPTH} arrays or objects. Stops at
 * the bound, so it is itself safe on a value of any depth.
 */
export function exceedsMaxDepth(value: unknown, depth = 0): boolean {
  if (typeof value !== "object" || value === null) return false;
  if (depth >= MAX_DEPTH) return true;
  return Object.values(value).some((member) =>
    exceedsMaxDepth(member, depth + 1),
  );
}
