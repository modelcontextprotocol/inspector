/**
 * Builds the `mcpdo connect …` command that daemon errors tell the user to run
 * (#3294). A connection's name is not enough to reopen it: it may have been
 * opened under a name of its own, from another catalog or config file, or
 * against an ad-hoc target. So `connect` records what it was given
 * ({@link describeReopen}) and sends that to the daemon, which prints it back
 * ({@link formatReconnectCommand}).
 *
 * The record is made safe to print here, before it is sent: header and `-e`
 * values are never copied into it, and anything else that looks like a
 * credential is replaced with a marker. The message says so when that
 * happened, so the command is never a silently different one.
 */

import { existsSync } from "node:fs";
import path from "node:path";
import { REDACTED_CONFIG_VALUE as REDACTED } from "@inspector/core/mcp/redactEnv.js";
import { isSensitiveHeaderName } from "@inspector/core/mcp/sensitiveNames.js";
import type { MCPServerConfig } from "@inspector/core/mcp/types.js";
import { formatIdleTimeout } from "./idle-timeout.js";
import { resolveCommandPath } from "./resolve-command.js";
import { quoteShellArg } from "./shell-quote.js";

/** How a connection was opened, already free of secrets. */
export type ReopenRecord = {
  /** Arguments of `mcpdo connect`, up to any `--`. */
  args: string[];
  /** An ad-hoc stdio command line, printed after `--`. */
  command?: string[];
  /** Some value in `args` or `command` was replaced with the marker. */
  redacted?: boolean;
};

/** What one `mcpdo connect` was given, as resolved by its action. */
export type ConnectInvocation = {
  /** The connection's name, without the `@`. */
  name: string;
  /** The catalog/config entry connected; absent for an ad-hoc target. */
  entryName?: string;
  /** `--catalog`, or the catalog `MCP_CATALOG_PATH` named. */
  catalogPath?: string;
  configPath?: string;
  /** An ad-hoc target's positional tokens. */
  target?: string[];
  transport?: string;
  serverUrl?: string;
  /** `--cwd` as given. */
  cwd?: string;
  /** The server config, before its defaults are pinned to this shell. */
  serverConfig: MCPServerConfig;
  env?: Record<string, string>;
  headers?: Record<string, string>;
  connectTimeout?: number;
  maxResponseSizeMb?: number;
  era?: string;
  elicit?: string;
  ema?: boolean;
  dpop?: boolean;
  idleTimeoutMs?: number;
};

/**
 * The `connect` arguments that reopen this connection from any directory:
 * paths are made absolute here, in the caller's.
 *
 * Left out on purpose, because they say how to run one `connect` rather than
 * what to connect to: `--relogin`, `--oauth-debug`, `--format` / `--plain`,
 * and `--stored-auth-only`, which would refuse the sign-in that most of these
 * messages ask for.
 */
