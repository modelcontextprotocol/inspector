# MCP server configuration

How to tell the Inspector **which MCP server(s) to connect to**. This model is shared by the Web, CLI, and TUI clients — the flags below are defined separately by each client but resolved by the same code in `core/mcp/node/config.ts`, so they behave identically everywhere except where noted.

Client-specific options (the web server port, the CLI method to invoke, TUI navigation) live in each client's README: [web](../clients/web/README.md) · [cli](../clients/cli/README.md) · [tui](../clients/tui/README.md).

## Two ways to specify a server

1. **From a file** — a catalog or session file listing one or more servers.
2. **Ad-hoc** — a command (stdio) or a URL (SSE / Streamable HTTP) on the command line.

The two do not mix. `--catalog` and `--config` are mutually exclusive with each other, and neither combines with an ad-hoc target. All three clients apply the same **source-selection** rules — the CLI and TUI through the shared `serverSourceConflict` helper (`core/mcp/node/config.ts`), web through an equivalent inline matrix in `clients/web/server/run-web.ts`. The two implementations diverge on two narrow axes, in opposite directions:

- **Web is stricter on `--header`, `--protocol-era` and `--max-response-size`:** it also rejects any of them alongside `--catalog`/`--config`, because the CLI and TUI merge them into per-server settings and web does not.
- **Web is looser on `--transport stdio`:** the CLI and TUI treat _any_ `--transport` as an ad-hoc marker, so `--catalog c.json --transport stdio` is rejected as a catalog/ad-hoc conflict there; web excludes `stdio` from that test and accepts the same combination, silently ignoring the flag.

## From a file: `--catalog` vs. `--config`

These look interchangeable and are not. The difference is **who owns the file**.

|                           | `--catalog <path>`                                 | `--config <path>`                                    |
| ------------------------- | -------------------------------------------------- | ---------------------------------------------------- |
| Writable by the Inspector | Yes — this is the Inspector's own server list      | No. Served as-is; never written, seeded, or migrated |
| When the file is missing  | Created and seeded (see below)                     | **Errors**                                           |
| Default path              | `~/.mcp-inspector/mcp.json`, or `MCP_CATALOG_PATH` | none — must be passed                                |
| Editable in the web UI    | Yes                                                | No (catalog CRUD is hidden)                          |
| Use it for                | your own working set of servers                    | a read-only session against a file you didn't write  |

Use `--config` when pointing the Inspector at a config file belonging to something else — a coworker's, a client application's, one checked into a repo. It guarantees the Inspector will not touch the bytes on disk, including any plaintext secrets in them.

### What a seeded catalog contains

A missing **writable** catalog is created on first use, but **what gets written differs by client**:

