/**
 * The two things every Vitest project in this repo sets up before its tests:
 * the no-retry assertion, and the filter for expected product warnings.
 *
 * 1. **`retry` must stay unset** (#2323). A retry converts a load-induced red into
 * a silent green on the only pre-push gate this repo has, and would re-open
 * #1596 by hiding a real race behind a second attempt.
 *
 * ⚠️ This is a *runtime* check, and that is the whole point. An earlier
 * revision of #2334 enforced the same rule by scanning source text for
 * `it("…", { retry: 2 })`, and the review found a new valid JavaScript spelling
 * it missed in five consecutive rounds — a trailing comment, nested parens in
 * `it.each([makeCase()])`, a member-access prefix, the shorthand `{ retry }`, an
 * aliased import, a non-literal title. Each fix was correct and each made the
 * scanner more parser-shaped, until it had eight helpers doing quote tracking
 * and bracket balancing. That is a parser, badly, in a linter.
 *
 * `ctx.task.retry` is the value Vitest actually resolved for this test, so it
 * needs no spelling to be anticipated and cannot be outrun by a new one. It also
 * covers strictly more than the scan ever did: a per-test option, a `describe`
 * option inherited by its children, a project-level `retry`, and a `--retry`
 * flag on the command line all arrive here as the same number.
 *
 * The general lesson, worth keeping: when a rule is about what the code *does*,
 * ask the runtime; reading the source is a guess that has to be right about
 * every way the language can express the same thing.
 *
 * 2. **Expected product warnings are dropped at the source** (#3215). A few
 * deliberate product warnings fire on every run purely as a side effect of
 * how the tests are set up — the pinned in-memory secret store, the OAuth
 * suites' unstamped credentials and console navigation, the excluded-tools
 * fixture. Printed a couple of hundred times per run, they buried any warning
 * that was actually new. Each is filtered once here rather than with a spy in
 * every test that happens to trigger it.
 *
 * ⚠️ The filter wraps `console` in the test process, not Vitest's
 * `onConsoleLog`: Vitest hands that hook a buffered batch of output, so an
 * exact match on one call is impossible there and a looser one would drop an
 * unexpected line printed in the same tick. A test that spies on `console`
 * still sees every call, because its spy sits on top of the wrapper.
 *
 * Nothing here imports Node built-ins: web's Storybook project loads this file
 * in a real browser.
 */

import { beforeEach } from "vitest";

/**
 * The expected warnings. ⚠️ Keep every entry EXACT: a string must equal the
 * whole of a single-argument console call, and a pattern is anchored at both
 * ends and admits only what genuinely varies (a loopback port and the query
 * string). Anything else — a new warning, a reworded one, the same warning
 * about another tool — still prints. `clients/cli/__tests__/
 * expected-console-noise.test.ts` pins both halves: each Inspector entry is
 * checked against the code that emits it, and near misses do not match.
 */
export const EXPECTED_CONSOLE_NOISE: readonly (string | RegExp)[] =
  Object.freeze([
    // `warnAboutSecretStorage` (core/auth/node/secret-store-selection.ts):
    // every node test config pins MCP_INSPECTOR_SECRET_STORE=memory, so each
    // process that resolves the store prints the memory caveat and the docs
    // pointer that follows any caveat.
    "[mcp-inspector] Secrets are not written anywhere and are lost on exit.",
    "[mcp-inspector] How the secret store is chosen, and how to secure it: https://github.com/modelcontextprotocol/inspector/blob/main/docs/secret-storage.md",
    // The SDK's SEP-2352 read guard, on OAuth credentials the e2e suites
    // store without an issuer stamp.
    "[mcp-sdk] SEP-2352: stored OAuth credential has no 'issuer' stamp (pre-upgrade storage or provider not round-tripping the value). SEP-2352 isolation is inactive for this read; ensure your provider round-trips the issuer field.",
    // `ConsoleNavigation` (core/auth/providers.ts), when an OAuth suite drives
    // authorization against a loopback test server.
    /^Please navigate to: http:\/\/localhost:\d+\/oauth\/authorize\?\S+$/,
    // The test server's deliberately invalid `x-mcp-header` tool, which the
    // excluded-tools suites register and list on purpose (server side, then
    // client side).
    "[mcp-sdk] tool 'invalid_header_tool' carries an invalid x-mcp-header declaration and will be excluded by conforming Streamable HTTP clients: value: x-mcp-header 'Bad Header' is not a valid RFC 9110 token (no spaces, control characters or HTTP delimiters)",
    "[mcp-sdk] excluding tool 'invalid_header_tool' from tools/list: invalid x-mcp-header declaration — value: x-mcp-header 'Bad Header' is not a valid RFC 9110 token (no spaces, control characters or HTTP delimiters)",
  ]);

/** Whether one console call's arguments are an expected warning. */
export function isExpectedConsoleNoise(args: readonly unknown[]): boolean {
  if (args.length !== 1) return false;
  const [line] = args;
  if (typeof line !== "string") return false;
  return EXPECTED_CONSOLE_NOISE.some((entry) =>
    typeof entry === "string" ? line === entry : entry.test(line),
  );
}

const FILTERED = Symbol.for("inspector.test.expectedConsoleNoise");
const FILTERED_METHODS = ["log", "warn"] as const;

/**
 * Wrap `target`'s `log` and `warn` (the two the emitters use) so an expected
 * warning is dropped and every other call passes through untouched.
 * Idempotent: a method already wrapped is left alone.
 */
export function filterExpectedConsoleNoise(
  target: Pick<Console, (typeof FILTERED_METHODS)[number]>,
): void {
  for (const method of FILTERED_METHODS) {
    const original = target[method];
    if (FILTERED in original) continue;
    const filtered = function (this: unknown, ...args: unknown[]): void {
      if (isExpectedConsoleNoise(args)) return;
      original.apply(this, args);
    };
    Object.defineProperty(filtered, FILTERED, { value: true });
    target[method] = filtered;
  }
}

filterExpectedConsoleNoise(console);

beforeEach((ctx) => {
  const { retry } = ctx.task;
  if (typeof retry === "number" && retry > 0) {
    throw new Error(
      `"${ctx.task.name}" declares retry: ${retry}. Retries are not used in ` +
        `this repo (#2323): a retry turns a load-induced red into a silent ` +
        `green on the only pre-push gate there is, which is how a real race ` +
        `ships (#1596). Fix the test — fake timers, an awaited condition — or ` +
        `raise the shared budget in vitest.shared.mts if it is genuinely slow.`,
    );
  }
});
