/**
 * Deeply nested JSON values for the tests of the display bounds in
 * `utils/jsonFormat`. Built in a loop, so building one never overflows the
 * stack that the code under test might.
 */

/**
 * Deep enough that walking the value recursively overflows the stack. Whether
 * `JSON.stringify` does depends on the engine: newer V8 serializes a plain
 * value without recursing when no indent is asked for, older V8 throws. Use
 * {@link unserializableValue} where a test needs it to fail on every Node.
 */
export const OVERFLOW_DEPTH = 50_000;

/** `{"a":{"a":…{"a":1}…}}` with `depth` objects. */
export function nestedObject(depth: number): Record<string, unknown> {
  let value: Record<string, unknown> = { a: 1 };
  for (let i = 1; i < depth; i++) value = { a: value };
  return value;
}

/** A value whose serialization fails the way a stack overflow does. */
export function unserializableValue(): Record<string, unknown> {
  return {
    toJSON() {
      throw new RangeError("Maximum call stack size exceeded");
    },
  };
}
