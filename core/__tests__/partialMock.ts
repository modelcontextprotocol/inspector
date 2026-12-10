/**
 * Test-only typed partial mocks (#3217). A unit test usually hands the code
 * under test a stub carrying only the members the exercised path reaches —
 * `{ callTool: vi.fn() }` standing in for an `InspectorClient`. Spelled as
 * `{ … } as unknown as InspectorClient`, every such stub was a double cast
 * that checked nothing: a misspelled member, or a member whose value has the
 * wrong type, compiled all the same. `partialMock<T>({ … })` keeps the escape
 * in one place, as a single cast, and still type-checks what the stub does
 * supply against `T`.
 *
 * It lives under `core/__tests__/` (beside `core/mcp/__tests__/`) because that
 * is the one location every client's tests can reach through the
 * `@inspector/core/*` alias: web's `tsconfig.test.json` includes
 * `core/**\/__tests__`, and each Node client's maps the alias onto `core/`.
 * Nothing in `core/`'s runtime imports it, so no bundle carries it, and it is
 * outside the web coverage `include`, like the rest of `core/**\/__tests__`.
 *
 * Use it for a stub that is a SUBSET of `T`. A cast that does something else —
 * reaching a private field, or feeding a deliberately malformed value to the
 * code under test — is not a partial mock: it stays a cast and carries its own
 * justification at the site.
 *
 * The check is shallow on purpose: each supplied member must match `T`'s type
 * exactly, so a nested stub is built with a nested `partialMock`. A recursive
 * `DeepPartial<T>` was tried and dropped — over the SDK's recursive JSON-schema
 * types it trips TS2589 ("type instantiation is excessively deep").
 */

/**
 * Return `impl` typed as the full `T` it partially implements. Pass `T`
 * explicitly — `partialMock<InspectorClient>({ getPrompt })` — so the stub is
 * checked against it: every member it supplies must exist on `T` and match its
 * type, and only the members it leaves out go unchecked.
 */
export function partialMock<T>(impl: Partial<T>): T {
  // The one cast, and a single one: `Partial<T>` relates to `T`, so no
  // `as unknown as` is needed. It is the whole point of the helper rather than
  // a gap in it — the stub is by construction missing members `T` requires,
  // and a class `T` with private members (`InspectorClient`) could not be met
  // structurally at a call site at all. The safety is the caller's contract
  // that the code under test reaches only what `impl` supplies; a member it
  // omits reads as `undefined` and fails the test loudly rather than silently.
  return impl as T;
}
