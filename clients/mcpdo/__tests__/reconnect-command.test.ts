/**
 * The `mcpdo connect …` command the daemon's errors print (#3294): that it
 * reopens the same connection, that it never carries a secret, and that it
 * says so when it is incomplete.
 *
 * The first suite runs each printed command back through a real shell and
 * `connect` from another directory, and compares what the daemon is sent.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
  describeReopen,
  formatReconnectCommand,
  redactUrls,
  type ConnectInvocation,
  type ReopenRecord,
} from "../src/connection/reconnect-command.js";
import { resolveCommandPath } from "../src/connection/resolve-command.js";
import { quoteShellArg } from "../src/connection/shell-quote.js";
import { ConnectionRegistry } from "../src/daemon/connections.js";
import type { ConnectParams } from "../src/daemon/protocol.js";
import { runMcp } from "./helpers/mcp-runner.js";
import { isWindows } from "./helpers/platform.js";

const callDaemon = vi.fn();

vi.mock("../src/daemon/index.js", () => ({
  callDaemon: (...args: unknown[]) => callDaemon(...args),
  ensureDaemon: async () => ({ socketPath: "/tmp/mcpdo-reconnect.sock" }),
  streamDaemon: vi.fn(),
}));

const MARKER = "[redacted]";

// Skipped on Windows: the round trip needs a POSIX shell to split the command.
// The quoting Windows gets is covered by the `quoteShellArg` cases below.
describe.skipIf(isWindows)(
  "the printed command reopens the same connection",
  () => {
    const originalCwd = process.cwd();
    let root: string;
    let here: string;
    let elsewhere: string;

    beforeEach(() => {
      callDaemon.mockReset();
      callDaemon.mockResolvedValue({ name: "x", serverIdentity: "x" });
      root = fs.realpathSync(
        fs.mkdtempSync(path.join(os.tmpdir(), "mcpdo reconnect-")),
      );
      here = path.join(root, "it's here");
      elsewhere = path.join(root, "elsewhere");
      fs.mkdirSync(here);
      fs.mkdirSync(elsewhere);
      const servers = {
        demo: { type: "streamable-http", url: "https://demo.example/mcp" },
        "my server": { type: "streamable-http", url: "https://my.example/mcp" },
        "team/demo": { type: "streamable-http", url: "https://t.example/mcp" },
        "@scoped": { type: "streamable-http", url: "https://s.example/mcp" },
        local: { command: "node", args: ["./server.js"] },
        relative: { command: "node", args: ["./server.js"], cwd: "sub" },
        pinned: { command: "node", args: ["./server.js"], cwd: root },
      };
      fs.writeFileSync(
        path.join(here, "servers.json"),
        JSON.stringify({ mcpServers: servers }),
      );
      fs.writeFileSync(
        path.join(here, "single.json"),
        JSON.stringify({ mcpServers: { only: servers.demo } }),
      );
      process.chdir(here);
    });

    afterEach(() => {
      process.chdir(originalCwd);
      fs.rmSync(root, { recursive: true, force: true });
    });

    async function connect(
      args: string[],
      env?: Record<string, string>,
    ): Promise<ConnectParams> {
      callDaemon.mockClear();
      const result = await runMcp(args, { env });
      expect(result).toMatchObject({ exitCode: 0 });
      return callDaemon.mock.calls[0]![1] as ConnectParams;
    }

    /** The words a POSIX shell splits the printed command into. */
    function shellWords(commandLine: string): string[] {
      const script = `mcpdo() { printf '%s\\0' "$@"; }; ${commandLine}`;
      return execFileSync("/bin/sh", ["-c", script], { encoding: "utf8" })
        .split("\0")
        .slice(0, -1);
    }

    const printed = (params: ConnectParams) =>
      formatReconnectCommand(params.name, params.reopen);

    it.each<[string, string[], string]>([
      [
        "an entry under its own name",
        ["connect", "demo", "--config", "servers.json"],
        "demo --config HERE/servers.json",
      ],
      [
        "a renamed entry",
        ["connect", "@work", "demo", "--config", "./servers.json"],
        "@work demo --config HERE/servers.json",
      ],
      [
        "--catalog, with the connection named by a flag",
        [
          "--connection",
          "work",
          "connect",
          "demo",
          "--catalog",
          "servers.json",
        ],
        "@work demo --catalog HERE/servers.json",
      ],
      [
        "the only entry of a file, not named",
        ["connect", "@work", "--config", "single.json"],
        "@work only --config HERE/single.json",
      ],
      [
        "an entry name with a space",
        ["connect", "my server", "--config", "servers.json"],
        "'my server' --config HERE/servers.json",
      ],
      [
        "an entry name that reads as a path",
        ["connect", "--server", "team/demo", "--config", "servers.json"],
        "--server=team/demo --config HERE/servers.json",
      ],
      [
        "an entry name that reads as a connection name",
        ["connect", "--server", "@scoped", "--config", "servers.json"],
        "@scoped --server=@scoped --config HERE/servers.json",
      ],
      [
        "a stdio entry started in the caller's directory",
        ["connect", "local", "--config", "servers.json"],
        "local --config HERE/servers.json --cwd HERE",
      ],
      [
        "a stdio entry with a relative directory",
        ["connect", "relative", "--config", "servers.json"],
        "relative --config HERE/servers.json --cwd HERE/sub",
      ],
      [
        "a stdio entry with an absolute directory",
        ["connect", "pinned", "--config", "servers.json"],
        "pinned --config HERE/servers.json",
      ],
      [
        "--cwd over the entry's own directory",
        ["connect", "pinned", "--config", "servers.json", "--cwd", "sub"],
        "pinned --config HERE/servers.json --cwd HERE/sub",
      ],
      [
        "the settings flags",
        [
          ...["connect", "demo", "--config", "servers.json", "--era", "modern"],
          ...["--elicit", "off", "--connect-timeout", "5", "--ema", "--dpop"],
          ...["--idle-timeout", "600s", "--max-response-size", "64"],
        ],
        "demo --config HERE/servers.json --connect-timeout 5 " +
          "--max-response-size 64 --era modern " +
          "--elicit off --ema --dpop --idle-timeout 10m",
      ],
      [
        "an ad-hoc URL",
        ["connect", "https://example.com/mcp"],
        "https://example.com/mcp",
      ],
      [
        "a named ad-hoc URL with a transport",
        ["connect", "@api", "https://example.com/x", "--transport", "http"],
        "@api https://example.com/x --transport http",
      ],
      [
        "--server-url",
        ["connect", "@api", "--server-url", "https://example.com/mcp"],
        "@api --server-url https://example.com/mcp",
      ],
      [
        "an ad-hoc command",
        ["connect", "node", "./server.js"],
        "@node --cwd HERE -- NODE ./server.js",
      ],
      [
        "a command with flags and awkward arguments",
        [
          ...[
            "connect",
            "@srv",
            "--cwd",
            "sub",
            "--",
            "node",
            "./my server.js",
          ],
          ...["--mode", 'it\'s $HOME `x` "y" *', "--", ""],
        ],
        "@srv --cwd HERE/sub -- NODE './my server.js' --mode " +
          `'it'\\''s $HOME \`x\` "y" *' -- ''`,
      ],
      [
        "a bare command word",
        ["connect", "node", "--transport", "stdio"],
        "@node --transport stdio --cwd HERE -- NODE",
      ],
    ])("%s", async (_label, args, expected) => {
      const original = await connect(args);
      const command = printed(original);
      const quotedHere = (suffix: string) => quoteShellArg(here + suffix);
      expect(command).toBe(
        "  mcpdo connect " +
          expected
            .replace(/HERE([\w./]*)/g, (_m, suffix: string) =>
              quotedHere(suffix),
            )
            .replace("NODE", quoteShellArg(resolveCommandPath("node"))),
      );

      process.chdir(elsewhere);
      const reopened = await connect(shellWords(command));
      expect(reopened).toEqual(original);
    });

    it("runs the program a relative PATH entry resolved to", async () => {
      for (const dir of [here, elsewhere]) {
        fs.mkdirSync(path.join(dir, "bin"));
        fs.writeFileSync(path.join(dir, "bin", "srv"), "", { mode: 0o755 });
      }
      const env = { PATH: `./bin:${process.env.PATH}` };
      const original = await connect(["connect", "srv", "x.js"], env);
      process.chdir(elsewhere);
      const reopened = await connect(shellWords(printed(original)), env);
      expect(reopened).toEqual(original);
    });

    it("repeats the catalog MCP_CATALOG_PATH named", async () => {
      const original = await connect(["connect", "demo"], {
        MCP_CATALOG_PATH: "servers.json",
      });
      process.chdir(elsewhere);
      expect(await connect(shellWords(printed(original)))).toEqual(original);
    });

    it("is complete once the marked values are put back", async () => {
      const original = await connect([
        ...["connect", "@srv", "-e", "API=one", "-e", "EMPTY="],
        ...["--header", "X-Team: two", "--"],
        ...[
          "node",
          "server.js",
          "--token",
          "three",
          "--url=https://h/x?k=four",
        ],
      ]);
      const command = printed(original);
      expect(command).toContain(`${MARKER} marks a value left out`);
      const values = ["one", "two", "three", "k=four"];
      for (const value of values) expect(command).not.toContain(value);

      process.chdir(elsewhere);
      const words = shellWords(command.split("\n")[0]!).map((word) =>
        word.replace(MARKER, () => values.shift()!),
      );
      const reopened = await connect(words);
      expect(values).toEqual([]);
      expect(reopened).toEqual(original);
    });

    it("puts --relogin before an ad-hoc command, as an option of connect", async () => {
      const { name, reopen } = await connect(["connect", "node", "server.js"]);
      expect(formatReconnectCommand(name, reopen, { relogin: true })).toMatch(
        / --relogin -- \S*node\S* server\.js$/,
      );
    });
  },
);

