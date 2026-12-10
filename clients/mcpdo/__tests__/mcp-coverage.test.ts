import { describe, it, expect, afterEach, beforeAll, vi } from "vitest";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { getTestMcpServerCommand } from "@modelcontextprotocol/inspector-test-server";
import {
  DAEMON_COMMAND_MS,
  DAEMON_TEST_MS,
  runMcp,
} from "./helpers/mcp-runner.js";
import {
  createSampleTestConfig,
  createTestConfig,
  deleteConfigFile,
} from "../../cli/__tests__/helpers/fixtures.js";
import {
  expectCliSuccess,
  expectCliFailure,
} from "../../cli/__tests__/helpers/assertions.js";
import { resolveDaemonScriptPath } from "../src/daemon/ensure.js";
import { isWindows } from "./helpers/platform.js";
import {
  daemonMayBeLive,
  removeDaemonDir,
  stopDaemonIn,
} from "./helpers/daemon-endpoint.js";

describe("mcp.ts coverage", { timeout: DAEMON_TEST_MS }, () => {
  let configPath: string | undefined;
  let storageDir: string | undefined;

  beforeAll(() => {
    expect(fs.existsSync(resolveDaemonScriptPath())).toBe(true);
  });

  afterEach(async () => {
    if (storageDir) {
      // Cleared before the removal, so one failed removal cannot hand the
      // same directory to every later test's teardown as well (#2748).
      const dir = storageDir;
      storageDir = undefined;
      await stopDaemonIn(dir);
      await removeDaemonDir(dir);
    }
    if (configPath) {
      deleteConfigFile(configPath);
      configPath = undefined;
    }
  });

  function env(): Record<string, string> {
    storageDir = fs.mkdtempSync(path.join(os.tmpdir(), "mcp-cov-"));
    return {
      MCP_STORAGE_DIR: storageDir,
      MCP_INSPECTOR_DAEMON_DIR: storageDir,
      MCP_ALLOW_DEFAULT_CONNECTION: "1",
    };
  }

  it("covers RPC registrations, metadata parse, and --plain", async () => {
    configPath = createSampleTestConfig();
    const e = env();

    const connected = await runMcp(
      ["connect", "test-stdio", "--config", configPath, "--format", "json"],
      { env: e, timeout: DAEMON_COMMAND_MS },
    );
    expectCliSuccess(connected);

    const withMeta = await runMcp(
      [
        "tools/list",
        "--metadata",
        "client=connection-cov",
        "--metadata",
        "count=1",
        // Object value must JSON.stringify (not String → "[object Object]").
        "--metadata",
        'nested={"a":1}',
        "--plain",
        "--format",
        "json",
      ],
      { env: e, timeout: DAEMON_COMMAND_MS },
    );
    expectCliSuccess(withMeta);

    const badMeta = await runMcp(["tools/list", "--metadata", "novalue"], {
      env: e,
    });
    expectCliFailure(badMeta);

    // `k=` is the empty string, not a syntax error (#3069).
    const emptyMeta = await runMcp(["tools/list", "--metadata", "k="], {
      env: e,
    });
    expectCliSuccess(emptyMeta);

    // An integer a double would round is refused, naming only the key (#3068).
    const bigMeta = await runMcp(
      ["tools/list", "--metadata", "trace=12345678901234567890"],
      { env: e },
    );
    expectCliFailure(bigMeta);
    const bigOutput = `${bigMeta.stderr}${bigMeta.stdout}`;
    expect(bigOutput).toMatch(/Invalid value for \\?"trace\\?"/);
    expect(bigOutput).not.toContain("12345678901234567890");

    const read = await runMcp(
      [
        "resources/read",
        "demo://resource/static/document/architecture.md",
        "--format",
        "json",
      ],
      { env: e, timeout: DAEMON_COMMAND_MS },
    );
    expectCliSuccess(read);

    // Same Commander action as subscribe (uri positional / --uri); prefer
    // unsubscribe so we don't open a long-lived stream in this suite.
    const unsub = await runMcp(
      ["resources/unsubscribe", "test://env", "--format", "json"],
      { env: e, timeout: DAEMON_COMMAND_MS },
    );
    // Default test server does not advertise subscriptions.
    expectCliFailure(unsub);
    expect(unsub.stderr).toMatch(/unsubscribe|Method not found/i);

    const prompt = await runMcp(
      [
        "prompts/get",
        "simple_prompt",
        "--prompt-args",
        "unused=1",
        "--format",
        "json",
      ],
      { env: e, timeout: DAEMON_COMMAND_MS },
    );
    expectCliSuccess(prompt);

    // #2859: prompt argument values reach the server verbatim — no JSON
    // normalisation (`1.50` → `"1.5"`), and an empty value is legal.
    const verbatim = await runMcp(
      [
        "prompts/get",
        "args_prompt",
        "--prompt-args",
        "city=1.50",
        "state=",
        "--format",
        "json",
      ],
      { env: e, timeout: DAEMON_COMMAND_MS },
    );
    expectCliSuccess(verbatim);
    expect(verbatim.stdout).toContain(
      "This is a prompt with arguments: city=1.50, state=",
    );

    const completeBad = await runMcp(
      ["prompts/complete", "--complete-ref-type", "nope"],
      { env: e },
    );
    expectCliFailure(completeBad);

    const complete = await runMcp(
      [
        "prompts/complete",
        "--complete-ref-type",
        "ref/prompt",
        "--complete-ref",
        "simple_prompt",
        "--complete-arg-name",
        "name",
        "--complete-arg-value",
        "s",
        "--format",
        "json",
      ],
      { env: e, timeout: DAEMON_COMMAND_MS },
    );
    // Completion support varies; assert the command ran (not a usage parse error).
    expect(complete.stderr).not.toMatch(/complete-ref-type/);
    expect([0, 1]).toContain(complete.exitCode);

    const logOk = await runMcp(
      ["logging/setLevel", "debug", "--format", "json"],
      { env: e, timeout: DAEMON_COMMAND_MS },
    );
    expectCliSuccess(logOk);

    const logBad = await runMcp(["logging/setLevel", "--log-level", "nope"], {
      env: e,
    });
    expectCliFailure(logBad);

    const taskGet = await runMcp(
      ["tasks/get", "missing-task", "--format", "json"],
      {
        env: e,
        timeout: DAEMON_COMMAND_MS,
      },
    );
    expectCliFailure(taskGet);

    const taskCancel = await runMcp(
      ["tasks/cancel", "--task-id", "missing-task", "--format", "json"],
      { env: e, timeout: DAEMON_COMMAND_MS },
    );
    expectCliFailure(taskCancel);

    const taskResult = await runMcp(
      ["tasks/result", "missing-task", "--format", "json"],
      { env: e, timeout: DAEMON_COMMAND_MS },
    );
    expectCliFailure(taskResult);

    const taskUpdateNoBody = await runMcp(
      ["tasks/update", "missing-task", "--format", "json"],
      { env: e, timeout: DAEMON_COMMAND_MS },
    );
    expectCliFailure(taskUpdateNoBody);
    expect(taskUpdateNoBody.stderr).toMatch(/--input-responses/);

    const taskUpdateBadJson = await runMcp(
      [
        "tasks/update",
        "missing-task",
        "--input-responses",
        "not-json",
        "--format",
        "json",
      ],
      { env: e, timeout: DAEMON_COMMAND_MS },
    );
    expectCliFailure(taskUpdateBadJson);
    expect(taskUpdateBadJson.stderr).toMatch(/--input-responses is invalid/);

    const taskUpdate = await runMcp(
      [
        "tasks/update",
        "missing-task",
        "--input-responses",
        '{"req-1":"answer"}',
        "--format",
        "json",
      ],
      { env: e, timeout: DAEMON_COMMAND_MS },
    );
    expectCliFailure(taskUpdate);

    const roots = await runMcp(
      ["roots/set", "--roots-json", "[]", "--format", "json"],
      { env: e, timeout: DAEMON_COMMAND_MS },
    );
    expectCliSuccess(roots);

    const called = await runMcp(
      [
        "tools/call",
        "--tool-name",
        "echo",
        "--tool-arg",
        "message=cov",
        "--tool-metadata",
        "src=test",
        "--format",
        "json",
      ],
      { env: e, timeout: DAEMON_COMMAND_MS },
    );
    expectCliSuccess(called);

    const templates = await runMcp(
      ["resources/templates/list", "--format", "json"],
      { env: e, timeout: DAEMON_COMMAND_MS },
    );
    expectCliSuccess(templates);

    const prompts = await runMcp(["prompts/list", "--format", "json"], {
      env: e,
      timeout: DAEMON_COMMAND_MS,
    });
    expectCliSuccess(prompts);

    const tasks = await runMcp(["tasks/list", "--format", "json"], {
      env: e,
      timeout: DAEMON_COMMAND_MS,
    });
    expectCliSuccess(tasks);
    expect(JSON.parse(tasks.stdout)).toHaveProperty("tasks");

    const rootsList = await runMcp(["roots/list", "--format", "json"], {
      env: e,
      timeout: DAEMON_COMMAND_MS,
    });
    expectCliSuccess(rootsList);
    expect(JSON.parse(rootsList.stdout)).toHaveProperty("roots");

    const show = await runMcp(
      [
        "servers/show",
        "test-stdio",
        "--config",
        configPath,
        "--format",
        "json",
      ],
      { env: e, timeout: DAEMON_COMMAND_MS },
    );
    expectCliSuccess(show);
    // Entry provenance rides along, mirroring servers/list.
    expect(JSON.parse(show.stdout).source).toMatchObject({ kind: "config" });

    // No name: falls back to the MRU connection's entry (test-stdio is
    // connected above and MCP_ALLOW_DEFAULT_CONNECTION opts non-TTY in).
    const showMru = await runMcp(
      ["servers/show", "--config", configPath, "--format", "json"],
      { env: e, timeout: DAEMON_COMMAND_MS },
    );
    expectCliSuccess(showMru);
    expect(JSON.parse(showMru.stdout).name).toBe("test-stdio");

    // MRU-inferred name missing from the shell's source: the error must
    // explain the name came from the MRU connection, not look like a typo.
    const otherConfig = createTestConfig({
      mcpServers: { unrelated: { type: "stdio", command: "true" } },
    });
    try {
      const crossCatalog = await runMcp(
        ["servers/show", "--config", otherConfig],
        { env: e, timeout: DAEMON_COMMAND_MS },
      );
      expectCliFailure(crossCatalog);
      expect(crossCatalog.stderr).toMatch(
        /most-recently-used connection 'test-stdio' has no entry in config/,
      );
    } finally {
      deleteConfigFile(otherConfig);
    }

    // Skills support is optional; the default test server may not advertise
    // it. Either way, the RPC action itself should run (not a usage error).
    const skillsList = await runMcp(["skills/list", "--format", "json"], {
      env: e,
      timeout: DAEMON_COMMAND_MS,
    });
    expect([0, 1]).toContain(skillsList.exitCode);

    const skillsListVerify = await runMcp(
      ["skills/list", "--verify", "--format", "json"],
      { env: e, timeout: DAEMON_COMMAND_MS },
    );
    expect([0, 1]).toContain(skillsListVerify.exitCode);

    const skillsGet = await runMcp(
      ["skills/get", "test://skill", "--verify", "--format", "json"],
      { env: e, timeout: DAEMON_COMMAND_MS },
    );
    expect([0, 1]).toContain(skillsGet.exitCode);

    const skillsGetFlagUri = await runMcp(
      ["skills/get", "--uri", "test://skill", "--format", "json"],
      { env: e, timeout: DAEMON_COMMAND_MS },
    );
    expect([0, 1]).toContain(skillsGetFlagUri.exitCode);

    await runMcp(
      ["disconnect", "--connection", "test-stdio", "--format", "json"],
      {
        env: e,
      },
    );
    await runMcp(["daemon", "stop", "--format", "json"], { env: e });
  });

  // `-e KEY=` and `--tool-arg k=` take the empty string; only the key must be
  // non-empty (#3069, #3066). Both used to fail with "Invalid parameter format".
  it("accepts empty values for -e and --tool-arg", async () => {
    const e = env();
    const { command, args } = getTestMcpServerCommand();

    const connected = await runMcp(
      [
        "connect",
        "--connection",
        "empty",
        "--transport",
        "stdio",
        "-e",
        "EMPTY_VAR=",
        "--format",
        "json",
        command,
        ...args,
      ],
      { env: e, timeout: DAEMON_COMMAND_MS },
    );
    expectCliSuccess(connected);

    const read = await runMcp(
      ["resources/read", "test://env", "--format", "json"],
      { env: e, timeout: DAEMON_COMMAND_MS },
    );
    expectCliSuccess(read);
    const envVars = JSON.parse(JSON.parse(read.stdout).contents[0].text);
    expect(envVars).toHaveProperty("EMPTY_VAR", "");

    const called = await runMcp(
      [
        "tools/call",
        "--tool-name",
        "echo",
        "--tool-arg",
        "message=",
        "--format",
        "json",
      ],
      { env: e, timeout: DAEMON_COMMAND_MS },
    );
    expectCliSuccess(called);
    expect(JSON.parse(called.stdout).content[0].text).toBe("Echo: ");

    const emptyKey = await runMcp(
      ["tools/call", "--tool-name", "echo", "--tool-arg", "=x"],
      { env: e, timeout: DAEMON_COMMAND_MS },
    );
    expectCliFailure(emptyKey);
    expect(emptyKey.stderr).toMatch(/Invalid parameter format/);
  });

  it("covers ad-hoc connect options and servers/list catalog env", async () => {
    configPath = createSampleTestConfig();
    const e = env();
    const { command, args } = getTestMcpServerCommand();

    const adHoc = await runMcp(
      [
        "connect",
        "--connection",
        "opts",
        "--transport",
        "stdio",
        "--cwd",
        process.cwd(),
        "-e",
        "COV_FLAG=1",
        "--connect-timeout",
        "15000",
        "--era",
        "auto",
        "--elicit",
        "url",
        // Accepted on an ad-hoc target, and inert for stdio, which has no
        // OAuth for the oauth.dpop it turns on to apply to (#3193).
        "--dpop",
        "--format",
        "json",
        command,
        ...args,
      ],
      { env: e, timeout: DAEMON_COMMAND_MS },
    );
    expectCliSuccess(adHoc);

    // --ema is rejected for ad-hoc targets: EMA needs per-server OAuth
    // client id/secret, which only a catalog entry can supply.
    const emaAdHoc = await runMcp(
      ["connect", "--ema", "--format", "json", command, ...args],
      { env: e, timeout: DAEMON_COMMAND_MS },
    );
    expectCliFailure(emaAdHoc);
    expect(emaAdHoc.stderr).toMatch(/--ema cannot be used with an ad-hoc/);

    // Invalid --era is rejected before any connection is attempted.
    const badEra = await runMcp(
      ["connect", "--era", "bogus", "--format", "json", command, ...args],
      { env: e, timeout: DAEMON_COMMAND_MS },
    );
    expectCliFailure(badEra);
    expect(badEra.stderr).toMatch(/Invalid --era/);

    // Invalid --elicit is rejected before any connection is attempted.
    const badElicit = await runMcp(
      ["connect", "--elicit", "bogus", "--format", "json", command, ...args],
      { env: e, timeout: DAEMON_COMMAND_MS },
    );
    expectCliFailure(badElicit);
    expect(badElicit.stderr).toMatch(/Invalid --elicit/);

    // A --connect-timeout past 2^31-1 ms would overflow setTimeout and fire
    // after 1 ms, so it is a usage error before any connection (#3071).
    const hugeTimeout = await runMcp(
      [
        "connect",
        "--connect-timeout",
        "2147483648",
        "--format",
        "json",
        command,
        ...args,
      ],
      { env: e, timeout: DAEMON_COMMAND_MS },
    );
    expectCliFailure(hugeTimeout);
    expect(hugeTimeout.stderr).toContain(
      "--connect-timeout must be at most 2147483647 ms",
    );

    await runMcp(["disconnect", "--connection", "opts", "--format", "json"], {
      env: e,
    });

    // Ad-hoc HTTP with --server-url and no positional rest (empty-rest branch).
    const urlOnly = await runMcp(
      [
        "connect",
        "--connection",
        "urlonly",
        "--transport",
        "http",
        "--server-url",
        "http://127.0.0.1:9/mcp",
        "--header",
        "X-Test: 1",
        "--connect-timeout",
        "100",
        "--format",
        "json",
      ],
      { env: e, timeout: 10000 },
    );
    expectCliFailure(urlOnly);
    // Unreachable HTTP should classify as exit 4 when the error is network-shaped.
    expect([1, 4]).toContain(urlOnly.exitCode);

    const listed = await runMcp(["servers/list", "--format", "json"], {
      env: {
        ...e,
        MCP_CATALOG_PATH: configPath,
      },
    });
    expectCliSuccess(listed);

    // Whitespace --config → trim || undefined branch on servers/list.
    const emptyConfig = await runMcp(
      ["servers/list", "--config", "   ", "--format", "json"],
      { env: { ...e, MCP_CATALOG_PATH: configPath } },
    );
    expectCliSuccess(emptyConfig);

    await runMcp(["daemon", "stop", "--format", "json"], { env: e });
  });

  it("ignores an exported MCP_CATALOG_PATH when --config is given (#3021)", async () => {
    configPath = createSampleTestConfig();
    const e = { ...env(), MCP_CATALOG_PATH: "/nonexistent/env-catalog.json" };

    const listed = await runMcp(
      ["servers/list", "--config", configPath, "--format", "json"],
      { env: e },
    );
    expectCliSuccess(listed);
    const names = (
      JSON.parse(listed.stdout) as { servers: { name: string }[] }
    ).servers.map((s) => s.name);
    expect(names.sort()).toEqual(["test-http", "test-stdio"]);

    const shown = await runMcp(
      [
        "servers/show",
        "test-stdio",
        "--config",
        configPath,
        "--format",
        "json",
      ],
      { env: e },
    );
    expectCliSuccess(shown);
    expect(JSON.parse(shown.stdout).source).toMatchObject({ kind: "config" });

    const authList = await runMcp(
      ["auth/list", "--config", configPath, "--format", "json"],
      { env: e },
    );
    expectCliSuccess(authList);

    // An explicit --catalog alongside --config is still a conflict.
    const both = await runMcp(
      [
        "servers/list",
        "--catalog",
        configPath,
        "--config",
        configPath,
        "--format",
        "json",
      ],
      { env: e },
    );
    expectCliFailure(both);
    expect(both.stderr).toMatch(/mutually exclusive/);
  });

  it("treats a single path-like token as ad-hoc stdio, a bare word as a catalog name", async () => {
    configPath = createSampleTestConfig();
    const e = { ...env(), MCP_CATALOG_PATH: configPath };

    // Bare word: catalog/config lookup — fails as a catalog miss, before
    // any daemon or spawn work.
    const bareWord = await runMcp(
      ["connect", "no-such-catalog-entry", "--format", "json"],
      { env: e, timeout: DAEMON_COMMAND_MS },
    );
    expectCliFailure(bareWord);
    expect(bareWord.stderr).toMatch(/not found/i);

    // Path-like token: ad-hoc stdio target — never touches the catalog, so
    // the failure is a spawn/connect failure, not a catalog miss.
    const pathToken = await runMcp(
      ["connect", "./no-such-server-binary", "--format", "json"],
      { env: e, timeout: DAEMON_COMMAND_MS },
    );
    expectCliFailure(pathToken);
    expect(pathToken.stderr).not.toMatch(/not found\. Available servers/);
  });

  it("bare mcpdo / --help print usage without an ErrorEnvelope", async () => {
    // Bare invocation: Commander writes help to stderr (help-after-error).
    const bare = await runMcp([]);
    expectCliSuccess(bare);
    expect(bare.stderr).toMatch(/Usage:/i);
    expect(bare.stderr).not.toContain('"error"');

    const help = await runMcp(["--help"]);
    expectCliSuccess(help);
    expect(help.stdout).toMatch(/Usage:/i);
    expect(help.stderr).not.toContain('"error"');
  });

  it("covers exitOverride (unknown command) and default process.argv", async () => {
    // Non-zero CommanderError goes through exitOverride → throw err.
    const unknown = await runMcp(["not-a-command"]);
    expectCliFailure(unknown);

    configPath = createSampleTestConfig();
    const originalArgv = process.argv;
    process.argv = [
      "node",
      "mcpdo",
      "servers/list",
      "--config",
      configPath,
      "--format",
      "json",
    ];
    // The listing goes to stdout; capture it rather than print it into the run.
    // The writer awaits the write callback, so the stub has to invoke it.
    let printed = "";
    const stdoutSpy = vi
      .spyOn(process.stdout, "write")
      .mockImplementation((chunk: unknown, ...rest: unknown[]) => {
        printed += String(chunk);
        const cb = rest.find((arg) => typeof arg === "function");
        if (typeof cb === "function") (cb as () => void)();
        return true;
      });
    try {
      const { runMcp: invoke } = await import("../src/connection/mcp.js");
      await invoke();
    } finally {
      stdoutSpy.mockRestore();
      process.argv = originalArgv;
    }
    expect(printed).toContain('"name": "test-stdio"');
  });

  it("servers/show without a name explains the MRU rules instead of a bare parse error", async () => {
    configPath = createSampleTestConfig();
    const e = env();

    // Non-interactive without the default-connection opt-in: name required.
    const strict = await runMcp(["servers/show", "--config", configPath], {
      env: { ...e, MCP_ALLOW_DEFAULT_CONNECTION: "" },
      timeout: DAEMON_COMMAND_MS,
    });
    expectCliFailure(strict);
    expect(strict.stderr).toMatch(/requires an entry name/);

    // Opted in but nothing connected (no daemon): no MRU to infer from.
    const noMru = await runMcp(["servers/show", "--config", configPath], {
      env: e,
      timeout: DAEMON_COMMAND_MS,
    });
    expectCliFailure(noMru);
    expect(noMru.stderr).toMatch(/no most-recently-used connection/);

    // Explicit unknown name: keep the core message but say which file was
    // searched, so a cross-catalog mismatch is self-explanatory.
    const unknown = await runMcp(
      ["servers/show", "no-such-entry", "--config", configPath],
      { env: e, timeout: DAEMON_COMMAND_MS },
    );
    expectCliFailure(unknown);
    expect(unknown.stderr).toMatch(/Server 'no-such-entry' not found/);
    // Compared in the envelope's own JSON encoding: a Windows path's
    // backslashes arrive escaped (#2748).
    expect(unknown.stderr).toContain(
      `(config ${JSON.stringify(configPath).slice(1, -1)}`,
    );
  });

  // POSIX-only: Windows named pipes have no sun_path limit, so the check is a
  // no-op there.
  it.skipIf(isWindows)(
    "an over-limit daemon socket path fails connections/list and MRU inference like connect does (#2823)",
    async () => {
      configPath = createSampleTestConfig();
      const e = env();
      // Never created: the point is that nothing could ever bind here.
      const longDir = path.join(storageDir!, "d".repeat(120));
      const longEnv = { ...e, MCP_INSPECTOR_DAEMON_DIR: longDir };

      const listed = await runMcp(["connections/list", "--format", "json"], {
        env: longEnv,
      });
      expectCliFailure(listed);
      expect(listed.stdout).not.toMatch(/connections/);
      expect(listed.stderr).toMatch(/socket path is too long/);
      expect(listed.stderr).toContain(path.join(longDir, "mcpdod.sock"));

      const noMru = await runMcp(["servers/show", "--config", configPath], {
        env: longEnv,
        timeout: DAEMON_COMMAND_MS,
      });
      expectCliFailure(noMru);
      expect(noMru.stderr).toMatch(/socket path is too long/);
      expect(noMru.stderr).not.toMatch(/no most-recently-used connection/);

      // Neither command starts the daemon, or even creates its directory.
      expect(fs.existsSync(longDir)).toBe(false);

      // Same error, same exit code as the command that would start it.
      const connected = await runMcp(
        ["connect", "test-stdio", "--config", configPath],
        { env: longEnv, timeout: DAEMON_COMMAND_MS },
      );
      expectCliFailure(connected);
      expect(connected.stderr).toMatch(/socket path is too long/);

      expect(listed.exitCode).toBe(connected.exitCode);
      expect(noMru.exitCode).toBe(connected.exitCode);
    },
  );

  it("connections/list and daemon status do not auto-spawn the daemon", async () => {
    const e = env();
    const listed = await runMcp(["connections/list", "--format", "json"], {
      env: e,
    });
    expectCliSuccess(listed);
    expect(JSON.parse(listed.stdout)).toEqual({ connections: [] });

    const status = await runMcp(["daemon", "status", "--format", "json"], {
      env: e,
    });
    expectCliSuccess(status);
    expect(JSON.parse(status.stdout)).toMatchObject({
      running: false,
      message: "Daemon is not running.",
    });

    // No daemon was started by status/list: it would have published its
    // token and lock (the socket file exists on POSIX only).
    expect(daemonMayBeLive(storageDir!)).toBe(false);
  });
});
