# MCP Inspector connection CLI (`mcpdo`)

**Experimental** separate client — **bundled into the published `@modelcontextprotocol/inspector` package** as the `mcpdo` bin. Connect once, then run many MCP commands against a named connection via an implicit local daemon (ssh-agent style).

> **Layout note:** Source lives in `clients/mcpdo/`. The method handlers, exit codes / `CliExitCodeError`, interactive OAuth flow and output styling it shares with the one-shot CLI live in [`core/cli/`](../../core/cli), consumed through the ordinary `@inspector/core` alias and bundled like the rest of `core/` (#2461).

## Install

`mcpdo` ships with the published package:

```bash
npm install -g @modelcontextprotocol/inspector
mcpdo --help
```

## Install / run (from this repo)

Build, then put `mcpdo` on your PATH with `npm link` (points at this package’s `build/mcp-bin.js`):

```bash
# from the repo root — install deps once if needed
npm install

cd clients/mcpdo
npm run build
npm link

mcpdo --help
```

Rebuild after pulling source changes (`npm run build` in `clients/mcpdo`). You usually do **not** need to re-link unless the package `bin` entry changes.

### Development loop

`mcpdo` itself is a short-lived process re-executed on every invocation, so a
plain rebuild is enough for its changes to take effect on the next command.
The **connection daemon** (`build/mcpdod.js`) is different: `ensureDaemon` (see
`src/daemon/ensure.ts`) reuses an already-running daemon, and while it holds a
connection it never idles out (a connection can, with
[`--idle-timeout`](#idle-timeout)). It does compare **release** versions: a daemon
from another release (or one too old to report a version) is refused with
`daemon_version_mismatch` and an instruction to run `mcpdo daemon stop`, which
is what keeps an upgrade from talking to the previous release's daemon
([#2870](https://github.com/modelcontextprotocol/inspector/issues/2870)).
Before any of that, the client checks that the daemon proves it holds the
daemon token (a `hello` challenge on every connection) and sends nothing to a
peer that does not; a daemon from a release that predates that check fails it
with `daemon_unverified`, and `mcpdo daemon stop` cannot reach it either, so end
it with `pkill mcpdod` (Task Manager on Windows). A
rebuild within one release keeps its version, though, so a daemon started
before your rebuild keeps running stale code indefinitely. It sets
`process.title = "mcpdod"`, so a stray one is visible as `mcpdod` in
`ps`/`pgrep` and killable with `pkill mcpdod`.

Use `npm run build:dev` instead of `npm run build` while iterating: it runs
`mcpdo daemon stop` first (harmless/no-op if no daemon is running — it treats
"daemon not running" as success) and then `tsdown`, so the next daemon-backed
command (`connect`, `tools/list`, …) spawns a fresh daemon from the code you
just built. Commands that never touch the daemon (`servers/list`,
`servers/show`, `--help`) don't need this — a plain `npm run build` is enough
for those.

Without linking, run the built file directly:

```bash
node clients/mcpdo/build/mcp-bin.js --help
```

Remove the link when you’re done:

```bash
npm unlink -g @modelcontextprotocol/mcpdo
```

## Usage

```bash
mcpdo servers/list --config path/to/mcp.json
mcpdo servers/show test-stdio --config path/to/mcp.json
mcpdo connect test-stdio --config path/to/mcp.json
mcpdo connect my-http --config path/to/mcp.json --relogin   # (-r) clear and revoke stored OAuth first; login only if auth required
mcpdo connect my-http --config path/to/mcp.json -r --oauth-debug   # trace each OAuth step to stderr
mcpdo connect test-stdio --config path/to/mcp.json --idle-timeout 10m   # close it after 10m without a command
mcpdo auth/list
mcpdo auth/show https://example.com/mcp  # decoded access-token claims (issuer, audience, scopes, expiry) — never the token
mcpdo auth/clear https://example.com/mcp  # also revokes the grant at the authorization server
mcpdo auth/clear hosted-everything        # or a catalog/connection name (from auth/list "known as")
mcpdo auth/clear --all --yes
mcpdo tools/list
mcpdo tools/call echo message:=hi
mcpdo tools/call lookup zip:=10001        # string-typed in the tool's schema, so sent as "10001"
mcpdo tools/call echo '{"message":"hi"}'
mcpdo tools/call echo message:=hi --load --load-requests 500   # load test; see below
mcpdo @test-stdio resources/list
mcpdo logging/tail                        # long-lived; Ctrl-C to stop
mcpdo @my-http events/list                # Events extension (modern era): event types
mcpdo @my-http events/poll deploy.completed region:=us-west1 --cursor cur_3
mcpdo @my-http events/stream incident.created   # push subscription; Ctrl-C to stop
mcpdo connections/list
mcpdo disconnect --connection test-stdio
mcpdo disconnect my-http --clear-auth     # (-c) also clear and revoke stored OAuth so the next connect re-triggers sign-in
mcpdo daemon status
mcpdo daemon stop

# Optional: private daemon for this shell only
eval "$(mcpdo private)"
mcpdo connect test-stdio --config path/to/mcp.json
mcpdo tools/list
```

**Private mode:** `eval "$(mcpdo private)"` gives the shell its own daemon and
bearer token, separating its connections and daemon state from other mcpdo
daemons. It is not a security boundary against other processes running as your
user: anything with the same UID that learns the daemon directory can read the
token. For a hard boundary, use OS-level isolation (separate user, container).

### Idle timeout

A connection stays open until you disconnect it, and so does its stdio server
process. When nothing may be left to run `mcpdo disconnect` (an agent session
that can be interrupted, say), connect with `--idle-timeout <duration>`
([#3329](https://github.com/modelcontextprotocol/inspector/issues/3329)): a
whole number of seconds, minutes or hours, such as `90s`, `10m` or `2h`.

- The interval starts when the connection opens and starts over when the last
  operation on it finishes. `connections/use` and `connections/show` on it count
  as use; `connections/list`, `daemon status` and commands on other connections
  do not.
- It does not run while a call is queued or running, an elicitation is waiting
  for its answer, or a stream (`logging/tail`, `resources/subscribe`,
  `events/stream`) is open. A connection waiting for a browser sign-in is not
  exempt, so allow time for the sign-in.
- On expiry only that connection closes, along with its stdio server, as
  `mcpdo disconnect` would do it. Once no connection is left, the daemon exits
  after its usual 60 seconds.
- The next command on it exits `1` with code `connection_expired`, and the
  message includes the `mcpdo connect …` that reopens it. Reconnecting starts a
  new session, so any state the old server held has to be restored. If it was
  the default connection, a command that names none gets the same error rather
  than going to a different connection.

The error outlives the daemon: expired connections are recorded in
`mcpdod.expired.json` in the daemon directory (mode `0600`, no header or `-e`
values) until the name is connected again.

**Tool arguments:** `key:=value` positionals, `--tool-arg`, `--tool-args-json`
and `--metadata` values are JSON-parsed. An integer literal past ±2^53
(`id:=12345678901234567890`) is refused rather than silently rounded, since a
JSON number is a double; quote it (`id:='"12345678901234567890"'`) to send it
as a string.

**Globals (before subcommand):** `--format text|json`, `--plain`, `--connection <name>` (shorthand: `--conn`), `--catalog` / `--config`, `--stored-auth-only`.

**Tool arguments** ([#3075](https://github.com/modelcontextprotocol/inspector/issues/3075)): `tools/call` takes `key:=value` positionals, `--tool-arg key=value` pairs, one inline JSON object, or `--tool-args-json` — one style per call. `key:=value` and `--tool-arg` values are typed by the tool's `inputSchema` once the daemon has looked the tool up: a property declared `"type": "string"` gets the text as typed (`zip:=10001` sends `"10001"`, `version:=1.10` sends `"1.10"`; a whole JSON string literal such as `zip:='"10001"'` is unquoted, as before); a `number` / `integer` / `boolean` / `object` / `array` property is JSON-parsed, and a value that does not parse to that type is a usage error naming the key; a key the schema does not declare, or one with a union type, is JSON-parsed when it parses and sent as the text when it does not. `:=` is mcpdo's only positional key/value spelling (it never required JSON — `message:=hello` has always sent a string), so it is typed the same way rather than as an httpie-style "always JSON" marker. An inline JSON object and `--tool-args-json` are sent verbatim. `events/poll` / `events/stream` arguments are not typed by a schema and keep the JSON-when-it-parses rule.

**Output:** `--format text` (default) is human-readable (TTY ANSI unless `--plain` / `NO_COLOR`). `--format json` is pretty-printed payload with **no** `{ result }` envelope.

**Auth:** shared `oauth.json` with other Inspector clients. Connect-time OAuth only on this CLI; mid-connection step-up remains on one-shot `mcp-inspector --cli`. When a request on an open connection needs a scope its token lacks, the command exits `3` with code `insufficient_scope` ([#3258](https://github.com/modelcontextprotocol/inspector/issues/3258)); the message names the missing scope, the `oauth.scopes` value to set on the server's catalog entry (an ad-hoc target needs an entry first, and is then connected by that entry's name, since there is no scope flag), and the `mcpdo connect … --relogin` that applies it. A token the server refuses outright, and that cannot be refreshed, exits `3` with `auth_required` and the `mcpdo connect …` to run. `auth/list` annotates each stored URL with the catalog/connection names it is "known as" and marks `● live` when a connection currently holds it, so the raw store URLs correlate to the servers you actually use. EMA IdP login records (keyed `ema-idp:<issuer>` in the store) lead with their bare issuer URL and carry a trailing `enterprise IdP login` marker (parallel to `known as:`) rather than showing as unnamed servers. `auth/clear` accepts either a store URL **or** one of those friendly names (a name that maps to no URL — e.g. a stdio server — or to more than one URL is rejected with guidance); an EMA IdP login clears by its bare issuer URL (or its raw `ema-idp:` key). `auth/show` takes the same key forms as `auth/clear` and summarises the stored access token without printing it: for a JWT, its decoded claims (issuer, audience, subject, client, scopes, issued-at and expiry relative to now — the signature is **not** verified); for an opaque token, the `scope` and `expires_in` the token response carried. `--relogin` (`-r`) clears any URL-keyed store entry before connect (no-op for stdio). To force a clean logged-out state from an already-open connection, `disconnect <name> --clear-auth` (`-c`) tears the connection down **and** clears its stored tokens in one step, so the next plain `connect` re-triggers sign-in — no-op for stdio / servers with no stored entry. Non-TTY `connect` exits 0 with `pendingAuth: true` and an `authUrl` to relay; after the user signs in, any real command completes the connection, `connections/show` completes it too, and `connections/list` marks the entry `pendingAuthSignedIn` ("signed in — completing on next use") without dialing.

**Reconnect commands in errors** ([#3294](https://github.com/modelcontextprotocol/inspector/issues/3294)): when mcpdo tells you to reconnect (the two errors above, and "isn't connected"), the command it prints repeats how the connection was opened: its own name (`connect @work demo`), the entry or ad-hoc target, `--catalog` / `--config` (also when the catalog came from `MCP_CATALOG_PATH`), and the flags that shaped it. Paths are absolute, including the program your `PATH` found for an ad-hoc command, and a stdio server that ran in your shell's directory gets a `--cwd`, so it works from any directory. It is quoted for a POSIX shell, or with double quotes on Windows. Secrets are not printed: `--header` and `-e` values, a URL's credentials, query and fragment, and anything in an ad-hoc command line that looks like a credential are shown as `[redacted]`, and the message then says to put the originals back. That last check goes by shape (a flag named like `--api-key`, `NAME=value`, a long random-looking token), so an unusually passed secret can slip through; a catalog entry with `env` avoids putting one on a command line at all. A connection the running daemon has no record of, because the daemon has since restarted, gets `mcpdo connect <name>` and a note saying what that assumes. An entry is read again when you reconnect, so edits to it apply, and a bare `command` in it is looked up on the `PATH` of the shell you run the command in. Flags that only affect one `connect` (`--stored-auth-only`, `--oauth-debug`, output flags) are not repeated.

**Clearing also revokes** ([#3257](https://github.com/modelcontextprotocol/inspector/issues/3257)): `auth/clear`, `auth/clear --all`, `connect --relogin` and `disconnect --clear-auth` delete the stored entry and then revoke its grant at the authorization server ([RFC 7009](https://datatracker.ietf.org/doc/html/rfc7009)), the same way as the one-shot CLI's [`--relogin`](../cli/README.md#revoking-on---relogin). A connection that is still open on that grant stops working once its token is revoked. It is best-effort: the delete always happens and the exit code stays 0. When a grant could not be revoked, stderr carries `Warning: could not revoke the OAuth grant … it may still be valid there.` in both output formats; a server whose authorization server advertises no revocation endpoint is skipped without a warning. With `--format json`, `auth/clear <key>` and `disconnect --clear-auth` add `revocation` to the result — `{ "status": "revoked" | "skipped" | "failed", … }`, with a `reason` when skipped and a `detail` when failed — and `auth/clear --all` adds `servers`, one `{ url, revocation }` per cleared entry. Set `oauth.revokeOnClear: false` on the server's catalog entry to clear without revoking (`revocation` is then absent); `auth/clear` and `disconnect` look that entry up by URL, so pass the same `--catalog` / `--config` you connected with. When several entries share that URL, any one's opt-out applies. A revocation endpoint on the server's own origin also gets the server's custom headers: `disconnect --clear-auth` sends the ones the connection ran with, and `auth/clear` the ones from the catalog entry you named. If a routing header came from `connect --header`, or differs between entries sharing a URL, use `disconnect --clear-auth` or clear by name.

**`connect --oauth-debug`** ([#2844](https://github.com/modelcontextprotocol/inspector/issues/2844)) prints each OAuth step to stderr in the same `[oauth]` format as the one-shot CLI's flag (see [Tracing OAuth](../cli/README.md#tracing-oauth---oauth-debug)): metadata URLs and statuses, the registration request and response, the authorization URL, and the token request and response, with tokens, codes, verifiers and client secrets redacted. The daemon's stderr is not your terminal, so with the flag `connect` runs the sign-in in the front-end **before** the daemon dials, and the daemon then connects on the tokens it stored. That makes the flow blocking even without a TTY (no `pendingAuth` hand-off), and costs one extra MCP connection to an HTTP/SSE server. A server whose stored token is still valid makes no OAuth requests; add `--relogin` to trace a fresh login. It traces `connect` only — a refresh the daemon makes later is not shown.

**Events** ([#3032](https://github.com/modelcontextprotocol/inspector/issues/3032)): the [Events extension](https://modelcontextprotocol.io/extensions/events/overview) (`io.modelcontextprotocol/events`, SEP-3415) is defined only for the 2026-07-28 protocol and later, so connect with `--era modern` (or a catalog entry with `protocolEra: "modern"`); against a legacy connection or a server that does not advertise it, every `events/*` command fails with `events_unsupported` without sending anything. `events/list` walks every page and reports, under `excluded`, the types left out for an invalid `x-mcp-header` annotation. `events/poll <name> [key:=value…]` (or `--event-name` / `--event-arg`) is **one** poll: it prints the occurrences and the `cursor` to pass back with `--cursor` next time; without `--cursor` it starts from now. `events/stream <name> [key:=value…]` opens a push subscription on the daemon's connection and writes one line per message — `subscribed`, `active` (with the granted heartbeat, again after any reconnect), `event`, `gap`, `error`, `reconnect` — until Ctrl-C. Reconnecting from the last cursor, `eventId` dedup and payload-schema validation (each `event` line carries `payload`: `valid`, `invalid` — with a `payloadError` — or `unchecked` when the type has no usable schema) are the shared subscription engine's, the same one the TUI and web client use. When the server ends the subscription the last line is `terminated`, with the reason, and the command exits, so a script reading to EOF sees the end. An auth challenge ends the stream the same way, with reason `auth_required`: the line's `error.message` is the one other commands exit `3` with, naming the missing scope and the `mcpdo connect` to run, and `error.data.reason` tells `insufficient_scope` from a refused token ([#3293](https://github.com/modelcontextprotocol/inspector/issues/3293)). `--cursor` resumes the stream from a position. Payloads are untrusted and printed only as JSON.

See [`specification/v2_cli_v2.md`](../../specification/v2_cli_v2.md) for the as-built design and to-do list.

## Isolating untrusted stdio servers

The daemon's token controls **who can command the daemon**, not **what a
spawned server can do**: a stdio MCP server runs with your full user
privileges, like in any MCP host. To isolate a server you don't fully trust,
wrap the stdio command in a container — this works today with no mcpdo
support:

```bash
mcpdo connect -- docker run -i --rm --network none -v "$PWD:/work:ro" <server-image>
```

Tighten or loosen the flags per server (drop `--network none` if it needs
egress; adjust the mount to what it should see). HTTP/SSE targets run no
local code, so they need no process isolation.

## Protocol era support

mcpdo shares `core`'s `InspectorClient`, so it negotiates whichever era
(`legacy` 2025-03-26-style vs. `modern`/2026-era, e.g. task-augmented calls,
`server/discover`) the target actually speaks — no extra flags needed for
that to work. Two things are mcpdo-specific:

- **`--era <era>` on `connect`**: `legacy` (default), `auto` (probe via
  `server/discover` before connecting), or `modern`. Overrides whatever a
  catalog/config entry's `protocolEra` says, and is the only way to set it
  for an ad-hoc target (no config entry to read one from).

  ```bash
  mcpdo connect my-modern-server --config path/to/mcp.json --era modern
  mcpdo connect https://example.com/mcp --era auto
  ```

- **Era visibility in connection output**: `connections/list`, `connections/use`, and
  `connect` all show the negotiated era inline (`@name (MRU) — server
[modern]`). `connections/show <name>` gives the full picture — era, negotiated
  protocol version, server info, capabilities, and (when the connect probed
  `server/discover`) the server's supported-versions list:

  ```
  $ mcpdo connections/show my-modern-server
  Connection: my-modern-server
  Server: https://example.com/mcp
  Era: modern (2026-06-18)
  Supported versions: 2025-03-26, 2026-06-18
  ...
  ```

A modern (SEP-2663) task that reaches `status: "input_required"` is **not**
resumed with `tasks/update` from mcpdo. Core polls the task to a terminal
state, so the input round surfaces as an **elicitation** instead — prompted
inline on an interactive TTY, or **parked** (the RPC returns an
`elicitationPending` payload) otherwise. Answer it with `elicitation/respond`,
exactly like any other parked elicitation (see [Elicitation
support](#elicitation-support) below):

```bash
mcpdo elicitation/respond <elicitationId> approved:=true
```

The `elicitationPending` payload carries no `taskId`, and `tasks/list` is
refused while a call is parked, so there is no task id to pass to
`tasks/update` — `elicitation/respond` is the only path that works.

## Elicitation support

mcpdo can prompt interactively for every elicitation delivery mechanism —
legacy server→client `elicitation/create` requests, modern non-task MRTR
(multi-round tool response) rounds, and modern SEP-2663 **task** input rounds
(a task that reaches `status: "input_required"`) — and both modes a server may
ask for:

- **URL mode**: mcpdo prints the URL and waits for you to confirm you've
  finished out-of-band (there's no "decline", only accept-that-you-finished
  or cancel — the actual completion can't be observed locally).
- **Form mode**: mcpdo renders one prompt per field from the schema, with a
  review step (edit any field again, or submit) before answering.

Interactive callers (`--format text` on a TTY) get these prompts inline.
Non-interactive callers — `--format json`, or no TTY at all — don't get a
prompt: the daemon **parks** the elicitation and the RPC returns an
`elicitationPending` payload naming the pending id. Answer it (from any
shell) with `elicitation/respond <id>` — form answers as `key:=value` pairs
or JSON, `--done` for URL mode, or `--decline` / `--cancel` — after which the
original call completes. An unanswered parked elicitation is auto-cancelled
after 10 minutes.

> **Decision — who answers a prompt.** Non-interactive callers never get an
> automatic decline: the elicitation is parked so whoever drives mcpdo (a
> script, an agent relaying to a human) can answer deliberately via
> `elicitation/respond`, on its own schedule. That is deliberate for an
> inspector tool. URL-mode is different: there is never an auto-accept —
> completion is only ever confirmed by an explicit answer, because the
> out-of-band action (typically an auth or consent step in a browser) is the
> user's to perform. Use `--elicit off` on `connect` to keep any elicitation
> from being asked at all.

By default mcpdo advertises **both** modes to the server (`elicit: {url,
form}`), matching pre-#1783 behavior. Override this per connection with
`--elicit <mode>` on `connect`:

- `off` — advertise no elicitation capability at all. Useful when whatever is
  driving mcpdo (a script, an agent) can't handle an interactive prompt itself
  — omitting the capability lets a well-behaved server fall back to its own
  alternative (e.g. proceeding with defaults) instead of the request sitting
  parked until someone answers it.
- `url` — URL mode only.
- `form` — form mode only.
- `both` — the default; both modes.

Like `--era`, this overrides whatever a catalog/config entry's
`elicitCapability` says, and is the only way to set it for an ad-hoc target
(no config entry to read one from):

```bash
mcpdo connect my-server --config path/to/mcp.json --elicit off
mcpdo connect https://example.com/mcp --elicit url
```

### Response size limit (`connect --max-response-size`)

mcpdo accepts at most 16 MB in a single response from an HTTP server: one JSON
reply, or one event of a stream. A larger one fails with an error naming the
limit, so that one server cannot exhaust the daemon every connection shares.
The exception is a result delivered on a resumed stream (or in answer to a
`POST` carrying several requests): the connection reports the limit, and the
call can stay pending until its timeout.
`--max-response-size <mb>` on `connect` changes it for that connection, as a
whole number from 1 to 256, and overrides the entry's
[`maxResponseSizeMb`](../../docs/mcp-server-configuration.md#inspector-specific-per-server-fields):

```bash
mcpdo connect my-server --config path/to/mcp.json --max-response-size 64
```

### DPoP (`connect --dpop`)

`--dpop` ([#3193](https://github.com/modelcontextprotocol/inspector/issues/3193))
sender-constrains the server's OAuth tokens with
[DPoP](https://datatracker.ietf.org/doc/html/rfc9449): it turns on the entry's
[`oauth.dpop`](../../docs/mcp-server-configuration.md#inspector-specific-per-server-fields)
for this connection, so the token request and every request to the server
carry a proof signed with a per-server key. A catalog/config entry's own
`oauth.dpop: true` already does this; the flag is the only way to set it for an
ad-hoc target. It only turns DPoP on — an entry that sets it cannot be
connected without it — and, like the setting, it is off by default and also
applies under enterprise-managed authorization (`--ema`):

```bash
mcpdo connect https://example.com/mcp --dpop
```

## Load testing a tool (`tools/call --load`)

`tools/call --load` is the one-shot CLI's
[load mode](../cli/README.md#load-testing-a-tool---load), run against an open
connection ([#2744](https://github.com/modelcontextprotocol/inspector/issues/2744)).
It calls one tool repeatedly and concurrently and prints a single summary in
place of a result: `ok`, `toolErrors`, `errors`, `errorRate`, `throughput`
and the success-only `okThroughput`, latency `min`/`mean`/`p50`/`p90`/`p95`/`p99`/`p999`/`max`
of the successful calls (`latencyMs`) and of the failed ones
(`errorLatencyMs`), the most frequent thrown messages (`errorMessages`) and
`isError` texts (`toolErrorMessages`), and — with `--load-rate` —
`plannedStarts`, `droppedSlots` and `achievedRate`. Both CLIs run the same
engine, so the flags, their defaults and the summary fields mean the same
thing in each; the [CLI's load section](../cli/README.md#load-testing-a-tool---load)
defines each field ([#2836](https://github.com/modelcontextprotocol/inspector/issues/2836),
[#2837](https://github.com/modelcontextprotocol/inspector/issues/2837)). A
`--load-rate` run that achieves under 90% of its target also prints a warning
on stderr after the summary.

```bash
# 20 calls in flight for 30 seconds
mcpdo tools/call search query:=mcp --load --load-concurrency 20 --load-duration 30

# exactly 500 calls, started at no more than 50 per second, as JSON
mcpdo @prod tools/call search query:=mcp --load --load-requests 500 --load-rate 50 --format json
```

| Flag                                                                                | Meaning                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| ----------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `--load`                                                                            | Load-test the tool instead of calling it once.                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| `--load-concurrency <n>`                                                            | Most calls in flight at once (positive integer; default `10`).                                                                                                                                                                                                                                                                                                                                                                                                                              |
| `--load-duration <sec>`                                                             | Stop starting calls after this many seconds; in-flight calls finish. Default `10` without `--load-requests`.                                                                                                                                                                                                                                                                                                                                                                                |
| `--load-requests <n>`                                                               | Stop after starting this many calls. With `--load-duration` too, whichever comes first ends the run.                                                                                                                                                                                                                                                                                                                                                                                        |
| `--load-rate <n>`                                                                   | Start at most this many calls per second, spaced evenly (default: unlimited).                                                                                                                                                                                                                                                                                                                                                                                                               |
| `--load-connections <n>`                                                            | Spread the calls over this many independent sessions (HTTP/SSE only; at most `--load-concurrency`; default `1`).                                                                                                                                                                                                                                                                                                                                                                            |
| _(no `--load-workers`)_                                                             | Multi-process generation ([#2914](https://github.com/modelcontextprotocol/inspector/issues/2914)) is the one-shot CLI's alone: mcpdo runs the engine inside its daemon, on the connection it holds, so there is no command to re-run as a worker. Use [`mcp-inspector --cli … --load-workers <n>`](../cli/README.md#multi-process-generation---load-workers) when the generator is the bottleneck.                                                                                          |
| `--load-subscribe <uri>` / `--load-subscribers <n>` / `--load-subscribe-wait <sec>` | Notification fan-out: subscribe `n` sessions (default `1`; above `1` HTTP/SSE only) to `<uri>` and report delivery latency, misses and subscribe cost in `fanout`. With a tool name each successful call is a trigger (one at a time); without one the run listens for `--load-duration`. As in the [one-shot CLI](../cli/README.md#notification-fan-out---load-subscribe). A connection already subscribed to `<uri>` (a `resources/subscribe` stream) is listened on and left subscribed. |
| `--load-churn` / `--load-churn-calls <n>`                                           | Session churn: each worker opens a session, makes `n` calls (default `1`), closes it and repeats; connect times and failures go to `churn`, apart from call latency. HTTP/SSE only; not with `--load-connections`. As in the [one-shot CLI](../cli/README.md#session-churn---load-churn).                                                                                                                                                                                                   |
| `--load-scenario <file>`                                                            | Run a weighted mix of `tools/call`, `resources/read` and `prompts/get` steps from this JSON file in place of one tool, with a per-step `steps` breakdown. Give no tool name, arguments or `--tool-metadata` with it.                                                                                                                                                                                                                                                                        |
| `--load-args-file <file>`                                                           | NDJSON argument objects, one per line; each call merges the next row over the tool arguments (row wins), cycling. Not with `--load-scenario`.                                                                                                                                                                                                                                                                                                                                               |
| `--load-args-random`                                                                | With `--load-args-file`: pick each call's row at random.                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| `--load-open-loop`                                                                  | With `--load-rate`: keep every slot of the rate grid and time each call from its scheduled start, so queueing shows in the latency. As in the [one-shot CLI](../cli/README.md#open-loop---load-open-loop).                                                                                                                                                                                                                                                                                  |
| `--load-interval <sec>` / `--load-warmup <sec>` / `--load-progress <sec>`           | A per-interval time series in `intervals`; a warm-up left out of the statistics; how often to print a progress line on stderr (default `5`). As in the [one-shot CLI](../cli/README.md#watching-a-run---load-progress---load-interval---load-warmup).                                                                                                                                                                                                                                       |
| `--load-steps <list>` / `--load-ramp <from:to:sec>`                                 | Run consecutive stages at rising concurrency (or rate, with `--load-step-by rate`), each `--load-step-duration` seconds (default `10`), with one row per stage; `--load-stop-on-breach` ends the run at the first stage breaching a threshold.                                                                                                                                                                                                                                              |
| `--load-max-error-rate <fraction>`                                                  | Exit `10` (`load_error_rate_exceeded`) when the share of failed calls is above this value (`0` to `1`).                                                                                                                                                                                                                                                                                                                                                                                     |
| `--load-max-p99 <ms>`                                                               | Exit `10` (`load_p99_exceeded`) when the p99 latency of the successful calls is above this many milliseconds, or no call succeeded.                                                                                                                                                                                                                                                                                                                                                         |
| `--load-max-p50 <ms>` / `--load-max-p95 <ms>`                                       | The same check for p50 (`load_p50_exceeded`) and p95 (`load_p95_exceeded`).                                                                                                                                                                                                                                                                                                                                                                                                                 |
| `--load-min-throughput <n>`                                                         | Exit `10` (`load_throughput_below`) when fewer than this many calls per second succeeded (`okThroughput`).                                                                                                                                                                                                                                                                                                                                                                                  |
| `--load-baseline <file>` / `--load-max-regression <pct>`                            | Compare p50, p99, error rate and ok throughput against a summary saved with `--format json`, on stderr; with a budget, exit `10` (`load_regression`) when a figure is worse by more than that (percent; percentage points for the error rate). A differently shaped baseline exits `1` (`load_baseline_mismatch`). As in the [one-shot CLI](../cli/README.md#comparing-against-a-baseline---load-baseline); the file is read by the `mcpdo` process, so a relative path is yours.           |

Each `--load-*` flag requires `--load`, and `--load` cannot be combined with
`--app-info`. `--format json` prints the summary object itself, with no
`{ result }` envelope, as for every other mcpdo command. Without a threshold
flag the exit code is `0` whenever the run completes, however many calls
failed — read `errorRate`.

**Thresholds** ([#2800](https://github.com/modelcontextprotocol/inspector/issues/2800))
make the exit code carry the verdict, as in the one-shot CLI. They are judged
by the `mcpdo` process after the summary has been printed, so a breached run
still shows its numbers; the breach then follows as the usual error envelope,
with the same `code` and exit code `10` the CLI uses.

**Scenarios** (`--load-scenario`, [#2839](https://github.com/modelcontextprotocol/inspector/issues/2839))
use the [one-shot CLI's file format](../cli/README.md#scenarios---load-scenario):
`mcpdo tools/call --load --load-scenario scenario.json`. The file is read by the
`mcpdo` process, so a relative path is relative to your working directory, not
the daemon's; the parsed steps travel to the daemon with the run. The text
summary lists each step under the totals.

**Progress lines** ([#2838](https://github.com/modelcontextprotocol/inspector/issues/2838))
are written by the daemon as one-way frames on the command's socket while the
run is going, and printed on stderr by `mcpdo`. They show only with
`--format text` (the default). `--format json` asks the daemon for none, since
a machine reading the one payload has no use for them. The text summary also
shows the warm-up and one line per `--load-interval` bucket.

**Stepped and ramped load** ([#2841](https://github.com/modelcontextprotocol/inspector/issues/2841))
works exactly as in the
[one-shot CLI](../cli/README.md#stepped-and-ramped-load---load-steps---load-ramp).
The stages run in the daemon as one command, so the connection is busy for
the whole staircase. The text summary lists one line per stage.

**Varying arguments** ([#2840](https://github.com/modelcontextprotocol/inspector/issues/2840)):
`{{seq}}`, `{{worker}}`, `{{uuid}}` and `{{rand:<min>-<max>}}` in argument
values are substituted per call, and `--load-args-file` supplies whole argument
rows. Both behave exactly as in the
[one-shot CLI](../cli/README.md#varying-the-arguments---load-args-file-placeholders).
Like a scenario, the args file is read by the `mcpdo` process.

**Multiple sessions** (`--load-connections`, #2800) open the extra sessions
inside the daemon, before the clock starts, from the connection's stored server
config and settings. They use stored credentials only — an extra never starts a
sign-in, so connect the connection first — and a session that fails to open is
counted in the summary's `connections` block, not as a call error. The
connection's own live client is always the first session. The extras belong to
the run: they never appear in `connections/list`, they are closed when the run
ends (or the daemon stops), and Ctrl-C cancels their in-flight calls too. Over
stdio each session would spawn its own server process, so more than one is
refused there. **Session churn** (`--load-churn`, #2912) opens its sessions the
same way, one per worker at a time, and lets each go as soon as it is closed.

How a run behaves on a shared daemon connection:

- **The run happens inside the daemon**, on the connection's live client — its
  transport, headers and OAuth tokens — and the `mcpdo` process makes one round
  trip for the whole run. The IPC call has no client-side deadline, so a long
  `--load-duration` is not cut off; the connection's own request timeout still
  applies to each call.
- **Later commands on the same connection wait for it.** The daemon runs one
  `rpc` command per connection at a time (so that an elicitation can be routed
  to the call that raised it), and the load run is one such command. A
  `tools/list` issued mid-run starts when the run ends. Other connections, and
  an already-running `logging/tail`, `resources/subscribe` or `events/stream` stream, are
  unaffected.
- **Ctrl-C ends the run**: no further calls start and those in flight are
  cancelled, so the connection is free for the next command at once. No summary
  is printed, since the caller has gone.
- **A dropped connection ends the run early** with the summary of what
  completed, marked `"stoppedEarly": { "reason": "connection_lost", … }`,
  rather than spending the rest of the window counting instant failures. The
  next command revives the connection as usual.
- **A server that stops answering ends the run early too**, even when the
  connection never changes state — over Streamable HTTP a refused request
  need not ([#2835](https://github.com/modelcontextprotocol/inspector/issues/2835)).
  The shared engine's circuit breaker stops starting calls once 50 in a row
  have thrown, or a second has passed with nothing but thrown calls; the
  summary carries `"stoppedEarly": { "reason": "consecutive_errors", … }` and
  a warning follows on stderr.
- **Elicitations are cancelled.** Many calls are in flight at once and none of
  them can be answered mid-run, so a server that elicits during a load run sees
  each request cancelled. Use `connect --elicit off` to keep the server from
  asking at all.

## Relation to one-shot CLI

|               | One-shot                              | Connection (`mcpdo`)            |
| ------------- | ------------------------------------- | ------------------------------- |
| Entrypoint    | `mcp-inspector --cli`                 | `mcpdo`                         |
| Package (dev) | `clients/cli`                         | `clients/mcpdo`                 |
| Lifecycle     | Connect → one `--method` → disconnect | Connect once → many subcommands |

One-shot docs: [`clients/cli/README.md`](../cli/README.md).