describe("secrets stay out of the record", () => {
  const stdio = (...target: string[]): ReopenRecord =>
    describeReopen({
      name: target[0]!,
      target,
      cwd: "/work",
      serverConfig: { type: "stdio", command: target[0]!, args: [] },
    });

  it.each<[string, string[], string[]]>([
    ["a secret flag", ["--api-key", "hunter2"], ["--api-key", MARKER]],
    ["a secret flag with =", ["--token=hunter2"], [`--token=${MARKER}`]],
    ["a password flag", ["--db-pass", "hunter2"], ["--db-pass", MARKER]],
    ["an environment pair", ["-e", "REGION=x"], ["-e", `REGION=${MARKER}`]],
    ["a header", ["-H", "X-Team:x"], ["-H", `X-Team: ${MARKER}`]],
    [
      "a header flag with =",
      ["--header=X-Team:x"],
      [`--header=X-Team: ${MARKER}`],
    ],
    ["a spaced header", ["X-Team: x"], [`X-Team: ${MARKER}`]],
    ["a bare credential header", ["X-Token:x"], [`X-Token: ${MARKER}`]],
    ["inline JSON", ['{"a":"b"}'], [MARKER]],
    ["a script that assigns", ["-c", "cd /x; A=b node x.js"], ["-c", MARKER]],
    ["a phrase naming a secret", ["-c", "x --token b"], ["-c", MARKER]],
    ["a database URL", ["pg://u:p@h/db"], [`pg://${MARKER}@h/db`]],
    ["a URL without a scheme", ["u:p@h/db"], [MARKER]],
    ["a token by its shape", ["sk-Ab12Cd34Ef56Gh78Ij"], [MARKER]],
    ["a token attached to a flag", ["-pAb12Cd34Ef56Gh78Ij"], [MARKER]],
    ["a UUID", ["123e4567-e89b-12d3-a456-426614174000"], [MARKER]],
  ])("%s", (_label, args, shown) => {
    expect(stdio("./srv", ...args)).toMatchObject({
      command: ["./srv", ...shown],
      redacted: true,
    });
  });

  it("keeps ordinary arguments", () => {
    const target = [
      ...["./npx", "-y", "@modelcontextprotocol/server-everything@2026.1.1"],
      ...[
        "--port",
        "8080",
        "--root=/data",
        "-v",
        "/a:/b",
        "C:\\x",
        "--x=",
        ".",
      ],
      ...["run the server", "https://example.com/mcp"],
    ];
    const record = stdio(...target);
    expect(record.command).toEqual(target);
    expect(record).not.toHaveProperty("redacted");
  });

  it("keeps a token-like argument that is a file, and any program name", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mcpdo-args-"));
    try {
      const file = "build-Ab12Cd34Ef56Gh78Ij.js";
      fs.writeFileSync(path.join(dir, file), "");
      const target = ["/nix/store/ab12cd34ef56gh78ij-node/bin/node", file];
      const record = describeReopen({
        name: "x",
        target,
        cwd: dir,
        serverConfig: { type: "stdio", command: target[0]! },
      });
      expect(record).toEqual({ args: ["@x", "--cwd", dir], command: target });
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it.each([
    ["https://example.com/mcp", "https://example.com/mcp"],
    ["https://h:8080/mcp?", "https://h:8080/mcp"],
    ["http://[::1]:80/mcp#", "http://[::1]:80/mcp"],
    ["https://u:p@h/mcp", `https://${MARKER}@h/mcp`],
    ["https://h/mcp?team=x&k=y#z", `https://h/mcp?${MARKER}#${MARKER}`],
    ["https://h/s/Ab12Cd34Ef56Gh78/mcp", `https://h/s/${MARKER}/mcp`],
    ["https://u:p/w@h/mcp", `https://${MARKER}`],
    ["http://a/b,http://u:p@h/", `http://a/b,http://${MARKER}@h/`],
    ["http://a,http://u:p@h/", `http://${MARKER}`],
    ["https://h/m?token=https://vault.example/x", `https://h/m?${MARKER}`],
    ["https://h/m?token=a b", `https://h/m?${MARKER}`],
    ["https://proxy/https://u:p@h/x", `https://proxy/https://${MARKER}@h/x`],
    ["work", "work"],
  ])("redactUrls(%s)", (url, shown) => {
    expect(redactUrls(url)).toBe(shown);
  });

  it("redacts an entry named after its URL", () => {
    const entryName = "https://u:hunter2@h/mcp?token=abc";
    const record = describeReopen({
      name: "work",
      entryName,
      serverConfig: { type: "streamable-http", url: entryName },
    });
    expect(record).toEqual({
      args: ["@work", `--server=https://${MARKER}@h/mcp?${MARKER}`],
      redacted: true,
    });
  });

  it("omits -e for a URL server, which ignores it", () => {
    const invocation: ConnectInvocation = {
      name: "demo",
      entryName: "demo",
      serverConfig: { type: "sse", url: "https://h/sse" },
      env: { A: "b" },
    };
    expect(describeReopen(invocation)).toEqual({ args: ["demo"] });
  });
});

describe("formatReconnectCommand without a record", () => {
  it("falls back to the name and says what that assumes", () => {
    expect(
      formatReconnectCommand("my conn", undefined, { relogin: true }),
    ).toBe(
      `  mcpdo connect ${quoteShellArg("my conn")} --relogin\n` +
        "mcpdo has no record of how 'my conn' was opened. If it was not the " +
        "entry of that name in your default catalog, repeat the target and " +
        "options you opened it with.",
    );
  });

  it("does not repeat a credential in a name taken from a URL", () => {
    const text = formatReconnectCommand("https://u:hunter2@h/mcp", undefined);
    expect(text).not.toContain("hunter2");
    expect(text).toContain(`${MARKER} marks a value left out`);
  });
});

describe("quoteShellArg", () => {
  it.each<[NodeJS.Platform, string, string]>([
    ["linux", "@work", "@work"],
    ["linux", "a=b", "a=b"],
    ["linux", "=ls", "'=ls'"],
    ["linux", "", "''"],
    ["linux", "it's", "'it'\\''s'"],
    ["win32", "C:\\a\\b.json", "C:\\a\\b.json"],
    ["win32", "C:\\my dir\\", '"C:\\my dir\\\\"'],
    ["win32", "C:\\a\\", '"C:\\a\\\\"'],
    ["win32", "@work", '"@work"'],
    ["win32", 'a\\"b', '"a\\\\\\"b"'],
    ["win32", "", '""'],
  ])("%s: %s", (platform, arg, quoted) => {
    expect(quoteShellArg(arg, platform)).toBe(quoted);
  });
});

describe("the daemon's 'isn't connected' message", () => {
  const params: ConnectParams = {
    name: "work",
    serverConfig: { type: "stdio", command: "node" },
    serverIdentity: "node",
    // Registers without a live server behind it.
    pendingOnAuthRequired: true,
    reopen: { args: ["@work", "demo", "--config", "/a/b.json"] },
  };

  async function messageAfter(...opened: ConnectParams[]): Promise<string> {
    const { InspectorClient } = await import("@inspector/core/mcp/index.js");
    const spy = vi
      .spyOn(InspectorClient.prototype, "connect")
      .mockRejectedValue(Object.assign(new Error("boom"), { status: 401 }));
    const registry = new ConnectionRegistry(0);
    try {
      for (const each of opened) await registry.connect(each);
      if (opened.length > 0) await registry.disconnect("work", true);
      registry.resolve("work", true);
    } catch (error) {
      return (error as Error).message;
    } finally {
      spy.mockRestore();
      await registry.disconnectAll();
    }
    throw new Error("resolve did not throw");
  }

  it("names the way a closed connection was opened", async () => {
    expect(await messageAfter(params)).toBe(
      "Connection 'work' isn't connected. Before using it you must connect " +
        `using:\n  mcpdo connect ${quoteShellArg("@work")} demo --config /a/b.json`,
    );
  });

  it.each([
    ["never opened", []],
    [
      "last opened by a connect that sent no record",
      [params, { ...params, reopen: undefined }],
    ],
  ])("falls back for a name %s", async (_label, opened) => {
    const message = await messageAfter(...opened);
    expect(message).toContain("\n  mcpdo connect work\n");
    expect(message).toContain("no record of how 'work' was opened");
  });
});
