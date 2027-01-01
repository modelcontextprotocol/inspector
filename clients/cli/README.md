# MCP Inspector CLI Client

CLI for the Inspector: connect, run a `--method`, disconnect. Invoked as `mcp-inspector --cli`.

## Running the CLI

You can run the CLI via `npx`:

```bash
npx @modelcontextprotocol/inspector --cli node build/index.js
```

Supports tools, resources, and prompts (plus `--method servers/list` / `servers/show` to read catalog entries, and `servers/add` / `servers/edit` / `servers/remove` to change them, without connecting).

> Coming from the v1 CLI? See the [v1 → v2 migration guide](../../docs/v1-to-v2-migration.md) — every v1 flag still exists, but exit codes, argument ordering, and the `--` separator changed.

### Examples

**Basic usage**

```bash
npx @modelcontextprotocol/inspector --cli node build/index.js
```

**With a configuration file**

```bash
npx @modelcontextprotocol/inspector --cli --config path/to/config.json --server myserver
```

**List available tools**

```bash
npx @modelcontextprotocol/inspector --cli node build/index.js --method tools/list
```

**Call a specific tool**

```bash
npx @modelcontextprotocol/inspector --cli node build/index.js --method tools/call --tool-name mytool --tool-arg key=value --tool-arg another=value2
```

**Call a tool with JSON arguments**

```bash
npx @modelcontextprotocol/inspector --cli node build/index.js --method tools/call --tool-name mytool --tool-arg 'options={"format": "json", "max_tokens": 100}'
```

**List available resources**

```bash
npx @modelcontextprotocol/inspector --cli node build/index.js --method resources/list
```

**List available prompts**

```bash
npx @modelcontextprotocol/inspector --cli node build/index.js --method prompts/list
```

### Remote Servers

You can also connect to remote MCP servers using HTTP or SSE transports.

**Connect to a remote MCP server (transport inferred from a `/mcp` or `/sse` path)**

```bash
npx @modelcontextprotocol/inspector --cli https://my-mcp-server.example.com/mcp --method tools/list
```

There is no default transport: a URL whose path ends in neither `/mcp` nor `/sse` needs an explicit `--transport http` or `--transport sse`, as below. A target is either a positional command/URL or `--server-url`, never both, and `--transport stdio` cannot be used with a URL — either combination is refused rather than resolved by precedence.

**Connect with Streamable HTTP transport**

```bash
npx @modelcontextprotocol/inspector --cli https://my-mcp-server.example.com --transport http --method tools/list
```

**Pass custom headers**

```bash
npx @modelcontextprotocol/inspector --cli https://my-mcp-server.example.com --transport http --method tools/list --header "X-API-Key: your-api-key"
```

Custom headers go to the MCP endpoint and to the OAuth requests the Inspector sends to **that server's own origin** — discovery, dynamic client registration, the token and revocation requests — so a deployment that routes by header (`X-Environment: staging`) is authorized against the same environment it is inspected in ([#2985](https://github.com/modelcontextprotocol/inspector/issues/2985)). They are never sent to an authorization server on another origin, a header the OAuth request sets itself is never replaced, and `Authorization` and `Cookie` are not copied. The browser's visit to the authorization page is a navigation and cannot carry them. This holds for every client.

When a server is loaded from a `--catalog`/`--config` file, its per-server settings (headers, connection/request timeouts, OAuth, and `roots`) are applied to the connection — the same resolution the TUI uses. A `--header` flag overrides the file's headers for that run while leaving the file's timeouts and OAuth in place.

