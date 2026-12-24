# Test servers

The catalogue below is the reference. For how to build and run one, use the `/test-servers` skill.

`test-servers/` provides **composable MCP servers** used by the integration and smoke suites, so tests exercise a real server over a real transport instead of mocks. A server is assembled from **presets** (fixture factories in `test-servers/src/preset-registry.ts` — tools, resources, prompts, tasks, elicitation, sampling, OAuth, …) and can be driven two ways:

- **In-process** — import the factories (`createTestServerHttp`, `createEchoTool`, …) and run the server inside the test's event loop (used by the HTTP integration paths).
- **As a subprocess** — `test-servers/build/test-server-stdio.js` is spawned as a real stdio child (used by the CLI smoke and stdio integration tests).
  Started with `--crashable` (`getCrashableTestMcpServerCommand()`), it also serves a `crash_server` tool that exits the process at a point the test picks, for exercising the client's mid-session crash handling. That tool is deliberately absent from the presets: it calls `process.exit`, which in-process would end the test runner.

Configure a server declaratively with a JSON config (see `test-servers/configs/*.json`) selecting presets, then load it via `--config`. The file format is documented in the [Config reference](#config-reference). Because the servers are spawned as real subprocesses, the build output must exist first:

```bash
npm run test-servers:build   # (from clients/web) → tsc -p test-servers, emits test-servers/build/
```

The Vite alias `@modelcontextprotocol/inspector-test-server` (in `clients/web/vite.config.ts`) points at `test-servers/build/index.js` so `getTestMcpServerPath()` resolves to a real `.js` path.

## Serving the modern protocol era

A streamable-HTTP server can also serve the **modern (2026-07-28) protocol era** via the SDK's `createMcpHandler`:

- Set `transport.modern` in the JSON config — `true` for dual-era stateless serving, or `{ "legacy": "reject" }` for modern-only strict.
- Or pass `modern` on the `ServerConfig` for an in-process `createTestServerHttp`.

This is what lets an Inspector connection negotiating `protocolEra: "auto" | "modern"` reach the modern leg (populated `server/discover`, sessionless). See `test-servers/configs/modern-http.json`.

## Config reference

A config file is one JSON or YAML document describing one server. This section documents the file format so you can write a config of your own — to test another MCP client or SDK, say — without reading the TypeScript.

**The source types are the authoritative definitions; this section is a guide to them.** Where the two disagree, the source is right and this page is stale:

- [`test-servers/src/load-config.ts`](../test-servers/src/load-config.ts) — the file's shape (`ConfigFile`, `ConfigFileOAuth`, `PresetRef`) and what is validated at load.
- [`test-servers/src/composable-test-server.ts`](../test-servers/src/composable-test-server.ts) — `ServerConfig`, the in-process equivalent, whose doc comments explain each option in full.
- [`test-servers/src/preset-registry.ts`](../test-servers/src/preset-registry.ts) — every preset name and the `params` it reads.
- [`test-servers/src/resolve-config.ts`](../test-servers/src/resolve-config.ts) — how a file becomes a `ServerConfig`.

### Running a config

```bash
# from the repository root
(cd clients/web && npm run test-servers:build)
node test-servers/build/server-composable.js --config path/to/my-server.json
```

The format is inferred from the extension (`.json`, `.yaml`, `.yml`); pass `--json` or `--yaml` for a file with any other name. An HTTP server prints its URL on stderr (`Composable server listening at http://127.0.0.1:<port>/mcp`, or `/sse` for the SSE transport); a stdio server speaks MCP on stdin/stdout and prints nothing.

The smallest config is [`test-servers/configs/demo.json`](../test-servers/configs/demo.json), a stdio server offering two tools. Copy it and edit the `tools` list to choose your own — `tools/list` before and after is a quick check that your file is the one that loaded:

```json
{
  "serverInfo": { "name": "composable-demo", "version": "1.0.0" },
  "tools": [{ "preset": "echo" }, { "preset": "get_temp" }],
  "transport": { "type": "stdio" }
}
```

⚠️ **Only part of the file is validated.** `loadConfig` checks `serverInfo`, `transport` and the `oauth` rules noted below, and an unknown preset name fails at startup. Everything else is cast to its type unchecked, so a misspelled top-level key is ignored silently rather than reported.

### Top-level keys

Only `serverInfo` and `transport` are required.

| Key | Type | What it does |
| --- | --- | --- |
| `serverInfo` | `{ name, version }` | **Required.** The implementation info the server reports. |
| `transport` | object | **Required.** See [`transport`](#transport). |
| `tools` | preset refs | Tools to register. See [Presets](#presets). An entry may itself be an array of refs, which is flattened. |
| `resources` | preset refs | Static resources to register. |
| `resourceTemplates` | preset refs | Resource templates to register. |
| `prompts` | preset refs | Prompts to register. |
| `oauth` | object | Protect the server with OAuth. HTTP transports only. See [`oauth`](#oauth). |
| `logging` | boolean | Advertise the `logging` capability. Default `false`. |
| `listChanged` | `{ tools?, resources?, prompts? }` | Advertise `listChanged` per list, so the list-mutating tool presets send `list_changed` notifications. Default all `false`. |
| `subscriptions` | boolean | Advertise `resources.subscribe`. Default `false`. |
| `broadcastResourceUpdates` | boolean | Share resource updates across sessions, so one `update_resource` call notifies every subscribed session rather than only its caller. |
| `tasks` | `{ list?, cancel? }` | Advertise the legacy tasks capability. Pair with the task tool presets. |
| `tasksExtension` | boolean | Advertise the modern `io.modelcontextprotocol/tasks` extension and register its `modern_task` / `modern_input_task` tools. Pair with `transport.modern`. |
| `skills` | boolean | Advertise the Skills extension and serve the fixture skills. See [Skills](#skills-sep-2640). |
| `skillsRequireClientExtension` | boolean | With `skills`, refuse the skills methods to a client that did not declare the extension. |
| `events` | boolean \| object | Serve the Events extension (`io.modelcontextprotocol/events`) and register its control tools. HTTP only. See [Events (SEP-3415)](#events-sep-3415). |
| `serverCard` | boolean \| object | Serve a Server Card at `<mcp-url>/server-card`, an AI Catalog and one broken card per hosting check. Streamable HTTP only. See [Server Cards (SEP-2127)](#server-cards-sep-2127). |
| `appElicitation` | boolean | Advertise the MCP Apps UI extension with its nested `elicitation` setting. See [App-rendered form elicitations](#app-rendered-form-elicitations). |
| `maxPageSize` | `{ tools?, resources?, resourceTemplates?, prompts? }` | Paginate each named list at this page size. Unset means the list is not paginated. |
| `emptyStringCursor` | boolean | Hand out `""` as the cursor for page two of every paginated list. See [The empty-string cursor](#the-empty-string-cursor). |
| `duplicateToolNames` | string[] | Registered tool names to emit twice in `tools/list`. See [Duplicate tool names](#duplicate-tool-names). |
| `duplicateResourceUris` | string[] | URIs to emit twice in `resources/list`. See [Duplicate resource URIs](#duplicate-resource-uris). |
| `rawToolSchemas` | `{ [tool]: { inputSchema?, outputSchema? } }` | Replace a registered tool's *advertised* schemas with a raw JSON Schema document. See [Unportable tool schemas](#unportable-tool-schemas). |
| `extensionGatedTools` | `{ [extensionId]: tool }` | Show a tool in `tools/list` only to a client that declared the extension. Legacy era only. See [Advertised extensions](#advertised-extensions). |

### `transport`

| Key | Type | What it does |
| --- | --- | --- |
| `type` | `"stdio"` \| `"streamable-http"` \| `"sse"` | **Required.** Streamable HTTP is served at `/mcp`, the legacy SSE transport at `/sse`. |
| `port` | number | HTTP only. The port to listen on; if it is taken, the server walks upward to the next free one, so read the printed URL. Omitted, the OS assigns a port. |
| `modern` | boolean \| object | Serve the modern (2026-07-28) protocol era. Valid only with `"streamable-http"` — any other `type` fails at load. See [Serving the modern protocol era](#serving-the-modern-protocol-era). |

`modern: true` is shorthand for `modern: {}`. The object form takes:

| Key | Type | What it does |
| --- | --- | --- |
| `legacy` | `"stateless"` \| `"reject"` | What a legacy-era request gets. `"stateless"` (the default) serves it per request, so both eras connect; `"reject"` answers it with the unsupported-protocol-version error, for a modern-only server. |
| `injectSpecErrors` | boolean | Answer the `trigger_*` tool presets with real spec error codes and HTTP statuses. See [Network tab](#network-tab--standardized-headers-and-error-taxonomy). |
| `neverAcknowledgeSubscriptions` | boolean \| `"after-first"` | Answer `subscriptions/listen` with a bare result instead of an acknowledgement. See [A listen that is never acknowledged](#a-listen-that-is-never-acknowledged). |
| `refuseSubscriptionsListen` | number | Answer every `subscriptions/listen` with this bare HTTP status. See [A listen refused over HTTP](#a-listen-refused-over-http). |

### Presets

Every entry under `tools`, `resources`, `resourceTemplates` and `prompts` is a **preset ref** naming a ready-made fixture:

```json
{ "preset": "numbered_tools", "params": { "count": 12 }, "requiredScopes": ["tools:read"] }
```

| Key | Type | What it does |
| --- | --- | --- |
| `preset` | string | **Required.** A name from the lists below. An unknown name fails at startup. |
| `params` | object | Options for the presets that take them (table below). Others ignore it. |
| `requiredScopes` | string[] | OAuth scopes a token must carry to use this item. See [Per-preset scopes](#per-preset-scopes). |

A preset is looked up within the list it appears in, so a tool preset named under `resources` is an unknown preset. The names, by kind:

**Tools**

| Group | Presets |
| --- | --- |
| General | `echo`, `add`, `get_sum`, `get_temp`, `get_temp_extra`, `get_weather`, `get_env` (also spelled `get-env`), `list_items`, `get_annotated_message`, `localized_greeting`, `write_to_stderr`, `send_notification`, `send_progress`, `slow_task`, `numbered_tools` |
| Argument-schema shapes | `record_shipment` (also spelled `nullable_fields`), `record_shipment_by`, `invalid_header_tool` |
| Server-to-client requests (legacy era) | `collect_sample`, `list_roots`, `collect_elicitation`, `submit_ticket`, `collect_url_elicitation`, `url_elicitation_form` |
| MRTR (modern era) | `mrtr_confirm`, `mrtr_two_step`, `mrtr_roots`, `mrtr_sample`, `mrtr_loop`, `mrtr_edge`, `mrtr_empty`, `mrtr_app_choose_option` |
| Spec-error triggers (need `transport.modern.injectSpecErrors`) | `trigger_header_mismatch`, `trigger_missing_capability`, `trigger_unsupported_version`, `trigger_method_not_found`, `trigger_invalid_params` |
| List mutation (pair with `listChanged` / `subscriptions`) | `add_tool`, `remove_tool`, `add_resource`, `remove_resource`, `update_resource`, `add_prompt`, `remove_prompt` |
| Legacy tasks (pair with `tasks`) | `simple_task`, `progress_task`, `elicitation_task`, `sampling_task`, `optional_task`, `forbidden_task`, `immediate_return_task` |
| MCP Apps | `mcp_app_demo`, `app_choose_option` |

**Resources** — `architecture`, `test_cwd`, `test_env`, `test_argv`, `numbered_resources`, `rfc6570_base`, `mcp_app_demo_widget`, `choose_option_app`

**Resource templates** — `file`, `user`, `numbered_resource_templates`, `rfc6570_templates`

**Prompts** — `simple_prompt`, `args_prompt`, `numbered_prompts`

The presets that read `params`:

| Preset | `params` |
| --- | --- |
| `numbered_tools` | `count` — how many tools to register (default 5) |
| `numbered_resources`, `numbered_resource_templates`, `numbered_prompts` | `count` — how many to register (default 3) |
| `send_progress` | `name` — the tool's name |
| `simple_task` | `name`; `delayMs` — how long the task runs (default 1000) |
| `progress_task` | `name`; `delayMs` (default 2000); `progressUnits` — how many progress notifications it sends (default 5) |
| `elicitation_task` | `name` |
| `sampling_task` | `name`; `samplingText` — the prompt it sends for sampling |
| `optional_task` | `name`; `delayMs` (default 500) |
| `forbidden_task`, `immediate_return_task` | `name`; `delayMs` (default 100) |
| `mcp_app_demo_widget` | `domain` — the value for the resource's `_meta.ui.domain` |

A numeric param that is missing, zero or not a number takes its default. `name` is what lets one config register the same preset twice.

### `oauth`

An `oauth` block puts the server behind OAuth 2.1 bearer tokens. It is rejected at load on a `stdio` transport, and `enabled` must be `true` whenever the block is present.

`mode` picks one of two shapes:

- **`combined`** (the default) — the test server is both the MCP resource server and its own authorization server. It serves the authorization-server metadata, a consent page at `/oauth/authorize`, `/oauth/token`, and optionally `/oauth/revoke` and `/oauth/register`. Tokens are opaque strings held in memory, so they do not survive a restart.
- **`protected-resource`** — the test server is the MCP resource server only. Its protected-resource metadata points at one or more **external** authorization servers, it serves no authorization endpoints of its own, and it accepts JWT access tokens it verifies against that server's JWKS. This is the shape for testing against a real identity provider, including enterprise-managed authorization (see [`xaa-ema-http.json`](../test-servers/configs/xaa-ema-http.json)).

Both modes serve the RFC 9728 protected-resource metadata document, at `/.well-known/oauth-protected-resource` unless moved.

**General**

| Key | Type | What it does |
| --- | --- | --- |
| `enabled` | `true` | **Required.** Any other value fails at load. |
| `mode` | `"combined"` \| `"protected-resource"` | Default `"combined"`. |
| `requireAuth` | boolean | Require a bearer token on the MCP endpoint. Default `false` — the OAuth endpoints are served but the MCP endpoint answers anyone, so **set it to `true`** for a server that should actually issue a 401. |
| `scopesSupported` | string[] | The `scopes_supported` list in both metadata documents. Default `["mcp"]`. |
| `resource` | string | The `resource` identifier in the protected-resource metadata. Default: the root of the origin the request arrived on (`http://localhost:8080/`). |

**Discovery overrides**

| Key | Type | What it does |
| --- | --- | --- |
| `resourceMetadataPath` | string | Serve the protected-resource metadata from this path *instead of* the well-known one, and advertise it on every 401 as `WWW-Authenticate: Bearer resource_metadata="…"`. See [OAuth `resource_metadata` at a non-default path](#oauth-resource_metadata-at-a-non-default-path). |
| `asMetadataPath` | string | `combined` only. Serve the RFC 8414 authorization-server metadata from this path *instead of* `/.well-known/oauth-authorization-server`. See [Plain OAuth 2.0 metadata at the OIDC well-known path](#plain-oauth-20-metadata-at-the-oidc-well-known-path). |
| `issuerUrl` | string (URL) | `combined` only. The `issuer` the metadata reports, and the base of the endpoint URLs it advertises. Default: the origin the request arrived on. |

Both paths must be origin-relative (`/custom/protected-resource`) with no query or fragment; anything else fails at load.

**Token validation (`protected-resource` mode)**

| Key | Type | What it does |
| --- | --- | --- |
| `authorizationServers` | string[] | **Required in this mode.** The external authorization server URLs, published as `authorization_servers`. |
| `accessTokenIssuers` | string[] | The JWT `iss` values accepted. Default: `authorizationServers`. |
| `jwksUri` | string | Where to fetch the signing keys. Omitted, it is discovered from the first authorization server's metadata (`jwks_uri`), and that document's `issuer` is accepted too. |
| `resourceAudience` | string | When set, the JWT `aud` must match this value. Unset, `aud` is not checked. |

A token's granted scopes are read from the first of these claims present in the accepted form: `scope` as a space-delimited string, then `scp` as an array of strings, then `scopes` as an array of strings. Any other shape — a space-delimited string `scp`, for one — is read as no scopes at all, so every `requiredScopes` check then fails with `insufficient_scope`.

**Client registration (`combined` mode)**

| Key | Type | What it does |
| --- | --- | --- |
| `supportDCR` | boolean | Serve Dynamic Client Registration at `/oauth/register` and advertise it. Default `false`. |
| `supportCIMD` | boolean | Accept a URL as `client_id`, fetching the Client ID Metadata Document it names, and advertise `client_id_metadata_document_supported`. Default `false`. |
| `staticClients` | `{ clientId, clientSecret?, redirectUris? }[]` | Pre-registered clients. A client with no `redirectUris` may use any redirect URI. |
| `clientMetadata` | `{ redirectUris, clientName?, scope? }` | With `supportCIMD`, serve a client metadata document from this server, so its URL is a usable `client_id`. `redirectUris` must list the callback of the client under test. See [URL-based client IDs](#url-based-client-ids-cimd--sep-991). |
| `clientMetadataPath` | string | Where to serve `clientMetadata`. Default `/client-metadata.json`. Origin-relative, like the discovery paths. |

A client is looked up in that order — static, then dynamically registered, then CIMD — and an unknown `client_id` is refused with `invalid_client`. With none of the three configured, no client can authorize.

**Tokens (`combined` mode)**

| Key | Type | What it does |
| --- | --- | --- |
| `tokenExpirationSeconds` | number | The `expires_in` the token response reports. Default `3600`. **Advertised only** — the server does not expire the token itself, so a request carrying it still succeeds after that time. |
| `supportRefreshTokens` | boolean | Issue a refresh token with each access token. Default `true`. |
| `supportRevocation` | boolean | Serve and advertise the RFC 7009 revocation endpoint at `/oauth/revoke`. Default `true`. See [Revoking tokens on clear](#revoking-tokens-on-clear-rfc-7009). |

**Stalled endpoints**

| Key | Type | What it does |
| --- | --- | --- |
| `stallEndpoints` | string[] | Endpoints that accept the request and withhold the response, for testing a client's request timeouts: any of `protected-resource-metadata`, `as-metadata`, `authorize`, `token`, `revoke`, `register`. Naming an unknown endpoint, or one this config does not serve, fails at startup. See [An OAuth endpoint that never answers](#an-oauth-endpoint-that-never-answers). |
| `stallMs` | number | Answer a stalled endpoint after this many milliseconds. Default `0`, which means never. |

#### Per-preset scopes

`requiredScopes` on a preset ref gates that one item: with `requireAuth` on, a `tools/call`, `resources/read` or `prompts/get` for it from a token missing any of the listed scopes is answered `403` with `WWW-Authenticate: Bearer error="insufficient_scope", scope="<missing scopes>"`, which is the challenge a client's scope step-up flow responds to. Listing is not gated — the item still appears in `tools/list`. Without `requireAuth`, `requiredScopes` has no effect.

#### Example: `combined` mode

One process that is both the MCP server and the authorization server — the quickest way to exercise a client's whole authorization-code flow, discovery included:

```json
{
  "serverInfo": { "name": "my-oauth-server", "version": "1.0.0" },
  "tools": [
    { "preset": "echo" },
    { "preset": "get_temp", "requiredScopes": ["weather:read"] }
  ],
  "transport": { "type": "streamable-http", "port": 8190 },
  "oauth": {
    "enabled": true,
    "mode": "combined",
    "requireAuth": true,
    "scopesSupported": ["mcp", "weather:read"],
    "supportDCR": true
  }
}
```

- `requireAuth` makes an unauthenticated request to `http://localhost:8190/mcp` a `401`, which starts discovery.
- `supportDCR` lets the client register itself; swap it for `staticClients` or `supportCIMD` to test those paths.
- `echo` needs only a valid token. `get_temp` also needs `weather:read`, so a client that authorized for `mcp` alone gets the `insufficient_scope` challenge when it calls it.
- Refresh tokens and revocation are on by default; add `"supportRefreshTokens": false` or `"supportRevocation": false` to test a server without them.

#### Example: `protected-resource` mode

The MCP server alone, trusting tokens from an authorization server you run elsewhere:

```json
{
  "serverInfo": { "name": "my-resource-server", "version": "1.0.0" },
  "tools": [{ "preset": "echo", "requiredScopes": ["tools:read"] }],
  "transport": { "type": "streamable-http", "port": 8191 },
  "oauth": {
    "enabled": true,
    "mode": "protected-resource",
    "requireAuth": true,
    "authorizationServers": ["https://auth.example.com"],
    "jwksUri": "https://auth.example.com/jwks",
    "scopesSupported": ["tools:read"],
    "resource": "http://localhost:8191/",
    "resourceAudience": "http://localhost:8191/"
  }
}
```

- `authorizationServers` is what the client discovers and authorizes against; replace `https://auth.example.com` with your own.
- `jwksUri` is optional when that server publishes `jwks_uri` in its metadata.
- `resource` and `resourceAudience` together pin the token to this server: the first is the identifier the client requests a token for, the second is the `aud` the server then insists on.
- The server fetches the keys on the first authenticated request, not at startup, so an unreachable authorization server shows up as a `401` on every token rather than as a startup failure.

## Showcase configs

Each config below is a ready-made server for exercising one feature by hand.
Load one with `--config` and connect with the era its row names — every row says
which, because the two are not interchangeable and the wrong one usually presents
as a missing capability rather than an error.

| Config                                    | Demonstrates                                        | Issue                                                                  |
| ----------------------------------------- | --------------------------------------------------- | ---------------------------------------------------------------------- |
| `mcp-app-http.json` **(legacy era)**      | An MCP App (UI resource + app tool) in the Apps tab | [#1859](https://github.com/modelcontextprotocol/inspector/issues/1859) |
| `app-elicitation-http.json` **(legacy era)** | An MCP App rendering a form elicitation           | [#1854](https://github.com/modelcontextprotocol/inspector/issues/1854) |
| `mcp-app-domain-http.json` **(legacy era)** | An MCP App asking for a dedicated origin (`_meta.ui.domain`) | [#2056](https://github.com/modelcontextprotocol/inspector/issues/2056) |
| `modern-mrtr-http.json` **(modern era)**                   | A single MRTR round-trip                           | —                                                                      |
| `mrtr-showcase-http.json` **(modern era)**                 | Every MRTR preset in one server                    | [#1860](https://github.com/modelcontextprotocol/inspector/issues/1860) |
| `modern-network-http.json` **(modern era)**                | Network tab: `Mcp-*` headers + error taxonomy      | [#1628](https://github.com/modelcontextprotocol/inspector/issues/1628) |
| `xmcpheader-modern-http.json` **(modern era)**             | Tools tab: `x-mcp-header` mirroring and exclusions | [#1632](https://github.com/modelcontextprotocol/inspector/issues/1632) |
| `language-preference-http.json` **(legacy era)** | SEP-2792 language preference: `_meta` `acceptLanguage` mirrored to `Accept-Language` (all clients) | [#2979](https://github.com/modelcontextprotocol/inspector/issues/2979), [#2987](https://github.com/modelcontextprotocol/inspector/issues/2987) |
| `pagination-http.json` **(legacy era)**                    | Page-by-page list fetching                         | [#1721](https://github.com/modelcontextprotocol/inspector/issues/1721) |
| `empty-cursor-http.json` **(legacy era)**                   | Pagination whose page-two cursor is `""`            | [#2220](https://github.com/modelcontextprotocol/inspector/issues/2220) |
| `structured-output-http.json` **(legacy era)**             | Tools tab: a result's `structuredContent` section  | [#1908](https://github.com/modelcontextprotocol/inspector/issues/1908) |
| `duplicate-tool-names-http.json` **(legacy era)**          | A `tools/list` that repeats a tool name            | [#1957](https://github.com/modelcontextprotocol/inspector/issues/1957) |
| `duplicate-resource-uris-http.json` **(legacy era)**       | A `resources/list` that repeats a resource URI     | [#2206](https://github.com/modelcontextprotocol/inspector/issues/2206) |
| `nullable-fields-http.json` **(legacy era)**               | Tools tab: nullable (`anyOf` + `null`) arguments   | [#1928](https://github.com/modelcontextprotocol/inspector/issues/1928) |
| `root-union-schemas-http.json` **(legacy era)** | Tool schemas whose arguments are a root `anyOf` / `oneOf`, including one no branch of which can be offered | [#2123](https://github.com/modelcontextprotocol/inspector/issues/2123), [#2224](https://github.com/modelcontextprotocol/inspector/issues/2224) |
| `unportable-schemas-http.json` **(legacy era)** | Tool schemas a real client rejects, flagged in all three clients | [#1005](https://github.com/modelcontextprotocol/inspector/issues/1005) |
| `unportable-schemas-many-http.json` **(legacy era)** | The same constructs at **volume** — 26 findings over four tools, enough to bury the argument form | [#2205](https://github.com/modelcontextprotocol/inspector/issues/2205) |
| `rfc6570-templates-http.json` **(legacy era)**             | Resources tab: RFC 6570 resource-template expansion | [#1919](https://github.com/modelcontextprotocol/inspector/issues/1919) |
| `advertised-extensions-http.json` **(legacy era)**         | Tool registration gated on advertised extensions    | [#1739](https://github.com/modelcontextprotocol/inspector/issues/1739) |
| `oauth-custom-resource-metadata-http.json` **(legacy era)** | OAuth discovery driven by the challenge's `resource_metadata` | [#2071](https://github.com/modelcontextprotocol/inspector/issues/2071) |
| `oauth-revocation-http.json` / `oauth-no-revocation-http.json` **(legacy era)** | RFC 7009 token revocation on clear, with and without a `revocation_endpoint` | [#2144](https://github.com/modelcontextprotocol/inspector/issues/2144) |
| `oauth-rfc8414-at-oidc-path-http.json` **(legacy era)** | Plain OAuth 2.0 AS metadata served at the OIDC well-known path | [#2172](https://github.com/modelcontextprotocol/inspector/issues/2172) |
| `oauth-insecure-token-endpoint-http.json` **(legacy era)** | A token endpoint the SDK refuses to post credentials to | [#2280](https://github.com/modelcontextprotocol/inspector/issues/2280) |
| `oauth-cimd-http.json` **(legacy era)** | URL-based client IDs (CIMD / SEP-991), DCR deliberately off | [#2242](https://github.com/modelcontextprotocol/inspector/issues/2242) |
| `oauth-stalled-{token,discovery}-http.json` **(legacy era)** | An OAuth endpoint that accepts the request and never answers, so the OAuth-path request timeouts fire against a real idle socket | [#2382](https://github.com/modelcontextprotocol/inspector/issues/2382) |
| `logging-{legacy,modern}-http.json` **(era per file)** | Logging, both eras                                  | [#1629](https://github.com/modelcontextprotocol/inspector/issues/1629) |
| `subscriptions-{legacy,modern}-http.json` **(era per file)** | Resource subscriptions, both eras                   | [#1630](https://github.com/modelcontextprotocol/inspector/issues/1630) |
| `subscriptions-broadcast-http.json` **(legacy era)** | A resource update that reaches **every** subscribed session — the server for a `--load-subscribe` fan-out run | [#2964](https://github.com/modelcontextprotocol/inspector/issues/2964) |
| `subscriptions-never-acknowledged-http.json` **(modern era)** | A `subscriptions/listen` answered with a bare result  | [#2097](https://github.com/modelcontextprotocol/inspector/issues/2097) |
| `subscriptions-listen-refused-http.json` **(modern era)** | A `subscriptions/listen` refused with a bare HTTP 403 | [#2722](https://github.com/modelcontextprotocol/inspector/issues/2722) |
| `tasks-{legacy,modern}-http.json` **(era per file)** | Tasks, both eras                                    | [#1631](https://github.com/modelcontextprotocol/inspector/issues/1631) |
| `cancellation-modern-http.json` **(modern era)**           | Cancelling a call by closing its response stream    | [#2140](https://github.com/modelcontextprotocol/inspector/issues/2140) |
| `skills-http.json` **(either era)** | Skills tab: `skills/list`, `resources/directory/read`, digest verification, the frontmatter cross-check, and the non-conforming cases | [#2234](https://github.com/modelcontextprotocol/inspector/issues/2234), [#2248](https://github.com/modelcontextprotocol/inspector/issues/2248) |
| `skills-strict-{legacy,modern}-http.json` **(era per file)** | The same skills, served only to a client that **declared** `io.modelcontextprotocol/skills` itself (SEP-2133) | [#2373](https://github.com/modelcontextprotocol/inspector/issues/2373) |
| `events-modern-http.json` **(modern era)** | Events extension: `events/list`, poll, push, webhook management, `list_changed`, and every failure preset | [#3027](https://github.com/modelcontextprotocol/inspector/issues/3027) |
| `events-legacy-http.json` **(legacy era)** | A legacy server that (non-conformantly) advertises Events, to prove the client never sends `events/*` on a legacy connection | [#3027](https://github.com/modelcontextprotocol/inspector/issues/3027) |
| `server-card-http.json` **(legacy era)** | Server Cards: a valid card, an AI Catalog (by URL, inline, second origin, missing), and every broken hosting variant | [#3371](https://github.com/modelcontextprotocol/inspector/issues/3371) |
| `server-card-modern-http.json` **(modern era)** | The valid card for a modern server (`2026-07-28` first in `supportedProtocolVersions`) | [#3371](https://github.com/modelcontextprotocol/inspector/issues/3371) |
| `server-card-version-mismatch-http.json` **(legacy era)** | A card whose `version` and `title` disagree with the live `serverInfo` | [#3371](https://github.com/modelcontextprotocol/inspector/issues/3371) |

## Events (SEP-3415)

`events-modern-http.json` (port 3250, **modern era**) sets `"events": true`. No
SDK implements the Events extension, so `test-servers/src/events.ts` serves it
directly against the spec, as Express middleware ahead of the SDK handler. It
advertises `capabilities.extensions["io.modelcontextprotocol/events"] =
{ listChanged: true }` to a modern `server/discover` only, and serves it over
HTTP only.

`events` is `true` or an object:

| Key | Type | What it does |
| --- | --- | --- |
| `listChanged` | boolean | Declare `listChanged` and honor `eventsListChanged` on a listen. Default `true`. With `false`, the listen ack omits `eventsListChanged`. |
| `nextPollMs` | number | The `nextPollMs` every poll result recommends. Default `1000`. |
| `advertiseOnLegacy` | boolean | Also advertise the extension in a legacy `initialize` result. A conformant server never does; the legacy config sets it. Default `false`. |
| `maxStreams` | number | Open push streams before `events/stream` answers `ResourceExhausted` (`-32025`). Default `16`. |
| `maxWebhookSubscriptions` | number | Webhook subscriptions before `events/subscribe` answers `ResourceExhausted`. Default `16`. |
| `requiredScopes` | object | OAuth scopes per event type name, such as `{ "incident.created": ["events:read"] }`. With `oauth.requireAuth` on, an `events/poll`, `events/stream`, `events/subscribe` or `events/unsubscribe` naming that type from a token missing one is answered as a [gated preset](#per-preset-scopes) is. `events/list` is not gated. |

### Event types

Five built-in types, two per `events/list` page (three pages). The names are
stable and exported as `EVENT_TYPE_NAMES`.

| Name | `delivery` | Notes |
| --- | --- | --- |
| `email.received` | `poll` | Argument `from`. |
| `build.finished` | `push` | **Emit-only:** no replay, and `cursor` is **omitted** everywhere (absent means `null`). |
| `incident.created` | `poll`, `push`, `webhook` | Arguments `severity` (`P1`–`P4`) and `service`. Carries `_meta`. |
| `deploy.completed` | `poll`, `push` | `region` is annotated `x-mcp-header: "Region"`, so requests need `Mcp-Param-Region`. |
| `invalid.header` | `poll` | Its annotation (`"Bad Header"`) is not an RFC 9110 token. A client MUST exclude it from the list. |

An occurrence matches a subscription when every argument that names a key of
the payload equals it. Arguments that the payload does not carry do not filter.
Cursors are `cur_<n>`, and a cursor the server never issued is `InvalidParams`.

### Methods

- **`events/poll`:** a `null` or absent cursor returns no events and the
  current cursor. `maxEvents` (default 10, 1–100) caps a page and sets
  `hasMore`. `maxAgeMs` skips older occurrences and reports `truncated: true`.
- **`events/stream`:** an SSE response. `notifications/events/active` comes
  first, with the granted `heartbeatMs` (default 30000, clamped to 100–60000).
  Any backlog after the supplied cursor comes next, then live events. A
  heartbeat is sent whenever `heartbeatMs` passes without another message.
  Every notification carries `_meta["io.modelcontextprotocol/subscriptionId"]`,
  which is the request id. Aborting the request releases the stream, and so
  does `notifications/cancelled` with its request id. A server-initiated close
  sends a final `{ resultType: "complete" }` result frame.
- **`events/subscribe` / `events/unsubscribe`:** webhook **management only**.
  Nothing is ever POSTed. The URL must be `https` and must not be a private or
  loopback host. The secret must be `whsec_` + base64 of 24–64 bytes, and
  `delivery.mode` must be `"webhook"`. Otherwise the answer is `InvalidParams`.
  `ttlMs` defaults to one hour and is clamped to 1 minute–1 day, and
  `ttlMs: null` grants `refreshBefore: null`. A refresh with the same key
  returns the same `id` and a canned `deliveryStatus`: a URL path containing
  `/failing` reports suspended delivery, `/throttled` reports rate-limiting,
  and any other path is healthy. A host whose first label is a reason category
  written with dashes (`https://challenge-failed.example.com/…`,
  `connection-refused.`, `timeout.`, `tls-error.`, `http-4xx.`, `http-5xx.`)
  answers `CallbackEndpointError` (`-32027`) with that `data.reason`. ⚠️ The
  fixture accepts an unauthenticated caller. A real server answers `Forbidden`.
- **Routing headers:** every method except `events/list` requires `Mcp-Name`
  equal to `params.name`. The Base64 sentinel form is accepted. Each annotated
  argument that has a value needs its `Mcp-Param-*` header. A missing or
  mismatched header is HTTP 400 `HeaderMismatch` (`-32020`).
- **`subscriptions/listen`:** a listen whose filter sets
  `eventsListChanged: true` is served by the fixture. The ack echoes it and
  `notifications/events/list_changed` arrives on that stream. The core filter
  fields are honored there too. A listen without it goes to the SDK unchanged.
- **Era:** an `events/*` request without a modern per-request envelope gets
  `-32601` and is counted as `legacyRequests`.

### Control tools

Registered whenever `events` is on, so a config does not list them.

| Tool | Arguments | What it does |
| --- | --- | --- |
| `emit_event` | `name`, `data?`, `count?`, `ageMs?`, `eventId?` | Emit occurrences. Matching push streams get them live, and later polls return them. `ageMs` backdates the timestamp (for `maxAgeMs`). An explicit `eventId` can be repeated, to test dedup. |
| `add_event_type` | `name?` (default `dynamic.added`), `delivery?` (default `["poll","push"]`) | Add or replace a type and send `list_changed`. |
| `remove_event_type` | `name` | Remove a type. Its push streams are terminated with `NotFound` `{kind:"event"}`, its webhooks are dropped, a later poll answers `NotFound`, and `list_changed` is sent. |
| `inject_event_failure` | `preset`, `name?`, `method?`, `count?` | Trigger a failure preset (below). |
| `get_event_stats` | — | `requests` by method, `legacyRequests`, `errors`, `openStreams`, `listenStreams`, `webhookSubscriptions` and `emitted`, as `structuredContent`. |

### Failure presets

Pass these as `inject_event_failure`'s `preset`. They are exported as
`EVENT_FAILURE_PRESETS`.

| Preset | Effect |
| --- | --- |
| `error_invalid_params` | The next `events/*` request fails once with `-32602`. `method` and `name` narrow which request. |
| `error_not_found` | The same, with `NotFound` `-32023` `{kind:"event"}`. |
| `error_forbidden` | The same, with `Forbidden` `-32024`. |
| `error_resource_exhausted` | The same, with `ResourceExhausted` `-32025` `{limit:"subscriptions"}`. |
| `error_unsupported` | The same, with `Unsupported` `-32026` `{feature:"deliveryMode"}`. |
| `error_callback_endpoint` | The same, with `CallbackEndpointError` `-32027` `{reason:"challenge_failed"}`. |
| `terminate_forbidden` | Open push streams (for `name`, or all of them) get `notifications/events/terminated` with `Forbidden`, then the final frame. The next poll fails with `Forbidden`. |
| `terminate_schema_changed` | The same, with `Unsupported` `{feature:"payloadSchema", reason:"schema_changed"}`. |
| `stream_error` | Open push streams get a transient `notifications/events/error` (`-32603`) and stay open. |
| `stall_stream` | Open push streams (for `name`, or all of them) go silent — no heartbeat, event or final frame — but stay open, so a client's heartbeat liveness check has to notice and reconnect. Only the client's abort releases one. |
| `gap` | History is dropped, for `name` only when it is given and otherwise for every type. The affected push streams get a fresh `active` with `truncated: true`, and a poll from an older cursor returns `truncated: true`. |
| `backlog` | Emit `count` (default 25) occurrences of `name` (default `incident.created`), so a poll with `maxEvents` drains through `hasMore`. |

`NotFound` after removal comes from `remove_event_type`, not from a preset.

### The legacy config

`events-legacy-http.json` (port 3251, **legacy era**) sets
`"events": { "advertiseOnLegacy": true }`. It advertises the extension in
`initialize`, which no conformant server does. Seeing the capability, the
Inspector must still send no `events/*` request, because the extension
requires a modern connection. Any request that does arrive is answered
`-32601` and counted. Call `get_event_stats` and check that
`legacyRequests` is `0`.

### Running it by hand

```sh
node test-servers/build/server-composable.js --config test-servers/configs/events-modern-http.json
```

Connect with **Protocol Era = Modern**. Until the Events tab lands, drive it
from the Tools tab with the control tools, and watch the Protocol and Network
tabs. The python-sdk `examples/stories/events` server is a second, independent
target for interop checks.

To exercise **webhook management** in the Events tab
([#3031](https://github.com/modelcontextprotocol/inspector/issues/3031)), pick
`incident.created`, choose **Webhook**, and use the URL to choose the
fixture's canned outcome: `https://hooks.example.com/in` verifies and reports
healthy delivery on **Refresh now**, a path containing `/failing` or
`/throttled` reports suspended or rate-limited delivery, and a host such as
`https://challenge-failed.example.com/hook` ends the subscribe with
`CallbackEndpointError`. A `ttlMs` below a minute is clamped up to one, and
**No expiry** is granted `refreshBefore: null`. To see the `Forbidden` message a
real server gives an unauthenticated caller, arm `inject_event_failure` with
`preset: "error_forbidden"` and `method: "events/subscribe"` first.

To exercise **webhook receipt** in the Events tab
([#3064](https://github.com/modelcontextprotocol/inspector/issues/3064))
without a tunnel, sign a delivery by hand and POST it to the Inspector's own
receiver. The fixture never POSTs anything, but the Inspector registers every
webhook subscription's secret with its receiver, so: subscribe as above with
`https://hooks.example.com/in`, copy the **signing secret** and the
**subscription id** off the card, then run

```sh
SECRET='whsec_…' SUB='…' node -e '
const { createHmac } = require("node:crypto");
const body = JSON.stringify({ eventId: "evt_1", name: "incident.created",
  timestamp: new Date().toISOString(), cursor: null,
  data: { incidentId: "INC-1", title: "by hand", severity: "P1", service: "db" } });
const id = "msg_" + Date.now(), ts = String(Math.floor(Date.now() / 1000));
const key = Buffer.from(process.env.SECRET.slice(6), "base64");
const sig = createHmac("sha256", key).update(`${id}.${ts}.${body}`).digest("base64");
fetch("http://localhost:6274/webhooks/events", { method: "POST", body, headers: {
  "content-type": "application/json", "webhook-id": id, "webhook-timestamp": ts,
  "webhook-signature": `v1,${sig}`, "x-mcp-subscription-id": process.env.SUB } })
  .then((r) => console.log(r.status));'
```

A `204` and a new occurrence in the log mean it verified and was routed; change
one byte of the secret to see the `401` logged as an error on that
subscription.

**Server identity (`v1a,`, [#3370](https://github.com/modelcontextprotocol/inspector/issues/3370)).**
The Inspector checks a `v1a,` signature only against keys from a **trusted**
Server Card: one fetched over HTTPS from the connection's own origin, on the
remote matching the connection. No showcase config serves both Events and a
card, and the Server Card fixture's card is plain HTTP and names the local
listener's origin, so locally every occurrence is badged **v1a not checked**,
and the `v1,` HMAC alone decides whether it is accepted. The card fixture
(`server-card-http.json`, which has no Events) lists the key (`kid`
`fixture-2026-12`) and egress ranges in **Connection Info**'s Server Card
section, with the reason it is not trusted. The key is
RFC 8032's first test vector, so its private seed is public; a `v1a,<sig>`
part after the `v1,` one in the script above is signed with

```js
const { createPrivateKey, sign } = require("node:crypto");
const seed = Buffer.from("9d61b19deffd5a60ba844af492ec2cc44449c5697b326919703bac031cae7f60", "hex");
const der = Buffer.concat([Buffer.from("302e020100300506032b657004220420", "hex"), seed]);
const ed = createPrivateKey({ key: der, format: "der", type: "pkcs8" });
sign(null, Buffer.from(`${id}.${ts}.${body}`), ed).toString("base64");
```

The **v1a verified** and **v1a failed** paths need a real HTTPS server whose
card lists that key on the connected remote; they are covered end to end in
`clients/web/src/test/integration/mcp/remote/webhook-routes.test.ts`.

A real server needs an `https` tunnel to the receiver instead:
tunnel the UI listener's port (`ngrok http 127.0.0.1:6274`, or
`cloudflared tunnel --url http://127.0.0.1:6274`), give the Inspector the
tunnel's URL with `--webhook-public-address https://<tunnel host>` (or set it
in **Client Settings → Webhook receiver (Events)**), and use **Use the
Inspector's receiver** on the subscribe form. The full steps, and what a tunnel
exposes, are in the web client README under
[Setting up a tunnel to the receiver](../clients/web/README.md#the-events-tab).

## Server Cards (SEP-2127)

`"serverCard": true` serves the `io.modelcontextprotocol/server-card` documents
next to the MCP endpoint, ahead of OAuth (a card is public), on either era. The
code is `test-servers/src/server-card.ts`; its first half stands in for the TS
SDK's server-side helpers until #3374 swaps them in.

The object form takes three keys, each optional:

| Key | Default | What it does |
| --- | --- | --- |
| `variant` | `"valid"` | What the reserved location serves: any variant name below |
| `catalog` | `true` | Serve the AI Catalog at `/.well-known/ai-catalog.json` |
| `variants` | `true` | Also serve every variant at `/server-card-variants/<variant>/server-card` |

The card's `name` is `serverInfo.name`, so that has to be reverse-DNS with one
slash (`io.modelcontextprotocol.inspector/server-card-fixture` in the showcase
configs); the card path answers 500 otherwise. A card always describes the
origin it was fetched from, so `localhost:<port>` and `127.0.0.1:<port>` each
get a card for their own remote. Every origin is plain HTTP, which is **never
a trusted origin** for `extensionsInfo`, so no fixture card shows as trusted.

### What `server-card-http.json` serves

Started on port 3260 (the announced URL is the one to use):

| URL path | What it shows |
| --- | --- |
| `/mcp/server-card` | The valid card: templated URL `…/mcp?region={region}` with `choices` `us`/`eu`, a required secret header `X-Fixture-Api-Key`, a fixed header `X-Fixture-Client: inspector`, `supportedProtocolVersions`, and an `io.modelcontextprotocol/events` `extensionsInfo` entry. Correct CORS (preflight and GET), `Cache-Control: public, max-age=3600`, a strong `ETag`, and 304 on `If-None-Match` |
| `/.well-known/ai-catalog.json` | The catalog. Four entries, each with its own identifier: the card **by URL**, the same card **inline**, a card on a **second origin** (served from the other host, `localhost` ↔ `127.0.0.1`, describing this host's remote), and a **missing** card whose URL answers 404 |
| `/server-card-variants/<variant>/server-card` | One variant per hosting check (below) |

| Variant | Broken in this one way |
| --- | --- |
| `valid` | Nothing |
| `invalid-schema` | `name` not reverse-DNS, `version` a range, no `description` |
| `wrong-media-type` | Served as `application/json` |
| `no-cors` | No CORS headers on the preflight or the GET |
| `no-expose-etag` | `ETag` sent without `Access-Control-Expose-Headers: ETag` |
| `no-etag` | No `ETag` (so no 304 either) |
| `no-304` | `ETag` sent, `If-None-Match` ignored |
| `wrong-cache-control` | `Cache-Control: no-store` |
| `version-mismatch` | Card `version` `0.0.0-stale-card` and `title` disagree with `serverInfo` |
| `cross-origin-redirect` | 302 to the valid card on the other host |
| `second-origin` | A valid card describing the remote on the other host |
| `not-found` | 404 ("no card offered": the hosting checks skip the rest) |
| `method-not-allowed` | 405 ("no card offered") |

To see the card view and the reconcile differences of a **connected** server,
connect to the config whose reserved location serves what you want:
`server-card-http.json` (no differences), `server-card-version-mismatch-http.json`
(version and title differ) or `server-card-modern-http.json` (connect with
**Protocol Era = Modern**). Any config without `serverCard` is a server that
offers no card.

## Skills (SEP-2640)

`skills-http.json` sets `"skills": true` and serves eight skills over four
`skills/list` pages. Since
[#2248](https://github.com/modelcontextprotocol/inspector/issues/2248) that one
flag also declares **`directoryRead: true`** and registers the
`resources/directory/read` handler. The declaration and the handler are one
switch on purpose: the sub-flag's whole hazard is advertising a method nothing
answers — Connection Info reporting a sub-option "Supported" while the method
returns `-32601` — and a config that cannot express the declaration without the
handler cannot reach it. To exercise the *undeclared* case, connect to any
config **without** `"skills"`, where the Inspector must refuse to send the call
locally rather than letting the server answer it.

⚠️ **`skills-http.json` serves any client, including one that never declared the
extension.** SEP-2133 negotiates an extension from both sides, and a strict
server refuses `skills/*` to a client that did not declare
`io.modelcontextprotocol/skills` itself. The Inspector shipped without that
declaration and passed against this fixture regardless
([#2373](https://github.com/modelcontextprotocol/inspector/issues/2373)).
`skills-strict-legacy-http.json` (port 3232) and
`skills-strict-modern-http.json` (port 3233) add
`"skillsRequireClientExtension": true`, which refuses `skills/list`,
`skills/get` and `resources/directory/read` unless the client declared it
(skill files still come through ordinary `resources/read`, which needs no
extension). The refusal differs by era: a **modern** request gets SEP-2575's
`-32021` MissingRequiredClientCapability (HTTP 400) with the Skills extension
under `data.requiredCapabilities`; a **legacy** one, whose era has no such code,
gets `-32601`. ⚠️ **Connect each with its own era.** A modern request
carries the declaration in its `_meta` envelope; a legacy one relies on what
`initialize` declared, which only a stateful legacy server keeps. A legacy
client reaching the modern file is served statelessly, holds no declaration,
and is refused however it is configured — so there is one file per era rather
than one for both:

1. Connect — the Inspector declares the Skills extension by default, so the
   Skills tab lists the same eight skills. The client's declaration is visible
   in the `initialize` request (Legacy) or in each request's
   `io.modelcontextprotocol/clientCapabilities` `_meta` entry (Modern).
2. Open **Server Settings → Advertised Extensions**, uncheck
   **Skills (io.modelcontextprotocol/skills)**, and reconnect.
3. `skills/list` now fails — with `-32021` MissingRequiredClientCapability on
   the modern file and `-32601` on the legacy one, the refusal a strict server
   sends in each era.

**Both `skills/*` results carry the full modern base envelope** (`resultType` /
`ttlMs` / `cacheScope`). They are consumer-owned methods, so the SDK stamps
nothing for them; without it a 2026-era connection would receive a result
missing the envelope. It is stamped unconditionally rather than per era — the
modern leg builds a fresh server per request, so there is no era to branch on
when the handlers are registered, and on the legacy leg they are three extra
members no codec inspects.

`resources/directory/read` carries the same full envelope. SEP-2640 as accepted
showed `resultType` alone for this method, and the fixture once stopped where
the SEP did; the stable ext-skills spec makes `ReadResourceDirectoryResult` a
`CacheableResult`, so `ttlMs` / `cacheScope` are required there too
([#2740](https://github.com/modelcontextprotocol/inspector/issues/2740)). On
the client, the SDK's modern codec enforces `resultType` and lifts it off
before the Inspector's own schema runs
([#2373](https://github.com/modelcontextprotocol/inspector/issues/2373)), and
`ModernDirectoryReadResultSchema` requires the two caching attributes on a
modern connection, as the `skills/list` and `skills/get` schemas do.

It works on **either era**: `skills/list`, `skills/get` and
`resources/directory/read` are consumer-owned extension methods that neither
era codec defines, so the SDK's era gate skips them entirely — which is why
this fixture, unlike the tasks ones, needs no per-era variant.

Seven of the eight skills are deliberately awkward, because the checks the
Skills tab runs are untestable without them. Only **three** are outright
violations (`tampered-notes`, `lying-listing`, `wrong-folder` — the three
`--verify` fails on). The rest are subtler and none is an error on its own: the
`"dynamic"` form is **conforming**, and is here because "legal but unverifiable"
is the case most easily buried; `stale-manifest`'s entry is fully conforming
too, with the defect living in the disagreement between its manifest and its
directory listing; and the two `reports` skills are both entirely valid, with
the obligation falling on whoever consumes them:

| Skill | What it exercises |
| --- | --- |
| `data-analysis` | The clean case — **Verify all** reports `verified` for every file. |
| `tampered-notes` | An advertised digest that does not match the bytes served, so verification reports a **digest mismatch** with both digests shown. |
| `dynamic-report` | `resources: "dynamic"` — a **legal** form for generated content. No manifest is advertised, so integrity cannot be verified at all; reported as a warning, not an error. |
| `wrong-folder` | A URI path segment (`wrong-folder`) that disagrees with `frontmatter.name` (`right-name`), the one structural invariant SEP-2640 states outright. |
| `stale-manifest` | A skill that **serves and directory-lists a file its `resources` manifest does not declare**. Its entry is otherwise fully conforming and verifies clean, so the disagreement between the two views is the only defect — and only a directory read can see it. SEP-2640 calls a directory result "a live observation" and says hosts MUST NOT treat it as extending the manifest, so the Directory section marks the extra child **not listed** rather than showing it as one of the skill's files. |
| `acme/reports` + `globex/reports` | **Two conforming skills sharing the name `reports`.** SEP-2640 requires only that the segment before `/SKILL.md` equal `frontmatter.name`, which multi-segment paths satisfy while still sharing a final segment — its own `acme/billing/refunds` example is this shape. Hosts MUST NOT assume name uniqueness and MUST tell the two apart rather than collapsing or preferring one, so the Inspector reports a `duplicate-name` **warning** on both and shows each skill's URI beside its name. Also the only fixture with a multi-segment skill path. |
| `lying-listing` | A `skills/list` entry advertising one `description` while the served `SKILL.md` carries another. **Its digest verifies** — a digest is taken over the bytes the server served and says nothing about whether the listing described them honestly — so this is the one violation only the frontmatter cross-check can catch. |

Connection Info's **Skills Extension Options** section shows the `directoryRead`
sub-flag — against this fixture, a green ✓. The Skills screen then renders a
**Directory** section for the selected skill: press *Read directory* to list the
skill root's children, click a directory row to descend, *Up* to come back, and
*Load more* to page. Pages are one child each here, so a client that ignores
`nextCursor` is visibly wrong rather than merely lucky. `dynamic-report` is the
case the method actually exists for — it advertises no manifest, so a directory
read is the only way its files are discoverable at all.

From the CLI, the same catalog reports itself:

```sh
mcp-inspector --cli --server-url http://127.0.0.1:3230/mcp --transport http \
  --method skills/list --verify
```

One JSON report per skill on stdout, a one-line summary on stderr, and exit **7**
when any skill fails — which it does here, on `tampered-notes` (digest),
`wrong-folder` (name) and `lying-listing` (frontmatter). The TUI's **Skills**
pane runs the same checks for one selected skill on <kbd>Enter</kbd>.

### Why these five shapes

They are the client-side obligations SEP-2640 makes testable from a hostile
server, which is how the
[`modelcontextprotocol/conformance`](https://github.com/modelcontextprotocol/conformance)
harness grades a *client*: it stands up a server and watches what the client
does. **Three** of its five skills scenarios map onto a fixture here — a digest
mismatch (`tampered-notes`), a frontmatter mismatch (`lying-listing`), and a
read of a file the manifest does not list (`stale-manifest`).

The other two are covered, but not by this fixture, and the distinction is worth
keeping honest:

- **Size mismatch** has no fixture. `test-servers/src/skills.ts` can override an
  advertised *digest* and nothing else, so the size path — which
  `verifySkillResource` checks first, before hashing — is exercised by unit
  tests rather than against a live server. Adding it would mean an
  `advertisedSize` override beside the digest one.
- **No-prefetch** is a negative and could not have a fixture: it passes only if
  connecting and calling `skills/list` produces *no* `resources/read` at all.
  The Inspector satisfies it structurally — nothing is fetched until a user
  selects a skill or presses Verify, which is why every round trip on the Skills
  screen is a button rather than an effect.

## Cancelling a call

`cancellation-modern-http.json` serves `slow_task`, which reports progress once
a second for up to 60 seconds and stops early if it is cancelled, printing how
far it got to **the server's terminal**. Connect with **Protocol Era = Modern**.

Watch the terminal you started the server in, run `slow_task` from the Tools
tab, and click **Cancel** after a few seconds. The progress must stop
immediately, the Inspector must report the call cancelled, and the server must
print `[slow_task] cancelled after Ns`. On the broken build the progress kept
arriving until the tool completed all 60 seconds and the server printed
`completed all 60s without being cancelled`, because the Inspector was sending
the wrong cancellation signal
([#2140](https://github.com/modelcontextprotocol/inspector/issues/2140)).

The server's terminal is the place to watch, not the Inspector's result panel:
cancellation closes the very stream the tool's result would travel on, so on a
successful cancel the tool's return value is undeliverable by construction and
the Inspector shows a cancelled call rather than a result. Which is the point —
what has to stop is the *work*, and only the server can report that.

The 2026-07-28 spec makes this
[transport-specific](https://modelcontextprotocol.io/specification/2026-07-28/basic/patterns/cancellation#transport-specific-cancellation):
for Streamable HTTP, **closing the request's SSE response stream is the
cancellation signal**, and a `notifications/cancelled` is "neither required nor
expected"; stdio, which has no per-request stream to close, keeps the
notification. A spec-compliant server therefore answers the notification `202
Accepted` and drops it — which is precisely what the reporter observed, with the
task running on to completion while the Inspector reported it cancelled.

The SDK already implements that fork, off `transport.hasPerRequestStream`. Every
Inspector connection is wrapped in `MessageTrackingTransport` (it feeds the
Protocol and Network tabs), which did not forward the flag — so the SDK saw
`undefined` and took the stdio branch on **every** client, CLI and TUI included.
The web client needed two more links in the chain: its browser-side transport
answers for the real upstream one that lives on the Node backend, and the abort
has to survive the `POST /api/mcp/send` hop to reach it.

Watch it on the wire in the **Protocol** tab: cancelling now emits no
`notifications/cancelled` frame at all, and the `tools/call` entry ends as an
aborted request rather than a completed one. Switch the same server to
**Legacy** and the notification comes back — that era has no per-stream
mechanism, so it is still the correct signal there.

## MCP Apps

`mcp-app-http.json` serves the `mcp_app_demo` tool (`_meta.ui.resourceUri`) alongside its `mcp_app_demo_widget` UI resource, so the **Apps** tab has a real App to render. It is a plain streamable-HTTP server — connect with the **default (legacy)** protocol era, not Modern.

Open the Apps tab, select `mcp_app_demo`, give it a title and click **Open App**: the widget renders inside the sandbox iframe and exercises the host-side UI protocol surface — host-context render, `size-changed`, `ui/message`, and a log line into the **App logs** panel. Because the widget is served through the sandbox proxy page, this config is also what reproduces [#1859](https://github.com/modelcontextprotocol/inspector/issues/1859) (a missing `clients/web/static/sandbox_proxy.html` surfaces here as a "Sandbox not loaded" message in place of the widget) — a failure that only ever appeared in an installed package, never in the repo.

For the scripted version of the same flow (`--app-info` probe → deep link → rendered widget), see [Reviewing an MCP App](./mcp-app-review.md).

## An App's dedicated origin

`mcp-app-domain-http.json` serves the same `mcp_app_demo` widget as above, with one addition: its UI resource declares `_meta.ui.domain`. Plain streamable-HTTP; connect with the **default (legacy)** protocol era.

That field is how a server asks its host for a stable, dedicated origin. Without one, an App renders into a `srcdoc` frame sandboxed without `allow-same-origin`, so its document has an *opaque* origin and every request it makes carries `Origin: null` — which no CORS policy, OAuth callback, or API-key allowlist can admit ([#2056](https://github.com/modelcontextprotocol/inspector/issues/2056)).

Open the Apps tab and run `mcp_app_demo`. The widget renders identically to `mcp-app-http.json` — the difference is not visual. Inspect the inner iframe in devtools: on this server it is served from `http://127.0.0.1:6278/app-document/<id>` and `location.origin` is that real origin, where on `mcp-app-http.json` it is `about:srcdoc` with an origin of `null`. (The host is whatever the Inspector bound to — `127.0.0.1` by default, an *address* rather than the name `localhost`, for the reason `resolve-bind-host.ts` documents.)

The spec makes `domain`'s format **host-dependent**, and the Inspector owns no domain infrastructure — so it reads any non-empty value as a *request* rather than an address, and answers with a real loopback origin of its own. See [MCP App dedicated origins](../clients/web/README.md#mcp-app-dedicated-origins-_metauidomain) for the full contract, including what the one shared origin does and does not isolate, and how every failure falls back to the default render rather than blanking the app.

## App-rendered form elicitations

`app-elicitation-http.json` serves `app_choose_option` alongside the `choose_option_app` UI resource (`ui://demo/choose-option.html`). The tool sends a completely ordinary form `elicitation/create` — the only thing added is `_meta.ui.resourceUri` naming that app. Plain streamable-HTTP; connect with the **default (legacy)** protocol era.

Run `app_choose_option` from the Tools tab. The server's app renders in a modal instead of the built-in elicitation form, and clicking **Option A**, **Decline**, or **Cancel** returns the standard `ElicitResult` straight to the server, which echoes it into the tool result.

App rendering is selected only when **all four** conditions hold ([#1854](https://github.com/modelcontextprotocol/inspector/issues/1854), per [ext-apps#733](https://github.com/modelcontextprotocol/ext-apps/pull/733) / SEP-3118):

1. the client advertises `elicitation.form`;
2. the client advertises `extensions["io.modelcontextprotocol/ui"].mimeTypes` including `text/html;profile=mcp-app`;
3. **both** the client and the server advertise the nested `elicitation` setting on that same extension;
4. the request carries a valid absolute `ui://` URI in `_meta.ui.resourceUri`.

Only the **web** client advertises the nested client-side setting, and only because it has a sandbox renderer to back it; the CLI and TUI advertise the MIME type (they know what an App is) but never claim they can resolve an elicitation through one, so the same server falls back to their native prompts. Turning **Server Settings → Advertised Extensions → MCP Apps UI** off, or turning form elicitation off, removes the claim on web too.

Everything else falls back to the built-in elicitation form, by design: metadata that is absent or not an absolute `ui://` URI, a resource that fails to load, a sandbox or bridge that fails to initialize, an app that did not advertise `elicitation`, a request that times out, and any result that is not a valid `ElicitResult` for the requested schema. An explicit `decline` or `cancel` is **not** a fallback — it is a completed elicitation and goes back to the server as-is.

> The Inspector speaks the ext-apps#733 wire protocol but does not yet consume its helpers: #733 is not yet in a published release — the installed `@modelcontextprotocol/ext-apps` (2.0.0) does not include it. `core/mcp/appElicitation.ts` and `clients/web/src/components/elements/AppRenderer/requestAppElicitation.ts` mirror it exactly and are marked for deletion in favour of the package's own exports once a release containing it ships.

## MRTR

`modern-mrtr-http.json` serves the `mrtr_confirm` tool (preset `mrtr_confirm`, `createMrtrTool`) over the modern leg. Its handler returns `inputRequired(...)` embedding a form elicitation, so invoking it produces a real round-trip: `input_required` → the client fulfils the embedded elicitation and retries with a new id → `complete`.

The Inspector drives MRTR manually (`inputRequired: { autoFulfill: false }`), so the embedded elicitation pauses at the pending-request modal (tagged "input_required") for you to answer, then the retry completes. Useful for eyeballing both that pending-request UX and the Protocol view's MRTR conversation grouping.

`mrtr-showcase-http.json` bundles every MRTR preset in one server:

| Preset          | Behavior                                                                       |
| --------------- | ------------------------------------------------------------------------------ |
| `mrtr_confirm`  | Single round                                                                   |
| `mrtr_two_step` | Two elicitation rounds via `requestState`                                      |
| `mrtr_sample`   | Embedded sampling → the Sampling panel                                         |
| `mrtr_roots`    | Embedded `roots/list`, auto-answered silently from configured roots (no modal) |
| `mrtr_edge`     | An `inputRequests`-only round, then a `requestState`-only round                |
| `mrtr_empty`    | Completes with an empty result — no `content`, no `structuredContent`          |
| `mrtr_loop`     | Never completes → trips the `MRTR_MAX_ROUNDS` bound                            |

Run `mrtr_empty` and answer its single elicitation: the Protocol tab groups the
exchange as an MRTR conversation ending **COMPLETE**, and the Results panel says
**"Empty result — The tool call completed successfully and returned no content."**
On the broken build that same result rendered as **"No results yet"**, the panel's
pre-run placeholder ([#1860](https://github.com/modelcontextprotocol/inspector/issues/1860)) —
so a call the user had just watched succeed read as a call that never ran. An
empty `content` array with no `structuredContent` is a legal `CallToolResult`,
and the panel only ever mounts once a result exists, so the placeholder wording
could not be true there. (The neighbouring half of the same gap — a result whose
payload lives only in `structuredContent` — was closed by
[#1908](https://github.com/modelcontextprotocol/inspector/issues/1908).)

> The legacy `collect_elicitation` preset calls `server.elicitInput`, which errors on the 2026-07-28 leg — server→client requests aren't allowed there. MRTR is the modern replacement.

## Network tab — standardized headers and error taxonomy

`modern-network-http.json` covers SEP-2243 / SEP-2575. It serves a `get_weather` tool whose `city` argument carries an `x-mcp-header: "City"` annotation, so a modern client mirrors it to `Mcp-Param-City`.

It also serves four `trigger_*` tools that the modern leg's spec-error injector (`transport.modern.injectSpecErrors: true`) answers with a real HTTP status plus JSON-RPC error body:

| Tool                          | Response                                 |
| ----------------------------- | ---------------------------------------- |
| `trigger_header_mismatch`     | `400` / `-32020`                         |
| `trigger_missing_capability`  | `400` / `-32021`                         |
| `trigger_unsupported_version` | `400` / `-32022` (with `data.supported`) |
| `trigger_method_not_found`    | `404` / `-32601`                         |

Open the Network tab to see the mirrored `Mcp-*` headers highlighted, sentinel values decoded, and each error rendered distinctly.

> **`Mcp-Param-*` mirroring is built by the Inspector, not the SDK.** The SDK only mirrors inside `client.callTool()`, and skips it in the browser (`detectProbeEnvironment() !== "browser"`). The Inspector routes `tools/call` through `client.request()` to drive MRTR manually, so it builds the mirrored headers itself ([#1846](https://github.com/modelcontextprotocol/inspector/issues/1846)) — on **every** client, web included, since the web client's upstream request is issued by the Node backend rather than the browser. So `get_weather` is callable from web, CLI, and TUI alike, in both the plain and "Run as task" forms.

## `x-mcp-header` in the Tools tab

`xmcpheader-modern-http.json` serves:

- `echo` — plain tool.
- `get_weather` — a **valid** `x-mcp-header: "City"` annotation on its `city` argument.
- `invalid_header_tool` — an annotation using the header name `"Bad Header"`. The space makes it an invalid RFC 9110 token, so the whole tool definition is invalid.
- `trigger_invalid_params` — answered with a real `-32602 Invalid params` error whose message is _not_ about a missing tool.

Open the Tools tab: `get_weather`'s detail panel shows a **"Mirrored request headers (SEP-2243)"** section (`city → Mcp-Param-City`), and `invalid_header_tool` appears struck-through under an **"Excluded (SEP-2243)"** divider with the reason on hover. A conforming Streamable HTTP client MUST drop it from `tools/list`; the Inspector surfaces _why_. Turn on **"Fetch Lists One Page at a Time"** in Server Settings and the list, its count and the Excluded section stay the same ([#3343](https://github.com/modelcontextprotocol/inspector/issues/3343)); only the pages loaded so far contribute to them. (This list fits in one page, so the sidebar shows no **Paginated** switch for it — [#3364](https://github.com/modelcontextprotocol/inspector/issues/3364).)

Under SDK v2 a `tools/call` rejecting with `-32602` renders as a distinct error panel rather than an `isError` result — headed **"Unknown Tool"** when the message names a missing tool, or **"Invalid Parameters"** otherwise (run `trigger_invalid_params`).

## Language preferences (SEP-2792)

[SEP-2792](https://github.com/modelcontextprotocol/modelcontextprotocol/pull/2792) carries a user's language preference on every request as `params._meta["io.modelcontextprotocol/acceptLanguage"]`, in `Accept-Language` syntax. On Streamable HTTP a client also mirrors it to the `Accept-Language` header, and the two must agree **exactly** — a server may reject a present header that differs (`400` / `HeaderMismatch`). The server reports the language it used in the result's `_meta["io.modelcontextprotocol/contentLanguage"]`.

`language-preference-http.json` serves `localized_greeting` (plus `echo`) on port 3240. The tool answers in English, Spanish, French, German or Japanese — RFC 4647 lookup over the ranges in `q` order, falling back to English — and its text reports the `_meta` value and the `Accept-Language` header it actually received. A present header that does not equal `_meta` comes back as an `isError` result headed `HeaderMismatch`. An explicit `language` argument overrides the preference for that call.

```bash
npm run test-servers:build   # from clients/web
node test-servers/build/server-composable.js --config test-servers/configs/language-preference-http.json
```

Then, in the web client:

1. Add a Streamable HTTP server at `http://localhost:3240/mcp` and connect with the **default (legacy)** era.
2. Open **Server Settings → Request Metadata** and enter `{ "io.modelcontextprotocol/acceptLanguage": "fr-CA, en;q=0.5" }`. No dedicated control exists: the generic editor stamps the key on every request's `_meta`, which is exactly the SEP's "send it on every request".
3. Reconnect, then run `localized_greeting` from the Tools tab. The result reads `Bonjour, world!`, shows the same string for `_meta` and the header, and carries `contentLanguage: "fr"` in its `_meta`. Try `ja`, `de;q=0.2, es`, or `zh` (no match, so English).
4. In the Network tab, any POST carrying the preference — `tools/list` included — shows `Accept-Language` with that exact value.

The header is **derived from each request's own `_meta`** by the Streamable HTTP transport every client shares (`core/mcp/node/languageMirroringTransport.ts`, using `core/mcp/acceptLanguage.ts`), so the CLI and TUI mirror it exactly as the web client does ([#2987](https://github.com/modelcontextprotocol/inspector/issues/2987)). On the web it is never accepted from the browser: the backend's per-send header channel stays restricted to SEP-2243 `Mcp-Param-*` names. The mirror overrides an `Accept-Language` configured in the server's custom headers, since anything else would be the mismatch the SEP forbids. Only a value HTTP can carry byte-for-byte is mirrored — a `_meta` string with surrounding whitespace, control or non-ASCII characters is not valid `Accept-Language` and gets no header.

From the CLI, pass the preference as metadata:

```bash
mcp-inspector --cli http://localhost:3240/mcp --transport http \
  --method tools/call --tool-name localized_greeting \
  --metadata "io.modelcontextprotocol/acceptLanguage=de-AT, de;q=0.9"
```

⚠️ Node's `fetch` sends `Accept-Language: *` on any request without one. That is harmless with no preference set, but it means a `_meta` value too malformed to mirror still arrives beside `*`, and `localized_greeting` (like a strict server) reports `HeaderMismatch`.

## Page-by-page fetching

`pagination-http.json` serves 12 tools, 12 resources, and 12 prompts (presets `numbered_tools` / `numbered_resources` / `numbered_prompts`, `count: 12`) with a `maxPageSize` of 4 each, so every list paginates into three pages.

Turn on **"Fetch Lists One Page at a Time"** (Server Settings — the `paginatedLists` setting, or the **Paginated** switch in a list sidebar) and the lists load page 1 only (4 items) with a **Load next page** control and an _N pages loaded_ status. Each click fetches the next 4 and appends them; Refresh resets to page 1. With the switch off (the default), the same lists auto-aggregate all three pages on connect. The sidebar switch appears only for a list that spans more than one page, which every list here does; a single-page list shows none, since both modes would make the same request ([#3364](https://github.com/modelcontextprotocol/inspector/issues/3364)).

### The empty-string cursor

`empty-cursor-http.json` is the same 12-item, 4-per-page server with one difference: it hands out the **empty string** as the cursor for page two (`emptyStringCursor`), and the usual numeric index for page three. An MCP cursor is opaque — the spec constrains neither its content nor its length — so `""` is a legal `nextCursor` and a client must send it back verbatim.

Every other fixture's cursor is a non-empty string, which is why this one exists: a client that builds its request params with a truthiness check (`cursor ? { cursor } : {}`) cannot tell `""` from "no cursor", so it drops it and re-requests page one. Nothing errors — the request is well-formed, it just asks the wrong question — and the symptom is a list that stops after four items, or a page walk that never advances ([#2220](https://github.com/modelcontextprotocol/inspector/issues/2220)).

Connect with the **default (legacy)** era, turn **Paginated** on, and click **Load next page** twice on any of the three lists: the count must go 4 → 8 → 12 and the control must disappear at the end. On a build carrying the old guard the second click returns items 1–4 again.

## Structured output

`structured-output-http.json` serves `list_items` (nested `structuredContent` — objects inside arrays inside an object, the shape from [#1908](https://github.com/modelcontextprotocol/inspector/issues/1908)), `get_temp` (a flat three-key payload), and `echo` (no `outputSchema` at all). It is a plain streamable-HTTP server — connect with the **default (legacy)** protocol era.

Run `list_items` from the Tools tab: the result panel shows the `content[]` text summary ("Found 2 items.") **and** a collapsible **Structured Output** section rendering the schema-validated payload as pretty-printed, copyable JSON. That section is what v2 was dropping — a tool declaring an `outputSchema` returns its real data there, and the text block usually only summarizes it. Run `echo` to confirm the section is absent when a result carries no `structuredContent`.

## Duplicate tool names

`duplicate-tool-names-http.json` serves `get_weather`, `get_temp`, `echo`, and `add`, then repeats `get_weather` and `echo` at the end of `tools/list` with the same `name` and a `(duplicate)` title (`duplicateToolNames`). No preset can produce this shape — the SDK's `registerTool` rejects a repeated name — but a real server can and does, and the Inspector has to render it faithfully.

Connect (default legacy era), open the Tools tab, and type `get` into **Search tools**: the list must narrow to exactly the three `get_*` rows. On the broken build it kept a stale `echo` row, because the sidebar keyed rows by `tool.name` alone and the colliding keys orphaned a child during reconciliation ([#1957](https://github.com/modelcontextprotocol/inspector/issues/1957)).

The duplicated copies are appended rather than placed beside their twin on purpose. React matches a leading run of same-key children first, so a head-adjacent duplicate happens to line up and the defect hides; separating the pair is what makes it observable — and it is also the realistic shape, two tool sources concatenated.

## Duplicate resource URIs

`duplicate-resource-uris-http.json` is the `resources/list` counterpart: it serves `resource_1` … `resource_4`, then repeats `test://resource_1` and `test://resource_3` at the end of the list with the same `uri` and a `(duplicate)` title (`duplicateResourceUris`). Unreachable through a preset for the same reason — `registerResource` keys on the URI — and appended rather than adjacent for the same reason as above.

Connect (default legacy era) and open the Resources tab. With the browser console open, the **URIs** section must list all six rows and log **no** `Encountered two children with the same key` warning; typing `resource_2` into **Search** must narrow it to exactly one row. On the broken build the sidebar keyed rows by `resource.uri` alone, so the warning repeated on every render and a filtered-out row survived reconciliation ([#2206](https://github.com/modelcontextprotocol/inspector/issues/2206)).

## Nullable arguments

`nullable-fields-http.json` serves `record_shipment`, whose four arguments are each declared with Zod's `.nullish()` — "optional **and** explicitly nullable". That compiles to `anyOf: [<branch>, { "type": "null" }]`, so the real type (and, for the enum, its `enum` list) sits on a branch rather than at the top level. `get_temp` sits alongside it with a plain, non-nullable `units` enum for comparison. Plain streamable-HTTP — connect with the **default (legacy)** protocol era.

Open the Tools tab and select `record_shipment`: `direction` must render as a **Select** (`envio` / `recebimento`) with a clear button that sets it back to `null`, `reference` as a text input, `quantity` as a number input, and `express` as a checkbox. On the broken build every one of them fell through to the raw-JSON textarea, which re-escaped its own contents on each keystroke until the value was unusable ([#1928](https://github.com/modelcontextprotocol/inspector/issues/1928)). The tool echoes the arguments it received, so the result panel shows exactly what was sent.

The **TUI** had the same gap and is worth checking against the same server (`--tui`, then test `record_shipment`): `direction` is a select, `quantity` an integer field, `express` a boolean. Both clients now share one collapse step — `normalizeNullableUnion` in [`core/json/nullableUnion.ts`](../core/json/nullableUnion.ts) — precisely so they cannot drift on which schemas they can render.

## Root-level unions

`root-union-schemas-http.json` serves three tools whose arguments are declared as a **composition at the root** of `inputSchema` rather than as a flat `properties` map — `echo` with an `anyOf` beside its own `message` property, `get_weather` with an OpenAPI-style `discriminator` over a `oneOf`, and `record_shipment_by` with a `oneOf` neither of whose branches can be offered. Plain streamable-HTTP — connect with the **default (legacy)** protocol era.

The 2026-07-28 revision makes this shape explicitly legal: `type: "object"` is required at the root, and beyond that "any JSON Schema 2020-12 keyword may appear alongside `type`, including composition keywords (`oneOf`, `anyOf`, `allOf`, `not`)".

Open the Tools tab and select `echo`. Above the fields is a **Variant** picker listing the union's alternatives — labelled from each branch's `title`, else its discriminator `const`, else its position — and choosing one swaps in that branch's fields with the discriminator already filled in. A field the schema pins with `const` renders read-only, and is filled in automatically only where the schema also **requires** it: `const` constrains a value that is present rather than demanding one, so an optional pinned field stays omittable.

The two tools show the two halves of the old behavior. On the broken build `echo` rendered its root `message` and **nothing from either branch**, so it could only ever be called with half its arguments; `get_weather`, whose fields live entirely on its `oneOf`, rendered **nothing but the Execute Tool button** — no picker, no fields, not even the raw-JSON editor a union-typed _property_ falls back to ([#2123](https://github.com/modelcontextprotocol/inspector/issues/2123)).

Switching branches drops the values that belonged to the outgoing one. They are no longer on screen, so the user can neither see nor clear them, and submitting them would describe a shape the call is not making.

The **TUI** has the same gap and is worth checking against the same server (`--tui`, then test `echo`). ink-form is static — there is no picker to hide the alternatives behind — so each branch becomes its own **section**, preceded by a **Variant** select naming which one the call means. The fields in a branch section are rendered optional whatever the branch says: only one alternative applies to a call, so requiring them would build a form that can never be submitted. That makes the *form* satisfiable, not the call, so the chosen branch's own `required` list is checked at submit and reported — never sent as a call already known to violate the schema.

The sections are not as independent as they look, which is why the select is not cosmetic: ink-form keeps one value object for the whole form, keyed by field name alone, so two branches both declaring `kind` would be **one** field and the later section's initial value would decide what the earlier one submits. Each branch's fields are therefore rendered under a prefixed name and translated back on submit, where every branch but the chosen one is dropped.

Both forms hand text values to the client, and the same flattening decides how those are typed: a branch's `count: { "type": "number" }` is what turns a `"3"` into `3`. Which branch is *inferred* from the values — a discriminated union pins its discriminator with `const`, so the supplied arguments either identify one branch or they do not. When nothing identifies one, only the names every branch that declares them types the same way are coerced; a name one branch calls a number and another a boolean is passed through as the string it was typed as, rather than run through an arbitrary branch's schema.

The **CLI** has no form at all and does not use the branches: a `--tool-arg` the root's own `properties` does not declare is JSON-parsed when it parses (`count=3` sends `3`) and sent as the text when it does not, and `--tool-args-json` is sent verbatim ([#3328](https://github.com/modelcontextprotocol/inspector/issues/3328)).

Web and TUI read one helper, [`core/json/rootUnion.ts`](../core/json/rootUnion.ts), so they cannot drift on which schemas they can render.

What it declines to flatten is as deliberate as what it flattens, and every case falls back to whatever the schema's own `properties` describe rather than claiming something untrue:

- **A union whose members are not all field-carrying object schemas** — including one whose member `type` rules objects out, since tool arguments are a JSON object and such a member can never match. A picker whose options render nothing is no better than no picker.
- **A branch requiring a name nothing declares.** `required` lists names, not declarations, so `{ "properties": { "by": … }, "required": ["by", "address"] }` is legal and says nothing about what `address` accepts. Every form builder enumerates `properties` alone, so no control is rendered for it while the submit-time check reports it missing *permanently* — an option the picker offers and the user can never complete ([#2224](https://github.com/modelcontextprotocol/inspector/issues/2224)). The name only has to be declared *somewhere the merge reaches*: a branch requiring one the **root** declares — `anyOf: [{ "required": ["email"] }, …]`, an ordinary way to say "one of these two" — is offered as before.
- **A branch that restates a constraint the root already states.** The two are conjunctive, so root `minimum: 10` under branch `minimum: 0` is still 10, disjoint `enum`s leave nothing satisfiable, and `type: "string"` under `type: "number"` describes a value that cannot exist — rendering either side would accept what the schema rejects. A property both declare *compatibly* is merged rather than replaced, so a root's `minimum` survives a branch's `maximum`, and a disagreement about `title`/`description` is not a conflict at all.
- **A composition member stating anything the merge cannot apply.** Only `type`, `properties` and `required` are folded in, so a member carrying a nested `allOf`/`anyOf`, a `not`, an `additionalProperties`, or a `$ref` would have that constraint erased along with the keyword — turning an unsatisfiable schema (`allOf: [false, …]` admits nothing) into a fillable form. `allOf` members are checked against the accumulated merge rather than the root alone, so two of them contradicting each other is caught even when neither contradicts the root.
- **A `oneOf` whose alternatives are not mutually exclusive.** `oneOf` demands that *exactly one* alternative match, which flattening cannot preserve — the branches are offered as if any would do. It is only safe with a discriminator: a property every branch pins to a `const` of its own **and requires**, since an optional one leaves `{}` matching every branch. An undiscriminated `oneOf` is declined; `anyOf` makes no such claim and is offered either way.
- **A union that adds fields under a restrictive root `additionalProperties`.** That keyword constrains whatever its *sibling* `properties` does not name, so a root `additionalProperties: false` rejects every field the branches add — flattening would move them beside the keyword, where they read as allowed. An empty schema (`{}`) constrains nothing and is treated as permissive.
- **A schema carrying both `oneOf` and `anyOf`** — independent keywords a value satisfies *together*, not two spellings of one union, so reading one and dropping the other omits real constraints while looking complete. Satisfying both honestly means the cross product of their alternatives, which no real schema has yet asked for.
- **`not`**, which is not interpreted at all: there is no faithful form for "anything except this".

Declining changes what *renders*, never whether the tool is treated as taking arguments: a declined union still has fields, so an App tool carrying one still asks for them rather than auto-invoking with `{}`.

`record_shipment_by` is the case where declining leaves nothing on screen: its fields live entirely on branches that are all declined, so the web form has neither a picker nor a field to show. It opens the **Edit as JSON** editor instead of rendering a blank form the user would have to work out for themselves ([#2224](https://github.com/modelcontextprotocol/inspector/issues/2224)) — the arguments are still expressible, just not as fields. The switch is only *seeded*, so turning it back off works normally, and a tool that genuinely takes no arguments is left alone. The TUI has no such editor, so there the tool renders an empty Parameters section — no longer a form with a branch section that could never be submitted.

## Unportable tool schemas

`unportable-schemas-http.json` serves four tools, three of whose advertised
schemas carry constructs that are legal JSON Schema and are refused or
mishandled by real MCP clients:

| Tool | What it carries |
| --- | --- |
| `get_temp` | `outputSchema.properties.data` as a bare `true` — what Go's `jsonschema` package emits for `interface{}`, the case reported in [#1005](https://github.com/modelcontextprotocol/inspector/issues/1005) |
| `echo` | an array-form `"type": ["null","boolean"]`, and an `opts` property that constrains nothing |
| `add` | a property pointing at a remote `$ref` |
| `get_weather` | nothing — left clean, so a flagged tool sits beside an unflagged one |

Plain streamable-HTTP — connect with the **default (legacy)** protocol era.
Every tool here is still **runnable**: the override replaces only the
*advertised* schema, and the flagship bare-`true` rides `get_temp` (which
returns structured content) rather than `echo` — see the ⚠️ caveat at the end
of this section for why that placement matters.

The Inspector is where a server author looks first, so a construct that will
fail downstream is named here rather than passed through silently. All three
clients report the same verdict from
[`core/json/schemaLint.ts`](../core/json/schemaLint.ts), each with the room it
has:

```bash
mcp-inspector --cli http://127.0.0.1:6603/mcp --method tools/list --strict   # exits 6
```

### The same rules at volume

`unportable-schemas-many-http.json` (port 6613, legacy era) is the same four
presets carrying **26 findings** — `echo` 11, `add` 6, `get_temp` 5 on its
output schema, `get_weather` 4 — which is what a server generated from a
codebase that spells every nullable field `"type": ["string", "null"]` actually
looks like.

It exists for [#2205](https://github.com/modelcontextprotocol/inspector/issues/2205)
rather than for the rules themselves. Broken, selecting any tool here filled the
whole detail panel with findings and pushed the argument form off the bottom —
not one input field was reachable without scrolling, on every tool switch, and
the findings address the server author rather than the caller who is trying to
fill the form. Fixed, the section opens collapsed behind its
`N error(s), M warning(s)` badge and the form is on screen immediately; the
expand choice is global, so opening it once keeps it open across tools.


- **CLI** — `--strict` prints the full report (path, issue, suggested fix) on
  stderr and exits `6` on an error-severity finding; without it, one summary
  line. See [Schema portability](../clients/cli/README.md#schema-portability---strict).
- **TUI** — the tools list marks `get_temp` with a red `!` and `echo`/`add`
  with a yellow `?`; the detail pane lists each finding under **Schema
  Portability**.
- **Web** — the Tools sidebar row carries the same flag as a hover-labelled
  icon, and selecting the tool shows a **Schema portability** section above the
  argument form.

This is deliberately **not** a JSON Schema validator. A census of 617 public
servers (14,804 tool schemas) reported on that issue found **0** that fail the
SDK's own `ListToolsResultSchema.safeParse`, so a conformance check would
report nothing on essentially every real server. What bites is the narrower
subset each consumer accepts, and each rule here is a construct known to be
refused or degraded by a shipping client. The schemas are supplied through the
test server's `rawToolSchemas` override, because the Zod-built presets cannot
express any of them — which is the same reason a real server hits this only
when its schemas come from another generator.

⚠️ **If you add an `outputSchema` override of your own, put it on a tool that
returns structured content.** A conforming client validates a tool result
against the advertised output schema, so an override on a preset that returns
none makes every call to it fail with "declares an output schema but returned
no structured content" — a confusing thing to hit from a fixture. That is why
the bare `true` rides `get_temp` here and not `echo`.

## RFC 6570 resource templates

`rfc6570-templates-http.json` serves two resource templates straight out of [#1919](https://github.com/modelcontextprotocol/inspector/issues/1919) — `events_by_topic` (`foobar://events/{topic}`) and `events_by_query` (`foobar://events{?topic}`) — each echoing the URI it was matched against, plus a plain `foobar://events` resource (see below). Plain streamable-HTTP; connect with the **default (legacy)** protocol era.

Open the Resources tab and pick **events_by_topic**, then enter `foo/bar`. The request must go out as `foobar://events/foo%2Fbar`, and the result echoes back the URI the server matched. On the broken build the value was spliced in raw, so the slash created a second path segment and the SDK's matcher answered `-32602 Resource not found: foobar://events/foo/bar` — the exact failure in the issue. The same holds for `?`, `#`, `%`, spaces, and non-ASCII text.

**events_by_query** is the half that was invisible: the old `/\{(\w+)\}/g` scan could not see an expression carrying an operator, so no `topic` input was rendered at all. It now appears, marked **Optional** — RFC 6570 drops the whole expression when the variable is undefined, so reading with the field blank requests `foobar://events`, and filling it in requests `foobar://events?topic=foo%2Fbar`. The URI preview beside the title shows the partially-expanded form as you type, leaving unfilled expressions standing as written.

> The plain `foobar://events` resource is registered deliberately, not as filler. The SDK's `UriTemplate.match()` compiles `{?topic}` to a **required** `\?topic=([^&]+)`, so a template alone cannot serve the blank read — `match("foobar://events")` returns `null`. A real server exposes the unfiltered collection as its own resource; the showcase does the same so that step actually resolves.

The web client and the TUI expand through one shared helper, [`core/mcp/uriTemplate.ts`](../core/mcp/uriTemplate.ts) — the web Resources form directly, the TUI via `InspectorClient.readResourceFromTemplate` — and both derive their **form fields** from its parser too, which is the half that makes the sharing real: a form submits values under the names it rendered, so a parser that mangles a name silently drops the value at expansion time. (The CLI is not a consumer: it has no template form, and its `resources/read` passes the already-expanded `--uri` straight through.)

The SDK's `UriTemplate` is still used, but only to _validate_ a template (constructing it is what rejects an unclosed expression). Its expander is not, because it is incomplete in five ways — each measured against the pinned SDK, not inferred:

| Shape           | SDK behavior                                                                                                   |
| --------------- | -------------------------------------------------------------------------------------------------------------- |
| `{a,b}`         | raw-joins the values — no encoding, operator prefix dropped                                                    |
| `{;id}`         | `;` is missing from its operator list, so the variable parses as `;id`                                         |
| `{id:3}`        | the prefix modifier is folded into the name, giving `id:3`                                                     |
| `{+v}` / `{#v}` | `encodeURI` mangles reserved `[`/`]` (`[::1]` → `%5B::1%5D`) and double-encodes pct-triplets (`%2F` → `%252F`) |
| `{v}`           | `encodeURIComponent` leaves the sub-delims `!'()*` bare, which RFC 6570 requires encoded                       |

The `;` and `:3` rows are the ones a user sees directly: on the SDK's parse the form renders fields literally labelled `;id` and `id:3`. The `+`/`#` row is silent corruption rather than over-escaping — an IPv6 literal or an already-encoded path arrives at the server altered.

A template that cannot be expanded at all — an out-of-grammar modifier (`{id:abc}`), or an expression declaring no variable (`{}`, `{a,}`, `{?}`) — **withholds the read** rather than sending something. Pick **events_malformed** (`foobar://events/{topic:abc}`) to see it: Read Resource is disabled, the reason is printed under the form, and the preview shows the template as the server declared it. The alternative is worse than it looks: `x://{}` would otherwise expand to `x://` with no inputs rendered, so the form's "everything required is filled" check passes vacuously and it reads a URI that is not the template the server published.

Literals are pct-encoded on expansion too (RFC 6570 §3.1): `café/{var}` sends `caf%C3%A9/value`, not raw UTF-8 in the path — something the SDK's expander does not do either. And the _names_ a template may use are RFC 6570's `varchar` plus a labelled tolerance for `-` and `~`: the conformance suite rejects `{default-graph-uri}`, but real servers publish such names and the SDK's matcher round-trips them, so the Inspector expands them and marks the variable `conforming: false` rather than refusing a resource that demonstrably works.

An **undefined** variable is what omits its expression — a variable defined as the empty string expands (`x{?q}` gives `x?q=`, `x{;q}` gives `x;q`, per RFC 6570 §3.2.7). The expander honors that distinction, so a caller such as `readResourceFromTemplate` can request either URI. Collapsing the two is a _form_ concern, not a template one: both clients seed every declared variable with `""` and a text input cannot express "defined but empty", so each form drops its blanks (`definedValues`) on the way in.

Requiredness is a property of the **expression**, not the variable: RFC 6570 drops undefined names from a multi-name expression, so `{a,b}` with only `a` filled is expandable and a form must not block it. `requiredGroups` returns one entry per non-omittable expression and `hasRequiredValues` asks that each be satisfied by any one of its names — which no per-variable flag can express once a name recurs across expressions (`{a,b}{a,c}` is satisfied by filling `b` and `c`).

## Advertised extensions

`advertised-extensions-http.json` serves `echo` (always) and a `get_weather` tool **gated on the `io.modelcontextprotocol/tasks` extension** (`extensionGatedTools`): the tool is registered but starts disabled, and the server enables it on `notifications/initialized` only when the client declared that extension in its `capabilities.extensions`.

1. Connect — the Inspector advertises the Tasks extension by default, so the Tools list shows both `echo` and `get_weather`.
2. Open **Server Settings → Advertised Extensions**, uncheck **Tasks (io.modelcontextprotocol/tasks)**, and reconnect.
3. The client no longer advertises the Tasks extension (it still advertises the others, such as MCP Apps UI and Skills), the server never enables `get_weather`, and the Tools list shows only `echo`.

This is the debugging knob for a server legitimately changing tool registration based on what the client advertises. Legacy stateful leg only — the modern per-request leg has no persistent `oninitialized`.

## OAuth `resource_metadata` at a non-default path

`oauth-custom-resource-metadata-http.json` is an OAuth-protected server (combined AS + resource, DCR enabled) that serves its RFC 9728 protected-resource metadata document **only** from `/custom/protected-resource`, and advertises it on every 401:

```http
HTTP/1.1 401 Unauthorized
WWW-Authenticate: Bearer resource_metadata="http://127.0.0.1:8082/custom/protected-resource"
```

The default `/.well-known/oauth-protected-resource` route is deliberately left unserved, so a client that ignores the advertised URL cannot discover the document at all. Plain streamable-HTTP — connect with the **default (legacy)** protocol era.

Add the server, click **Connect**, and watch the Inspector's first protected-resource metadata request in the Network tab: it must go to `/custom/protected-resource`. On the broken build the challenge's `resource_metadata` was parsed and then dropped before the SDK's `auth()` ever saw it ([#2071](https://github.com/modelcontextprotocol/inspector/issues/2071)), so discovery probed locations derived from the MCP server URL, 404'd, and authorization failed for any server that puts the document somewhere other than the well-known path.

The same server is worth running against `--cli` / `--tui`, which reach it by a different route: with no stored token in the legacy era the Inspector connects with no auth provider (so the SDK cannot open a browser before the callback server is listening), the 401 surfaces as the SDK's headerless `UnauthorizedError`, and the client calls `authenticate()` with no challenge in hand. The transport therefore *observes* every 401/403 passively, so the advertised URL is still available on that path.

The value now rides the normalized `AuthChallenge` as a string — it has to be serializable, because the web client's challenge crosses the remote-backend boundary as JSON — and is converted to a `URL` at the OAuth boundary, where it is handed to `auth()` as `resourceMetadataUrl` and to the CIMD pre-registration probe, which runs *before* `auth()` and would otherwise do its own default-location discovery. A malformed value is ignored rather than surfaced, matching the SDK's own `WWW-Authenticate` parser: discovery falls back to the default locations instead of failing the whole authorization on a bad header. The callback leg needs nothing extra — SDK `auth()` persists the URL in its discovery state, so it survives both the web full-page redirect and the CLI/TUI loopback callback.

## A token endpoint the SDK will not use 

`oauth-insecure-token-endpoint-http.json` is an ordinary combined AS + resource server with one thing changed: `oauth.issuerUrl` is `http://localhost.:8091`, so its advertised `token_endpoint` is `http://localhost.:8091/oauth/token`. Plain streamable-HTTP — connect with the **default (legacy)** protocol era.

⚠️ **Do not run this fixture while port 8091 is already taken.** Like every fixture here it walks to the next free port on `EADDRINUSE` — but its `issuerUrl` is a *fixed string*, so a relocated server announces 8092 while all its OAuth metadata still points at whatever unrelated process holds 8091. The symptom is confusing rather than obvious: discovery reaches the wrong process, and the refusal this fixture exists to demonstrate either never fires or fires for the wrong reason. If the flow does not end at the notice described below, check that 8091 is actually this server (`lsof -nP -iTCP:8091 -sTCP:LISTEN`) before believing anything you see.

The trailing dot is the whole trick, and it is doing real work rather than being a curiosity. `localhost.` is the *root-anchored* spelling of `localhost`: every resolver on the machine sends it to the loopback interface, so the fixture is reachable and the flow runs for real — but the SDK's `assertSecureTokenEndpoint` exempts only the three literals `localhost`, `127.0.0.1` and `::1`, and `localhost.` is none of them. So the credential-carrying request is refused with `InsecureTokenEndpointError` while everything else about the server works. It is the same over-narrow exemption that makes `http://tenant.app.localhost:3300` fail ([#1944](https://github.com/modelcontextprotocol/inspector/issues/1944), [typescript-sdk#2591](https://github.com/modelcontextprotocol/typescript-sdk/issues/2591)), reproducible without an `/etc/hosts` entry or dnsmasq.

Add the server, click **Connect**, and complete the authorization. The redirect comes back with a code, the Inspector goes to exchange it, and the SDK refuses.

What you should see is a red, non-expiring **"Token endpoint is not secure"** notification naming the endpoint and the two things that resolve it — serve it over HTTPS, or move it to one of the three hosts the SDK exempts — `localhost`, `127.0.0.1`, or `[::1]` (bracketed, since a bare IPv6 literal is not a legal URL host). It stays until you close it (`autoClose: false` stops it expiring on a timer; Mantine's own close control still dismisses it, which is what you want for a message you have finished reading). There is deliberately **no** action button.

Note the second option is phrased as a *spelling* change, not a networking one. `localhost.` already **is** loopback, and so is `tenant.app.localhost`; what they are outside is a three-literal allow-list. Telling a reader to "use a loopback host" when they demonstrably already are is what sends them off to debug their resolver instead of their configuration.

On the broken build you got a **"Re-authentication required"** banner with a **Re-authenticate** button ([#2280](https://github.com/modelcontextprotocol/inspector/issues/2280)). That button could never work: `InsecureTokenEndpointError` does not extend `OAuthError`, and `auth()` special-cases it to rethrow rather than start a fresh `/authorize` redirect, so clicking it re-ran the same flow to the same refusal. The only text on screen was the raw SDK message, which names the three exempt literals and says nothing about which lever to reach for.

Note that the fix here is presentational only. Making a `*.localhost` token endpoint actually **work** has to land in the SDK — the assertion runs inside `executeTokenRequest`, takes no options, and there is no hook the Inspector could reach.

## URL-based client IDs (CIMD / SEP-991)

`oauth-cimd-http.json` is a combined AS + resource server that advertises
`client_id_metadata_document_supported: true` and — the part that makes it usable — **hosts the client
metadata document itself**, at `/client-metadata.json`. Plain streamable-HTTP; connect with the
**default (legacy)** protocol era.

Hosting the document is the whole reason this fixture exists. In CIMD the `client_id` *is* a URL that
the authorization server dereferences to learn the client's metadata, so a server that merely
advertises support is only half a fixture: exercising it still meant standing up a second host by
hand. That is why [#2242](https://github.com/modelcontextprotocol/inspector/issues/2242) shipped
verified by its tests alone, and the v2.6.0 release ledger recorded it as the one row that had an
observable UI surface but no way to reach it.

**`supportDCR` is `false` on purpose.** With both registration paths available a successful connection
proves nothing about which one ran — precisely the confusion #2242 was about, where Connection Info
reported `Dynamic (DCR)` for a connection that never issued a `POST /oauth/register`. With DCR off,
CIMD is the only way the flow can complete, so reaching a connected state *is* the assertion.

⚠️ **CIMD is configured install-wide, not per server.** It lives in `client.json`
(`~/.mcp-inspector/storage/client.json`) as `cimd: { enabled: true, clientMetadataUrl }`, reachable
from **Client settings**, not from a server's own OAuth settings. A `clientMetadataUrl` written into a
catalog entry's `oauth` block is silently ignored — and with `supportDCR: true` the connection then
succeeds *via DCR*, which looks like CIMD working until you read the client id.

**Use this server's own document as the `clientMetadataUrl`** — `/client-metadata.json` on the origin
the server announced on startup (`http://127.0.0.1:8092/client-metadata.json` when it got its
configured port; read the announced URL, since this fixture walks upward on `EADDRINUSE` like every
other one here). The Inspector requires HTTPS *except* on the three
loopback literals `localhost`, `127.0.0.1` and `[::1]`
(`getCimdClientMetadataUrlError` in `core/client/config-parse.ts`, applied to `client.json` on disk as
well as to the settings form), which is the same exemption the SDK applies to token endpoints and what
the runtime already tolerated for an already-stored `client_id`. Give the URL the host the server is
actually listening on; a host outside those three — `localhost.` and `tenant.app.localhost` included,
even though both resolve to loopback — is still rejected, deliberately, so this allow-list and the
SDK's cannot disagree about one URL.

⚠️ **Before [#2305](https://github.com/modelcontextprotocol/inspector/issues/2305) the config and
form validator had no loopback exemption** — the *runtime* already tolerated an `http://` URL as an
already-stored `client_id`, which is precisely the asymmetry that issue is about; there was simply no
way to get such a value past validation and into `client.json`. So driving this flow meant standing
up a throwaway self-signed HTTPS listener to hold the document and setting
`NODE_TLS_REJECT_UNAUTHORIZED=0` in the *test server's* environment so its own fetch of that document
would succeed. That workaround is no longer needed — if you find it in a script or an older note,
delete it.

⚠️ **Use the canonical spelling of the host.** `http://127.1/…` and `http://2130706433/…` are accepted
by the validator (and by the SDK) because both canonicalize to `127.0.0.1` — but a CIMD `client_id`
is compared as a **string** by the authorization server against the URL it dereferenced, so an
exotic spelling can fail that comparison on a server that normalizes differently than the one here.
Paste the origin the fixture announced rather than an equivalent you typed yourself.

⚠️ **Clear OAuth state before the run if you have connected to this fixture before.** Tokens and the
registered client persist in `~/.mcp-inspector/storage/oauth.json` independently of the install-wide
CIMD toggle, and the Inspector reuses valid stored tokens before prompting — so a leftover grant can
carry a run that the registration path never actually completed, which is the same
"it connected, therefore CIMD worked" trap `supportDCR: false` exists to close. Use **Clear OAuth
state and disconnect** (Server Settings → Authorization), or point `MCP_STORAGE_DIR` at a throwaway
directory, which additionally survives a restarted fixture having forgotten a client it once issued.

With that in place: set the metadata URL in Client settings, connect, and open **Connection Info**.
It should read `Client registration — Client ID Metadata (CIMD)` with the **client id equal to the
metadata URL**, which is what CIMD means and what distinguishes it from a DCR-issued
`test_client_…`. On the broken build it read `Dynamic (DCR)` for exactly this flow
([#2242](https://github.com/modelcontextprotocol/inspector/issues/2242)).

⚠️ **`clientMetadata.redirectUris` must list the callback for the port you are running.** The
Inspector's browser redirect is `<web origin>/oauth/callback` and the CLI/TUI's is
`http://127.0.0.1:6276/oauth/callback`; the authorization server checks the incoming `redirect_uri`
against this list. The shipped fixture lists **6274** (the default), **6330** and **6276**; on any
other port the flow fails with `Invalid redirect_uri`, which reads like a CIMD problem and is not one.
Add your port to the config rather than debugging the registration path.

This fixture has **no** fixed-`issuerUrl` hazard, unlike several of the ones above: it configures no
`issuerUrl`, and the document's `client_id` is derived from the request it was fetched over — query
string included — so a server that walked to another port on `EADDRINUSE` still publishes a
`client_id` equal to the URL you fetched, and the integration test drives it on a harness-chosen port
for exactly that reason. The fixed-port dependency that *does* bite is `redirect_uris`, above.

## An OAuth endpoint that never answers

Two OAuth-protected servers (combined AS + resource, DCR, refresh tokens) that are ordinary in every respect but one: a single endpoint **accepts the request and withholds the response forever**. Plain streamable-HTTP — connect with the **default (legacy)** protocol era.

- `oauth-stalled-token-http.json` stalls `POST /oauth/token`, so the token exchange and the refresh — which share that endpoint — both hang.
- `oauth-stalled-discovery-http.json` stalls `GET /.well-known/oauth-protected-resource`, so the stall happens before a client has any authorization server to talk to.

**What to do.** Connect to either from the Inspector and start an OAuth flow. Each should fail with an `OAuthRequestTimeoutError` naming the endpoint it gave up on and the budget it used, after **30 seconds** — `DEFAULT_OAUTH_REQUEST_TIMEOUT_MS`. That wait is not configurable from the UI or from a config file: `InspectorClient` passes the constant straight into its transport chain and passes no budget at all on the auth chain, so both take the default. Budget it for a full 30s of waiting per attempt. Every *other* endpoint on the same server answers normally, so the failure points at one call rather than at the server.

**What the broken build did.** Before [#2319](https://github.com/modelcontextprotocol/inspector/issues/2319), every OAuth-path call went out with no `AbortSignal` at all and these fixtures produced an unbounded spinner rather than an error — and a silent one, because a connect-time auth error deliberately holds the connection status at `connecting` on the theory that a redirect is about to end the attempt. The stall is server-side, in the Inspector's own Node process, so browser devtools showed no pending request while a socket sat established and idle.

**Why the fixture exists at all.** #2319's own tests inject a `fetch` stub, which settles on the client side and cannot produce an established idle socket — the precise state the issue is about. Until [#2382](https://github.com/modelcontextprotocol/inspector/issues/2382) added `oauth.stallEndpoints`, nothing in the repo could make those five timeouts fire.

**Configuring your own.** Any config's `oauth` block takes `stallEndpoints` — any of `protected-resource-metadata`, `as-metadata`, `authorize`, `token`, `revoke`, `register` — plus an optional `stallMs` to answer *late* instead of never. Endpoints are named by the **call**, not the path, because the token exchange and the refresh share `/oauth/token` and two of the documents sit at configurable paths. An unrecognized name throws when the server starts rather than being ignored, so a typo cannot quietly produce a fixture that answers normally.

## Revoking tokens on clear (RFC 7009)

`oauth-revocation-http.json` and `oauth-no-revocation-http.json` are the same OAuth-protected server (combined AS + resource, DCR, refresh tokens) differing in one thing: the first advertises a `revocation_endpoint`, the second advertises none. Plain streamable-HTTP — connect with the **default (legacy)** protocol era.

Add either server, connect and complete authorization, then use **Clear OAuth state and disconnect** (Server Settings → Authorization) and watch the Network tab.

- On `oauth-revocation-http.json` a `POST /oauth/revoke` goes out naming the **refresh token**. RFC 7009 §2.1 asks the authorization server to invalidate the access tokens issued under the same grant, so one request ends both halves — the fixture implements that linkage, so re-sending the old bearer token to `/mcp` afterwards gets a 401. The request is built from the stored state *before* the local clear and sent *after* it, so the clear never waits on the network; in the Network tab the POST therefore follows the local teardown rather than preceding it.
- On `oauth-no-revocation-http.json` nothing is sent at all, and the clear behaves exactly as it did before the feature existed. That no-op path is what makes this safe against every authorization server with no RFC 7009 support ([#2144](https://github.com/modelcontextprotocol/inspector/issues/2144)).

On the broken build both servers behaved like the second: the Inspector deleted its local copy and the grant stayed valid at the authorization server until it expired on its own — which for a refresh token is a long time, by design.

Uncheck **Revoke tokens on clear** in the same panel (persisted as `oauth.revokeOnClear: false`) and the first server behaves like the second. That is not only an escape hatch: a client that disconnects still holding live tokens is a case worth reproducing when the server is the thing under test.

The same behavior is reachable from the other clients — the TUI's **Clear OAuth State**, and the CLI's `--relogin` (with `--no-revoke` as the per-run opt-out), and mcpdo's `auth/clear`, `connect --relogin` and `disconnect --clear-auth`.

## Plain OAuth 2.0 metadata at the OIDC well-known path

`oauth-rfc8414-at-oidc-path-http.json` is an OAuth-protected server (combined AS + resource, DCR enabled) whose RFC 8414 authorization-server metadata is served **only** from `/.well-known/openid-configuration`. It is a plain OAuth 2.0 authorization server — no ID tokens, no `jwks_uri`, no `sub` claims — and RFC 8414 §5 explicitly permits that filename for general OAuth metadata. `/.well-known/oauth-authorization-server` is deliberately left unserved. Plain streamable-HTTP — connect with the **default (legacy)** protocol era.

Add the server and click **Connect**: authorization must proceed normally. On the broken build it failed before the browser ever opened, with a `ZodError` naming three fields the server had no reason to publish:

```
"path":["jwks_uri"] … "path":["subject_types_supported"] … "path":["id_token_signing_alg_values_supported"]
```

The cause is upstream. `discoverAuthorizationServerMetadata` in `@modelcontextprotocol/client@2.0.0` picks its validation schema from the well-known **filename that resolved**, not from the document that came back — anything found at `openid-configuration` is parsed as OpenID Connect Discovery 1.0 provider metadata, which requires those three fields. And because the parse *throws* rather than continuing the candidate loop, discovery aborts outright instead of falling through ([#2172](https://github.com/modelcontextprotocol/inspector/issues/2172), filed upstream as [typescript-sdk#2733](https://github.com/modelcontextprotocol/typescript-sdk/issues/2733)).

`core/auth/oidcDiscoveryCompat.ts` works around it without fabricating anything. When the RFC 8414 candidate comes back 4xx, it fetches the OIDC candidates the SDK would try next; if one returns a document that satisfies `OAuthMetadataSchema` but *fails* the OIDC schema, that document is returned as the response to the RFC 8414 request — so the SDK validates it under the schema that actually describes it. A genuine OpenID provider document is left alone and takes the SDK's normal OIDC leg. Issuer validation is untouched, since the substituted document is the one the server published, `issuer` included.

The metadata shown in the Auth tab is exactly what the server sent — no invented `jwks_uri`. In the Network tab the substituted response is captured against the RFC 8414 URL (the wrapper sits on the base fetch, below the tracker, because that is the only seam that also covers the discovery the SDK runs from inside the transport), so it carries an `x-inspector-oauth-metadata-source` response header naming the URL its body was actually fetched from. The same URL is printed as a console warning.

## Logging, both eras

`logging-legacy-http.json` and `logging-modern-http.json` both serve `logging: true` plus a `send_notification` tool that emits a `notifications/message` at a chosen level. The legacy one is a plain streamable-HTTP server; the modern one sets `transport.modern: true`.

- **Legacy** — the **Logs** tab gives a session-scoped **Set Active Level** selector + **Set** button. Calling `send_notification` streams the log into the panel.
- **Modern** — the same tab instead shows **Log Level per Request**. Pick a level to opt in and the client stamps `_meta["io.modelcontextprotocol/logLevel"]` on every subsequent request (verify in the Network tab's request body). Calling `send_notification` streams the log over the request's SSE response. Set it back to **Off** and the same call is silently gated — the request omits the `logLevel` key, so the log never arrives.

That gating is faithful to the spec ("a server MUST NOT emit `notifications/message` for a request that didn't opt in") because `send_notification` emits through the SDK's request-scoped, threshold-aware `extra.log` (`ctx.mcpReq.log`). On the modern leg it reads the per-request `logLevel` opt-in from the request envelope and drops the message when the client didn't opt in or the level is below the requested severity; on legacy it honors the session level from `logging/setLevel`. Because it emits through the request's `notify`, the modern response upgrades to SSE and the log rides the originating request's stream.

## Resource subscriptions, both eras

`subscriptions-legacy-http.json` and `subscriptions-modern-http.json` both serve three `numbered_resources` with `subscriptions: true`. The legacy one also serves an `update_resource` tool; the modern one sets `transport.modern: true`.

- **Legacy** — open a resource in the **Resources** tab and click **Subscribe**. The client sends `resources/subscribe` and the Subscriptions section lists the URI with no stream chrome. Call `update_resource` with that URI and the server updates the content and emits `notifications/resources/updated`, stamping the subscribed tile's last-updated time.
- **Modern** — the same Subscribe instead sends **`subscriptions/listen`** (its filter carries `resourceSubscriptions` plus the `resourcesListChanged` opt-in) and resolves on `notifications/subscriptions/acknowledged`. The Subscriptions section then shows a stream-status badge (`Connecting…` → `Listening`) in its header, and reconnects by re-listing if the long-lived stream drops.

The modern config deliberately **omits** `update_resource`. The SDK's modern leg is stateless/per-request (`createMcpHandler(() => createMcpServer(config))`), so the tool would run against a throwaway server instance — the content change wouldn't persist for the next `resources/read`, and its `resources/updated` wouldn't reach the separate listen stream. More confusing than useful.

So the live update-notification round-trip is demonstrated on the legacy (stateful-session) server, and the modern server is for the subscribe/listen/badge behavior. The Inspector's _receive_ path is era-transparent, so a real stateful modern server that routes `resources/updated` onto the listen stream drives the subscribed tile the same way.

## Resource updates fanned out to every session

`subscriptions-broadcast-http.json` serves the same three `numbered_resources` and `update_resource` tool as `subscriptions-legacy-http.json`, plus `broadcastResourceUpdates: true`. It is the server to point `--load-subscribe` ([CLI README](../clients/cli/README.md#notification-fan-out---load-subscribe)) at by hand. Connect with the legacy era.

Over Streamable HTTP each session of the composable server is its own server instance, so on the stock legacy config `update_resource` changes and notifies **only the session that called it**. A fan-out run against it reports every other subscriber as missed — correctly, since nothing was sent to them:

```sh
node test-servers/build/server-composable.js --config test-servers/configs/subscriptions-legacy-http.json
mcp-inspector --cli http://127.0.0.1:3221/mcp --transport http --method tools/call \
  --tool-name update_resource --tool-arg uri=test://resource_1 --tool-arg 'text=v{{seq}}' \
  --load --load-requests 10 --load-subscribe test://resource_1 --load-subscribers 5 --format text
#  Delivered:  10 of 50 notifications (10 updates × 5), 40 missed across 4 sessions, 0 unexpected
```

`broadcastResourceUpdates` gives the server one hub shared by every session (`test-servers/src/resource-update-broadcast.ts`). Each session joins it once initialized and leaves when its connection closes, and `update_resource` publishes through it: every session's copy of the resource takes the new text, and every session subscribed to it gets `notifications/resources/updated`. The same run against port `3225` delivers them all:

```
#  Delivered:  50 of 50 notifications (10 updates × 5), 0 missed across 0 sessions, 0 unexpected
```

The latest text per URI is kept, so a session opened after an update — a `resources/read` from a fresh CLI call, or a subscriber re-reading on notification — serves the updated content rather than the preset's. The tool's result says how many subscribed sessions it notified. In-process, pass `resourceUpdateBroadcast: createResourceUpdateBroadcast()` on the `ServerConfig` instead.

## A listen that is never acknowledged

`subscriptions-never-acknowledged-http.json` serves the same three `numbered_resources` on the modern leg. It acknowledges the first `subscriptions/listen` **that subscribes to a resource** normally, and answers every resource-subscription listen after it with a bare JSON-RPC `result` instead of a `notifications/subscriptions/acknowledged`. A listen carrying only list-change opt-ins is always acknowledged — including the one the Inspector opens at connect time ([#1920](https://github.com/modelcontextprotocol/inspector/issues/1920)), which is why the counting is per *resource-subscription* listen: otherwise that connect-time listen spends the allowance before you have clicked anything and the very first Subscribe is refused. Connect with **Protocol Era = Modern**.

That result is not a malformed message. On the 2026-07-28 era the listen request is long-lived, and the `result` for its id is reserved as the [graceful-closure](https://modelcontextprotocol.io/specification/2026-07-28/basic/patterns/subscriptions#graceful-closure) marker — so a server sending it up front is saying "acknowledged and closed in the same breath". It is deliberately bare, with no `resultType` discriminator, matching the payload from the original report rather than the spec's example.

Open the Resources tab and **Subscribe** to `resource_1`: an ordinary acknowledged stream, badge **Listening**. Now **Subscribe** to `resource_2`. Changing the filter re-lists, this one is refused, and:

- the subscribe fails with the reason spelled out — *"The server closed the subscription without acknowledging it… Not retrying"*;
- the Subscriptions badge turns an orange **Not acknowledged** and the panel carries the same sentence as a notice;
- the Protocol tab shows exactly **one** further `subscriptions/listen`.

On the broken build that second click produced eight `subscriptions/listen` requests with increasing ids over roughly a minute, the badge flickering `Reconnecting…` between them, and a final bare **Stream ended** that said nothing about why ([#2097](https://github.com/modelcontextprotocol/inspector/issues/2097), split out of [#2063](https://github.com/modelcontextprotocol/inspector/issues/2063), where it read as the Inspector "accepting" an invalid response). The condition is deterministic — the server answers the same way every time — so retrying it is noise, not recovery.

The first resource-subscription listen is acknowledged **so the badge is reachable at all**: it is gated on a live subscription, which a server refusing from the outset never lets you hold. That variant — refuse every listen, the literal shape in the report — is what the integration tests drive; it is the same code path, minus the badge. And `never-acknowledged` is a status of its own rather than **Stream ended** on purpose: `ended` covers the two *expected* closes (a server tearing an established stream down, and reconnection abandoned after repeated failures), and reading a deterministic conformance failure as either of them is the silence the issue is about.

## A listen refused over HTTP

`subscriptions-listen-refused-http.json` serves the same three `numbered_resources` on the modern leg, and answers **every** `subscriptions/listen` with a bare HTTP `403 Forbidden` — no JSON-RPC body and no `WWW-Authenticate`, the shape a proxy or gateway in front of a server produces. Every other request is served normally. Connect with **Protocol Era = Modern**.

The connect-time listen the Inspector opens for its list-change opt-ins ([#1920](https://github.com/modelcontextprotocol/inspector/issues/1920)) is refused first, so the Resources tab already shows a red **Refused** badge on `Subscriptions (0)`. Open the section to read why — *"The server refused subscriptions/listen (HTTP 403 Forbidden). Not retrying…"*. **Subscribe** to `resource_1` and it fails, the URI is rolled back, and the badge and notice stay; the Protocol tab shows exactly **one** further `subscriptions/listen`.

On the broken build each refusal was re-sent at the reconnect backoff until the eight-attempt cap, roughly a minute, and settled on a bare **Stream ended** — or, after a rolled-back Subscribe, on nothing at all, since the badge was gated on a live subscription ([#2722](https://github.com/modelcontextprotocol/inspector/issues/2722), found in the v2.11.0 milestone smoke). Unlike the never-acknowledged case this one has no way to hold a subscription first, which is why the refusal is shown whatever the subscription count.

The refusal statuses are 403 (with no `insufficient_scope` challenge, which would run step-up auth instead), 400, 404 and 405; set `transport.modern.refuseSubscriptionsListen` to any of them. A transient status — 5xx, 408 or 429 — is still retried, so the same option set to `503` exercises the other half.

## Tasks, both eras

**Legacy** (`tasks-legacy-http.json`) advertises `capabilities.tasks` (`tasks: { list, cancel }`) with the `simple_task` / `progress_task` / `elicitation_task` presets. Run one of those tools with **Run as task** on, and the **Tasks** tab lists it (populated via `tasks/list`), polls `tasks/get`, fetches the payload with the blocking `tasks/result`, and cancels with `tasks/cancel`.

**Modern** (`tasks-modern-http.json`) sets `transport.modern: true` and `tasksExtension: true`, advertising the `io.modelcontextprotocol/tasks` extension (SEP-2663) and serving `modern_task` / `modern_input_task`. Connect with **Server Settings → Options → Protocol Era = Modern**; on the default Legacy era the handshake is `initialize` and no task is ever created. The **Tasks** tab is gated on the negotiated extension, not `capabilities.tasks`.

- Run `modern_task` — the tools declare no `taskSupport`, so there is no **Run as task** switch; the server answers the plain call with a task anyway. The `tools/call` returns a `CreateTaskResult` (`resultType: "task"`, visible in the Protocol/Network tabs), the client polls **`tasks/get`** (no `tasks/list`), and the completed task inlines its result (no blocking `tasks/result`).
- Run `modern_input_task` — the task moves to `input_required`, surfacing an embedded elicitation through the pending-request modal. Answering it sends **`tasks/update`** with the `inputResponses`, and the next poll completes.

SDK v2 removed all tasks support **and** era-gates the `tasks/*` spec methods out of the modern era on both sides. So the Inspector drives the extension through `@modelcontextprotocol/ext-tasks` (#2316): on the modern era every `tools/call` and `tasks/*` request goes out on the raw-wire channel the package requires as `rawDispatch` (`core/extension/tasks/rawWireChannel.ts`), below the SDK codec, and the package handles the `resultType: "task"` result, the `tasks/get` polling and `tasks/update` itself. The test server serves `tasks/*` from an Express interceptor ahead of the SDK handler, since the SDK's modern leg would answer them `-32601`.

The Tasks tab's **Refresh** re-polls the handles already known to the client — modern has no server-side task list.

