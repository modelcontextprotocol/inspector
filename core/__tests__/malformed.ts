/**
 * Test-only constructor for a deliberately malformed input (#3225). A test that
 * proves a validator survives bad data — a hand-edited `mcp.json` whose `roots`
 * is a string, a JSON-RPC frame that is `null`, an app answering with an unknown
 * `action` — has to hand it a value its parameter type rules out. Spelled
 * `value as unknown as T` at each site, that reads exactly like a double cast
 * working around a type error. `malformed<T>(value)` says which one it is, and
 * keeps the escape in one place, as a single cast.
 *
 * It lives beside {@link file://./partialMock.ts | `partialMock`} for the same
 * reason: `core/__tests__/` is what every client's tests can reach through the
 * `@inspector/core/*` alias, and nothing at runtime imports it.
 *
 * Use it ONLY when being the wrong shape is the point of the value. Nothing here
 * is checked against `T`, so it is not a shortcut for either of the other two
 * reasons a test reaches for a double cast:
 * - a stub that supplies part of `T` is `partialMock<T>({ … })`, which still
 *   type-checks what the stub does supply;
 * - a `private` member is read with bracket access, `client["roots"]`, which
 *   TypeScript allows and types, so a rename fails to compile.
 */

/**
 * Return `value` typed as the `T` it violates. Pass `T` explicitly, or let the
 * parameter it is passed to supply it.
 */
export function malformed<T>(value: unknown): T {
  // The one cast. A type guard cannot stand in for it: a guard would reject the
  // value, and the value being wrong is what the caller is testing.
  return value as T;
}