- **Web** seeds three sample servers (`defaultSeedConfig` in `core/mcp/serverList.ts`) so a first launch has something to connect to immediately — two local stdio servers and one remote:

  ```json
  {
    "mcpServers": {
      "filesystem-server-default": {
        "type": "stdio",
        "command": "npx",
        "args": ["-y", "@modelcontextprotocol/server-filesystem", "<os.tmpdir()>"]
      },
      "everything-server-default": {
        "type": "stdio",
        "command": "npx",
        "args": ["-y", "@modelcontextprotocol/server-everything"]
      },
      "remote-example-with-oauth-default": {
        "type": "streamable-http",
        "url": "https://example-server.modelcontextprotocol.io/mcp"
      }
    }
  }
  ```

  The filesystem seed is scoped to the platform temp directory — Node's `os.tmpdir()`, so `/tmp` on Linux, the per-user `/var/folders/…` directory on macOS and `%TEMP%` on Windows — written into the file as a literal path.

  `remote-example-with-oauth-default` is the feature-reference server the MCP org hosts (catalogs seeded before this name keep the older key, `example-server-default`), and it is the one seed that needs no local process. It is protected by OAuth, but its authorization server supports Dynamic Client Registration and sits in front of a *mock* upstream identity provider — so connecting takes no account, no API key and no client registration of your own: press **Connect**, approve the consent screen, and the flow completes. Everything it serves is synthetic reference data. It is a legacy-era server — it answers the plain `initialize` handshake and does not implement `server/discover` — so the seed carries no `protocolEra` and connects under the [`"legacy"` default](#inspector-specific-per-server-fields).

- **CLI and TUI** seed an empty `{ "mcpServers": {} }` (`seedEmptyCatalog` in `core/mcp/node/config.ts`). They are non-interactive or list-driven, so sample entries would be noise rather than a starting point.

Seeding happens **once per file**, only when that file is absent — not once per client. All three surfaces default to the _same_ path (`~/.mcp-inspector/mcp.json`, `getDefaultMcpConfigPath()` in `core/storage/store-io.ts`), so whichever client runs first decides the contents: run `--cli` first and a later `--web` opens the empty catalog it wrote, with no sample servers. An existing catalog is never re-seeded, and a read-only `--config` is never seeded on any surface.

## Ad-hoc servers

Instead of a file, name one server directly:

```bash
# stdio — everything positional is the command to spawn
mcp-inspector node build/index.js

# HTTP / SSE
mcp-inspector --server-url https://api.example.com/mcp --transport http
```

Those run as written in the default (web) mode. Under `--cli` two extra rules apply:

- A `--method` is required — a CLI invocation with no method exits with `Method is required.`
- **Inspector options may go before or after the target.** The target is every token the CLI does not consume as one of its own options, in order, so these are the same invocation:

  ```bash
  mcp-inspector --cli node build/index.js --method tools/list
  mcp-inspector --cli -q --method tools/list node build/index.js
  ```

  A flag the Inspector does **not** define (`--verbose`) is part of the target and reaches the server, wherever it sits after the target's first token; one placed _before_ that token is ignored, since a command cannot begin with a dash. A flag the Inspector _does_ define is always the Inspector's — the `--` separator below is how to send one to the server.

  A variadic option (`--tool-arg`, `--prompt-args`, `--header`, `--metadata`, `--tool-metadata`) may also sit directly before the target. It always takes the token after it, then keeps taking tokens only while they look like its values — `key=value`, or `Name: value` for `--header` (a URL or a `C:\` path does not count) — so the first token that does not is where the target begins (#2860):

  ```bash
  mcp-inspector --cli --method tools/call --tool-name echo --tool-arg message=hi node build/index.js
  ```

  The one shape it cannot tell apart is a target whose first token itself looks like a value (`FOO=bar`, `Host:port`); put another option between the two, or put the target first. Earlier v2 releases let the variadic option swallow the target (`Invalid parameter format: node`), and releases before v2.11 required the target to come first and silently dropped it otherwise (#2631).

### The `--` separator

A bare `--` is meaningful on every surface, but **web/tui and cli split it in opposite directions**. Read the one you're using.

**Web and TUI — everything _after_ `--` goes to the target command.** This is how you pass a flag the Inspector would otherwise consume:

```bash
mcp-inspector node build/index.js -- --config /etc/myserver.conf --verbose
```

Without the separator, `--config` would be read as the Inspector's own read-only-session flag. Web splits explicitly (`clients/web/server/run-web.ts`); the TUI has no split of its own but Commander's default end-of-options handling appends the remainder to the target, so post-`--` tokens land in the same place.

They differ on **when you need it**, though. Web sets `allowUnknownOption()` + `allowExcessArguments()`, so a dash flag the Inspector does not define (`--verbose`) already falls through to the target without a separator — on web `--` is only needed for a flag the Inspector _does_ define. The TUI sets neither, so any unrecognized dash flag is a parse error: on the TUI you need `--` for **every** dash argument meant for the server.

**CLI — the direction depends on what the line starts with.**

When the line **starts with the target**, everything _before_ `--` is the server target, taken verbatim, and everything _after_ is the Inspector's own options:

```bash
mcp-inspector --cli node build/index.js --config /etc/myserver.conf --verbose -- --method tools/list
```

That is the way to pass a server flag the Inspector also defines (`--config` here). It is also why the web example above, run verbatim under `--cli`, would have `--config /etc/myserver.conf` consumed as a read-only-session flag (then rejected as a catalog/ad-hoc conflict): that line starts with the target, so the tokens after `--` are read as Inspector options.

When the line **starts with an Inspector option**, or with `--` itself, the separator means what it does on web and TUI — everything after it is appended to the target verbatim:

```bash
mcp-inspector --cli -q node build/index.js --method tools/list -- --config /etc/myserver.conf
mcp-inspector --cli --method tools/list -- node build/index.js --config /etc/myserver.conf
```

A server flag the Inspector does not define needs no separator at all: `mcp-inspector --cli node build/index.js --verbose --method tools/list` passes `--verbose` to the server. A forwarded flag within one or two edits of an Inspector option (`--tool-agr`) still reaches the server, but under `--cli` it also prints `warning: --tool-agr was passed to the server; did you mean --tool-arg?` on stderr, since it was most likely a typo.

## The shared flags

| Flag                     | Meaning                                             | Notes                                                                                                                                                                                |
| ------------------------ | --------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `--catalog <path>`       | Writable catalog file                               | Env fallback `MCP_CATALOG_PATH`                                                                                                                                                      |
| `--config <path>`        | Read-only session file                              | Errors if absent                                                                                                                                                                     |
| `--server <name>`        | Select one named server from the file               | **Selects only under `--cli`.** Web ignores it — warning with `--catalog`/`--config`, silently with an ad-hoc target; the TUI does not define it and rejects it as an unknown option |
| `--transport <type>`     | `stdio`, `sse`, or `http`                           | Ad-hoc targets only — enforced on cli/tui; web exempts `--transport stdio` (see above)                                                                                               |
| `--server-url <url>`     | Server URL for SSE / Streamable HTTP                | Ad-hoc targets only                                                                                                                                                                  |
| `--cwd <path>`           | Working directory for a stdio server process        |                                                                                                                                                                                      |
| `-e <KEY=VALUE>`         | Environment variable for a stdio server; repeatable | `KEY=` sets `KEY` to the empty string, like `"env": { "KEY": "" }` in a file. The server does **not** inherit the Inspector's own environment: the MCP SDK passes it only a safe default set (`HOME`, `LOGNAME`, `PATH`, `SHELL`, `TERM`, `USER`; a Windows equivalent there), so anything else has to be given with `-e` or `env` |
| `--header "Name: Value"` | HTTP header for an HTTP/SSE server; repeatable      | On web, requires an ad-hoc HTTP/SSE server. `"Name:"` sends an empty value (RFC 9110 allows one)                                                                                    |
| `--protocol-era <era>`   | `legacy`, `auto`, or `modern` — the era to negotiate | Sets [`protocolEra`](#inspector-specific-per-server-fields) without a file, on any transport. CLI/TUI also override a file's `protocolEra` with it; web, like `--header`, requires an ad-hoc target |
| `--skill-catalog-max-skills <n>` / `--skill-catalog-max-bytes <n>` | Skills catalog budget for a verification run; positive integer | **CLI/TUI only.** Set or override [`skillCatalogMaxSkills` / `skillCatalogMaxBytes`](#inspector-specific-per-server-fields) for every loaded server; web sets them per server in Server Settings instead |
| `--max-response-size <mb>` | Largest single response to accept from an HTTP server; whole number of MB, `1` to `256` | Sets [`maxResponseSizeMb`](#inspector-specific-per-server-fields) without a file. CLI/TUI and `mcpdo connect` also override a file's value with it; web, like `--header`, requires an ad-hoc HTTP/SSE server |
| `[target...]`            | Positional command or URL for one ad-hoc server     |                                                                                                                                                                                      |

**`MCP_CATALOG_PATH` never conflicts with `--config`.** The env var only relocates the default catalog, so every client (web, CLI, TUI, mcpdo) ignores it when `--config <file>` is given and opens that file read-only (#3021). An explicit `--catalog` together with `--config` is still rejected as mutually exclusive.

**`MCP_CATALOG_PATH` and ad-hoc targets differ by client.** The **CLI** ignores the env var when an ad-hoc target is given (a positional command, `--server-url`, or `--transport`), so a shell that exports it can still run one-off ad-hoc invocations without tripping the catalog/ad-hoc conflict. **Web and TUI read it unconditionally** — with it exported, an ad-hoc invocation such as `mcp-inspector --tui node build/index.js` is rejected as `--catalog cannot be combined with an ad-hoc server URL/command`. Unset the variable for that invocation on those two surfaces.

## File format

The file is the familiar MCP client-config shape — an `mcpServers` object keyed by server name — plus Inspector-specific per-server settings.

**stdio**

```json
{
  "mcpServers": {
    "my-server": {
      "type": "stdio",
      "command": "node",
      "args": ["build/index.js"],
      "env": { "API_KEY": "…" },
      "cwd": "/path/to/server"
    }
  }
}
```

**Streamable HTTP / SSE**

```json
{
  "mcpServers": {
    "example-server": {
      "type": "http",
      "url": "https://example-server.modelcontextprotocol.io/mcp"
    },
    "my-http-server": {
      "type": "http",
      "url": "https://mcp.internal.example/mcp",
      "headers": { "X-Tenant": "acme" }
    }
  }
}
```

`type` may be `stdio`, `http` (Streamable HTTP; `streamable-http` and Cline's `streamableHttp` mean the same), or `sse`. **A missing `type` means `stdio`, even when the entry has a `url`**, so an entry copied from a client that omits it (Cursor) needs a `type` here; connecting to a stdio entry with no `command` is refused with a message that says so. The web client's **Import from client config** fills the type in as the source client means it: Streamable HTTP for a url-only Cursor entry, SSE for a url-only Cline one, and Streamable HTTP when the file is uploaded and its client is unknown ([#3273](https://github.com/modelcontextprotocol/inspector/issues/3273)). It also brings along the entry's `headers` and any other [Inspector-specific field](#inspector-specific-per-server-fields) it has, stored as if entered in Server Settings. Placeholders another client would expand (`${input:token}`) are kept as written, so replace them in Server Settings. **Overwrite** replaces only the fields the imported entry has and keeps the server's other settings ([#3277](https://github.com/modelcontextprotocol/inspector/issues/3277)).

`example-server` is a live endpoint you can paste as-is — the MCP org's feature-reference server, [seeded into a fresh web catalog](#what-a-seeded-catalog-contains) for the same reason. `my-http-server` is a placeholder, shown with `headers` to illustrate the field.

### Inspector-specific per-server fields

These have no analog in the broader `mcp.json` ecosystem. Each is **omitted on write when it equals its default**, so a round-trip through the Inspector keeps the file diff minimal.

| Field                                  | Default    | Meaning                                                                                                                                                                                     |
| -------------------------------------- | ---------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `protocolEra`                          | `"legacy"` | `"legacy"` \| `"auto"` \| `"modern"` — which protocol era to negotiate, orthogonal to the transport. When a server refuses the era's protocol version (`-32022`), the web client's server card says which era to use instead |
| `modernLogLevel`                       | `"debug"`  | Per-request log level stamped on modern connections, or `"off"`. Legacy connections ignore it                                                                                               |
| `roots`                                | —          | Roots advertised via the `roots` client capability; each is `{ uri, name? }`                                                                                                                |
| `metadata`                             | —          | Default `_meta` payload merged into every outgoing request — a JSON object; values may be any JSON except for the reserved keys noted below. Sent by all three clients |
| `connectionTimeout`                    | `30000`    | Connect-time timeout in ms (`DEFAULT_CONNECTION_TIMEOUT_MS`). `0` disables it; on timeout the error says where to raise it. Values above `2147483647` (2^31−1, the longest `setTimeout` can wait) are clamped to it                                                                  |
| `requestTimeout`                       | —          | Per-request timeout in ms; absent or `0` leaves the SDK default                                                                                                                             |
| `taskTtl`                              | `60000`    | TTL in ms for tasks created via "Run as task" (`DEFAULT_TASK_TTL_MS`)                                                                                                                       |
| `autoRefreshOnListChanged`             | `false`    | Refresh lists automatically on `*/list_changed` instead of only flagging the indicator                                                                                                      |
| `paginatedLists`                       | `false`    | Fetch tools/resources/prompts one page at a time instead of auto-aggregating. Web only: the TUI ignores it and loads every list in full ([#3041](https://github.com/modelcontextprotocol/inspector/issues/3041)) |
| `suppressNotificationStream`           | `false`    | Streamable HTTP, legacy era only: don't open the standalone `GET` notification stream. Server→client messages not carried on a request's own response stream won't arrive. `Last-Event-ID` resumption `GET`s still go out, and modern-era connections are unaffected (they never open this stream). A diagnostic and escape hatch for a server that times out every request after `initialize` because it cannot serve a second concurrent request ([#2317](https://github.com/modelcontextprotocol/inspector/issues/2317)) |
| `cookieJar` | `false` | Streamable HTTP and legacy SSE: keep an in-memory cookie jar for the connection — store `Set-Cookie` from the server's origin and send it back as `Cookie` on later requests to that origin. For a server running as several replicas behind a load balancer that routes by cookie affinity, where requests after `initialize` otherwise land on a replica without the session and fail with `404 Session not found`. Cookies last one connection, are never written to disk, and are never sent to another origin (OAuth discovery and token requests are untouched) ([#2936](https://github.com/modelcontextprotocol/inspector/issues/2936)) |
| `serverCard` | — | Where the server's Server Card (SEP-2127) came from, recorded when it was imported from one: `{ "kind": "url", "cardUrl": "…" }`, or `{ "kind": "inline", "catalogUrl": "…", "identifier": "…" }` for a card embedded in an AI Catalog. A pointer only; the card itself is never stored. A value of any other shape is ignored ([#3376](https://github.com/modelcontextprotocol/inspector/issues/3376)) |
| `advertisedExtensions`                 | —          | Per-extension overrides for what the Inspector declares in `capabilities.extensions`                                                                                                        |
| `maxFetchRequests`                     | `1000`     | Network-log retention for this server (`DEFAULT_MAX_FETCH_REQUESTS`); `0` means unlimited                                                                                                   |
| `maxResponseSizeMb`                    | `16`       | Streamable HTTP and legacy SSE: the largest single response accepted from this server, in MB (1 MB = 1,048,576 bytes), counted after decompression. It bounds a JSON reply and, on an event stream, each single event; a longer-running stream is not limited in total. A larger response fails with an error naming the limit (on legacy SSE, where one stream carries every reply, so does every other request still waiting), which protects the Inspector's memory. One exception: an over-limit result the server delivers on a resumed stream (a `GET` that continues an interrupted reply), or in answer to a `POST` carrying several requests, is refused too, but the connection reports the limit and the call itself can stay pending until its timeout. A whole number from `1` to `256`; there is no unlimited value, and anything else falls back to the default. Raising it has a real cost: a reply made of many small objects can take over 20 times its size in memory once parsed. Error responses are cut at 4 MB, or at this limit if it is lower, and keep their status. Read at connect time. The CLI, TUI and mcpdo override it with `--max-response-size <mb>` |
| `skillCatalogMaxSkills`                | `256`      | The maximum number of skills whose files are read in one verification run (`SKILL_MAX_CATALOG_SKILLS`) — the CLI's `--verify` and the TUI Skills pane's `v` (verify all); verifying a single skill always reads it in full. Positive integer; there is no unlimited value |
| `skillCatalogMaxBytes`                 | `67108864` | The maximum number of bytes read across all skills in one verification run (`SKILL_MAX_CATALOG_BYTES`, 64 MiB). Positive integer |
| `oauth`                                | —          | `{ clientId, clientSecret, clientPrivateKey, expectedIssuer, scopes, requestRefreshToken, scopeOnRefresh, skipIssuerMetadataValidation, dpop, revokeOnClear, authorizationParams, authorizationUrl, tokenUrl, enterpriseManaged, onInsufficientScope }`                                               |

`metadata` is a JSON **object**, and its values may be any JSON — an object, an array, a number, a boolean, `null` — not only a string. The MCP spec does not restrict `_meta` value types in general, and the SDK models the field as a passthrough object, so the Inspector does not narrow it either ([#1910](https://github.com/modelcontextprotocol/inspector/issues/1910)). Edit it in Server Settings → Request Metadata, which is a JSON editor rather than the key/value rows `headers` and `env` use; text that is not a JSON object is flagged inline and not applied.

```jsonc
"metadata": {
  "tenant": "acme",
  "trace": { "id": "abc123", "sampled": true },
  "features": ["apps", "tasks"]
}
```

> **A few keys are reserved and keep their own shape.** "Any JSON" holds for keys you invent, not for the ones the protocol defines. In the current SDK those are `progressToken` (a string or a **safe** integer — one JavaScript represents exactly, so nothing past `Number.MAX_SAFE_INTEGER`) and `io.modelcontextprotocol/related-task` (`{ "taskId": "<string>" }`). A reserved key whose value does not match is **dropped from the outgoing request**, with a warning naming the key — because a conforming server rejects the _entire_ request over one bad reserved member, rather than ignoring that key. Everything else in the payload is sent unchanged.

> **All three clients send it.** Web, TUI, and CLI alike merge this payload into every outgoing request — the setting belongs to the server, not to the client that happens to read it. The CLI was the exception until [#2093](https://github.com/modelcontextprotocol/inspector/issues/2093): it never passed the persisted value to its client, so a `metadata` entry was silently inert for `--cli` runs. The CLI's per-invocation `--metadata` flag still applies on top, and its keys win on a collision.

> **Reading an older file.** Before #1910 this field was a `[{ "key": …, "value": … }]` pair array. That shape is still **read**, so an existing `mcp.json` keeps working unchanged; it is never written back, so the field is rewritten as an object the next time the Inspector saves the entry.

`oauth.requestRefreshToken` (default `true`) controls whether the Inspector declares the `refresh_token` grant when it registers its OAuth client. Set it to `false` — or uncheck **Request refresh token** in Server Settings → Authorization — when that grant costs you more than it buys.

The chain it breaks runs through the SDK. `determineScope()` appends `offline_access` to the requested scope when the authorization server advertises that scope **and** the client metadata declares `refresh_token`; `startAuthorization()` then sets `prompt=consent` whenever `offline_access` is in the effective scope, replacing any `prompt` already on the authorization endpoint URL. On Microsoft Entra ID a forced `prompt=consent` from a non-admin user, for an app whose permissions require admin consent, is routed into the admin-consent workflow and rejected with `AADSTS90094` — even after a tenant admin has already granted consent ([#2068](https://github.com/modelcontextprotocol/inspector/issues/2068)). Only `false` is written to disk, so a server that never touched the setting keeps a minimal entry.

The setting suppresses the grant declaration and the SDK's scope augmentation — that is the whole of what it controls. It does not decide what the authorization server issues: token issuance is the AS's call, and a preconfigured client is reused with whatever its server-side registration already permits, so a refresh token can still come back and the Inspector will store and use it. Expect a fresh interactive sign-in on expiry where the AS honors the narrowed request; don't rely on it.

> **It removes the SDK's *automatic* `offline_access`, and nothing more.** `prompt=consent` keys off `offline_access` being in the effective scope; it never looks at `grant_types`. So the prompt still goes out if `offline_access` reaches that scope by another route — you listed it yourself in **Scopes**, or you left Scopes blank and the resource server's metadata advertises it in `scopes_supported`. Unchecking this box is not on its own a guarantee that the consent prompt is gone: check the Scopes field too. The web form flags the first case inline.

> **Not applied to the enterprise-managed authorization request** (`oauth.enterpriseManaged`). The setting does reach the OAuth client metadata under EMA — that flow wraps the same provider and forwards its metadata — but the leg you actually sign in through authorizes against the enterprise IdP with a fixed `openid offline_access` scope that this setting cannot change. So it cannot affect EMA's consent behavior, which is what the checkbox is for. The web form says so inline when EMA is on.

> **It applies on the next connect, not to the live connection.** OAuth is connection-time configuration here — like the client credentials, the scopes, and the endpoint overrides beside it — so a client that is already connected keeps the metadata it was built with. Reconnect for the change to reach the authorization flow.

`oauth.scopeOnRefresh` (default `false`) makes the Inspector send a `scope` on the refresh-token request. Set it to `true` — or check **Send scope on token refresh** in Server Settings → Authorization — for an authorization server that rejects a refresh without one. Microsoft Entra ID does when the client and the resource are the same app registration: it answers `AADSTS90009`, so every token refresh fails and you have to sign in again ([#2805](https://github.com/modelcontextprotocol/inspector/issues/2805)). Only `true` is written to disk.

Off, the refresh request is the SDK's default: no `scope`, which asks for the scope already granted (RFC 6749 §6). It stays off unless you turn it on because a `scope` on refresh can narrow or alter the grant on other authorization servers. On, the scope sent is the one granted — the scope saved with the tokens, or, when the token response carried none, the scope the authorization request asked for (which is what an omitted response `scope` means). It never asks a refresh for more: a step-up that needs a wider grant skips refresh and runs a new authorization request instead. Like the settings above, it applies on the next connect.

`oauth.skipIssuerMetadataValidation` (default `false`) makes the Inspector accept authorization-server metadata whose `issuer` does not match the URL the document was fetched for. Set it to `true` — or check **Skip issuer metadata validation** in Server Settings → OAuth Settings — only for an authorization server you trust that is known to publish a non-matching `issuer`. Microsoft Entra ID's multi-tenant endpoints do: the metadata for `https://login.microsoftonline.com/organizations/v2.0` (and `/common/v2.0`) names the literal template `https://login.microsoftonline.com/{tenantid}/v2.0` as its issuer, so discovery fails with `Issuer mismatch in authorization server metadata (RFC 8414 §3.3)` before authorization starts ([#2983](https://github.com/modelcontextprotocol/inspector/issues/2983)). Only `true` is written to disk.

> **This weakens a security check — leave it off unless you need it.** RFC 8414 §3.3 requires the `issuer` in a metadata document to equal the issuer the document was requested for; that is what stops a document served for one authorization server from standing in for another. With the setting on, the Inspector trusts whatever document the authorization server URL returns. It is per server, never global, and the Inspector never turns it on for you: the mismatch error names the setting and you decide. It relaxes metadata discovery only — the RFC 9207 `iss` check on the authorization response and the callback's authorization-server binding still run. Like the settings above, it applies on the next connect — in both directions: turning it back off re-runs the check on the next connect rather than reusing the metadata accepted while it was on. Enterprise-managed authorization is unaffected; its discovery stays strict. The setting is read from the server's catalog or `--config` entry, so the CLI, `mcpdo` and the TUI honor it as the web client does; `--use-stored-auth`, which takes a bare `--server-url` and no entry, does not consult it.

> **Ignored when an enterprise-managed server sets `oauth.expectedIssuer`.** That pin is checked against the metadata's `issuer`, so the check stays on for such a server whatever this setting says.

`oauth.dpop` (default `false`) makes the Inspector request DPoP-bound tokens (RFC 9449, adopted for MCP by SEP-1932). Set it to `true` — or check **Use DPoP (sender-constrained tokens)** in the web client's Server Settings → OAuth Settings, pass `--dpop` to the one-shot CLI or `mcpdo connect`, or press **X** on the TUI's Auth tab ([#3193](https://github.com/modelcontextprotocol/inspector/issues/3193)) — for an authorization server that issues them. The Inspector generates one ES256 key per server, signs a DPoP proof on every token request with it, and, when the authorization server answers with `token_type: DPoP`, presents the token under the `DPoP` scheme with a fresh proof on every request to the MCP server, answering a `use_dpop_nonce` challenge once. An authorization server that ignores the proof and returns Bearer tokens is unaffected: those tokens are presented exactly as before. Under enterprise-managed authorization the resource token request (the ID-JAG redemption) is signed the same way and the resulting token presented with proofs; the IdP sign-in and ID-JAG exchange are not signed ([#3194](https://github.com/modelcontextprotocol/inspector/issues/3194)). Only `true` is written to disk ([#2981](https://github.com/modelcontextprotocol/inspector/issues/2981)).

> **The key is stored with the tokens and cleared with them.** A bound refresh token is useless without the key that bound it, so the key is persisted beside the tokens — its private half in the secret store, like a refresh token, and never in `oauth.json` — and **Clear stored OAuth state** removes it with them. Under `MCP_INSPECTOR_PERSIST_TOKENS=none` it is not persisted at all. The key and the proofs are never logged, and the `DPoP` request header is redacted in the network log like `Authorization`. In the web client the browser runs the token exchange and the backend presents the tokens, so both sign with the same stored key.

> **It applies on the next connect.** Turning it off stops new token requests from carrying a proof, but tokens already bound to the key stay bound: clear the stored OAuth state after turning it off. Under enterprise-managed authorization it applies to leg 3, the token request that redeems the ID-JAG at the resource AS ([#3194](https://github.com/modelcontextprotocol/inspector/issues/3194)); the IdP legs are never signed. The setting is read from the server's catalog or `--config` entry, so the CLI, `mcpdo` and the TUI honor it as the web client does; only the web client has a control for it so far.

> **A scope inherited from an earlier grant is dropped from the request.** A successful authorization persists the scope the authorization server granted, which for a default-on client includes `offline_access`. Left alone, that value would come straight back on the next connect and re-trigger `prompt=consent` with the box unchecked. So when the grant is declined the Inspector filters `offline_access` out of what it *requests* — unless you configured it in **Scopes** yourself, in which case it is requested regardless of what storage holds (honoring it has to mean *adding* it when the persisted scope predates your change, not merely declining to strip it). The stored scope is not rewritten at filter time: re-checking the box restores the previous behavior instead of finding the value destroyed. It does update on the next successful grant — the Inspector records what it actually requested, so an authorization server that omits `scope` from the token response (RFC 6749 §5.1, meaning it granted what was asked) still leaves storage agreeing with the narrowed request rather than keeping the old value.

> **Two pieces of state outlive the setting, and neither is cleared by unchecking it.** A refresh token issued before the opt-out stays usable — the SDK's refresh path posts the stored token with `grant_type=refresh_token` without consulting the client metadata, so such a server can keep refreshing silently and you may not observe the cost described above at all. And the registration already held at the authorization server still lists the grant, because turning the setting off changes what the Inspector *declares*, not what the AS has recorded.
>
> **Clear stored OAuth state** (Server Settings → Authorization; for any server with stored OAuth credentials, connected or not, also the **Clear OAuth** button on its card in the server list; and the **Clear OAuth** icon in the header — to the right of Disconnect while connected to such a server, or, while disconnected, for the selected server (the card last clicked, or the server last connected to). Both ask for confirmation first, saying whether the grant will be revoked too, and clearing a connected server's state also disconnects it) clears the Inspector's **local** copies — the tokens and the client information — and, where the authorization server supports it, revokes the grant there too (see `oauth.revokeOnClear` below), which settles the first. It does **not** touch the registration. For that, what happens next depends on how the client was obtained. A **dynamically registered** client is registered afresh on the next connect, and the new registration declares only `authorization_code`; the old one still exists at the AS, unused. A **preconfigured `oauth.clientId`** is reused as-is, so changing what that client declares is done at the authorization server, not here.

In standard (non-enterprise-managed) OAuth, a **preconfigured `oauth.clientId`** also needs the Inspector's **redirect URI** registered at the authorization server before the first connect (a dynamically registered client sends it itself). Under **enterprise-managed authorization** `oauth.clientId` is the Resource AS client, used only to redeem the token, and the authorization request carrying the redirect URI goes to the enterprise IdP — so register the URI on the IdP client configured in Client Settings instead. In the web client it is `<origin>/oauth/callback` — `http://localhost:6274/oauth/callback` by default — and it follows the address bar, so `localhost` vs `127.0.0.1`, a non-default port or a non-local host each change it. Server Settings → OAuth Settings shows the exact value, read-only with a copy button ([#2524](https://github.com/modelcontextprotocol/inspector/issues/2524)). When the registration lists a different same-origin path (a Client ID Metadata Document registering `/callback`, say), set **Client Settings → OAuth Redirect → Callback path**; the web client then sends and listens on `<origin><path>` instead. It is stored as `oauthCallbackPath` in `client.json` and must be a plain path starting with `/` — not `/` itself, not ending in a file name with an extension, nothing starting with `/api`, and not `/healthz` ([#3024](https://github.com/modelcontextprotocol/inspector/issues/3024)). The CLI and TUI use `--callback-url` / `MCP_OAUTH_CALLBACK_URL` instead (see [environment variables](./environment-variables.md)).

Under **enterprise-managed authorization**, the token request that redeems the ID-JAG at the Resource AS (leg 3) authenticates the client in one of three ways, in this order. With `oauth.clientPrivateKey` set — **Resource AS Client Private Key** in Server Settings → OAuth Settings, shown only while enterprise-managed authorization is on — it uses `private_key_jwt` (RFC 7523 §2.2): it sends `client_assertion_type=urn:ietf:params:oauth:client-assertion-type:jwt-bearer` and a `client_assertion` signed with the key, with `iss` and `sub` set to `oauth.clientId` and `aud` set to the token endpoint URL, and does **not** send `oauth.clientSecret` even when one is configured. Otherwise a configured `oauth.clientSecret` authenticates it, and with neither the client is public (`none`). The key is a PKCS#8 PEM (`-----BEGIN PRIVATE KEY-----`) or a private JWK; the signing algorithm is a JWK's own `alg` when it has one, and otherwise follows from the key: ES256, ES384 or ES512 for an EC P-256, P-384 or P-521 key, RS256 for RSA, EdDSA for Ed25519. A SEC1 (`EC PRIVATE KEY`) or PKCS#1 (`RSA PRIVATE KEY`) PEM is rejected — convert it with `openssl pkcs8 -topk8 -nocrypt -in key.pem -out key-pkcs8.pem`. Whitespace inside the PEM is ignored, so a key pasted into the single-line field without its line breaks still works. It is a secret like `oauth.clientSecret`: kept in the secret store, never written to `mcp.json`, and shown as `[redacted]` by `servers/list`. The assertion header carries no `kid`, so a Resource AS that selects the verification key by `kid` rather than trying each key registered for the client will not accept it ([#2989](https://github.com/modelcontextprotocol/inspector/issues/2989)).

Under **enterprise-managed authorization**, `oauth.expectedIssuer` — **Resource AS Expected Issuer** in Server Settings → OAuth Settings, shown only while enterprise-managed authorization is on — pins the resource authorization server those client credentials belong to. The MCP server's own protected-resource metadata is what names its authorization server, and the setting limits `oauth.clientSecret` and the `oauth.clientPrivateKey` assertion to the authorization server you name. With it set, the Inspector compares the discovered authorization server's `issuer` with it (exactly, apart from one trailing `/`), and on a mismatch stops with an error naming both issuers before the ID-JAG exchange and before any request to the resource side: no ID-JAG is minted and no client credential is sent. (Your IdP session may already have been read, and refreshed at your configured IdP, by then; that request never goes to a server the MCP server chose.) The same check applies to any token request the Inspector's own OAuth provider makes with the resource-AS client credentials afterwards. While it is set, `oauth.skipIssuerMetadataValidation` is ignored for the server: the pin compares against the metadata's `issuer`, which only means something while the RFC 8414 §3.3 check ties that value to the URL the document came from. It is not a secret and is saved in `mcp.json`; leave it blank to keep trusting the server's metadata. Independently of the setting, every EMA token request — the IdP sign-in and refresh, the ID-JAG exchange and the ID-JAG redemption — is refused if its token endpoint is not `https:` (a loopback host such as `127.0.0.1` or `localhost` may use `http:`), and follows a redirect only when it stays on the token endpoint's own origin.

`oauth.revokeOnClear` (default `true`) controls whether clearing this server's stored OAuth state also **revokes the grant at the authorization server**, per [RFC 7009](https://datatracker.ietf.org/doc/html/rfc7009). Uncheck **Revoke tokens on clear** in Server Settings → Authorization to turn it off; only `false` is written to disk, so a server that never touched the setting keeps a minimal entry ([#2144](https://github.com/modelcontextprotocol/inspector/issues/2144)).

Without it, clearing is silent from the authorization server's point of view: the Inspector deletes its local copy and the access token — and the refresh token, which is long-lived by design — stay valid there until they expire on their own. A day of connect/disconnect iteration leaves the AS holding a pile of grants for sessions that ended hours ago, and nothing in the Inspector can see or end them. RFC 7009 §1 describes this exact case; the clear is that moment.

The request names the **refresh token** when there is one. RFC 7009 §2.1 asks an authorization server to also invalidate the access tokens issued under the same grant, so one request covers both halves; naming the access token instead would leave the long-lived one alive.

The order is **snapshot → clear → revoke**. Everything the request needs — the token, the client credentials, the discovered `revocation_endpoint` — is read out of the store first, because the clear empties it; but the clear then runs immediately rather than behind the network. Waiting would leave a window in which a *fresh* authorization could complete and then be deleted by a clear still reasoning about the grant it replaced.

> **A grant is only revoked where the endpoint can be shown to belong to it.** The Inspector caches authorization-server metadata once per server, not per issuer, so a token bound to a *different* issuer than the cached document names is cleared without being revoked, and reported as such — sending it would disclose a bearer credential to a server that never minted it. The same applies to a grant stored before the Inspector began binding credentials to an issuer: "unbound" means its authorization server is unknown, not that the current endpoint owns it. Such an entry is left unrevoked (exactly what it did before this feature existed) and becomes revocable again the first time it is re-authorized.

> **It is best-effort, and the local clear always finishes.** An authorization server that advertises no `revocation_endpoint` is left behaving exactly as it did before this existed — nothing is sent. A network error, a non-2xx, or a slow server that trips the short timeout is reported (a toast in the web client, a status line in the TUI, a stderr warning from the CLI and mcpdo) and nothing more. Forgetting the tokens is what you asked for, so no failure on this leg stops it.

> **Turning it off is a testing affordance, not only an escape hatch.** A client that walks away still holding live tokens is a case a server author may want to reproduce deliberately, to watch how the server under test copes with it.

> **It is read when you clear, not when you connect** — unlike the OAuth settings above it. Toggling it takes effect on the next clear, with no reconnect needed.

Every clear path honors it: the web client's **Clear OAuth state and disconnect**, the TUI's **Clear OAuth State**, the CLI's `--relogin` (which also takes a per-run `--no-revoke`; either opt-out is enough to skip the request, and neither can turn it on for the other), and mcpdo's `auth/clear`, `auth/clear --all`, `connect --relogin` and `disconnect --clear-auth`. `auth/clear` and `disconnect --clear-auth` find the setting by matching the server URL against the catalog or `--config` file they are run with; when several entries share that URL, an opt-out on any of them wins. One path deliberately never revokes: recovering from a lost authorization state clears a *half-finished* flow so it can be retried, and an authorization that never completed has no grant to revoke.

`oauth.authorizationParams` is a string→string record of extra query parameters merged into the OAuth **authorization request** URL only — never the token request. Use it for provider-specific hints the core specs don't standardize (Keycloak's `kc_idp_hint`, OIDC's `login_hint` / `prompt` / `acr_values`, Auth0's `audience`). The protocol-critical parameters — `client_id`, `code_challenge`, `code_challenge_method`, `redirect_uri`, `resource`, `response_type`, `scope`, `state` — are **reserved**: the web form rejects them inline, and any that reach the merge anyway are dropped with a warning rather than overriding what the flow set (overriding them breaks PKCE, the CSRF state binding, or RFC 8707). Edit them in Server Settings → Authorization ("Additional authorization parameters"), beside Scopes.

`oauth.authorizationUrl` and `oauth.tokenUrl` override the `authorization_endpoint` and `token_endpoint` that authorization-server metadata discovery resolved. The Inspector deliberately has no such fields by default — it resolves both from the AS's metadata document, exactly as a real MCP host does — but a server under development often advertises its _production_ authorization server while you want to hit staging. Set either (they are independent) to an absolute `http(s)` URL and it replaces what the metadata returned, for both the authorization request and the token request; leave blank to use discovery. A malformed value is flagged inline in the form and dropped with a warning at connect time rather than failing the connection. Edit them in Server Settings → Authorization ("Authorization URL override" / "Token URL override").

They redirect the **endpoints**, not the authorization server's identity: `issuer` is left exactly as discovery returned it, because that is what RFC 9207 / SEP-2352 validate the callback's `iss` against to defend against an authorization-server mix-up. So they fit alternate endpoints of the _same_ logical issuer — a staging deployment fronting the same issuer, a local proxy. Point one at an authorization server advertising a **different** issuer and the callback is rejected as an issuer mismatch before the code is redeemed; that is the mix-up defense working, and it is not disabled to make the override succeed.

They are **not applied under enterprise-managed authorization** (`oauth.enterpriseManaged`), for the same reason `oauth.authorizationParams` isn't: that flow authorizes against the enterprise IdP — a different authorization server, whose OIDC discovery would otherwise be rewritten too, pointing the IdP login (or the IdP code exchange) at the resource server's authorization server.

> The overrides also apply when the authorization server publishes **no metadata at all** — for example a gateway that fronts an external authorization server such as Entra ID. Without them the SDK would fall back to `/authorize` and `/token` on the AS origin; with either set, the Inspector supplies a minimal metadata document in their place carrying the configured endpoint(s), keeping those same fallbacks (plus `/register`) for anything left blank. Its `issuer` is the AS URL discovery was probing, exactly as when no document exists. The Network tab marks that document with an `x-inspector-oauth-metadata-synthesized` response header so it is not mistaken for the server's own answer.

A catalog carrying these fields:

```json
{
  "mcpServers": {
    "my-modern-server": {
      "type": "http",
      "url": "https://api.example.com/mcp",
      "protocolEra": "modern",
      "modernLogLevel": "info",
      "roots": [{ "uri": "file:///Users/me/project", "name": "project" }]
    }
  }
}
```

## Reading this file from other tools

A catalog you have already reviewed in the Inspector is a natural input for other tooling — a CI job or a reliability harness that connects to the same servers non-interactively. Reading the file is a supported interoperability use case. It is **not a versioned interchange format**: the Inspector makes no compatibility promise beyond what this page documents, the Inspector-specific fields above grow as features land, and a standard MCP client-configuration shape may supersede this one. Pin the Inspector version you validated against, and say so in your own documentation.

A tool that consumes the file should:

- **Treat it as read-only.** Don't rewrite it, and don't convert it into another format as a copy that users then maintain. The Inspector owns what it writes back — it omits fields equal to their defaults and upgrades older shapes (such as the pair-array `metadata`) on save — so a second writer drifts from it.
- **Preserve stdio argument boundaries.** `command` and each `args` element are separate argv entries. Spawn them directly rather than joining them into a string for a shell, which re-splits on whitespace and interprets quoting, globs and metacharacters. Keep `cwd` and the `env` key set as given.
- **Decide on unknown fields explicitly.** Either honor an Inspector-specific field, or reject the entry naming the field you don't support. Silently ignoring one can change behavior — `protocolEra`, `headers` or `oauth` alter what connects and how.
- **Expect secrets to be absent, and supply them itself.** When the Inspector saves an entry to a durable secret store (the OS keychain, or `~/.mcp-inspector/secrets.json` — see [Where secrets are stored](./secret-storage.md)) it moves these values out of this file — each stdio `env` value, `oauth.clientSecret` and `oauth.clientPrivateKey` — leaving each `env` key in place with an empty value and the client secret and private key omitted. Under the session-only `memory` store it keeps plaintext that was already on disk, so `mcp.json` stays the durable copy of those values rather than a store that is lost on exit, while new or changed values still stay out of it; the same file can therefore hold a mix of placeholders and real values. Nothing else is stripped: `headers` are saved as written, so they can still hold a credential. That store is not part of the file's interface, so a file-only reader sees `"API_KEY": ""` and cannot tell an intentionally empty value from a stored one. Inject those values from the tool's own secret source, or reject the entry naming the missing key — don't launch the server with the empty placeholders.
- **Keep credential values out of its output.** A hand-written or imported file can still carry plaintext in `env`, `oauth.clientSecret` or `oauth.clientPrivateKey`, and any saved `headers` value may be one. Don't copy those values into logs, reports, evidence bundles or generated files; key names are usually enough.
- **Describe its own scope without implying endorsement.** Which fields and Inspector versions it supports is that tool's claim to document; reading this file does not make it Inspector- or MCP-certified.

Connecting is not side-effect free. Connecting to a stdio entry **runs its `command`** on the consumer's machine before any MCP message is exchanged, and calling a server's tools can change state wherever that server acts. A tool that goes beyond reading the file should leave both decisions to its user — authorizing the launch, not only the tool calls.

## Per-client behavior

|                              | Web                                                           | CLI                                     | TUI                                              |
| ---------------------------- | ------------------------------------------------------------- | --------------------------------------- | ------------------------------------------------ |
| Seeds a missing catalog with | three sample servers                                          | `{}`                                    | `{}`                                             |
| `--server`                   | a no-op — warns with a file source, silent with an ad-hoc one | yes — the only surface where it selects | not defined — `error: unknown option '--server'` |
| `--` separator               | yes — after `--` → target                                     | **reversed** — before `--` → target     | yes — after `--` → target (Commander default)    |
| OAuth client flags           | no (uses the Client Settings dialog)                          | yes                                     | yes                                              |
| Catalog CRUD                 | yes                                                           | read-only consumer                      | read-only consumer                               |

The CLI and TUI do not perform catalog CRUD yet — they are read consumers — so the writable/read-only split currently surfaces there only as **seed-if-missing** (`--catalog` / default) vs. **error-if-missing** (`--config`). Full writable persistence is tracked in [#1482](https://github.com/modelcontextprotocol/inspector/issues/1482) / [#1432](https://github.com/modelcontextprotocol/inspector/issues/1432).

## Related

- [Migrating from v1 to v2](./v1-to-v2-migration.md) — why `--config` means something narrower than it did in v1, and what `--catalog` replaced.
- [Launcher and config consolidation](./launcher-config-consolidation-plan.md) — how the launcher and the shared config processor fit together.
- [Reviewing an MCP App](./mcp-app-review.md) — the CLI-first App review recipe.
