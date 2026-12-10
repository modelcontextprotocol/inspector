import { runMcp as invokeMcp } from "../../src/connection/mcp.js";
import { formatErrorOutput } from "@inspector/core/cli/error-handler.js";
import { TIMEOUTS } from "../../../../vitest.shared.mts";

export interface McpResult {
  exitCode: number | null;
  stdout: string;
  stderr: string;
  output: string;
}

export interface McpOptions {
  /** Deadline for this call; {@link DEFAULT_COMMAND_MS} when omitted. */
  timeout?: number;
  env?: Record<string, string>;
}

type WriteArgs = [
  chunk: unknown,
  encoding?: unknown,
  callback?: (() => void) | undefined,
];

function captureWrite(append: (text: string) => void) {
  return (...args: WriteArgs): boolean => {
    const [chunk, encoding, callback] = args;
    append(typeof chunk === "string" ? chunk : String(chunk));
    const cb = typeof encoding === "function" ? encoding : callback;
    if (typeof cb === "function") cb();
    return true;
  };
}

/**
 * Default deadline for one `runMcp` call: two thirds of the shared test budget
 * (#3215). A helper default is an inner budget too, so it has to sit strictly
 * below the `testTimeout` of the test that calls it — at 15s it tied with it,
 * and a hung call surfaced as a bare "Test timed out" naming neither mcpdo nor
 * the command (#2292). Derived from `TIMEOUTS` rather than restated, so a
 * future change to the shared budget moves this with it.
 *
 * The third left over is for the test's own work around the call. A call that
 * genuinely needs longer — one that spawns and drives the daemon — passes
 * {@link DAEMON_COMMAND_MS} inside a suite whose budget is
 * {@link DAEMON_TEST_MS} or larger.
 */
export const DEFAULT_COMMAND_MS = (TIMEOUTS.testTimeout * 2) / 3;

/**
 * Deadline for one `runMcp` call that reaches the auto-spawned daemon. Every
 * daemon-backed suite uses this one value rather than its own copy (#3215).
 */
export const DAEMON_COMMAND_MS = 20_000;

/**
 * Budget for a test that makes such calls. It sits strictly above one
 * command's deadline, so a hung command fails with its own "timed out" error
 * naming mcpdo rather than a bare test timeout (#2292). The calls that run
 * before it each finish in well under a second.
 */
export const DAEMON_TEST_MS = DAEMON_COMMAND_MS + 15_000;

/**
 * In-process runner for `runMcp` (connection CLI), mirroring {@link runCli}.
 */
export async function runMcp(
  args: string[],
  options: McpOptions = {},
): Promise<McpResult> {
  let stdout = "";
  let stderr = "";

  const originalStdoutWrite = process.stdout.write;
  const originalStderrWrite = process.stderr.write;

  const envBackup: Record<string, string | undefined> = {};
  if (options.env) {
    for (const [key, value] of Object.entries(options.env)) {
      envBackup[key] = process.env[key];
      process.env[key] = value;
    }
  }

  process.stdout.write = captureWrite((text) => {
    stdout += text;
  }) as typeof process.stdout.write;
  process.stderr.write = captureWrite((text) => {
    stderr += text;
  }) as typeof process.stderr.write;

  const argv = ["node", "mcpdo", ...args];
  const timeoutMs = options.timeout ?? DEFAULT_COMMAND_MS;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(
      () => reject(new Error(`mcpdo command timed out after ${timeoutMs}ms`)),
      timeoutMs,
    );
  });

  let exitCode = 0;
  try {
    await Promise.race([invokeMcp(argv), timeout]);
  } catch (error) {
    const out = formatErrorOutput(error);
    exitCode = out.exitCode;
    stderr += out.stderr;
  } finally {
    if (timer) clearTimeout(timer);
    process.stdout.write = originalStdoutWrite;
    process.stderr.write = originalStderrWrite;
    for (const [key, value] of Object.entries(envBackup)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }

  return { exitCode, stdout, stderr, output: stdout + stderr };
}
