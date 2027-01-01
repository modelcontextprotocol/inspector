---
name: project-structure
description: Where things live in the Inspector repo — which client owns which surface, what is in core/ versus clients/web, and what each top-level directory is for. Use when locating code, deciding where a new module belongs, or answering which package owns or contains a given area of the codebase.
user-invocable: false
disable-model-invocation: false
---

# Project structure

The Inspector is one npm package, `@modelcontextprotocol/inspector`, with four
client surfaces — Web, TUI, the one-shot CLI, and the experimental connection
CLI `mcpdo` — over a shared `core/`. It is **not** an npm workspace —
each client under `clients/*` keeps its own `package.json` and `node_modules`
(see `/local-dev`).

```
inspector/
├── clients/
│   ├── web/          Vite + React + Mantine SPA with a Node backend
│   │   ├── src/         Browser app: components, hooks, lib/, utils/, theme/
│   │   ├── server/      Node-only dev/prod backend wiring (see below)
│   │   └── static/      sandbox_proxy.html — served for the MCP Apps tab
│   ├── cli/          Scriptable one-shot CLI (tsdown bundle, @inspector/core alias)
│   ├── mcpdo/        Experimental connection CLI (`mcpdo` bin + its implicit
│   │                 Unix-socket daemon); a second bin in the same package
│   ├── tui/          Ink + React terminal UI (tsdown bundle)
│   └── launcher/     The `mcp-inspector` bin; dispatches to web/cli/tui in-process
├── core/             Shared code, consumed via the `@inspector/core` alias (no package.json)
├── test-servers/     Composable MCP test servers + JSON configs used by tests and by hand
├── scripts/          Root build/verify tooling (install cascade, smokes, the verify:* guards),
│                     repo automation run from CI (the dependency, alert and SDK sweeps),
│                     maintainer-workflow helpers (the pr:*, board:*, advisory:*,
│                     release:notes, release:tag and action:resolve-pin aliases)
│                     and the Docker image's HEALTHCHECK probe
├── docs/             Task-oriented guides (indexed in the root README's Documentation table)
├── specification/    Design/build specifications
├── skills/           End-user agent skills shipped in the tarball (skills/mcpdo)
├── .claude/skills/   This repo's procedures (indexed in AGENTS.md)
└── AGENTS.md         The rules contract — read this before changing anything
```

## `core/` — the shared runtime

Its entry point is the **`InspectorClient`** class, which owns the connection to
an MCP server, the request/response lifecycle, and a set of state stores.