export function describeReopen(invocation: ConnectInvocation): ReopenRecord {
  const { name, entryName, serverConfig } = invocation;
  const args: string[] = [];
  const isUrlServer =
    serverConfig.type === "sse" || serverConfig.type === "streamable-http";
  // An ad-hoc program is recorded as the file this shell's PATH resolves it to,
  // which is what runs: another shell or directory may resolve it otherwise.
  const target = (invocation.target ?? []).map((token, i) =>
    i === 0 && !isUrlServer ? resolveCommandPath(token) : token,
  );
  let command: string[] | undefined;
  let redacted = false;
  const safe = (value: string, redact: (value: string) => string): string => {
    const shown = redact(value);
    if (shown !== value) redacted = true;
    return shown;
  };
  const option = (flag: string, value: string | undefined): void => {
    if (value !== undefined) args.push(flag, value);
  };
  const pairs = (
    flag: string,
    separator: string,
    values: Record<string, string> = {},
  ): void => {
    for (const [key, value] of Object.entries(values)) {
      const shown = safe(value, (v) => (v === "" ? v : REDACTED));
      args.push(flag, `${key}${separator}${shown}`);
    }
  };

  // `connect` names a connection after its entry or its target's first token
  // unless told otherwise, so the name is printed only when it differs.
  if (name !== (entryName ?? target[0])) {
    args.push(`@${safe(name, redactUrls)}`);
  }
  if (entryName !== undefined) {
    // A positional that starts with `@` or `-`, or that looks like a path or
    // URL, is read as something other than an entry name.
    const shown = safe(entryName, redactUrls);
    args.push(/^[@.~-]|[/\\]/.test(entryName) ? `--server=${shown}` : shown);
  } else if (isUrlServer) {
    args.push(...target.map((token) => safe(token, redactUrls)));
  } else {
    command = redactCommandLine(
      target,
      path.resolve(invocation.cwd ?? process.cwd()),
    );
    if (command.some((token, i) => token !== target[i])) redacted = true;
  }

  option("--catalog", absolute(invocation.catalogPath));
  option("--config", absolute(invocation.configPath));
  option("--transport", invocation.transport);
  if (invocation.serverUrl !== undefined) {
    option("--server-url", safe(invocation.serverUrl, redactUrls));
  }
  option("--cwd", cwdToRepeat(serverConfig, invocation.cwd));
  // A URL server ignores `-e`; repeating it would only ask for a value back.
  if (!isUrlServer) pairs("-e", "=", invocation.env);
  pairs("--header", ": ", invocation.headers);
  option("--connect-timeout", invocation.connectTimeout?.toString());
  option("--max-response-size", invocation.maxResponseSizeMb?.toString());
  option("--era", invocation.era);
  option("--elicit", invocation.elicit);
  if (invocation.ema === true) args.push("--ema");
  if (invocation.dpop === true) args.push("--dpop");
  if (invocation.idleTimeoutMs !== undefined) {
    option("--idle-timeout", formatIdleTimeout(invocation.idleTimeoutMs));
  }

  return { args, ...(command && { command }), ...(redacted && { redacted }) };
}

/**
 * The command that reopens connection `name`, indented for the end of a
 * message, with a note under it when running it as printed is not enough.
 *
 * `record` is absent for a name this daemon never opened, and for a
 * connection whose `connect` sent none. The name is then all there is to go
 * on, and the note says so.
 */
export function formatReconnectCommand(
  name: string,
  record: ReopenRecord | undefined,
  options: { relogin?: boolean } = {},
): string {
  const shownName = redactUrls(name);
  const {
    args,
    command,
    redacted = false,
  }: ReopenRecord = record ?? {
    args: [shownName],
    redacted: shownName !== name,
  };
  const words = [
    ...args,
    ...(options.relogin === true ? ["--relogin"] : []),
    ...(command ? ["--", ...command] : []),
  ].map((word) => quoteShellArg(word));
  const lines = [`  mcpdo connect ${words.join(" ")}`];
  if (redacted) {
    lines.push(
      `${REDACTED} marks a value left out because it may be secret. Put the ` +
        `original back before running the command.`,
    );
  }
  if (!record) {
    lines.push(
      `mcpdo has no record of how '${shownName}' was opened. If it was not ` +
        `the entry of that name in your default catalog, repeat the target ` +
        `and options you opened it with.`,
    );
  }
  return lines.join("\n");
}

function absolute(file: string | undefined): string | undefined {
  return file === undefined ? undefined : path.resolve(file);
}

/**
 * `--cwd` for a stdio server whose directory depends on this invocation: it
 * was given as a flag, or the entry names none (or a relative one) and so the
 * shell's own was used. An entry with an absolute `cwd` needs no repeating.
 */
function cwdToRepeat(
  config: MCPServerConfig,
  flag: string | undefined,
): string | undefined {
  if (config.type === "sse" || config.type === "streamable-http") {
    return undefined;
  }
  if (!flag && config.cwd && path.isAbsolute(config.cwd)) return undefined;
  // The same resolution as `pinStdioConfigToCaller`.
  return path.resolve(flag ?? config.cwd ?? process.cwd());
}

/**
 * `text` without the parts of a URL in it that can carry a credential: the
 * userinfo, the query, the fragment, and any path segment that looks like a
 * token. All of the query goes, not just the parameters with known names,
 * because a server is free to call its key anything.
 *
 * A URL is taken to run to the end of `text`, spaces and all, so a query
 * whose value is itself a URL (`?token=https://…`) goes with the rest of it.
 * Only a path is searched for a further URL (`https://proxy/https://…`).
 */