The file is the only durable way to give a run its roots: there is no roots flag, and `--method roots/set` applies only to that one short-lived connection. Roots configured for a server (the same field the web UI's Server Settings writes) are advertised at connect, so a server that asks for `roots/list` — `@modelcontextprotocol/server-filesystem` does, to learn its allowed directories — gets them.

**Environment-variable semantics.** `MCP_CATALOG_PATH` is honored only when no ad-hoc target is given (positional command, `--server-url`, or `--transport`) and no `--config` file is named — so a shell that exports it can still run one-off ad-hoc invocations, or open a read-only `--config` file, without hitting the catalog conflict. `MCP_STORAGE_DIR` sets the storage directory used by the OAuth persist backend (`<MCP_STORAGE_DIR>/oauth.json`); the per-file `MCP_INSPECTOR_OAUTH_STATE_PATH` override still takes precedence over it. Every variable the CLI reads is listed in [Environment variables](../../docs/environment-variables.md).

### HTTP proxy support

Connections to remote HTTP/SSE servers honor the conventional proxy environment variables: `HTTPS_PROXY` / `HTTP_PROXY` (and their lowercase forms) select the proxy, and `NO_PROXY` exempts hosts. This applies to every Node client — CLI, TUI, and the web backend — with no inspector-specific flag. It also covers **OAuth discovery and token requests**.

OAuth requests go through the destination guard rather than the plain proxied fetch: it reads the same variables, refuses link-local and cloud-metadata targets, and pins each direct connection to the addresses it checked ([#2749](https://github.com/modelcontextprotocol/inspector/issues/2749)). What it can and cannot promise behind a proxy is in [Outbound fetch destination guard](../web/README.md#outbound-fetch-destination-guard).

Proxy routing is powered by the [`undici`](https://www.npmjs.com/package/undici) package (declared in the **root** manifest only; `^8.x` requires Node `>= 22.19.0`, below the Inspector's supported floor of `^22.23.4 || ^24.22.1 || >=26.12.1`). It is imported lazily on the first request and, for MCP traffic, only when a proxy variable is set, so MCP connections without a proxy configured pay no cost. OAuth requests load it either way, for the destination guard.

**Both halves of the pair come from userland undici — its `fetch` _and_ its `EnvHttpProxyAgent` ([#2067](https://github.com/modelcontextprotocol/inspector/issues/2067)).** The obvious-looking alternative is to hand the agent to Node's built-in `fetch` as a `dispatcher`, which is what v2.0.0–2.3.0 did. That couples two _different copies_ of undici at the dispatcher handler interface, and that interface is not stable across majors: Node 22 embeds undici 6, Node 24 embeds 7, Node 26 embeds 8. A userland undici 8 agent handed a built-in undici 7 handler is rejected outright — `fetch failed: invalid onRequestStart method` — and the request never leaves the process. Keeping both sides inside one copy is what makes proxying work unchanged on every line the floor admits, Node 22 through Node 26. (Node's own `NODE_USE_ENV_PROXY` is not a substitute: it exists at our floor, added in 22.21.0, but it is opt-in at process start and still experimental, so a user who only exports `HTTPS_PROXY` would not get it.)

Because undici's `Response` is a different class from `globalThis.Response`, the proxied fetch re-wraps each response as a genuine global `Response`, streaming preserved. Without that, `res instanceof Response` is `false` for callers that test it — including the MCP SDK, whose OAuth error formatter would degrade every message to `Raw body: [object Response]`.

`undici` is declared **only** in the root `package.json`, and every client's bundler config lists it as `external` (this client's is `clients/cli/tsdown.config.ts`). Both halves matter: the bundler auto-externalizes what the _nearest_ manifest declares, so without the explicit entry the web and TUI bundles inlined it — and a CommonJS package inlined into an ESM bundle throws `Dynamic require of "assert" is not supported` the first time it is used. `npm run verify:bundle-externals` is the durable guard.

### Shell completion

`--completion <bash|zsh|fish>` prints a completion script for `mcp-inspector` on stdout and exits without connecting to anything. The first word completes the launcher's mode flags (`--cli`, `--web`, `--tui`); after `--cli` it completes every CLI flag, the `--method` names (`tools/list`, `tools/call`, `servers/list`, …) and the finite values of `--transport`, `--log-level`, `--format` and `--protocol-era`. Path flags (`--catalog`, `--config`, `--cwd`, `--client-config`) and the stdio target command fall back to file completion.

```bash
# bash — current shell, or persist it
source <(mcp-inspector --cli --completion bash)
mcp-inspector --cli --completion bash > ~/.local/share/bash-completion/completions/mcp-inspector

# zsh — current shell (after compinit), or save it on your $fpath
source <(mcp-inspector --cli --completion zsh)
mcp-inspector --cli --completion zsh > "${fpath[1]}/_mcp-inspector"

# fish
mcp-inspector --cli --completion fish > ~/.config/fish/completions/mcp-inspector.fish
```

The flag list is read from the CLI's own commander definition when the script is generated, so it cannot drift from `--help`; regenerate the script after upgrading to pick up new flags. Only `--cli` mode is completed — web and TUI flags are not.

## Options

### MCP server (which server to connect to)

Options that specify the MCP server (catalog/config file, ad-hoc command/URL, env vars, headers) are shared by the Web, CLI, and TUI and are documented in [MCP server configuration](../../docs/mcp-server-configuration.md): `--catalog` (writable catalog, seeded **empty** if missing; default `~/.mcp-inspector/mcp.json` or `MCP_CATALOG_PATH`), `--config` (read-only session, errors if absent), `--server`, `-e`, `--cwd`, `--header`, `--protocol-era` (`legacy`/`auto`/`modern`; sets the era an ad-hoc run negotiates, or overrides a file's `protocolEra`), `--transport`, `--server-url`, and the positional `[target...]`. The CLI adds `--server-card` and `--card-var`, which name the server from a Server Card instead; see [Connecting from a Server Card](#connecting-from-a-server-card---server-card). `--catalog` and `--config` are mutually exclusive, and neither combines with an ad-hoc target.

### CLI-specific (what to invoke)

| Option                                       | Description                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| -------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `--method <method>`                          | MCP method to invoke. Supports `initialize` (connect-only probe → `{serverInfo, protocolVersion, capabilities, instructions}`), `tools/list`, `tools/call`, `resources/list`, `resources/read`, `resources/templates/list`, `prompts/list`, `prompts/get`, `logging/setLevel`, `skills/list`, `skills/get`, `resources/directory/read`, `events/list`, `events/poll` (see [Events](#events-eventslist-eventspoll)), plus catalog-only `servers/list` / `servers/show` and `servers/add` / `servers/edit` / `servers/remove` (no MCP connect; see [Editing the server catalog](#editing-the-server-catalog)), and `server-card/check <url-or-domain>` (no MCP connect; see [Server Card hosting checks](#server-card-hosting-checks-server-cardcheck)). Stream / session-only methods (e.g. `logging/tail`) are rejected.                                                                                                                                                                                                                                                                 |
| `--rename <name>`                            | New name for the entry, with `--method servers/edit` only. Secrets stored under the old name move with it.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| `--tool-name <name>`                         | Tool name (for `tools/call`).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| `--tool-arg <key=value>`                     | Tool argument; repeat for multiple. Typed by the tool's `inputSchema` ([#3075](https://github.com/modelcontextprotocol/inspector/issues/3075)): a property declared `"type": "string"` gets the text as typed (`zip=10001` sends `"10001"`, `version=1.10` sends `"1.10"`; a whole JSON string literal such as `zip='"10001"'` is unquoted, as before). A `number` / `integer` / `boolean` / `object` / `array` property is JSON-parsed (`count=1` sends `1`, `key='{"json":true}'` an object), and a value that does not parse to that type is a usage error (exit 1) naming the key. A key the schema does not declare, or one with a union type, is JSON-parsed when it parses and sent as the text when it does not. `key=` is the empty string: sent as `""` to a string or undeclared property, and a usage error for a typed non-string one. Where a value is JSON-parsed, an integer literal past ±2^53 (`id=12345678901234567890`) is refused rather than silently rounded; declare the property a string, or quote it (`id='"12345678901234567890"'`), to send it as a string. |
| `--tool-args-json <json>`                    | Tool arguments as a single JSON object (e.g. `'{"zip":"10001"}'`). Passed verbatim — no `key=value` coercion, so `"012"` stays a string, even where the `inputSchema` declares a number ([#3328](https://github.com/modelcontextprotocol/inspector/issues/3328)). An integer past ±2^53 is refused rather than rounded, since a JSON number is a double; send it as a JSON string. Mutually exclusive with `--tool-arg`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| `--uri <uri>`                                | Resource URI (`resources/read`), directory URI (`resources/directory/read`), or skill URI (`skills/get`).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| `--cursor <cursor>`                          | Opaque pagination cursor for `resources/directory/read` — pass back the `nextCursor` from the previous page. The listing is not recursive and pages are not aggregated: SEP-2640 gives the cursor to the client, and descending is the caller's job. For `events/poll`, the subscription position: pass back the `cursor` the previous poll returned; omitted, the poll starts from now.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| `--event-name <name>`                        | Event type name (for `events/poll`).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| `--event-arg <key=value>`                    | Event subscription argument (for `events/poll`); repeat for multiple. Values are JSON-parsed when they parse and sent as the text when they do not (no schema types them, unlike `--tool-arg`). An argument the event type annotates with `x-mcp-header` is also sent as its `Mcp-Param-*` header.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| `--prompt-name <name>`                       | Prompt name (for `prompts/get`).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| `--prompt-args <key=value>`                  | Prompt arguments; repeat for multiple. Values are sent verbatim as strings (`price=1.50` sends `"1.50"`; `q=` sends `""`).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| `--log-level <level>`                        | Logging level for `logging/setLevel` (e.g. `debug`, `info`).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| `--metadata <key=value>`                     | General `_meta` entries (key=value); applied to all methods. The value is JSON-parsed when it parses, so `trace={"id":"abc"}` sends a real object and `n=3` a number; anything that is not valid JSON is sent as the literal string. An integer literal past ±2^53 is refused rather than rounded, like `1e400`. Merged **over** the server's persisted `metadata` from `mcp.json`, which is sent on every request without this flag (#2093).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| `--tool-metadata <key=value>`                | Tool-specific `_meta` entries for `tools/call`. Same JSON-parsed value handling as `--metadata`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| `--connect-timeout <ms>`                     | Connection timeout in ms. Defaults to `15000` for ad-hoc `--server-url`/target runs (so a black-holed host fails fast) and to the file-level `connectionTimeout` for `--catalog`/`--config` runs — `30000` when the file sets none. `0` disables the timeout. The most it accepts is `2147483647` (2^31−1, about 24.8 days, the longest `setTimeout` can wait); a larger value is a usage error. A larger file-level `connectionTimeout` is clamped to that bound rather than rejected.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| `--max-response-size <mb>`                   | Largest single response to accept from an HTTP server, in MB: a JSON reply, or one event of a stream. A whole number from `1` to `256`; anything else is rejected before connecting. Overrides the server's [`maxResponseSizeMb`](../../docs/mcp-server-configuration.md#inspector-specific-per-server-fields) from the catalog/config file, which defaults to `16`. With `servers/add` and `servers/edit` it is written to the entry. A larger response fails with an error naming the limit. The exception is a result delivered on a resumed stream (or in answer to a `POST` carrying several requests): the connection reports the limit, and the call can stay pending until its timeout. Large values can exhaust memory. |
| `--app-info`                                 | Probe a tool's MCP App UI metadata without invoking it. With `--method tools/call --tool-name <name>`: prints one JSON line (`hasApp`, `resourceUri`, `csp`, `permissions`, `domain`, …) and exits `0` if the tool has an app or `2` (`no_app`) if not. With `--method tools/list`: emits NDJSON — one app-info line per tool over a single connection.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| `--advertise-apps`                           | Advertise the MCP Apps UI extension (`io.modelcontextprotocol/ui`) at `initialize`. Off by default, because the CLI cannot render an App and a server decides whether to return one from that advertisement. Set it when a server only exposes its App tools to a client that claims App support — typically alongside `--app-info`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| `--strict`                                   | With `--method tools/list`: report tool-schema portability problems in full (path, issue, suggested fix) on stderr, and exit `6` if any is error-severity. Without it, a one-line count is printed instead. See [Schema portability](#schema-portability---strict).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| `--verify`                                   | With `--method skills/list` or `--method skills/get`: run the SEP-2640 conformance, digest and frontmatter checks over the skills returned, emit one JSON report per skill on stdout, and exit `7` if any fails (or `13` if `skills/list` returned none to check). See [Skill verification](#skill-verification---verify).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| `--require-digests`                          | With `--verify`: exit `9` when a skill advertises no digests (`resources: "dynamic"`), instead of reporting it `unverifiable` and exiting `0`. See [Skill verification](#skill-verification---verify).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| `--skill-catalog-max-skills <n>`             | With `--verify` (required; rejected without it, since it would bound nothing): the skills catalog budget, the most skills whose files one run reads (default `256`). Positive integer; anything else is rejected before connecting. Overrides the server's [`skillCatalogMaxSkills`](../../docs/mcp-server-configuration.md#inspector-specific-per-server-fields) from the catalog/config file — the same setting the web client exposes per server in Server Settings. Skills past the budget are reported `incomplete` (exit `8`).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| `--skill-catalog-max-bytes <n>`              | With `--verify` (required): the skills catalog budget, the most bytes one run reads across all skills (default `67108864`, 64 MiB). Positive integer. Overrides the server's [`skillCatalogMaxBytes`](../../docs/mcp-server-configuration.md#inspector-specific-per-server-fields).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| `--format <text\|json>`                      | Output format. `text` (default) pretty-prints the result. `json` emits a single JSON object on stdout (`{ "result": … }`, plus `{ "appInfo": … }` as a sibling key for App tools) with no banners, so the whole output pipes cleanly into `jq`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| `-q`, `--quiet`                              | Print only the result payload on stdout, or the error envelope on stderr on failure. Drops status lines, warnings, advisory summaries and a stdio server's own stderr; OAuth prompts a human must answer still print. See [Quiet output](#quiet-output---quiet).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| `--output <path>`                            | Write the result to a file **instead of** stdout. The parent directory must exist; an existing file is replaced. See [Saving a result to a file](#saving-a-result-to-a-file---output).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| `--output-format <raw\|json>`                | Encoding of the `--output` file. `json` (default) is the whole result, pretty-printed. `raw` is the result's text, or the decoded bytes of its single image/audio/blob block; `tools/call` and `resources/read` only.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| `--load`                                     | Load-test one tool: call it repeatedly and concurrently, then print a latency / error-rate summary in place of a result. Requires `--method tools/call --tool-name <name>`. See [Load testing a tool](#load-testing-a-tool---load).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| `--load-concurrency <n>`                     | With `--load`: the most calls in flight at once (positive integer; default `10`).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| `--load-connections <n>`                     | With `--load`: spread the calls over this many independent connections (sessions), opened before timing starts. HTTP/SSE servers only; at most `--load-concurrency` (default `1`). See [Load testing a tool](#load-testing-a-tool---load).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| `--load-churn`                               | With `--load`: session churn. Each worker connects, makes `--load-churn-calls` calls, disconnects, and repeats; connect times and failures are reported in `churn`, apart from call latency. HTTP/SSE only; not with `--load-connections`. See [Session churn](#session-churn---load-churn).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| `--load-workers <n>`                         | With `--load`: spread the run over `n` generator processes, each with its share of `--load-concurrency`, `--load-requests` and `--load-rate`, and merge their results into one summary. HTTP/SSE only. See [Multi-process generation](#multi-process-generation---load-workers).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| `--load-subscribe <uri>`                     | With `--load`: notification fan-out. Subscribe `--load-subscribers` sessions to this resource and report how `notifications/resources/updated` reaches them, in `fanout`. With `--tool-name` (or `--load-scenario`) each successful call is a trigger; without one the run listens for `--load-duration`. See [Notification fan-out](#notification-fan-out---load-subscribe).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| `--load-subscribers <n>`                     | With `--load-subscribe`: sessions to subscribe, this connection included (default `1`; above `1` HTTP/SSE only).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| `--load-subscribe-wait <sec>`                | With `--load-subscribe`: how long subscribers get to catch up after the run before a notification counts as missed (default `2`).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| `--load-churn-calls <n>`                     | With `--load-churn`: calls per session before it is closed (positive integer; default `1`).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| `--load-duration <sec>`                      | With `--load`: stop starting calls after this many seconds; calls already in flight still finish. Default `10` when `--load-requests` is not set.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| `--load-requests <n>`                        | With `--load`: stop after starting this many calls. With `--load-duration` too, whichever is reached first ends the run.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| `--load-rate <n>`                            | With `--load`: start at most this many calls per second across all workers, spaced evenly (default: unlimited).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| `--load-scenario <file>`                     | With `--load`: run a weighted mix of `tools/call`, `resources/read` and `prompts/get` steps from this JSON file in place of one tool, with a per-step breakdown. Replaces `--tool-name`, `--tool-arg`, `--tool-args-json` and `--tool-metadata`. See [Scenarios](#scenarios---load-scenario).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| `--load-args-file <file>`                    | With `--load`: an NDJSON file of argument objects, one per line; each call merges the next row over `--tool-arg` (the row wins on a key), cycling. Not with `--load-scenario`. See [Varying the arguments](#varying-the-arguments---load-args-file-placeholders).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| `--load-args-random`                         | With `--load-args-file`: pick each call's row at random instead of in turn.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| `--load-steps <list>`                        | With `--load`: run consecutive stages at these levels (`10,25,50,100`), one summary row per stage. See [Stepped and ramped load](#stepped-and-ramped-load---load-steps---load-ramp).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| `--load-ramp <from:to:sec>`                  | With `--load`: a staircase of stages from `from` to `to` over `sec` seconds, one stage per `--load-step-duration`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| `--load-step-by <what>`                      | With `--load-steps` / `--load-ramp`: what a level sets, `concurrency` (default) or `rate`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| `--load-step-duration <sec>`                 | With `--load-steps` / `--load-ramp`: each stage's length (default `10`).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| `--load-stop-on-breach`                      | With `--load-steps` / `--load-ramp` and a `--load-max-*` threshold: stop after the first stage that breaches it.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| `--load-interval <sec>`                      | With `--load`: also report the run as a time series of buckets this long, in `intervals`. See [Watching a run](#watching-a-run---load-progress---load-interval---load-warmup).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| `--load-warmup <sec>`                        | With `--load`: run this long first, at the same concurrency and rate, and leave those calls out of every statistic. Not with `--load-steps` / `--load-ramp`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| `--load-progress <sec>`                      | With `--load`: how often to print a progress line on stderr (default `5`). `--quiet` turns progress off.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| `--load-open-loop`                           | With `--load-rate`: open-loop mode. Keep every slot of the rate grid, and time each call from its scheduled start, so queueing shows in the latency. See [Open loop](#open-loop---load-open-loop).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| `--load-max-error-rate <fraction>`           | With `--load`: after printing the summary, exit `10` (`load_error_rate_exceeded`) when the share of failed calls is above this value. `0` to `1`; `0` fails on any failed call. See [Thresholds for CI](#thresholds-for-ci).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| `--load-max-p99 <ms>`                        | With `--load`: after printing the summary, exit `10` (`load_p99_exceeded`) when the p99 latency of the successful calls is above this many milliseconds, or when no call succeeded. Positive number.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| `--load-max-p50 <ms>`, `--load-max-p95 <ms>` | With `--load`: the same check for p50 (`load_p50_exceeded`) and p95 (`load_p95_exceeded`).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| `--load-min-throughput <n>`                  | With `--load`: after printing the summary, exit `10` (`load_throughput_below`) when fewer than this many calls per second succeeded (`okThroughput`). Positive number.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| `--load-baseline <file>`                     | With `--load`: compare the run's p50, p99, error rate and ok throughput against a summary saved from an earlier run with `--format json`, printing the comparison on stderr. A baseline from a differently shaped run exits `1` (`load_baseline_mismatch`). See [Comparing against a baseline](#comparing-against-a-baseline---load-baseline).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| `--load-max-regression <pct>`                | With `--load-baseline`: after printing the summary, exit `10` (`load_regression`) when any compared figure is worse than the baseline by more than this — percent for latency and throughput, percentage points for the error rate. `10` or `10%`; `0` fails on any regression.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| `--relogin`                                  | Delete stored OAuth for this server URL from the shared store before connect; interactive login still only runs if the server requires auth. Requires an HTTP/SSE URL (rejected for stdio). Conflicts with `--stored-auth-only` / `--use-stored-auth` / `--wait-for-auth` / catalog short-circuits.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| `--no-revoke`                                | With `--relogin`, skip the [RFC 7009](https://datatracker.ietf.org/doc/html/rfc7009) revocation request that would otherwise end the grant at the authorization server when the local state is deleted. The per-server `oauth.revokeOnClear` setting is the persistent form of the same opt-out; either one is enough to skip it. See [Revoking on `--relogin`](#revoking-on---relogin).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| `--stored-auth-only`                         | **CI / non-interactive safe:** never start interactive OAuth / step-up (and never auto-open a browser); use the shared store if present, otherwise fail immediately with `auth_required`. Prefer this over a bare pipe/CI run that would otherwise attempt interactive login.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| `--dpop`                                     | Sender-constrain the server's OAuth tokens with [DPoP](https://datatracker.ietf.org/doc/html/rfc9449): turns on [`oauth.dpop`](../../docs/mcp-server-configuration.md#inspector-specific-per-server-fields) for this run, which is the only way to set it for an ad-hoc `--server-url` (a catalog/config entry's own `oauth.dpop` already applies). Off by default; it applies under enterprise-managed authorization too. Refused with `--use-stored-auth` / `--wait-for-auth`, which inject the stored token as a plain `Bearer` header with no proof; use `--stored-auth-only --dpop` to present a stored token through the OAuth provider instead. On `servers/add` / `servers/edit` it writes `oauth.dpop: true` to the entry ([#3193](https://github.com/modelcontextprotocol/inspector/issues/3193)).                                                                                                                                                                                                                                                                             |
| `--oauth-debug`                              | Print each OAuth step to stderr as it runs: the protected-resource and authorization-server metadata URLs and statuses, the client registration request and response, the authorization URL, and the token request and response. Tokens, codes, PKCE verifiers and client secrets are redacted. See [Tracing OAuth](#tracing-oauth---oauth-debug).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| `--completion <shell>`                       | Print a `bash`, `zsh` or `fish` completion script and exit (no server connection). See [Shell completion](#shell-completion).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |

The method-specific options above apply only to the methods they name, and the CLI refuses any other combination as a usage error (exit `1`) that names the methods the flag applies to, rather than accepting the flag and ignoring it (#3073). `--cursor abc --method tools/list`, for example, fails instead of returning the first page every time; the list methods walk every page themselves and take no cursor. `--list-stored-auth` and `--print-handoff` run no method, so with either one every option in the table is refused.

| Option                                                             | Applies only to                                            |
| ------------------------------------------------------------------ | ---------------------------------------------------------- |
| `--tool-name`, `--tool-arg`, `--tool-args-json`, `--tool-metadata` | `tools/call`                                               |
| `--prompt-name`, `--prompt-args`                                   | `prompts/get`                                              |
| `--uri`                                                            | `resources/read`, `resources/directory/read`, `skills/get` |
| `--cursor`                                                         | `resources/directory/read`, `events/poll`                  |
| `--event-name`, `--event-arg`                                      | `events/poll`                                              |
| `--log-level`                                                      | `logging/setLevel`                                         |

#### Revoking on `--relogin`

`--relogin` deletes this server's stored OAuth state so the next connect cannot silently reuse it. By default it now also **revokes the grant at the authorization server**, per [RFC 7009](https://datatracker.ietf.org/doc/html/rfc7009) ([#2144](https://github.com/modelcontextprotocol/inspector/issues/2144)) — otherwise the delete is invisible to the AS, and the access token, plus the refresh token when one was issued, stay valid there until they expire on their own.

The request is built from the stored state before the delete and sent after it, so the local delete never waits on the network. That matters because the OAuth store is shared: holding this process's view of it across a five-second request would let another CLI or TUI write a fresh grant that this one then erased.

The request names the refresh token when there is one: RFC 7009 §2.1 asks the authorization server to invalidate the access tokens issued under the same grant, so a single request covers both.

It is best-effort and never changes the exit code. An authorization server that advertises no `revocation_endpoint` gets no request at all; a network error, a non-2xx, or the short timeout prints a one-line warning on stderr and the local delete proceeds either way.

Turn it off per run with `--no-revoke`, or per server with `oauth.revokeOnClear: false` in the catalog — either is enough, and neither can turn it on for the other. Disconnecting while still holding live tokens is a case worth reproducing when the server under test is the thing being debugged.

```bash
mcp-inspector --cli --server-url https://example.com/mcp --relogin --method tools/list
mcp-inspector --cli --server-url https://example.com/mcp --relogin --no-revoke --method tools/list
```

#### Tracing OAuth (`--oauth-debug`)

When a login fails, the final error rarely says which step went wrong. `--oauth-debug` ([#2844](https://github.com/modelcontextprotocol/inspector/issues/2844)) prints every OAuth request the run makes to stderr, one `[oauth]` line for the request and one for the response, so the step that broke is the last one in the trace. It is the terminal counterpart of the web client's OAuth view, and it shows what was actually sent and received:

```text
[oauth] protected-resource metadata: GET https://example.com/.well-known/oauth-protected-resource/mcp
[oauth]   -> 200 OK {"resource":"https://example.com/mcp","authorization_servers":["https://auth.example.com"]}
[oauth] authorization-server metadata: GET https://auth.example.com/.well-known/oauth-authorization-server
[oauth]   -> 200 OK {"issuer":"https://auth.example.com","authorization_endpoint":"…","token_endpoint":"…","registration_endpoint":"…"}
[oauth] client registration: POST https://auth.example.com/register {"redirect_uris":["http://127.0.0.1:6276/oauth/callback"],…}
[oauth]   -> 201 Created {"client_id":"abc123","client_secret":"[redacted]",…}
[oauth] authorization: open https://auth.example.com/authorize?response_type=code&client_id=abc123&…
[oauth] token request: POST https://auth.example.com/token grant_type=authorization_code code=[redacted] code_verifier=[redacted] …
[oauth]   -> 200 OK {"access_token":"[redacted]","token_type":"Bearer","expires_in":3600,"scope":"mcp","refresh_token":"[redacted]"}
```

- **What is redacted.** Every value under a credential-bearing field name — `access_token`, `refresh_token`, `id_token`, `code`, `code_verifier`, `client_secret`, `registration_access_token`, the assertion and token-exchange fields, and `token` — in query strings, form bodies and JSON alike. An `Authorization` header shows only its scheme. Everything else prints, since client ids, redirect URIs, scopes, endpoints and `error_description` are what the trace is for. Metadata documents are cut down to the fields that decide where the flow goes next.
- **What is covered.** The discovery, registration, code exchange and refresh the connect runs, including any refresh `--use-stored-auth` makes. A failed request prints `-> failed: <reason>` — a destination the OAuth fetch guard refuses shows up there. A run whose stored token is still valid makes no OAuth requests and prints nothing; add `--relogin` to trace a fresh login.
- **Where it goes.** Stderr only, so `--format json` keeps stdout clean. It is printed under `--quiet` too, since you asked for it.

```bash
mcp-inspector --cli --server-url https://example.com/mcp --relogin --oauth-debug --method tools/list
```

`servers/show` redacts secret-bearing fields (`env` values, sensitive headers, sensitive `settings.metadata` keys whose whole value is replaced whether or not it is structured, `requestInit` / `eventSourceInit` headers, `oauthClientSecret`). It does **not** scrub credentials embedded in a server `url` (userinfo or query tokens) or in stdio `args` — treat `detail` / raw URL fields as potentially sensitive before pasting into issues.

#### Editing the server catalog

`servers/add`, `servers/edit` and `servers/remove` write the same catalog file the web and TUI clients use — `--catalog <path>`, else `MCP_CATALOG_PATH`, else `~/.mcp-inspector/mcp.json` — through the web backend's own `/api/servers` write path, run in-process. So the file comes out exactly as the web UI would write it: the atomic write, name validation, and the split of secret values (stdio `env` values) out of `mcp.json` into the secret store (OS keychain, or the [fallback store](../../docs/secret-storage.md)). A web backend that is already running picks the change up through its file watcher. The server entry is named with `--server <name>` and described with the same flags an ad-hoc run takes: a positional command or URL, `--server-url`, `--transport`, `-e`, `--cwd`, `--header`, `--protocol-era`, `--max-response-size` (HTTP and SSE entries only), `--dpop`.

```bash
# Add a stdio server (its -e values go to the secret store, not mcp.json) and an HTTP one.
mcp-inspector --cli node build/index.js --method servers/add --server my-server -e API_KEY=…
mcp-inspector --cli --method servers/add --server remote --server-url https://example.com/mcp --header "X-Team: a"

# Edit: -e merges into the env and --cwd replaces it; a new command/URL replaces the
# transport; --header replaces the headers; --protocol-era sets the era;
# --max-response-size sets maxResponseSizeMb; --dpop turns on oauth.dpop
# (there is no flag that turns it off); --rename renames.
# Anything not named (OAuth, timeouts, metadata, roots) is kept.
mcp-inspector --cli --method servers/edit --server my-server -e OTHER=1 --rename my-server-2

# Remove the entry and its stored secrets.
mcp-inspector --cli --method servers/remove --server remote
```

Each prints `{ ok, action, server, catalog }` (plus `previousName` on a rename); `--format json` wraps it in `{ "result": … }`. `--config` is refused, since it names a read-only session file. `servers/add` fails on a name that already exists, and `servers/edit` / `servers/remove` fail on one that does not. `servers/remove` rejects the entry-describing flags (a command/URL, `--transport`, `-e`, `--cwd`, `--header`, `--protocol-era`, `--max-response-size`, `--dpop`, `--rename`), and `servers/edit` with nothing to change is an error. When the secret store is in-memory only (a container with no keychain and nothing durable mounted), a write that supplies `-e` values is refused rather than losing them when the CLI exits, and so is `--rename`, since this process cannot see secrets held in another process's memory — set `MCP_INSPECTOR_SECRET_STORE=file` to keep them.

#### Quiet output (`--quiet`)

`-q` / `--quiet` reduces a run to its result: the payload on stdout on success, and the
single-line [error envelope](#exit-codes--error-envelopes) on stderr on failure. It
composes with `--format`: `--format` shapes stdout, and `--quiet` strips stderr of everything non-essential (the exceptions are in the table below).

```bash
mcp-inspector --cli node build/index.js -q --method tools/list | jq '.tools[].name'
```

What it suppresses:

| Output                                                                                                                                                                                                  | Under `--quiet`                                                                                                                                     |
| ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------- |
| A stdio server's own stderr (startup banners, logs)                                                                                                                                                     | Dropped                                                                                                                                             |
| `Schema portability: … Re-run with --strict for details.` (`tools/list`)                                                                                                                                | Dropped                                                                                                                                             |
| The `--verify` one-line summary                                                                                                                                                                         | Dropped — a failing run's envelope carries the same text                                                                                            |
| `Authorization complete.` / `Authorization complete. Retrying…`                                                                                                                                         | Dropped                                                                                                                                             |
| `Warning: could not revoke the OAuth grant …` (`--relogin`)                                                                                                                                             | Dropped                                                                                                                                             |
| Advisory warnings from shared Inspector code: the `[mcp-inspector] …` secret-store notice (keychain fallback, `memory` caveat), ignored `roots` / OAuth-endpoint settings, lock and persistence trouble | Dropped (all of `console.warn` is muted for the run). See [secret storage](../../docs/secret-storage.md) for what the store notice would have said. |
| The result payload / NDJSON on stdout                                                                                                                                                                   | Kept                                                                                                                                                |
| The error envelope on a non-zero exit                                                                                                                                                                   | Kept                                                                                                                                                |
| The `--strict` report                                                                                                                                                                                   | Kept — you asked for it, and it is the detail behind exit `6`                                                                                       |
| The `--oauth-debug` trace                                                                                                                                                                               | Kept — you asked for it                                                                                                                             |
| The OAuth authorization URL, the step-up `[y/N]` prompt, "open it by hand"                                                                                                                              | Kept — interactive login cannot finish without them                                                                                                 |

So a quiet run that needs an interactive login still shows what it must; for a run
that must never prompt, combine `--quiet` with `--stored-auth-only`.

⚠️ Dropping the server's stderr and the advisory warnings also drops their explanation when something goes wrong.
The CLI still exits non-zero with an envelope, but if the reason is not obvious,
re-run without `--quiet`.

#### App probing (`--app-info`) and machine-readable output (`--format json`)

`--app-info` inspects a tool's [MCP App](https://modelcontextprotocol.io) UI posture **without calling the tool**, so a pipeline can decide whether to open a browser before touching one:

```bash
# Probe one tool. Exits 0 (has app) or 2 (no_app). One JSON line on stdout.
mcp-inspector --cli <server> --method tools/call --tool-name my_tool --app-info
# → {"hasApp":true,"toolName":"my_tool","resourceUri":"ui://…","csp":{…},"permissions":{…},"prefersBorder":true,"resourceMimeType":"text/html"}

# Probe every tool at once — NDJSON, one line per tool, single connection.
mcp-inspector --cli <server> --method tools/list --app-info | jq -c 'select(.hasApp)'
```

The CLI does **not** advertise the MCP Apps UI extension by default, since it cannot render an App. A server that registers its App tools only for a client that advertises Apps support will therefore show no app to a bare probe; add `--advertise-apps` to claim that support for the probe:

```bash
mcp-inspector --cli <server> --method tools/list --app-info --advertise-apps
```

Exit semantics: a tool that **has** an app exits `0`; one with **no** app exits `2` (`no_app`); a **missing** tool exits `5` (`tool_not_found`) — distinct so a typo isn't mistaken for "no app". A probe failure (an unreadable UI resource, or a malformed `_meta.ui.resourceUri`) is tolerated and reported in a `resourceError` field rather than aborting — so in `tools/list --app-info` one bad tool never kills the rest of the listing.

`--format json` wraps any method's output in a single stdout envelope with no banners, so App tools and plain tools both pipe cleanly into `jq`:

```bash
mcp-inspector --cli <server> --method tools/call --tool-name my_app_tool --format json
# → {"result":{…tool result…},"appInfo":{"hasApp":true,"resourceUri":"ui://…",…}}
```

> `tools/list --app-info` always emits NDJSON (one raw app-info object per line) **regardless of `--format`** — the per-tool list shape is fixed. `--format json` only reshapes the single-result paths (`tools/call`, `tools/list` without `--app-info`, etc.) into the `{result[, appInfo]}` envelope.

A `tools/call` that returns `isError:true` still prints its payload but exits `5` (`tool_is_error`) so `&&` chains don't proceed on a failed call.

#### Saving a result to a file (`--output`)

`--output <path>` writes the method's result to a file instead of stdout, so a script can archive or diff results without shell redirection ([#2431](https://github.com/modelcontextprotocol/inspector/issues/2431)). `--output-format` picks how the file is encoded:

| `--output-format` | File contents                                                                                                                                                                                                                                                                                                                                                                                                                            |
| ----------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `json` (default)  | The whole result, pretty-printed with two-space indentation — the same shape the web client's exports download.                                                                                                                                                                                                                                                                                                                          |
| `raw`             | The result's own payload: the text of every text-bearing block (text blocks and embedded text resources), joined by newlines. A result with no text and exactly **one** binary block (image, audio, or resource blob) is written as that block's decoded bytes, so an image tool saves as a viewable file. Anything else has no single raw form and fails with `output_not_raw`. Only `tools/call` and `resources/read` have a raw form. |

```bash
# Archive the whole result as JSON.
mcp-inspector --cli <server> --method tools/call --tool-name echo --tool-arg message=hi --output echo.json

# Save just the text a tool returned.
mcp-inspector --cli <server> --method tools/call --tool-name summarize --output summary.txt --output-format raw

# Save an image tool's output as the image itself.
mcp-inspector --cli <server> --method tools/call --tool-name render_chart --output chart.png --output-format raw
```

The flag is `--output-format` rather than a new `--format` value because `--format` already shapes **stdout**, and the two compose: in text mode stdout stays empty and a one-line `Wrote N bytes (json) to <path>` confirmation goes to stderr (suppressed by `-q`, like any other status line); under `--format json` stdout still carries exactly one envelope, with `output` in place of `result` — `{"output":{"path":"echo.json","format":"json","bytes":123}}`, plus `appInfo` / `schemaFindings` when they would otherwise appear.

Exit codes are unchanged: a `tools/call` that returns `isError:true` is still written and still exits `5`. A file that cannot be written (missing directory, no permission) exits `1` with envelope code `output_write_failed`.

`--output` is rejected where there is no single result to write — `--app-info`, `--verify`, `--list-stored-auth`, `--print-handoff`, and `servers/list` / `servers/show` — and `--output-format` is rejected without `--output`, rather than either being silently ignored.

#### Load testing a tool (`--load`)

`--load` points the Inspector's own connection — transport, headers, OAuth and
all — at one tool and keeps calling it, so seeing how a server behaves under
concurrent or sustained traffic does not mean rewriting that setup in a
separate script ([#2439](https://github.com/modelcontextprotocol/inspector/issues/2439)).
`mcpdo` offers the same mode against an open connection — see
[`tools/call --load`](../mcpdo/README.md#load-testing-a-tool-toolscall---load).

```bash
# 20 calls in flight for 30 seconds
mcp-inspector --cli <server> --method tools/call --tool-name search \
  --tool-arg query=mcp --load --load-concurrency 20 --load-duration 30

# exactly 500 calls, started at no more than 50 per second
mcp-inspector --cli <server> --method tools/call --tool-name search \
  --tool-arg query=mcp --load --load-requests 500 --load-rate 50
```

Every call sends the same arguments and `_meta`, unless the arguments use
placeholders or an args file (see [Varying the arguments](#varying-the-arguments---load-args-file-placeholders)).
When the run ends, one summary is printed on stdout
([#2838](https://github.com/modelcontextprotocol/inspector/issues/2838)):

- **`--format text`**, or **no `--format` with stdout a terminal**: a short,
  readable table, the same one `mcpdo` prints, with colour unless `NO_COLOR`
  is set.
- **`--format json`**: the summary wrapped in `{ "result": … }`.
- **no `--format`, stdout not a terminal** (a pipe, a file, a script): the
  summary as pretty-printed JSON, unwrapped, as it always has been. Scripts
  that read it keep working; pass `--format json` to be explicit.

The JSON summary looks like this:

```json
{
  "tool": "search",
  "concurrency": 20,
  "durationMs": 30000,
  "requests": 41210,
  "ok": 41187,
  "toolErrors": 0,
  "errors": 23,
  "errorRate": 0.0006,
  "elapsedMs": 30012.4,
  "throughput": 1373.12,
  "okThroughput": 1372.35,
  "latencyMs": {
    "min": 2.1,
    "mean": 14.5,
    "p50": 12.9,
    "p90": 22.4,
    "p95": 30.7,
    "p99": 61.3,
    "p999": 140.2,
    "max": 212.8
  },
  "errorLatencyMs": {
    "min": 30001.2,
    "mean": 30003.1,
    "p50": 30002.9,
    "p90": 30004.1,
    "p95": 30004.6,
    "p99": 30004.8,
    "p999": 30004.8,
    "max": 30004.8
  },
  "errorMessages": [{ "message": "Request timed out", "count": 23 }],
  "toolErrorMessages": []
}
```

- **`toolErrors`** counts results carrying `isError: true` — the tool ran and
  reported a failure. **`errors`** counts calls that never produced a result:
  protocol errors, request timeouts, a dropped connection. `errorRate` is both
  together over `requests`, rounded to four places.
- **`errorMessages`** groups the thrown messages by frequency. The first ten
  distinct messages are kept; any further ones are counted under `(other)`.
  **`toolErrorMessages`** does the same for the `isError` results, using the
  first text block of each, trimmed and cut to 200 characters (`(no text
content)` when a result has none), so a run that is all `rate limited`
  says so ([#2836](https://github.com/modelcontextprotocol/inspector/issues/2836)).
- **Latency** is per call, client-side, in milliseconds, with nearest-rank
  percentiles. **`latencyMs` covers the successful (`ok`) calls only**, and
  **`errorLatencyMs`** the failed ones (tool errors and thrown alike), so a
  failure that comes back instantly never makes a struggling server look
  faster; either is `null` when it has no calls. `throughput` counts every
  completed call per second, **`okThroughput`** only the successful ones.
  Latency includes everything the Inspector does around the request, which
  is negligible next to a network round trip but not next to a
  sub-millisecond stdio echo.
- **Percentiles** are `p50`, `p90`, `p95`, `p99` and `p999` (the 99.9th)
  ([#2838](https://github.com/modelcontextprotocol/inspector/issues/2838)).
  Memory stays bounded however long the run: the first 10,000 latencies of
  each kind are kept exactly, so a short run's percentiles are exact, and
  past that they fold into a log-bucketed histogram whose percentiles are
  within 1% of the exact value. `min`, `max` and `mean` are always exact.
  Latencies are given to two decimal places, or to four significant figures
  below a millisecond.
- **Bounds.** `--load-duration` stops _starting_ calls; anything in flight is
  allowed to finish, so `elapsedMs` can exceed the window by up to one call.
  A run that reaches its `--load-duration` is measured to the end of that
  window at least, so a `--load-rate 1` run over five seconds reports a
  throughput of 1/s rather than the 1.25/s its last start would suggest
  ([#2837](https://github.com/modelcontextprotocol/inspector/issues/2837)).
  With `--load-rate`, starts follow an even `1/rate` grid; a timer that wakes
  a little late keeps the grid, so the average rate holds. A slot missed
  entirely — every worker busy, or a stalled event loop — is dropped rather
  than made up later, so a stall is never followed by a catch-up burst. A
  slot that falls past the window is never started. Node's timers resolve to
  about a millisecond, so a rate in the high hundreds per second or above is
  reached only approximately (1000/s measured ~700 against a local stdio
  server).
- **`plannedStarts`, `droppedSlots`, `achievedRate`** appear only with
  `--load-rate` ([#2837](https://github.com/modelcontextprotocol/inspector/issues/2837)).
  `plannedStarts` is what the `1/rate` grid called for over the window the run
  was starting calls in (the whole `--load-duration` for a run that reached
  it, or up to the last start of a run that `--load-requests` ended);
  `droppedSlots` is how many of those were
  never started because every worker was busy; `achievedRate` is the calls
  started per second over that window. Dropping slots keeps a stall from
  turning into a burst, but it also makes the run closed-loop: a server too
  slow for the target rate reports healthy latency while most of the planned
  load never ran. So when fewer than 90% of `plannedStarts` were started, a
  warning naming the shortfall is printed on stderr after the summary
  (dropped by `--quiet`). Raise `--load-concurrency` or lower the rate.
- **The run stops early when the server is clearly gone**
  ([#2835](https://github.com/modelcontextprotocol/inspector/issues/2835)).
  A refused connection fails each call in microseconds, so a server that dies
  mid-run would otherwise turn the rest of the window into thousands of
  instant failures. Once 50 calls in a row have thrown — or calls have done
  nothing but throw for a second, at least 5 of them — no further call
  starts. Only thrown calls count; a tool error is the server answering, and
  any other outcome resets the streak. The summary covers what completed and
  carries **`stoppedEarly`**: `{ "reason": "consecutive_errors", "detail":
"…" }`, with a warning on stderr. The exit code is unchanged — `0` unless a
  threshold is breached.
- **Ctrl+C or SIGTERM ends the run, not the summary**
  ([#2834](https://github.com/modelcontextprotocol/inspector/issues/2834)).
  The first signal stops new calls from starting and lets the in-flight ones
  finish; the summary of what completed is then printed with
  `"stoppedEarly": { "reason": "interrupted", "detail": "received SIGINT" }`,
  and the CLI exits `130` (`interrupted`) without checking any threshold. A
  second Ctrl+C exits `130` immediately, for in-flight calls that will not
  settle. A repeat of the same signal within half a second of the first is
  taken as a re-raise rather than a second press — a dependency of the CLI
  (`when-exit`) re-sends the signal to the process after its own cleanup — so
  the press that exits at once is one made after that.
- **`connections`** appears only with `--load-connections` above `1` (see
  below), so a default run's summary is unchanged.

**By default all calls share one connection**, so a run measures how a server
copes with concurrent requests on a single session. `--load-connections <n>`
([#2746](https://github.com/modelcontextprotocol/inspector/issues/2746)) opens
`n` independent connections instead — same transport, headers and OAuth — so it
can show per-session state, session setup cost, connection limits and
contention that only appear across sessions:

- **HTTP and SSE only.** Over stdio every connection would spawn its own server
  process, which tests `n` isolated servers rather than one server under `n`
  sessions, so it is rejected.
- **`--load-concurrency` is the total across all connections**, and so is
  `--load-rate`. Worker `i` always uses connection `i mod n`, which splits the
  workers as evenly as the counts allow; `--load-connections` may not exceed
  `--load-concurrency`, since a connection with no worker would carry no calls.
- **Setup stays out of the latency.** Every connection is opened, concurrently,
  before the clock starts; their connect times are reported on their own in
  `connections.connectMs` (excluding the first connection, which the CLI opens
  before any load run). Every extra connection is closed when the run ends.
- **A connection that fails to open is not a call error.** The run goes ahead
  on the connections that did open, and the failures are counted under
  `connections` — never in `errors` or `errorRate`:

  ```json
  "connections": {
    "requested": 50,
    "opened": 48,
    "failed": 2,
    "connectMs": { "min": 8.2, "mean": 21.7, "p50": 19.4, "p90": 33.0, "p95": 38.1, "p99": 41.8, "p999": 41.8, "max": 41.8 },
    "errorMessages": [{ "message": "Too many sessions", "count": 2 }]
  }
  ```

- **OAuth.** The extra connections reuse the token the first one connected
  with, read from the shared in-process store, and run stored-auth-only: `n`
  connections never start `n` logins. A token refreshed by one connection is
  visible to the rest. Two connections that hit an expired token at the same
  instant can each try to refresh it — the same exposure a single connection
  already has under concurrency — and against a server that rotates refresh
  tokens the losing refresh may fail and appear as call errors.

A slow call is bounded by the server's request timeout (`requestTimeout` in the
catalog/config file).

##### Session churn (`--load-churn`)

`--load-connections` opens its sessions once and keeps them, so a server's
session setup, its per-session state and its behaviour under many short-lived
sessions — what a server behind a gateway mostly sees — are never under load.
`--load-churn` ([#2912](https://github.com/modelcontextprotocol/inspector/issues/2912))
makes every worker **connect, make `--load-churn-calls` calls (default `1`),
disconnect, and start over**:

```bash
# 20 workers, each opening a fresh session for every 5 calls, for 30 s
mcp-inspector --cli https://example.com/mcp --method tools/call --tool-name search \
  --tool-arg query=mcp --load --load-concurrency 20 --load-duration 30 \
  --load-churn --load-churn-calls 5
```

- **Connecting is not in the call latency.** A worker opens its session after
  taking its slot and before its call is timed, and closes it after the call
  is recorded, so `latencyMs` is still the calls alone. The sessions are
  reported in their own `churn` block: `opened`, `failed`, `closeFailed`,
  `connectMs` (handshake included) and the connect `errorMessages`. Under
  `--load-open-loop` a call is timed from its scheduled start, so the connect
  is inside it there — that wait is the queueing open loop exposes.
- **A session that fails to open spends its slot** and is counted in
  `churn.failed`, never in `errors` or `errorRate`. It does count toward the
  circuit breaker, so a server refusing every session stops the run in about
  a second (`stoppedEarly.reason: "consecutive_errors"`) rather than spinning
  on instant failures.
- **HTTP and SSE only**, for the reason `--load-connections` is: over stdio
  each session would spawn its own server process. Not combined with
  `--load-connections`; each worker holds at most one session at a time.
  Sessions are opened like `--load-connections` extras — stored credentials
  only — so the connection the CLI opens first completes any login, and is
  used only to look up the tool.
- **`--load-rate` paces slots, and under churn a slot is a session's turn**:
  the worker takes the slot, connects if it has no session, then calls. The
  calls therefore follow the handshakes, and a slow or uneven handshake shifts
  them off the even grid; the rate figures count calls that actually started,
  so slots lost to failed or late connects show as `droppedSlots`.
- Warm-up sessions (`--load-warmup`) count in `churn`. A session still open
  when the run ends is closed then.

##### Multi-process generation (`--load-workers`)

One Node process has a ceiling: measured against a bare SDK client it trailed
by ~18% at concurrency 10–50, so at high load the **generator** can become the
bottleneck rather than the server. `--load-workers <n>`
([#2914](https://github.com/modelcontextprotocol/inspector/issues/2914)) spreads
one run over `n` processes:

```bash
# 400 in flight, 4000 calls/s, over 4 generator processes
mcp-inspector --cli https://example.com/mcp --method tools/call --tool-name search \
  --tool-arg query=mcp --load --load-concurrency 400 --load-rate 4000 \
  --load-duration 60 --load-workers 4
```

- **One run, split.** The CLI connects once (so any login happens before a
  worker starts), then re-runs its own command as `n` child processes. Each
  takes its share of `--load-concurrency`, `--load-requests` and
  `--load-rate`, split as evenly as integers allow, connects with **stored
  credentials only**, and runs the engine. Everything else (duration, warm-up,
  scenario, argument rows, open loop) applies to every worker as given.
- **One summary, merged exactly.** Each worker sends back its counts, error
  tallies and latency histograms, and the CLI merges them as if one recorder
  had seen every call. `elapsedMs` is the slowest worker's; the
  `--load-rate` figures add up. The summary gains `"workers": n`, and
  thresholds and `--load-baseline` judge the merged result.
- **One stop reaches every worker.** If one worker's circuit breaker trips, the
  CLI stops the rest with the same `stoppedEarly` reason. Ctrl+C stops them
  all and still prints the merged partial summary. If a worker fails outright,
  the run exits with that worker's exit code (`load_worker_failed`) once the
  rest have stopped.
- **The rate and the mix hold across processes.** Each worker runs
  `--load-rate / n` on a grid offset by its share of one interval, so the
  processes interleave into the run's even spacing rather than all starting at
  once. Each runs the whole `--load-scenario` cycle itself, starting a step
  further in than the one before, so the mix holds whatever each step costs.
  Processes start a few milliseconds apart, which shifts their grids by as
  much.
- **`{{seq}}` and `{{worker}}` stay unique** across processes: worker
  process `i` of `n` numbers its calls `i+1`, `i+1+n`, `i+1+2n`, and so on. A
  sequential `--load-args-file` still cycles on each process's own count, so
  every process runs every row.
- **Progress lines** add up every worker's latest report. Their p50 and p99
  are the slowest worker's, since percentiles do not add. The final summary's
  latencies are exact.
- `n` may not exceed `--load-concurrency` or `--load-requests`, since every
  worker needs a call in flight and one to make. HTTP and SSE only, because
  each worker opens its own session. Not combined with `--load-steps` /
  `--load-ramp`, `--load-interval`, `--load-connections`, `--load-churn`,
  `--load-subscribe` or `--output`.

##### Notification fan-out (`--load-subscribe`)

A request/response latency says nothing about what it costs a server to fan
`notifications/resources/updated` out to many subscribers, or how long each one
waits for it. `--load-subscribe <uri>`
([#2913](https://github.com/modelcontextprotocol/inspector/issues/2913)) opens
`--load-subscribers` sessions, subscribes each to `<uri>`, and measures the
notifications instead:

```bash
# 50 subscribers; each call of update_doc should notify all of them
mcp-inspector --cli https://example.com/mcp --method tools/call \
  --tool-name update_doc --tool-arg id=1 --load --load-requests 100 \
  --load-subscribe docs://1 --load-subscribers 50

# no trigger: listen 30 s to the server's own updates
mcp-inspector --cli https://example.com/mcp --method tools/call --load \
  --load-subscribe feed://live --load-subscribers 50 --load-duration 30
```

- **Triggered** (with `--tool-name` or `--load-scenario`): the ordinary
  `--load` run is the trigger, and each **successful** call is expected to
  update the resource once. Triggers run **one at a time**
  (`--load-concurrency` defaults to, and must be, `1`), so the k-th
  notification a session receives is attributed to the k-th successful call,
  and its delivery latency runs from that call's start. `--load-rate`,
  `--load-requests` and `--load-duration` bound the triggers as usual, and the
  top-level figures are the trigger calls'.
- **Passive** (no tool): nothing is called. The run listens for
  `--load-duration` (`--load-requests` is refused: there are no calls to
  count), and delivery latency runs from the **first** subscriber's receipt
  of each update, so it measures the spread of the fan-out rather than its
  absolute cost.
- Either way the run starts once every subscriber's notification stream is
  open, so an update sent while the sessions were still being set up is not
  counted. On a legacy-era Streamable HTTP server that stream is a separate
  `GET`: one the server refuses (a `405`) is not waited for, and one it leaves
  unanswered is waited for up to 5 s.
- After the run, subscribers get `--load-subscribe-wait` seconds (default
  `2`) to catch up; whatever has not arrived by then is **missed**. The
  `fanout` block reports `updates` (expected per subscriber), `delivered`,
  `missed`, `sessionsMissed`, `unexpected` (notifications beyond `updates` —
  the server's own, or repeats), `deliveryMs`, and the setup costs
  `connectMs` and `subscribeMs`, none of which is in the trigger latency.
- A session that fails to open or to subscribe is counted in `failed` with its
  message, and the run goes on with the rest; if none can subscribe, the run
  fails. More than one subscriber needs an HTTP or SSE server, for the reason
  `--load-connections` does, and the extra sessions open with stored
  credentials only.
- To try it without writing a server, run the
  `subscriptions-broadcast-http.json` test server
  ([docs](../../docs/test-servers.md#resource-updates-fanned-out-to-every-session)),
  whose `update_resource` notifies every subscribed session:
  `--tool-name update_resource --tool-arg uri=test://resource_1
--tool-arg 'text=v{{seq}}' --load-subscribe test://resource_1`. The stock
  composable server notifies only the calling session, so a run against it
  reports the other subscribers as missed.
- Not combined with `--load-connections`, `--load-churn`, `--load-steps` /
  `--load-ramp`, `--load-warmup` or `--load-open-loop` (which would time each
  trigger from its scheduled start). The CLI's own connection is subscribed too,
  and unsubscribed when the run ends.

##### Per-call samples (`--output`)

`--output <path>` with `--load` writes **one NDJSON line per measured call**
([#2838](https://github.com/modelcontextprotocol/inspector/issues/2838)), for
analysis the summary cannot do: your own histogram, a scatter over time, a
join against server logs by `seq`. The summary still goes to stdout.

```json
{"seq":17,"worker":3,"startMs":412.5,"latencyMs":14.218,"outcome":"ok"}
{"seq":18,"worker":0,"startMs":415.02,"latencyMs":30001.4,"outcome":"error","message":"Request timed out"}
```

- `seq` is the run-wide call number (the one `{{seq}}` sees) and `worker` the
  worker that made the call. `startMs` is from the start of the run, or of its
  stage in a stepped run. In open loop it is the scheduled start. `latencyMs`
  is the call's latency.
- `outcome` is `ok`, `tool_error` (with the result's text as `message`) or
  `error` (with the thrown message). A scenario adds `step` (the step's name),
  and a stepped run adds `stage`.
- Lines are in completion order. Warm-up calls are not written.
- `--output-format` is refused with `--load`, since this file has one format.
  A file that cannot be written fails with `output_write_failed` (exit `1`)
  after the summary is printed.

##### Open loop (`--load-open-loop`)

By default `--load-rate` is **closed-loop**: a slot that no worker is free to
take is dropped, so a server too slow for the rate is sent fewer requests and
its latency looks healthier than its users would see.
`--load-open-loop`
([#2838](https://github.com/modelcontextprotocol/inspector/issues/2838))
keeps the rate grid as the arrival schedule instead:

- **No slot is dropped while the run lasts.** A slot that comes due while
  every worker is busy waits, and starts as soon as one frees.
- **Each call is timed from its scheduled start**, so the wait for a worker
  counts in its latency. Queueing behind a slow server shows up in
  `latencyMs`, where closed-loop mode hides it.
- `--load-concurrency` still caps the calls in flight. Slots still waiting
  when the window closes are not started; they are reported in
  `droppedSlots`, and the summary carries `"openLoop": true`.
- It needs `--load-rate`, or `--load-step-by rate`, whose stages all run open
  loop.

##### Watching a run (`--load-progress`, `--load-interval`, `--load-warmup`)

A long run used to be silent until its summary, and one aggregate p99 hides a
GC pause or a slow leak in the middle of it
([#2838](https://github.com/modelcontextprotocol/inspector/issues/2838)).

- **Progress.** Every `--load-progress` seconds (default `5`) a line goes to
  stderr: the totals so far, plus the completion rate and the p50 / p99 of the
  successful calls over the last interval —
  `[load 12.0s] 1234 calls (1230 ok, 4 failed), 102.3/s, p50 12.1 / p99 40.2 ms`.
  It is prefixed `warm-up` during a warm-up and `stage N` in a stepped run.
  `--quiet` turns it off. It never reaches stdout, so it does not disturb the
  summary.
- **Time series.** `--load-interval <sec>` adds an **`intervals`** array: the
  run's calls bucketed by completion time, one entry per interval from the
  start, with empty intervals included so the series has no gaps. Each entry
  has `startMs` and `endMs` (from the start of the run), then the same
  `requests`, `ok`, `toolErrors`, `errors`, `errorRate`, `throughput`,
  `okThroughput`, `latencyMs`, `errorLatencyMs` and message tallies as the
  totals. A call finishing exactly on a boundary counts in the interval it
  finished. The last interval can be shorter, and its rates use its own
  length. A stepped run carries `intervals` per stage.
- **Warm-up.** `--load-warmup <sec>` runs that long first, at the run's own
  concurrency and rate and over the same connections, and leaves those calls
  out of every figure. The measured window starts when the warm-up ends, so
  `--load-duration` and `--load-requests` bound the measured part only.
  **`warmup`** reports what the warm-up ran (`durationMs`, `requests`, `ok`,
  `failed`). If the warm-up stops early (the server is down, or Ctrl+C), the run
  ends there. `warmup.stoppedEarly` and the summary's own `stoppedEarly` then
  say why, and nothing is measured. `{{seq}}` keeps counting from the warm-up
  into the run. A warm-up is refused with `--load-steps` / `--load-ramp`, since
  the first stage already plays that part.

##### Varying the arguments (`--load-args-file`, placeholders)

A server that caches results or dedupes identical requests looks far faster
under one fixed argument than under real traffic, and its per-key code paths
never run. Two ways to vary each call's arguments
([#2840](https://github.com/modelcontextprotocol/inspector/issues/2840)),
usable together:

```bash
# a distinct id per call, and a random page from 1 to 50
mcp-inspector --cli <server> --method tools/call --tool-name lookup \
  --tool-arg id=user-{{seq}} --tool-arg page={{rand:1-50}} --load --load-requests 1000

# one argument object per line of args.ndjson, in turn (or --load-args-random)
mcp-inspector --cli <server> --method tools/call --tool-name search \
  --load --load-args-file args.ndjson --load-duration 30
```

- **Placeholders** work in any string value of a call's arguments
  (`--tool-arg`, `--tool-args-json`, an args-file row, and a scenario step's
  `args` and `uri`), only in a `--load` run:

  | Placeholder            | Becomes                                          |
  | ---------------------- | ------------------------------------------------ |
  | `{{seq}}`              | The call's number in start order, from `1`.      |
  | `{{worker}}`           | The index of the worker making it, from `0`.     |
  | `{{uuid}}`             | A fresh random UUID (v4).                        |
  | `{{rand:<min>-<max>}}` | A random integer from `min` to `max`, inclusive. |

  A value that is exactly one numeric placeholder (`page={{rand:1-50}}`,
  `"{{seq}}"`) is sent as a **number**, so an integer-typed argument receives an
  integer; a placeholder inside other text (`user-{{seq}}`) yields a string.
  Anything else in double braces — `{{name}}`, `{{ seq }}` — is sent as
  written, so an argument that is itself a Mustache template is untouched. A
  `{{rand:…}}` whose bounds are reversed or not safe integers, or whose span
  (`max - min + 1`) is not a safe integer, is refused
  before anything connects (exit `1`, `load_args_invalid`).

- **`--load-args-file <file>`** is NDJSON: one JSON object per line, blank
  lines ignored. Call `n` takes row `(n - 1) mod rows` (`--load-args-random`:
  any row), merged over the `--tool-arg` / `--tool-args-json` arguments with
  the row winning on a shared key; placeholders inside a row are substituted
  too. A file that cannot be read, a line that is not a JSON object, or a
  number that overflows to `Infinity` exits `1` with `load_args_invalid`. It
  is refused with `--load-scenario`, whose steps carry their own `args`.

##### Scenarios (`--load-scenario`)

Real traffic is rarely one tool with fixed arguments. `--load-scenario <file>`
([#2839](https://github.com/modelcontextprotocol/inspector/issues/2839)) runs a
weighted mix of steps over the same connection(s) and bounds instead:

```json
{
  "steps": [
    {
      "name": "search",
      "method": "tools/call",
      "tool": "search",
      "args": { "query": "mcp" },
      "weight": 7
    },
    { "method": "resources/read", "uri": "docs://readme", "weight": 2 },
    {
      "method": "prompts/get",
      "prompt": "summarize",
      "args": { "style": "short" },
      "weight": 1
    }
  ]
}
```

```bash
mcp-inspector --cli <server> --method tools/call \
  --load --load-scenario scenario.json --load-duration 30 --load-concurrency 20
```

- **The file** is either that object or a bare array of steps. Each step has a
  `method` (`tools/call`, `resources/read` or `prompts/get`) and what it calls
  (`tool`, `uri` or `prompt`), plus optional `args` (tools and prompts),
  `meta` (the request's `_meta`, over any `--metadata`), `weight` (a positive
  number, default `1`) and `name`. Any other key is an error, so a typo such
  as `"argument"` fails the run instead of silently sending no arguments.
  Every problem with the file exits `1` with the envelope `code`
  `load_scenario_invalid`, before anything connects.
- **The mix is exact, not random.** Steps are picked in slot order by smooth
  weighted round-robin, so weights `7:2:1` start exactly 7, 2 and 1 calls in
  every 10, interleaved rather than in runs, and two runs of the same scenario
  are comparable. Completion counts can trail the start counts by whatever was
  in flight when the run ended.
- **The summary** keeps its totals at the top level — so the thresholds below
  judge the whole mix — and adds a **`steps`** array in scenario order: each
  step's `name` (defaulting to `<method> <target>`, numbered `#n` when two
  unnamed steps share a target), `method`, `target` and `weight`, then the
  same `requests`, `ok`, `toolErrors`, `errors`, `errorRate`, `throughput`,
  `okThroughput`, `latencyMs`, `errorLatencyMs`, `errorMessages` and
  `toolErrorMessages` as the totals, for that step's calls alone. There is no
  top-level `tool`. A `resources/read` or `prompts/get` step has no `isError`
  result, so its `toolErrors` is always `0`.
- **Tools are checked up front; resources and prompts are not.** Every tool a
  step names is looked up before the clock starts, so a missing one exits `5`
  (`tool_not_found`) as with `--tool-name`. A server may serve URIs or
  prompts it does not list, so a bad one shows as that step's `errors`.
- `--load-scenario` replaces `--tool-name`, `--tool-arg`, `--tool-args-json`
  and `--tool-metadata`, so combining it with any of them is refused
  (`load_flag_conflict`). `--method tools/call` is still required: it selects
  the load mode.

A load run does not prompt for OAuth step-up: a tool that needs scopes the
session lacks fails every call, and the challenge shows in `errorMessages`.
Run one plain `tools/call` of the tool first to grant them, then load it.

The tool is looked up once before the clock starts, so a missing tool fails
the run with exit `5` (`tool_not_found`) instead of reporting a 100% error
rate. Otherwise a completed run exits `0` whatever its error rate — the summary
is the result — unless a threshold below is set. `--load` is rejected with any other method and with `--app-info`,
`--output-format`, `--list-stored-auth` and `--print-handoff`, and each `--load-*` flag is
rejected without `--load`. Each of those refusals — and `--load-connections`
above `--load-concurrency`, or above `1` over stdio — exits `1` with the
envelope `code` `load_flag_conflict`, the code `mcpdo` uses for the same
mistakes.

##### Thresholds for CI

To gate a job on the run without parsing the summary, set a threshold and let
the exit code carry the verdict
([#2745](https://github.com/modelcontextprotocol/inspector/issues/2745)):

```bash
# fail the job if more than 1% of calls fail, or p99 is above 250 ms
mcp-inspector --cli <server> --method tools/call --tool-name search \
  --tool-arg query=mcp --load --load-requests 1000 \
  --load-max-error-rate 0.01 --load-max-p99 250
```

- The full summary is printed first either way; a breach then exits `10`
  with an error envelope on stderr whose `code` names the threshold:
  `load_error_rate_exceeded`, `load_p50_exceeded`, `load_p95_exceeded`,
  `load_p99_exceeded` or `load_throughput_below`. When several are breached
  the message lists them all and the `code` names the first in that order.
- A value equal to the threshold passes. The error-rate check uses the exact
  share of failed calls (`toolErrors` plus `errors`, over `requests`), not the
  four-place `errorRate`, so `--load-max-error-rate 0` fails even one failure
  that rounds away in the summary.
- `--load-max-p50`, `--load-max-p95` and `--load-max-p99` judge the
  **successful** calls (`latencyMs`), so a run in which half the calls fail
  instantly cannot pass on the strength of its failures. A run in which no
  call succeeded has no latency to compare, and fails rather than passing a
  latency check it never measured.
- `--load-min-throughput` judges `okThroughput`, the successful calls per
  second, so a server failing fast cannot meet it with errors.
- With no threshold set, nothing changes: a completed run exits `0`.
- A stepped run (below) is judged **stage by stage**, and the message names
  the first stage that breached.

##### Comparing against a baseline (`--load-baseline`)

An absolute threshold has to be picked, and re-picked as the server changes.
To gate on "no worse than last time" instead, save a run's summary and compare
later runs against it
([#2910](https://github.com/modelcontextprotocol/inspector/issues/2910)):

```bash
# on the release: save the summary
mcp-inspector --cli <server> --method tools/call --tool-name search \
  --tool-arg query=mcp --load --load-duration 30 --format json > baseline.json

# on each change: the same run, failing if anything is more than 10% worse
mcp-inspector --cli <server> --method tools/call --tool-name search \
  --tool-arg query=mcp --load --load-duration 30 \
  --load-baseline baseline.json --load-max-regression 10%
```

- Four figures are compared: **p50** and **p99** of the successful calls and
  **ok throughput** by relative change, and the **error rate** in
  **percentage points** — a healthy baseline's error rate is usually `0`,
  from which any relative change is infinite. `--load-max-error-rate` stays
  the absolute ceiling. A run in which no call succeeded, against a baseline
  in which some did, is a regression on both latencies.
- The comparison is printed on stderr after the summary, one line per figure
  as `baseline -> this run` (`--quiet` drops it). Without
  `--load-max-regression` it only reports; with it, a figure worse by more
  than the budget exits `10` (`load_regression`), naming each regressed
  figure with both values. The absolute thresholds are judged first.
- The two runs must be shaped alike — the same tool (or scenario steps),
  `--load-concurrency`, `--load-duration`, `--load-requests`, `--load-rate`,
  `--load-open-loop`, `--load-connections`, `--load-churn-calls` and stages — or the run exits `1`
  with `load_baseline_mismatch`, listing every difference, rather than
  comparing numbers that mean different things. A stepped run is compared
  **stage by stage**.
- The baseline is read before anything connects. Either `--format json`
  shape is accepted — this CLI's `{ "result": … }` envelope, or the bare
  summary `mcpdo` and a piped run print. A file that is not a summary, or a
  baseline run that stopped early, exits `1` with `load_baseline_invalid`.

##### Stepped and ramped load (`--load-steps`, `--load-ramp`)

One concurrency or rate shows how a server behaves at one load level. To find
where latency or errors start climbing — the knee — run consecutive
**stages** at rising levels in one run, with one summary row per stage
([#2841](https://github.com/modelcontextprotocol/inspector/issues/2841)):

```bash
# concurrency 10, 25, 50, then 100, 30 seconds each
mcp-inspector --cli <server> --method tools/call --tool-name search \
  --tool-arg query=mcp --load --load-steps 10,25,50,100 --load-step-duration 30

# rate from 50/s to 500/s over two minutes in 10 s stairs, over 200 workers,
# stopping at the first stage whose p99 tops 250 ms
mcp-inspector --cli <server> --method tools/call --tool-name search \
  --tool-arg query=mcp --load --load-ramp 50:500:120 --load-step-duration 10 \
  --load-step-by rate --load-concurrency 200 --load-max-p99 250 --load-stop-on-breach
```

- **`--load-steps <list>`** runs one stage per level. **`--load-ramp
<from>:<to>:<sec>`** is a staircase: `sec / --load-step-duration` stages
  (rounded, at least one), each `sec / stages` long, with levels spaced
  evenly from `from` to `to`, both included. It is stairs rather than a
  continuous ramp so that every level runs long enough to measure and gets a
  row of its own.
- **`--load-step-by`** says what a level is. `concurrency` (the default) is
  calls in flight. A ramp rounds it to whole workers, and `--load-steps`
  must be whole numbers; `--load-concurrency` is refused, since the stages
  set it. `rate` is calls started per second over a fixed pool of
  `--load-concurrency` workers; `--load-rate` is refused. A `--load-rate` set
  while stepping concurrency applies to every stage.
- **Each stage runs for `--load-step-duration`** (default `10`), so
  `--load-duration` and `--load-requests` are refused. The connections
  (`--load-connections`, which may not exceed the smallest concurrency stage)
  are opened once and serve every stage.
- **The summary** keeps its totals at the top level, over every stage, with
  `elapsedMs` the sum of the stages' and `durationMs` the planned total, and
  adds **`stages`**: one full summary per stage that ran, in order, each
  carrying `stage` (from `1`), `stepBy` and `level` before the usual fields —
  including its own `--load-rate` figures, which the totals leave out, and
  its own `steps` for a scenario. `{{seq}}` keeps counting across stages.
- **Any early stop ends the run**: Ctrl+C, a lost connection, or the circuit
  breaker. With **`--load-stop-on-breach`** (which needs a `--load-max-*`
  threshold) so does the first stage that breaches, with
  `"stoppedEarly": { "reason": "threshold_breached", "detail": "stage 3
(concurrency 50) breached a threshold: …" }`. The thresholds then fail the
  run with exit `10`, naming that stage. Without the flag every stage runs,
  and the run still exits `10` if any stage breached.
- A stage that falls short of its `--load-rate` prints its own warning,
  prefixed `Stage N:`.

#### Schema portability (`--strict`)

A tool schema can be perfectly legal JSON Schema and still be refused by the
client the server is meant to run against. `--strict` (with `--method
tools/list`) names those constructs — path, what is wrong, and a concrete fix —
on **stderr**, and exits `6` if any is error-severity:

```bash
mcp-inspector --cli <server> --method tools/list --strict
```

The complete **report** against the `unportable-schemas-http.json` showcase —
one block per finding, then the summary. On a non-zero exit the shared error
handler adds one more stderr line after this, the
[`ErrorEnvelope`](#exit-codes--error-envelopes) (`{"error":{"code":"schema_unportable",…}}`):

```text
Error: tool "get_temp"
  Path: outputSchema.properties.data
  Issue: Bare `true` used where a schema object is expected.
  Suggestion: Declare what the value actually is — e.g. `{"type": "object", "additionalProperties": true}` for a free-form object. That is a deliberate change of contract, not an equivalent rewrite: `true` accepts any JSON value at all.

Warning: tool "echo"
  Path: inputSchema.properties.show_ids
  Issue: `type` is an array (["null","boolean"]). The array form is legal JSON Schema, but several MCP clients read `type` as a single string and either reject the tool or drop the constraint.
  Suggestion: Split it into `anyOf` branches, each with a single `type` — `{"anyOf": [{"type": "null"}, {"type": "boolean"}]}`. (Making the property optional instead is a different contract: absent is not the same as `null`.)

Warning: tool "echo"
  Path: inputSchema.properties.opts
  Issue: Schema carries no validation keyword at all, so it accepts any value — the object-literal spelling of a bare `true`.
  Suggestion: Declare what the value actually is — e.g. `{"type": "object", "additionalProperties": true}` for a free-form object. That is a deliberate change of contract, which is the point: as written it constrains nothing.

Warning: tool "add"
  Path: inputSchema.properties.a
  Issue: `$ref` points outside this document (`https://example.com/schemas/number.json`). Clients do not fetch remote schemas, so the constraint is dropped or the tool is rejected.
  Suggestion: Inline the referenced schema, or move it into `$defs` and reference it as `#/$defs/<name>`.

1 error, 3 warnings across 3 tools.
```

Note the shape of that suggestion. Where a replacement genuinely narrows the
schema it says so, rather than implying an equivalent rewrite — and where an
equivalent exists it gives that instead: an array-form `type` becomes `anyOf`
branches (not "drop it from `required`", since absent is not the same as
`null`), and a bare `false` becomes `{"not": {}}` (not "delete the entry",
which would _permit_ the property under the default `additionalProperties`).

Severity decides the exit code, not the report: **errors** are constructs a
shipping MCP client refuses outright (a bare `true` or `false` where a schema
object belongs), **warnings** are ones handled unevenly (an array-form `type`,
a remote `$ref`, a schema carrying no constraining keyword at all). Only errors
fail the run — a `--strict` that failed on warnings would be unusable as a CI
gate against servers that are in fact fine.

There is deliberately **no "inputSchema must be an object" check**, even though
MCP requires one. The SDK types `inputSchema` with `type: literal("object")`,
so a tool whose input root is anything else fails `ListToolsResultSchema` and
is dropped from the list before the lint could see it — it is reported through
the malformed-items path instead. A rule that cannot fire would only make this
documentation claim a check the CLI does not perform.

The report goes to stderr, so the result on stdout stays parseable. Under
`--format json` the findings are folded into the same envelope instead
(`{"result":…,"schemaFindings":[…]}`), so a caller reads one document rather
than correlating two.

**Without `--strict` nothing changes except one line.** A `tools/list` whose
schemas have findings prints a single stderr summary — `Schema portability: 1
error, 3 warnings across 3 tools. Re-run with --strict for details.` — and
still exits `0`. A clean list prints nothing at all.

This is deliberately not a JSON Schema validator. A census of 617 public
servers found **zero** that fail the SDK's own parser, so a conformance check
would report nothing on essentially every real server; what bites is the
narrower subset each consumer accepts, which is what these rules encode. The
same verdict drives the TUI's tool detail pane and the web Tools tab — all
three read `core/json/schemaLint`.

### CLI-specific (OAuth for HTTP servers)

The CLI runs the same loopback callback server as the TUI (`http://127.0.0.1:6276/oauth/callback` by default).

**CLI (`mcp-inspector --cli`):** on connect **401** or mid-session interactive auth (re-login / step-up), it:

1. Starts the callback listener on `--callback-url` (or `MCP_OAUTH_CALLBACK_URL`)
2. Prints the authorization URL to stderr (OSC 8 hyperlink when stderr is a TTY) and **opens the default browser** when allowed. Default: open on a **stderr** TTY (so `2>&1 | tee` prints a plain URL into the log but does not auto-open); plain URL only when stderr is non-TTY. `MCP_AUTO_OPEN_ENABLED=false` never opens; `=true` forces open even on a non-TTY (same as the web launcher).
3. Waits for the browser redirect, exchanges the code, and retries connect or the failed RPC. Only a redirect echoing this flow's OAuth `state` is acted on — any other request to the listener, an `?error=` response included, gets a 400 and is ignored, so another local process or a web page cannot cancel the sign-in or choose the error it reports; the wait continues until the matching redirect or the 15-minute timeout

Interactive OAuth (connect-time or mid-RPC) requires a TTY on **stdin or stderr** (so `2>&1 | tee` still works — stdin stays a TTY), or `MCP_AUTO_OPEN_ENABLED=true`. When neither stdin nor stderr is a TTY and that env is unset (typical CI), the CLI fails fast with `auth_required` instead of waiting up to 15 minutes on the loopback callback. Use **`--stored-auth-only`** for non-interactive runs that should only consume the shared store.

**Step-up (standard OAuth):** when an RPC needs extra scopes, the CLI prompts on stderr: `Proceed with step-up authorization? [y/N]`. **y** continues (including piped stdin — `echo y | …` or `printf y | …`); **N** or EOF with no answer (`< /dev/null` / Ctrl-D) declines (exit `3`, `step_up_declined`). Piped answers must be **newline-terminated, or stdin must close** — a bare `y` held open without `\n` or EOF is not flushed as a line and times out. A non-TTY stdin that never sends a line within **5 seconds** fails with `auth_required` (`timed out`, not the same as an explicit **N**). Answering **y** only confirms step-up — the following browser/loopback OAuth can still wait up to 15 minutes; for headless CI prefer **`--stored-auth-only`** with tokens already in the store. EMA step-up re-mints silently (no prompt).

**Shared OAuth storage:** the CLI **reuses** tokens stored by other Inspector clients — indexed by the shared `~/.mcp-inspector/storage/oauth.json`, with the tokens themselves held in the secret store. That is passive storage sharing, not launching another app.

**Shared with TUI** (config only, not interactive login):

- Per-server OAuth fields from `mcp.json` (static client, EMA resource credentials, scopes)
- Install-level settings from **`~/.mcp-inspector/storage/client.json`** (or `--client-config` / `MCP_CLIENT_CONFIG_PATH`) — EMA IdP, CIMD
- CLI flags `--client-id`, `--client-secret`, `--client-metadata-url` override `client.json` when set
- Keychain-backed secrets in `mcp.json` are rehydrated on catalog load (same as TUI)

#### OAuth callback URL

| Surface | Default callback                                                                   |
| ------- | ---------------------------------------------------------------------------------- |
| **Web** | `http://localhost:6274/oauth/callback`                                             |
| **TUI** | `http://127.0.0.1:6276/oauth/callback` (interactive — callback server)             |
| **CLI** | `http://127.0.0.1:6276/oauth/callback` (interactive — same callback server as TUI) |

Register `http://127.0.0.1:6276/oauth/callback` on static or enterprise IdPs that require pre-registered redirect URIs before using the **TUI** or **CLI**. Override with `--callback-url` or `MCP_OAUTH_CALLBACK_URL`. Only one process should bind the default port at a time.

#### Flags

| Option                        | Env                      | Description                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| ----------------------------- | ------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `--client-config <path>`      | `MCP_CLIENT_CONFIG_PATH` | Install-level client config (default: `~/.mcp-inspector/storage/client.json`).                                                                                                                                                                                                                                                                                                                                                                  |
| `--client-id <id>`            | —                        | OAuth client ID (static client); overrides `client.json`.                                                                                                                                                                                                                                                                                                                                                                                       |
| `--client-secret <secret>`    | —                        | OAuth client secret; overrides `client.json`.                                                                                                                                                                                                                                                                                                                                                                                                   |
| `--client-metadata-url <url>` | —                        | CIMD metadata URL; overrides `client.json`.                                                                                                                                                                                                                                                                                                                                                                                                     |
| `--callback-url <url>`        | `MCP_OAUTH_CALLBACK_URL` | Redirect URI sent to the authorization server (default: `http://127.0.0.1:6276/oauth/callback`). Must bind a **loopback** host (`localhost` / `127.0.0.0/8` / `[::1]`) — the listener receives the authorization code over plaintext `http`, so a non-loopback host hard-errors (no opt-in; use a port-forward if the browser is elsewhere).                                                                                                    |
| —                             | `MCP_AUTO_OPEN_ENABLED`  | Browser auto-open **and** non-TTY interactive-OAuth admit: `true` (allow interactive OAuth without a TTY **and** force-open the browser — same as the web launcher), `false` (never open), unset (open on a TTY unless `VITEST` is set). The authorization URL is always printed first; an open that fails, or does not launch within 5s, adds a stderr line saying to open it by hand. For CI that must not hang, prefer `--stored-auth-only`. |

**Example** — list tools on an OAuth-protected server using stored tokens and CIMD from the command line:

```bash
npx @modelcontextprotocol/inspector --cli --catalog mcp.json --server my-http-server \
  --client-metadata-url https://example.com/.well-known/oauth/client-metadata.json \
  --method tools/list
```

See [EMA / enterprise-managed auth](../../specification/v2_auth_ema.md) and [OAuth smoke testing](../../specification/v2_auth_smoke_testing.md) (§3 Stytch/CIMD; [§5 mid-session manual validation](../../specification/v2_auth_smoke_testing.md#5-mid-session-auth--step-up--manual-validation) — CLI **C1–C2**).

#### Stored-auth (web → CLI handoff)

For the common case where OAuth was already completed in the **web inspector on the same machine**, the CLI can reuse the resulting token instead of running its own interactive flow. It reads the shared OAuth state (the `oauth.json` the web backend writes, joined with the tokens in the secret store) and injects `Authorization: Bearer <token>` for `--server-url`.

| Option                  | Description                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| ----------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `--use-stored-auth`     | Read the stored auth for `--server-url` and inject `Authorization: Bearer`. When a `refresh_token` is stored, the CLI runs the OAuth refresh grant first and injects the **fresh** access token (persisting the rotation); otherwise it injects the stored access token. Exits `3` (`no_stored_token`) — listing the stored keys — when nothing matches. Requires `--server-url`.                                                                                                                                          |
| `--wait-for-auth <sec>` | Poll the OAuth state file (500 ms interval) until an access token for `--server-url` appears, then inject it. Times out at `<sec>` with exit `3` (`auth_wait_timeout`); `<sec>` may be at most `2147483.647` (2^31−1 ms), and a larger value is a usage error. Use after handing off to a human to complete OAuth in a browser. Unlike `--use-stored-auth`, this injects the freshly-landed access token directly (a token that just completed the browser flow is not expired), so it does **not** run the refresh grant. |
| `--list-stored-auth`    | Print `{ oauthStatePath, storedServerUrls }` (the server keys that currently have a token) and exit. No server connection is made.                                                                                                                                                                                                                                                                                                                                                                                         |
| `--print-handoff`       | Print a JSON handoff block (`deepLink`, `portForwardCmd`, `oauthStatePath`, `apiToken`) for `--server-url` and exit — everything a script/remote VM needs to drive the browser-side OAuth dance. The `deepLink` is `https` when both `INSPECTOR_TLS_KEY_PATH` and `INSPECTOR_TLS_CERT_PATH` are set, matching a web UI served over TLS. Requires `--server-url`.                                                                                                                                                           |

**State-file resolution** follows `MCP_INSPECTOR_OAUTH_STATE_PATH` → `<MCP_STORAGE_DIR>/oauth.json` → `~/.mcp-inspector/storage/oauth.json` — the same precedence the rest of the Inspector uses, so the CLI and web backend agree on the file. Server keys are canonicalised with `new URL().href` (the scheme the web store writes), so a trailing-slash or case mismatch between the URL a human opened and the one the agent passed still resolves.

**Token refresh (#1665).** When the stored server state carries a `refresh_token` (plus the `clientInformation` the web inspector persists after a completed flow), `--use-stored-auth` runs the SDK's OAuth `refresh_token` grant to mint a fresh access token before connecting, then writes the rotated tokens back to the state file (owner-only `0o600`, via the shared store writer) so web and CLI stay consistent. The write-back updates only the refreshed issuer slot's tokens, against the entry as it is on disk at write time, so a same-server change made while the grant was in flight (say, a web OAuth flow against another authorization server) is kept rather than overwritten, and a slot whose tokens were cleared or replaced meanwhile is left as it is (#2574). The auth-server metadata is reused from the stored state, or discovered from `--server-url` when absent. This covers both an absent and an expired stored access token — the persisted blob carries no expiry, so the refresh token is treated as the durable credential. If the refresh fails (revoked token, transient auth-server error) **and** a stored access token is also present, the CLI falls back to injecting that token rather than hard-failing; only when there is nothing to fall back on does it exit `3` (`auth_required`, envelope `refresh_failed`). Without a stored `refresh_token` the access token is injected as-is, and a stale one surfaces as an HTTP `401` → exit `3`.

Because there is no stored expiry, a `refresh_token` is refreshed on every `--use-stored-auth` run. Two consequences with rotating refresh tokens: two concurrent invocations against the same state file race the single-use token (one wins), and a crash between a successful grant and the write-back leaves the rotated token unsaved. Both are narrow; re-authorize in the web inspector to recover.

**Short-circuit modes.** `--list-stored-auth` and `--print-handoff` each print their output and exit without connecting to a server; they ignore the method/target flags. They are mutually exclusive — if both are passed, `--list-stored-auth` takes precedence.

The `deepLink` is the canonical web deep-link ([#1576](https://github.com/modelcontextprotocol/inspector/issues/1576)) — `http://<host>:<port>/?serverUrl=<url>&transport=<http|sse>&autoConnect=<token>` — so navigating it in a browser reaches a connected inspector in one shot. `transport` is derived from the resolved server (`--transport`, else auto-detected from the URL path: `/sse` → `sse`, else `http`), not hardcoded. `autoConnect` is set to `MCP_INSPECTOR_API_TOKEN`; when that env var is unset the link is still emitted but a `note` field flags that the web app's `autoConnect` gate will reject it until the inspector is launched with a known token.

```bash
# On a remote VM: print what a human needs to complete OAuth in their browser.
mcp-inspector --cli --server-url https://api.example/mcp --print-handoff

# Then block until the token lands and run the call with it.
mcp-inspector --cli --transport http --server-url https://api.example/mcp \
  --wait-for-auth 120 --method tools/list
```

#### Skill verification (`--verify`)

SEP-2640 puts real obligations on whoever consumes a skill: verify each fetched
file against the digest its manifest advertised, check that the served
`SKILL.md`'s frontmatter matches the one the listing advertised, and honour the
per-skill limits. `--verify` runs all of them over a whole catalog and turns the
answer into an exit code, so a server author can gate CI on it:

```sh
mcp-inspector --cli <server> --method skills/list --verify
```

Stdout is **NDJSON, one report per skill**, in listing order:

```json
{
  "uri": "skill://tampered-notes/SKILL.md",
  "name": "tampered-notes",
  "conformance": [],
  "frontmatter": [],
  "files": [
    {
      "uri": "skill://tampered-notes/SKILL.md",
      "status": "verified",
      "…": "…"
    },
    { "uri": "skill://tampered-notes/notes.md", "status": "mismatch", "…": "…" }
  ],
  "ok": false
}
```

Stderr gets a one-line summary, so a reader who piped stdout into `jq` still
sees the verdict — and then, on a failing run, the ordinary
[`ErrorEnvelope`](#exit-codes--error-envelopes) line that **every** non-zero
exit writes. Two stderr lines on failure, one on success, which is the same
shape `--strict` produces and is why the envelope is not suppressed here: a
caller branching on `.code` should not have to special-case this command.
`--method skills/get --uri <skill>` verifies exactly one skill, in the same
shape.

**What fails the run.** Four outcomes, because "this skill is wrong", "this
skill could not be fully checked" and "this skill offered nothing to check" are
different answers:

| `outcome`      | Exit                                 | When                                                                                                                                                                  |
| -------------- | ------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `verified`     | `0`                                  | Everything was checked and everything passed.                                                                                                                         |
| `failed`       | `7`                                  | Something SEP-2640 makes a MUST was broken — an error-severity finding, a digest or size mismatch, or an unreadable manifest file.                                    |
| `incomplete`   | `8`                                  | Nothing checked was wrong, but the read bounds stopped the walk before it finished. See `incomplete` in the report for the reason.                                    |
| `unverifiable` | `0`, or `9` with `--require-digests` | Nothing checked was wrong, but `resources` is `"dynamic"`: no digest was advertised, so nothing was hashed. `SKILL.md` is still read for the frontmatter cross-check. |

When a catalog mixes them, the exit code is the loudest: `7` over `8` over `9`.

**An empty catalog is not a pass.** When `skills/list` returns no skills there
is no report to give an outcome to, and "every skill verified" would be
vacuously true — so the run prints `No skills to verify: skills/list returned
an empty catalog, so nothing was checked.` and exits `13` (`skills_empty`)
rather than `0` (#2986). This is the case a CI gate most needs caught: a server
that skips every skill it cannot load (malformed frontmatter, a wrong root)
serves an empty listing, not an error. The server broke no MUST by serving
none, which is why it has a code of its own: a job pointed at a server that
legitimately has no skills allows `13` and still fails on `7`.

**The run is bounded, and says when a bound bit.** Three limits, all reported as
`incomplete` (`8`) rather than as a pass or a failure, because an entry that was
not read has not been cleared of anything:

| Bound                  | Limit                         | Why                                                                                                                                                                                                                               |
| ---------------------- | ----------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Per skill              | 512 manifest entries / 16 MiB | SEP-2640's own interoperability limits.                                                                                                                                                                                           |
| Per skill, on the wire | 16 MiB actually served        | The declared sizes are server-controlled; this one cannot be lied past.                                                                                                                                                           |
| Per run                | 256 skills / 64 MiB           | SEP-2640 bounds a skill and deliberately does not bound a _catalog_. Every entry costs at least one `resources/read`, so without this a large listing — hostile or merely big — is unbounded work against the tool inspecting it. |

The run bound is this tool's, not the spec's, and it is configurable per server:
set `skillCatalogMaxSkills` / `skillCatalogMaxBytes` on the server's entry in
`mcp.json`, or edit them under **Skills** in the web client's Server Settings
(see [the configuration reference](../../docs/mcp-server-configuration.md)).
Both must be positive integers — there is no unlimited value, since the bound
is what makes the run terminate. A skill past it is still reported,
with its static conformance findings and an `incomplete` reason saying nothing
about its files was checked; verify it on its own with `--method skills/get
--uri <skill>` to get a verdict for it.

A **warning** never produces `7`. That distinction matters most for `resources: "dynamic"`, which is a
_conforming_ wire form for generated content: it means integrity cannot be
verified, which is worth reporting, but failing CI for it would tell server
authors their valid skill is broken. It is not `verified` either — SEP-2640 calls
such a `SKILL.md` "unverifiable", and reporting it with the same outcome as a
skill whose every file hashed clean gave CI no way to tell them apart (#2405).
So it gets its own outcome, and the stderr headline says how many skills
advertised no digests. SEP-2640 also says "Hosts MAY decline to load such
skills"; a CI job standing in for such a host passes `--require-digests` to
turn that outcome into exit `9`.

**Three checks, three different jobs**, and the second is the one nothing else
covers:

- **Conformance** — structural checks against the entry as listed (name grammar,
  the name/URI invariant, digest and size formats, manifest completeness, the
  interoperability limits).
- **Frontmatter** — the served `SKILL.md`'s own YAML frontmatter, compared field
  by field against the frontmatter the listing advertised. A digest cannot cover
  this: it is taken over the bytes the server served, so it proves the file was
  not altered in transit and says nothing about whether the _listing_ described
  it honestly. A server can advertise one description, serve another, and pass
  every digest check.
- **Files** — each manifest entry fetched and hashed. Reads are sequential: a
  conforming manifest may declare 512 entries, and a parallel walk would open
  512 `resources/read` calls against the server under test.

A read failure is recorded against the file it happened on and the walk
continues, so one unreadable file never hides the findings after it.

### Server Card hosting checks (`server-card/check`)

`--method server-card/check <target>` checks how a server hosts its Server Card
(SEP-2127) and prints a per-check report, without connecting to the server. The
target is a card URL (`https://host/mcp/server-card`), an AI Catalog URL (any
URL ending in `/.well-known/ai-catalog.json`, `http://localhost:3000` included)
or a bare domain, whose catalog is looked up at
`https://<domain>/.well-known/ai-catalog.json`. A catalog's card entries are each
checked in turn.

```sh
mcp-inspector --cli --method server-card/check https://example.com/mcp/server-card
mcp-inspector --cli --method server-card/check example.com --format json
```

The groups are Document (reachable, schema, media type, HTTPS), CORS preflight,
CORS on GET, Caching (`Cache-Control`, `ETag`, 304 on revalidate) and
Consistency, which is always skipped here because nothing is connected. The web
client's report adds a check run from the browser itself. A 400, 404, 405, 406
or 410 means "no card offered" and skips the rest. The grading follows
`docs/discovery.md` in modelcontextprotocol/ext-server-card and, where that
leaves a choice, the conformance scenario in
modelcontextprotocol/conformance#605. The run exits `15` when any check fails;
see [Exit codes](#exit-codes--error-envelopes). The report goes to stdout only,
so `--output` is refused; redirect stdout instead.

### Connecting from a Server Card (`--server-card`)

`--server-card <url>` connects to the server a Server Card (SEP-2127)
describes, so its URL and headers need not be copied by hand. The URL is a card
URL, or an MCP endpoint URL, in which case its reserved `<url>/server-card` is
tried. The card's remote replaces `--server-url` and the positional target, so
`--server-card` cannot be combined with either, nor with `--server`, `--config`,
`--catalog`, or a method that makes no connection (`servers/*`,
`server-card/check`).

Inputs the remote declares come from two flags:

- `--header "<name>: <value>"` fills a header the card leaves for you to fill
  (header names match case-insensitively);
- `--card-var <key>=<value>` (repeatable) fills everything else: URL `{var}`
  templates and the variables inside a header the card fixes.

```bash
mcp-inspector --cli --server-card https://example.com/mcp/server-card \
  --header "X-Api-Key: $API_KEY" --card-var region=eu --method tools/list
```

A required input that is not given fails the run (exit `1`) naming every
missing one and the flag that gives it; a value outside the card's `choices`,
or a `--card-var` the remote does not declare, fails the same way. A value
the card declares secret, whether given or taken from its `default`, is
masked as `********` in those messages and in the error envelope of any later
failure, wherever it sits in the URL (a secret in the URL's path included).
A successful method's output and `--oauth-debug` lines are not masked.
`--header` values the card does not
declare are still sent, and a `--header` replaces a header of the same name the
card fixes (names match case-insensitively), whose template variables are then
not asked for. When the card has several remotes, `--transport http` or
`--transport sse` picks the first of that type; otherwise the first remote is
used. A card that cannot be fetched (network error, server error, or no answer
within `--connect-timeout`, 15 s by default) exits `4`
(`server_card_unavailable`). As in the web import, a card reached through a
cross-origin redirect is still used: a card is advisory, and the redirect only
withholds trust from its `extensionsInfo`, which a connection does not read. Discovery from a bare domain's AI Catalog is not
offered here: choosing a catalog entry needs the web client's picker.

### Events (`events/list`, `events/poll`)

The [Events extension](https://modelcontextprotocol.io/extensions/events/overview)
(`io.modelcontextprotocol/events`, SEP-3415) lets a server publish event types a
client subscribes to. It exists only on the 2026-07-28 protocol and later, so it
needs `--protocol-era modern` (or a catalog entry with `protocolEra: "modern"`).
Against a server that does not advertise it, or on a legacy connection, both
methods fail with exit `1` and code `events_unsupported` without sending
anything.

```bash
# Every event type, across all pages. `excluded` names the types the CLI left
# out because their x-mcp-header annotations are invalid, with the reason.
mcp-inspector --cli https://example.com/mcp --protocol-era modern \
  --method events/list

# One poll. The result is printed whole: `events`, the `cursor` to pass back
# next time, `hasMore` (poll again now) and `nextPollMs` (when to poll next).
mcp-inspector --cli https://example.com/mcp --protocol-era modern \
  --method events/poll --event-name deploy.completed \
  --event-arg region=us-west1 --cursor "$CURSOR"
```

`events/poll` is a single request, not a poll loop: a script drives the loop by
passing each result's `cursor` back as `--cursor`. Without `--cursor` the poll
starts from now (`cursor: null`), so it returns nothing that happened before it.
An unknown name, a type the CLI excluded, or a type that does not advertise
`poll` delivery is a usage error (exit `1`). Push delivery (`events/stream`) is a
long-lived subscription and is not a one-shot method; use
[`mcpdo events/stream`](../mcpdo/README.md) for it.

## Exit codes & error envelopes

Every non-zero exit maps to a stable failure class, so a programmatic caller
(CI, a script, an agent) can branch on _why_ the CLI failed without scraping
prose from stderr:

| Code  | Meaning                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| ----- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `0`   | Success.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| `1`   | The command line was refused, or something unexpected broke. A refusal of the command line itself (`usage` — a malformed or wrongly typed `--tool-arg` / `key=value`, invalid `--tool-args-json` / `--metadata` / inline JSON, a missing required flag, an unknown or conflicting flag, a bad flag value such as an unsupported server URL scheme like `ftp://`) is refused here, before any request where it can be; fix the flags. A refusal with a more specific code keeps it (`load_flag_conflict`, `output_write_failed`, the `--load` file codes, …). Anything else is `error`, the catch-all for a failure nobody expected.                         |
| `2`   | No MCP App found on the tool (`--app-info` probe).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| `3`   | Authentication failed or is required: a 401/403 or typed SDK auth error (`auth_required`), an OAuth protocol error from the authorization server (`oauth_error` — a declined consent, a token-endpoint `invalid_grant`), no OAuth callback before the deadline (`oauth_timeout`), a step-up answered **N** (`step_up_declined`), a re-authorization that still lacks the required scopes (`insufficient_scope`), or a server that refused an enterprise-managed token it had just been issued (`token_rejected` — signing in again does not help; check that the server trusts the issuer, audience and signing keys of the resource authorization server). |
| `4`   | Server unreachable (DNS, connection refused, timeout, `fetch failed`), or a `--server-card` card that could not be fetched (`server_card_unavailable`).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| `5`   | The server said no: a tool error (`tools/call` returned `isError:true`, or the tool was not found), or a JSON-RPC error response (`server_error` — an unknown prompt, a method the server lacks). The envelope carries the server's `jsonRpcCode` and `jsonRpcData`; see below.                                                                                                                                                                                                                                                                                                                                                                             |
| `6`   | `--strict` found an error-severity tool-schema portability problem (`schema_unportable` — the schema is valid JSON Schema, just not portable).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| `7`   | `--verify` found a SEP-2640 violation (`skills_nonconformant` — a conformance error, a digest or size mismatch, or an unreadable manifest file).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| `8`   | `--verify` could not check the whole catalog (`skills_incomplete` — the read bounds stopped the walk). The server broke no **MUST**: the 512-entry and 16 MiB limits are `SHOULD NOT`, and hosts may support more. A job that tolerates oversized catalogs can allow `8` and still fail on `7`.                                                                                                                                                                                                                                                                                                                                                             |
| `9`   | `--verify --require-digests` found a skill that advertised no digests (`skills_unverifiable` — `resources: "dynamic"`). Only produced under `--require-digests`; without it such a skill is reported `unverifiable` and the run exits `0`.                                                                                                                                                                                                                                                                                                                                                                                                                  |
| `13`  | `--method skills/list --verify` had nothing to verify (`skills_empty` — the server returned an empty catalog, so no skill was checked). Not a violation; non-zero because "verified" over no skills would be a false pass. A job that expects an empty catalog can allow `13`.                                                                                                                                                                                                                                                                                                                                                                              |
| `10`  | A `--load` run breached a threshold (`load_error_rate_exceeded` for `--load-max-error-rate`, `load_p50_exceeded` / `load_p95_exceeded` / `load_p99_exceeded` for `--load-max-p50` / `-p95` / `-p99`, `load_throughput_below` for `--load-min-throughput`, `load_regression` for `--load-max-regression`). The summary is still printed on stdout first. See [Thresholds for CI](#thresholds-for-ci).                                                                                                                                                                                                                                                        |
| `11`  | The server rate limited the request (`rate_limited` — HTTP 429). The envelope carries the server's retry timing; see below.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| `12`  | The OAuth destination guard refused a URL (`fetch_refused` — a link-local or cloud-metadata address, a non-http(s) scheme, or a redirect it will not follow). A policy refusal rather than a network failure, so unlike `4` a retry repeats it.                                                                                                                                                                                                                                                                                                                                                                                                             |
| `14`  | A stdio server never came up (`server_exited` — its command could not be spawned, such as `ENOENT` for a missing binary, or the process exited before answering). Unlike `4` a retry repeats it; the server's own stderr, printed above the envelope unless `--quiet`, is the diagnosis.                                                                                                                                                                                                                                                                                                                                                                    |
| `15`  | `server-card/check` found a failing Server Card hosting check (`server_card_check_failed` — an unreachable card, a schema error, missing CORS headers). The report is printed on stdout first. Warnings (a wrong media type, plain HTTP, another `Cache-Control`) do not fail the run.                                                                                                                                                                                                                                                                                                                                                                      |
| `130` | A `--load` run was interrupted by Ctrl+C or SIGTERM (`interrupted`). The partial summary is printed on stdout first. See [Load testing a tool](#load-testing-a-tool---load).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |

On any non-zero exit the CLI also writes a single JSON line to **stderr** — the
`ErrorEnvelope`:

```json
{
  "error": {
    "code": "auth_required",
    "message": "Unauthorized",
    "status": 401,
    "url": "https://api.example/mcp"
  }
}
```

The `code` is a stable identifier for the failure class; `message` is the
human-readable error; `cause`, `status`, and `url` are included when known.
Because it is one line, a caller can parse it with `2>&1 | tail -1 | jq .error`.

A `rate_limited` envelope adds the structured retry data, so a script can wait
and re-run without parsing `message`:

```json
{
  "error": {
    "code": "rate_limited",
    "message": "Rate limited by the server (HTTP 429) on tools/list. The server asked to retry after 30s. …",
    "status": 429,
    "method": "tools/list",
    "retryAfter": "30",
    "retryAfterMs": 30000
  }
}
```

`method` is the request that was throttled. `retryAfter` is the server's
`Retry-After` header exactly as sent, so a malformed value is still reported;
`retryAfterMs` is that header as a delay, present only when it parsed. A server
that sent no header gets neither field. The connection CLI (`mcpdo`) writes the
same envelope and exit code.

An `oauth_error` envelope lifts the authorization server's own RFC 6749 fields
out of `message`, so a script can branch on the server's verdict:

```json
{
  "error": {
    "code": "oauth_error",
    "message": "OAuth authorization failed. The authorization server said: The user denied the request (access_denied)",
    "oauthError": "access_denied",
    "oauthErrorDescription": "The user denied the request"
  }
}
```

`oauthError` is the server's `error` and `oauthErrorDescription` its
`error_description`; each is present only when the server sent it. They are
prefixed so they do not read as the envelope's own `error` key. `mcpdo` writes
the same fields.

A `server_error` envelope (exit `5`) lifts the JSON-RPC error the server
answered with out of `message`:

```json
{
  "error": {
    "code": "server_error",
    "message": "Prompt nope not found",
    "jsonRpcCode": -32602
  }
}
```

`jsonRpcCode` is the error's `code` (`-32602` invalid params, `-32601` method
not found, …) and `jsonRpcData` its `data`, present only when the server sent
one. They are prefixed so they do not read as the envelope's own `code`, which
names the failure class. `mcpdo` writes the same fields.

## Why use the CLI?

For a copyable connect → list → call → assert workflow built on the flags above,
see [Smoke-testing an MCP server](../../docs/cli-smoke-testing.md).

While the Web Client provides a rich visual interface, the CLI is designed for:

- **Automation**: Ideal for CI/CD pipelines and batch processing.
- **AI Coding Assistants**: Provides a direct, machine-readable interface (JSON) for tools like Cursor or Claude to verify changes immediately.
- **Log Analysis**: Easier integration with command-line utilities (like `jq`) to process and analyze MCP server output.

## Development

Like the other clients, the CLI self-validates from its own folder:

```bash
npm run check          # format:check && lint && typecheck  (no tests)
npm run validate       # check && test  (fast; no coverage gate)
npm test               # build test-servers + binary, then run all tests
npm run test:coverage  # build + tests under the per-file ≥90 coverage gate
```

The CLI's `test` / `test:coverage` **build the binary first** (out-of-process
`e2e.test.ts` spawns it). `check` is `format:check && lint && typecheck` and
`validate` is `check && test`, with no separate `build` step (`pretest` builds).
Repo-root `validate:cli` delegates to `validate`, and the root `local:validate`
— the first stage of `npm run local:gate` — runs `check` instead, so the gate
runs the suite once, under `coverage` / `coverage:cli` (#2341), matching
AGENTS.md.

Tests run the CLI **in-process** (importing `runCli()`) so `src/` is measured
under coverage, with a thin out-of-process spawn layer for the real binary. See
[`__tests__/README.md`](./__tests__/README.md) for details.