| Directory | Owns |
| --- | --- |
| `core/mcp/` | `InspectorClient`, transports, state stores, config import (`import/`), URI templates, subscription/App-elicitation protocol helpers |
| `core/mcp/node/` | Node stdio transport factory; `proxyFetch.ts` (the shared HTTPS_PROXY/NO_PROXY fetch); `fetchGuard.ts` (the OAuth destination guard every Node client and `/api/fetch` use; its browser-safe error and refusal reporting are `core/auth/fetchRefusal.ts`); `responseSizeCap.ts` and `sseLineCap.ts` (the per-server limit on one HTTP response or SSE event; the setting's range and default are `core/mcp/responseSize.ts`) |
| `core/mcp/remote/` | Browser HTTP/SSE transport + remote logger/fetch, and (under `node/`) the Hono backend it talks to |
| `core/mcp/state/` | The stores `core/react/` hooks read |
| `core/auth/` | OAuth end to end — providers, discovery, storage, endpoint overrides, scopes, revocation, mid-session recovery — split into isomorphic logic plus `browser/`, `node/` and `remote/` backends; `ema/` is Enterprise-Managed Authorization (IdP sign-in, ID-JAG exchange, resource-token minting) |
| `core/auth/node/` | Node OAuth storage + loopback callback server, **and** the `SecretStore` backends (keychain / file / memory) and their selection policy |
| `core/extension/<name>/` | Host-side adapters for MCP extensions, one directory each. `events/` owns the Events extension (SEP-3415) outright — no upstream SDK package exists for it yet, so its identifiers, schemas, subscription runners and webhook-secret handling live here. `tasks/` wraps `@modelcontextprotocol/ext-tasks` with what that package leaves to its host: the raw `rawDispatch` channel, progress routing, error identity, and task-view conversions. `skills/` keeps what `@modelcontextprotocol/client/ext/skills` leaves to an inspector: permissive entry schemas (the SDK's refuse a non-conforming entry), the per-check conformance and verification report, and `SKILL.md` frontmatter parsing; constants, limits and the directory-read schema come from the SDK. `server-card/` is the Server Cards extension (SEP-2127): `sdkShim.ts` is a temporary port of the unreleased SDK `ext/server-card` API under the SDK's own names (deleted by #3374), and the sibling modules hold what the Inspector adds — its fetch options and per-process card cache, the saved card source, and each surface's own module. Imports nothing from `InspectorClient`; host state arrives through narrow interfaces |
| `core/cli/` | Node-only surface the one-shot CLI and `mcpdo` both run on (#2461): `error-handler` (re-exporting the exit codes, `CliExitCodeError` and the error envelope from the browser-safe `exit-codes`), the method handlers and their option/format types (`handlers/`), the interactive OAuth connect flow (`cliOAuth`, `cli-oauth-navigation`, and the `--oauth-debug` wiring in `oauth-debug`), clearing and revoking stored OAuth (`clear-stored-auth`) and output helpers (`style`, `utils/awaitable-log`). One-shot-only output (`emit-result`, `consume-outcome`, `servers-write`, …) stays in `clients/cli/src` |
| `core/client/` | Install-level client config (`client.json`): browser-safe parse plus Node load/save, remote backend, secrets, runner |
| `core/json/` | JSON + parameter/argument conversion; the schema normalizations all three form builders share (nullable unions, root composition) and the tool-schema portability lint |
| `core/react/` | React hooks over the state stores — consumed by both the web and TUI React trees. Every subscription reads its snapshot **during render** via `useSyncExternalStore` (#1955); `useStoreSnapshot.ts` caches the fresh-value-per-read getters; `useValueChange.ts` is the shared during-render prop re-sync (#3148) |
| `core/node/` | Node-only helpers: version reader, host normalization/detection, browser opener (`openUrl`) |
| `core/storage/` | File I/O helpers used by the OAuth persist backends |
| `core/logging/` | Silent pino logger singleton |

`core/` is isomorphic (browser + Node) and has **no `package.json`** — it is not
published on its own. Its tests live in `clients/web/src/test/core/`, and its
browser-consumed runtime is inside the web coverage gate. **`core/cli/` is the
exception**: it is Node-only, its tests are `clients/cli/__tests__/`, and it is
gated by `clients/cli`'s coverage run instead. One part of it is browser-safe
on purpose: the `--load` engine (`handlers/load-test.ts` and the `load-*`
modules it imports, plus `exit-codes.ts`) also runs in the web client's load
panel (#2911), so it imports no `node:` builtin — the file readers live apart in
`handlers/load-files.ts`. Its coverage still comes from `clients/cli`.

## `clients/web/server/` — the Node backend

| File | Role |
| --- | --- |
| `vite-hono-plugin.ts` | Hono middleware on the Vite dev server |
| `server.ts` | Standalone Hono prod server |
| `start-vite-dev-server.ts` | In-process Vite starter for the launcher |
| `web-server-config.ts` | Env parsing, initial-config payload, startup banner |
| `sandbox-controller.ts` | The MCP Apps sandbox HTTP server |
| `app-origin-controller.ts` | The dedicated app origin for `_meta.ui.domain` |
| `inject-auth-token.ts` | Embeds the API token into served `index.html` |
| `resolve-bind-host.ts` | Bind-host policy (defaults to `127.0.0.1`; refuses a wildcard bind without the opt-in) |
| `browser-externalized-builtin-gate.ts` | Fails `vite build` on a browser-externalized Node built-in |
| `ensure-web-build.ts` | Builds `clients/web/dist` on demand for prod `--web` |
| `run-web.ts` | Programmatic `--web` entry the launcher calls (prod Hono or `--dev` Vite) |
| `vite-base-config.ts` | Vite config shared by `vite.config.ts` and the in-process dev starter |
| `import-ts-source.ts` | Resolve hook so a natively loaded `vite.config.ts` can import the backend's source |
| `node-request-bridge.ts` | Node request → Fetch `Request` for the dev plugin's `/api` bridge (HTTP/2-safe) |
| `host-allow-list.ts` | `Host`-header allow-list (DNS-rebinding defence) |
| `public-address.ts` | Public sandbox/app-origin URLs when they differ from the bind address |
| `tls.ts` | Optional HTTPS listener (`INSPECTOR_TLS_KEY_PATH` / `INSPECTOR_TLS_CERT_PATH`) |
| `health.ts` | Unauthenticated `GET /healthz` liveness probe |
| `types.ts` | The start/close handle both server runners share |

Each of these files carries a header comment explaining the *why*; read the
source rather than looking for a second copy of it here.

## Web source layout: `src/lib` vs `src/utils`

**`utils` = functions that compute; `lib` = things that instantiate, adapt, or
touch the environment.** If it does I/O or wraps a subsystem it's `lib`; if it's
a pure transform it's `utils`. Cross-directory imports point **one way,
`lib → utils`**.

The full rule, its carve-outs (domain types, diagnostic logging, type-only core
imports), and the coverage-whitelist hazard are in
[`AGENTS.md`](../../../AGENTS.md).

## Web components

Presentational ("dumb") components: they take data and callbacks as props and
contain only display logic. State comes from the `@inspector/core` hooks, wired
in near the top of the tree. Element components live in
`clients/web/src/components/elements/`, theme variants in
`clients/web/src/theme/`, each Mantine component's variants in its own file.

## Shared building blocks — check here before copying a neighbour

A new tab, screen or modal usually starts as a copy of the nearest existing
one, which is how the TUI scroll-key chain came to be in 14 components and the
`isRecord` guard in 16 modules (#3145). Before copying, look for the piece
already shared:

| Need | Use |
| --- | --- |
| "Is this a non-null, non-array object?" | `core/json/isRecord.ts` (a private copy fails `verify:source-conventions`) |
| "Is this server-supplied JSON too deep to walk?" | `core/json/jsonDepth.ts` |
| Re-sync local state when a prop changes | `core/react/useValueChange.ts` (web re-exports it from `src/hooks/`) |
| Subscribe to a `core/` state store | `core/react/useStoreSnapshot.ts` |
| The `x-mcp-remote-auth` header name and the other remote-API names | `core/mcp/remote/constants.ts` |
| Report a failed request under an `InspectorClient` prefix without hiding a server's `ProtocolError` | `core/mcp/prefixedFailure.ts` |
| TUI ↑/↓/PgUp/PgDn over an `ink-scroll-view` | `clients/tui/src/utils/scrollKeys.ts` (`scrollByKey`) |
| TUI terminal size that tracks resizes | `clients/tui/src/hooks/useTerminalDimensions.ts` |
| TUI list selection, filtering, copy keys | `clients/tui/src/hooks/{useSelectableList,useListFilter,useCopyKeys}.ts` |
| A web screen's outer layout | `clients/web/src/components/screens/screenLayout.ts` |
| A web toast's `autoClose` duration | the tiers in `clients/web/src/utils/toasts/toastDurations.ts` |
| Pretty-print an already-parsed JSON value a server controls | `clients/web/src/components/elements/JsonValueViewer/`, or `formatJsonValue` in `clients/web/src/utils/jsonFormat.ts` for a string |

When you write a helper that a second consumer could plausibly want, add it
here.

## Where to put a new file

| It is… | It goes in |
| --- | --- |
| Logic two or more clients need | `core/<area>/` |
| Browser-only React or DOM code | `clients/web/src/` |
| A pure transform used by web | `clients/web/src/utils/` |
| A stateful adapter / subsystem wrapper used by web | `clients/web/src/lib/` |
| Node-only web backend wiring | `clients/web/server/` |
| A build/verify script | `scripts/` (with a sibling `*.test.mjs` if it has pure logic) |
| A test fixture MCP server | `test-servers/src/` + a config in `test-servers/configs/` |

Test placement is a separate question with its own rules — see `/testing`.