export function redactUrls(text: string): string {
  const schemeEnd = text.indexOf("://");
  if (schemeEnd === -1) return text;
  const hostStart = schemeEnd + "://".length;
  const start = text.slice(0, hostStart);
  const [, authority = "", pathname = "", query = "", fragment = ""] =
    /^([^/?#]*)([^?#]*)(\?[^#]*)?(#.*)?$/s.exec(text.slice(hostStart)) ?? [];
  const at = authority.lastIndexOf("@");
  // A `:` that introduces no port means this is not where the host ends: a
  // password holding a `/`, `?` or `#`, or a second URL right after this one.
  if (at === -1 && !authority.startsWith("[") && /:(?!\d+$)/.test(authority)) {
    return `${start}${REDACTED}`;
  }
  return [
    start,
    at === -1 ? authority : `${REDACTED}${authority.slice(at)}`,
    redactUrls(pathname)
      .split("/")
      .map((segment) => (looksLikeToken(segment) ? REDACTED : segment))
      .join("/"),
    query.length > 1 ? `?${REDACTED}` : "",
    fragment.length > 1 ? `#${REDACTED}` : "",
  ].join("");
}

/** A UUID, or a long unbroken run of letters mixed with digits. */
function looksLikeToken(text: string): boolean {
  return (
    /[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}/i.test(text) ||
    (text.match(/[a-z0-9]{16,}/gi) ?? []).some(
      (run) => /\d/.test(run) && /[a-z]/i.test(run),
    )
  );
}

/** Whether a flag or a phrase names a credential. */
function namesSecret(text: string): boolean {
  return (
    isSensitiveHeaderName(text) ||
    /key|pass|pwd|credential|bearer|signature/i.test(text)
  );
}

/**
 * An ad-hoc stdio command line with its likely credentials replaced. The
 * arguments belong to a program mcpdo knows nothing about, so this goes by
 * shape and errs towards hiding: a value hidden needlessly costs the user a
 * moment, and the message tells them it is missing.
 */
function redactCommandLine(tokens: string[], cwd: string): string[] {
  let flag: string | undefined;
  return tokens.map((token, i) => {
    // The program itself: a path or a name, which may well hold a hash.
    if (i === 0) return token;
    const owner = flag;
    flag = undefined;
    if (!token.startsWith("-")) return redactValue(token, owner, cwd);
    const eq = token.indexOf("=");
    if (eq === -1) {
      flag = token;
      return redactValue(token, undefined, cwd);
    }
    const name = token.slice(0, eq);
    return `${name}=${redactValue(token.slice(eq + 1), name, cwd)}`;
  });
}

/** One argument, given the flag it is the value of, if any. */
function redactValue(
  value: string,
  flag: string | undefined,
  cwd: string,
): string {
  if (value === "") return value;
  if (flag !== undefined && namesSecret(flag)) return REDACTED;
  // `Name: value`, whatever the name when a header flag introduced it.
  const header = /^([a-z][\w-]*):(\s*)./is.exec(value);
  if (
    header &&
    (/^(-H|--headers?)$/.test(flag ?? "") ||
      header[2] !== "" ||
      namesSecret(header[1]!))
  ) {
    return `${header[1]}: ${REDACTED}`;
  }
  // `NAME=value`, as in `docker run -e`. An environment variable's name does
  // not say whether its value is secret (see `redactEnv`).
  const assignment = /^([a-z_]\w*)=./is.exec(value);
  if (assignment) return `${assignment[1]}=${REDACTED}`;
  const opaque =
    // Inline JSON, and a script or phrase that assigns or names a secret.
    /^\s*[[{]/.test(value) ||
    (/\s/.test(value) && (value.includes("=") || namesSecret(value))) ||
    // `user:password@host` with no scheme.
    /^[^/\s:@]+:[^/\s@]+@/.test(value);
  if (opaque) return REDACTED;
  if (value.includes("://")) return redactUrls(value);
  return looksLikeToken(value) && !existsSync(path.resolve(cwd, value))
    ? REDACTED
    : value;
}
