# Inspector V2 - Server Cards (SEP-2127)

### [Brief](README.md) | [V1 Problems](v1_problems.md) | [V2 Scope](v2_scope.md) | [V2 Tech Stack](v2_web_client.md) | [V2 UX](v2_ux.md) | [V2 Auth](v2_auth.md) | [V2 New Spec Impact](v2_new_spec_impact.md)

## Table of Contents

- [Summary](#summary)
- [Status and dependencies](#status-and-dependencies)
- [Background: what a Server Card is](#background-what-a-server-card-is)
- [Goals](#goals)
- [Non-goals](#non-goals)
- [Naming](#naming)
- [Architecture](#architecture)
  - [Core module](#core-module)
  - [Where requests run](#where-requests-run)
  - [Caching](#caching)
  - [React hooks](#react-hooks)
- [Surface 1: Import from a card or a domain (#3367)](#surface-1-import-from-a-card-or-a-domain-3367)
- [Surface 2: The connected server's card (#3368)](#surface-2-the-connected-servers-card-3368)
- [Surface 3: Hosting checks (#3369)](#surface-3-hosting-checks-3369)
- [Events: trusted `extensionsInfo` (#3370)](#events-trusted-extensionsinfo-3370)
- [TUI, CLI and mcpdo](#tui-cli-and-mcpdo)
- [Test fixtures (#3371)](#test-fixtures-3371)
- [Open questions](#open-questions)
- [Issue map](#issue-map)

## Summary

This spec designs the Inspector's support for the experimental **Server Cards**
extension ([SEP-2127](https://github.com/modelcontextprotocol/modelcontextprotocol/pull/2127),
extension identifier `io.modelcontextprotocol/server-card`), tracked by #3366.
It settles the decisions the implementation issues (#3367–#3370) depend on and
gives a wireframe for each web surface. It changes no code.

There are three web surfaces:

1. **Import:** create a server config from a card URL or from a domain's AI
   Catalog, with the card's headers and URL variables turned into form fields.
2. **The connected server's card:** show the card a connected server publishes,
   and list every place it disagrees with the live connection.
3. **Hosting checks:** a per-check report on how a server hosts its card
   (schema, status, media type, CORS, caching, ETag/304).

A fourth piece, reading Events webhook verification material from a trusted
card, shares the card view and is described in its own section.

## Status and dependencies

| Dependency                                                                                                                                              | State (2026-12-23)                             | What waits on it                                                                                            |
| ------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------- | ----------------------------------------------------------------------------------------------------------- |
| [ext-server-card](https://github.com/modelcontextprotocol/ext-server-card) (normative text: `schema.ts`, `docs/discovery.md`)                           | Experimental; v1 schema pre-release            | Everything. Re-read before each implementation issue starts                                                 |
| [typescript-sdk#2527](https://github.com/modelcontextprotocol/typescript-sdk/pull/2527) (`ext/server-card` subpaths)                                    | Open (#3407 merged into its branch)            | Nothing is blocked: #3376 ships a local shim of its API. #3374 adopts the released SDK and deletes the shim |
| [conformance#605](https://github.com/modelcontextprotocol/conformance/pull/605) (`sep-2127-server-card` scenario)                                       | Open                                           | Nothing is blocked: #3369 grades against its commit `057e2a560`. #3375 re-syncs the grading once it merges  |
| [SEP-3415](https://github.com/modelcontextprotocol/modelcontextprotocol/pull/3415) defining `extensionsInfo["io.modelcontextprotocol/events"].webhooks` | Merged 2026-11-28 (`signingKeys`, `egressIpRanges`) | Nothing is blocked: #3370 reads the entry through the shim's `trustedExtensionsInfo` |

Nothing waits on an upstream change. Everything is built now:

- **The SDK API is shimmed.** `core/extension/server-card/sdkShim.ts` is a port
  of #2527's `ext/serverCard` sources at the commit recorded in `constants.ts`'s header,
  under the SDK's exported names and signatures, so #3374 is a file delete plus
  an import swap. Nothing the Inspector adds goes in that file.
- **The hosting checks are graded against a pinned commit** of conformance#605,
  recorded in `checks.ts`. Each grade there is marked as either a requirement of
  `docs/discovery.md` or a grading choice taken from #605; only the second kind
  can drift, and #3375 re-syncs them when #605 merges.

If the SDK API changes before release, #3374 updates this spec along with the
code.

## Background: what a Server Card is

A Server Card is a static JSON document (media type
`application/mcp-server-card+json`) that describes one **remote** MCP server
well enough to connect to it before any protocol exchange:

- **Identity:** `name` (reverse-DNS, `com.example/weather`), `version`,
  `description`, and optionally `title`, `icons`, `repository` and `websiteUrl`.
- **`remotes[]`:** each has a `type` (`streamable-http` | `sse`), a `url` that
  may contain `{var}` templates, `headers` and `variables` (each an input with
  `isRequired`, `isSecret`, `default`, `placeholder`, `choices`, `value`),
  `supportedProtocolVersions`, and `extensionsInfo`.
- **It does not list** tools, resources or prompts, and carries no local
  install metadata. Those stay in runtime listing and in the Registry's
  `server.json`.

There are two ways to find one:

- **By URL.** The reserved location is `GET <streamable-http-url>/server-card`
  (so `https://host/mcp` → `https://host/mcp/server-card`), but a card may live
  at any URL.
- **By domain.** `https://{domain}/.well-known/ai-catalog.json` is an AI Catalog
  whose entries of type `application/mcp-server-card+json` carry either a card
  `url` or the card inline as `data`. A catalog may list cards hosted on other
  domains.

The rules that shape a client:

- **A card is advisory.** Clients SHOULD check it against the live connection
  and prefer the runtime value where the two disagree, and MUST NOT use it for
  security decisions that the live connection is the source of truth for.
- **`extensionsInfo` is the exception.** It may be used for a security decision,
  but only when the card was fetched over HTTPS from the same origin as that
  remote's (substituted) URL, without a cross-origin redirect. Inline catalog
  entries never qualify.
- **An entry in `extensionsInfo` says nothing about support.** Support is
  negotiated through `capabilities.extensions` in `server/discover`.
- **Hosts** MUST send permissive CORS headers and SHOULD send
  `Cache-Control: public, max-age=3600` and an `ETag`. Clients SHOULD revalidate
  with `If-None-Match` and not poll.
- **Discovery guidance:** never auto-connect a discovered server, de-duplicate on
  remote URL rather than on name or catalog identifier, and show the user both
  the listing domain and the hosting domain.

## Goals

- Import a working server config from a card URL, a domain, or a pasted card,
  without the user hand-copying headers or filling `{var}` templates.
- Show where a server's card disagrees with what the server actually does. This
  is the Inspector's job applied to a new document.
- Give server authors a report on how they host the card, using the same checks
  conformance#605 grades.
- Keep the security rules visible: an untrusted `extensionsInfo` value is shown
  as untrusted and never used.

## Non-goals

- **Background domain discovery.** The Inspector never probes domains on its
  own. Every fetch starts with the user typing a URL or a domain, or opening a
  surface for a server they already connected to.
- **Hosting a card for the Inspector itself.** The Inspector is a client.
- **Registry browsing or search.** Out of scope here, as it was in #1435.
- **Becoming a conformance runner.** The hosting checks follow conformance#605,
  but the conformance repo stays the authority on grading.

## Naming

"Server card" already names `ServerCard`, the server list's card component
(`clients/web/src/components/groups/ServerCard/`). The two must never be
confused in code or in the UI.

| Where                               | Name                                                                                                                                                             |
| ----------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| UI copy, first mention on a surface | **Server Card (SEP-2127)** in the TUI and the CLI help. The web's titles (the import dialog, the Connection Info pleat) are plain **Server Card** (#3398)           |
| UI copy, after that                 | **Server Card**, always capitalized                                                                                                                              |
| `core/` namespace                   | `core/extension/server-card/`                                                                                                                                    |
| Types and hooks                     | always qualified: `ServerCardDocument`, `ServerCardCheck`, `useServerCardDocument`. Never a bare `ServerCard` or `ServerCardProps`, which are the UI component's |
| Web components                      | `CardImportPanel`, `ServerCardSection`, `CardChecksReport`                                                                                                       |

The existing component keeps its name. Renaming it would touch every server list
test and story for no gain.

## Architecture

### Core module

`core/extension/server-card/` holds everything the clients share, following the
`core/extension/<name>/` convention (`skills/`, `events/`, `tasks/`). It builds on
the SDK's `ext/server-card` client API, shimmed locally until the SDK ships it
(see [Status and dependencies](#status-and-dependencies)). #3376 lands the
first four files; each feature issue adds its own:

| File                | Owns                                                                                                                                                                                                                                                                                                                                                            |
| ------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `constants.ts`      | Media types, reserved suffix, well-known catalog path, v1 `$schema` URL; its header records the upstream commits the shim follows (#3376)                                                                                                                                                                                                                       |
| `sdkShim.ts`        | The SDK API, ported: card and catalog schemas, `ServerCardError`, `fetchServerCard`, `fetchAICatalog`, `getAICatalogUrl`, `discoverServerCards`, `requiredRemoteInputs`, `resolveRemote`, `reconcileServerCard`, `trustedExtensionsInfo`. Deleted by #3374 (#3376)                                                                                              |
| `fetchCard.ts`      | `inspectorDiscoveryOptions` (the Inspector's fetch and options, below), the per-process card and catalog cache (`serverCardCache`, see [Caching](#caching)), and `NO_CARD_STATUSES` (#3376)                                                                                                                                                                     |
| `source.ts`         | `ServerCardSource`, the card source saved on a server's settings, its guard, and `reservedServerCardUrl` (`<endpoint>/server-card`) (#3376)                                                                                                                                                                                                                     |
| `importCard.ts`     | Card remote → `MCPServerConfig`, using `requiredRemoteInputs` and `resolveRemote`                                                                                                                                                                                                                                                                               |
| `reconcile.ts`      | `reconcileServerCard` against the live session, plus the transport and protocol-version comparisons the SDK leaves to the caller                                                                                                                                                                                                                                |
| `checks.ts`         | The hosting checks: a structured finding list, like `core/extension/skills/conformance.ts`                                                                                                                                                                                                                                                                      |
| `extensionsInfo.ts` | Two separate reads. **Display:** every raw `extensionsInfo` entry with its provenance and trust verdict (trusted, or the reason it is not), so untrusted and inline entries can still be listed. **Use:** only through `trustedExtensionsInfo`, which returns nothing for an untrusted card; this is the only path any consumer that acts on the value may call |
| `serverCardDocument.ts` | The connected server's card as a state store (`ServerCardDocument`, one per client): looks the card up from the saved source or the reserved location, and holds its reconciliation and `extensionsInfo` verdicts (#3368) |
| `display.ts` | The copy the web section and the TUI block share: lookup, provenance, "no card" and field labels (#3368) |

**The saved card source** is the `serverCard` field of a server's settings
(`InspectorServerSettings.serverCard`, `serverCard` in `mcp.json`):
`{ kind: "url", cardUrl }`, or `{ kind: "inline", catalogUrl, identifier }` for a
card embedded in a catalog. #3367 writes it on import and #3368 reads it. A
value of any other shape is dropped on read and refused by the settings route.

**Hand-off points between the feature issues.** #3367, #3368 and #3369 are
built in parallel, so each UI entry point that one surface offers into another
is an optional prop, rendered only when supplied:

- #3368's card section renders **Run hosting checks** when given an
  `onRunHostingChecks` callback.
- #3367's step 1 turns its **Fetch** button into a **Fetch / Check** split
  button when given an `onCheckCard` callback (#3398). The main part, and
  Enter in the field, run the selected action; the arrow chooses which one.

#3369 supplies both, where the modals are composed. Neither surface imports the
other's components.

The existing `server.json` parser (`core/mcp/import/serverJson.ts`) stays where
it is. It gains one thing: its remote handling uses the same input mapping as
`importCard.ts`, so a registry `server.json` remote also gets its `headers` and
required `variables` as form fields (today it drops headers and fills variables
only from `default`).

### Where requests run

| Client          | Card, catalog and check requests                                                                                                                                                                                              |
| --------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Web             | Through the backend's existing `/api/fetch` relay (`createRemoteFetch`), never straight from the browser. The one exception is the browser probe in the hosting checks, which only means something from a real browser origin |
| CLI, mcpdo, TUI | Directly, through the same guarded fetch OAuth discovery uses (`core/mcp/node/fetchGuard.ts`)                                                                                                                                 |

**SDK options.** The SDK fetchers block private, loopback and link-local hosts
by default (with `localhost`, `127.0.0.1` and `[::1]` exempt) and refuse plain
HTTP. The Inspector exists to test servers on a laptop or a LAN, so it passes:

- `allowPrivateHosts: true` and `allowHttp: true`, while keeping our own guard,
  which still refuses link-local and cloud-metadata addresses (#2749)
- `fetch`: our guarded fetch (Node) or `createRemoteFetch` (web), so refusals
  surface through `withFetchRefusalReporting` the way OAuth discovery's do
- the SDK's response-size cap and redirect bound, unchanged

Plain HTTP and private hosts are allowed but **never silently**: the trust rules
still apply (HTTP is never a trusted origin for `extensionsInfo`), and the
hosting checks report HTTP as a warning.

Every card and catalog request appears in the **Network** tab like any other
fetch, under its own `discovery` category (`InspectorClient.getServerCardFetch`,
#3368), so a user can see the exact request and response.

### Caching

One cache per client process (`serverCardCache` in `fetchCard.ts`), keyed by
URL, holding the body, `etag`, `cacheControl` and fetch time. A fresh entry (within `max-age`) is reused; a
stale one is revalidated with `If-None-Match`. Misses (no catalog, no card) are
cached too, for five minutes (`MISS_TTL_MS`), so reopening a surface for a
server without a card does not re-probe it. A card endpoint's "no card" is any
of 400, 404, 405, 406 or 410 (`NO_CARD_STATUSES`, as conformance#605 grades it);
a catalog's is 404 or 410. Transport and validation errors are not cached, and
concurrent loads of one URL share a request. Nothing polls: a fetch happens when a surface opens or
the user presses **Refresh**, and **Refresh** always revalidates. The cache is
in-memory only. A card is public metadata, but persisting it would add a store
for no user-visible benefit.

Every request a load makes must finish, body included, within 10 seconds
(`DISCOVERY_REQUEST_TIMEOUT_MS`, the same bound the hosting checks use per
request), or the load fails with a `network-error` and nothing is cached
(#3388). A response whose `Content-Type` is not a card (or catalog) or JSON is
refused from its headers, before its body is read, so an MCP endpoint answering
the `/server-card` probe with an SSE stream fails at once as "not a card"
instead of holding the load open.

### React hooks

In `core/react/`, following its rules (read during render with
`useStoreSnapshot`, store as the source of truth):

- `useServerCardDocument(store)`: the connected server's card state, read from
  the `ServerCardDocument` store the client's owner creates —
  `idle | loading | none | found | error` — with the card, its source, the trust
  verdict and the reconcile mismatches.
- `useServerCardChecks(target)`: the latest hosting-check run for a URL or
  domain, and whether one is running.

The import flow is a modal with its own local state and needs no shared hook.

## Surface 1: Import from a card or a domain (#3367)

### Entry point

The **Add Servers** menu (`ServerAddMenu`) gains one item. The existing registry
import keeps its item and also accepts a pasted card, since a card is a valid
input to the same panel.

```
┌─────────────────────────────────┐
│ [Add Servers ▼]                 │
├─────────────────────────────────┤
│ Add manually…                   │
│ Import from client config…      │
│ Import from registry config…    │
│ Import from Server Card…        │  ← new
└─────────────────────────────────┘
```

### Step 1: Where is the card?

One input field. The Inspector decides from what was typed:

- A URL is fetched as a card. If the response is not a card but the URL looks
  like an MCP endpoint (no `/server-card` suffix), the reserved location
  `<url>/server-card` is tried once, and the result says which URL answered.
- A bare host name (`example.com`) is treated as a domain, and its AI Catalog
  is fetched.

```
┌─────────────────────────────────────────────────────────────────────────────┐
│ Import from Server Card                                                 [×] │
├─────────────────────────────────────────────────────────────────────────────┤
│                                                                             │
│ Card URL, MCP server URL, or domain                                         │
│ ┌─────────────────────────────────────────────────────────┐ ┌─────────────┐ │
│ │ https://weather.example.com/mcp                         │ │ Fetch │ ▾  │ │
│ └─────────────────────────────────────────────────────────┘ └─────────────┘ │
│ A domain is looked up at /.well-known/ai-catalog.json. An MCP server URL    │
│ is looked up at <url>/server-card.                                          │
│                                                                             │
│ Have the JSON already? Paste it in Import from registry config.             │
│                                                                             │
└─────────────────────────────────────────────────────────────────────────────┘
```

With **Check** selected on the split button, the field asks for what the
hosting checks accept instead (#3400). Check takes any URL as the card or
catalog itself and never probes `<url>/server-card`, so the label reads
"Card URL, catalog URL, or domain", the placeholder is a card URL
(`https://example.com/mcp/server-card`), and the hint says a URL is checked as
the card or catalog it points to, so give the card's URL, not the MCP server's.

### Step 2 (domain only): Pick a server from the catalog

Shown only when the input was a domain. One row per card entry, de-duplicated on
remote URL. Each row shows where the listing came from and where traffic would
go. The two differ when a catalog lists a server hosted elsewhere, and the user
needs to see that before choosing.

```
┌─────────────────────────────────────────────────────────────────────────────┐
│ Import from Server Card                                                 [×] │
├─────────────────────────────────────────────────────────────────────────────┤
│ ← acme.com · AI Catalog · 3 Server Cards                          [Refresh] │
│                                                                             │
│ ( ) Code Review                                       v2.4.0                │
│     Reviews pull requests against your style guide                          │
│     Listed by acme.com · Hosted by acme.com                                 │
│                                                                             │
│ (•) Docs Search                                       v1.1.0                │
│     Full-text search over Acme product documentation                        │
│     Listed by acme.com · Hosted by mcp-host-saas.com            [!] other   │
│                                                                     domain  │
│                                                                             │
│ ( ) CI/CD                                             —                     │
│     [✗] Card could not be fetched: 404 Not Found                            │
│     Listed by acme.com · Hosted by acme.com                                 │
│                                                                             │
│                                                              [ Continue → ] │
└─────────────────────────────────────────────────────────────────────────────┘
```

- An entry whose card fails to fetch or validate stays in the list, disabled,
  with the reason. A server author debugging their catalog needs to see it.
- Nothing connects from this screen. **Continue** only moves to step 3.

### Step 3: Configure the remote

This reuses the registry import panel's (`ImportServerJsonPanel`) validation
list, launch preview and input fields, laid out as one accordion (#3398). The
pleats follow the order a user works through them, and each header carries a
short summary of what it holds:
1. Validation, with counts.
2. Remote, only when the card offers more than one.
3. URL variables and headers.
4. What will be saved.
5. Server name: closed, but its header names the server.
6. Card JSON: closed, kept for reference.

```
┌─────────────────────────────────────────────────────────────────────────────┐
│ Import from Server Card                                                 [×] │
├─────────────────────────────────────────────────────────────────────────────┤
│ ← Docs Search · from https://mcp-host-saas.com/acme/docs/server-card        │
│                                                                             │
│ ▾ Validation   1 warning, 1 passed                                          │
│     ✓ Valid Server Card (v1 schema)                                         │
│     ⚠ Served as application/json, not application/mcp-server-card+json      │
│ ▾ Remote   2 offered                                                        │
│     (•) streamable-http  https://mcp-host-saas.com/acme/{region}/mcp        │
│     ( ) sse              https://mcp-host-saas.com/acme/{region}/sse        │
│ ▾ URL variables and headers                                                 │
│     URL Variables:                                                          │
│     region *                                                                │
│     ┌───────────────────────────────────────────────────────────────────┐   │
│     │ us-east                                                         ▼ │   │
│     └───────────────────────────────────────────────────────────────────┘   │
│     Data residency region  (choices: us-east, eu-west)                      │
│     Headers:                                                                │
│     X-Acme-Tenant *                                                         │
│     ┌───────────────────────────────────────────────────────────────────┐   │
│     │ e.g. acme-prod                                                    │   │
│     └───────────────────────────────────────────────────────────────────┘   │
│     X-Api-Key *  (secret)                                                   │
│     ┌───────────────────────────────────────────────────────────────┬───┐   │
│     │ ••••••••••••                                                  │ ◉ │   │
│     └───────────────────────────────────────────────────────────────┴───┘   │
│     X-Client: inspector   (fixed by the card)                               │
│ ▾ What will be saved                                                        │
│     Review this before adding: the URL and headers below are exactly what   │
│     will be saved and sent.                                                 │
│     ┌───────────────────────────────────────────────────────────────────┐   │
│     │ https://mcp-host-saas.com/acme/us-east/mcp                        │   │
│     └───────────────────────────────────────────────────────────────────┘   │
│     Headers set: X-Acme-Tenant, X-Api-Key (masked), X-Client                │
│ ▸ Server name   docs-search                                                 │
│ ▸ Card JSON                                                                 │
│                                                                             │
│                                                              [ Add Server ] │
└─────────────────────────────────────────────────────────────────────────────┘
```

Mapping from the card's input fields to the form:

| Card input                      | Form                                                                                             |
| ------------------------------- | ------------------------------------------------------------------------------------------------ |
| `isRequired: true`              | `*` after the label; **Add Server** stays disabled until it is filled                            |
| `isSecret: true`                | `PasswordInput` with a reveal toggle; masked in the preview                                      |
| `choices`                       | `Select` restricted to them                                                                      |
| `default`                       | Pre-filled                                                                                       |
| `placeholder`                   | Placeholder text                                                                                 |
| `value` (fixed)                 | Shown as read-only text, not a field; its own `{var}` references are filled from its `variables` |
| `description`                   | Help text under the field                                                                        |
| `format: "number" \| "boolean"` | `NumberInput` / `Switch`, converted to the string forms the spec names                           |
| `format: "filepath"`            | Plain text field. A remote header has no file to read, so this is shown as a validation warning  |

A fixed variable is listed under the section that uses it (#3401). A header's
own `variables` entry goes under **Headers**. A remote-level variable goes under
**URL Variables** when the URL references it, and under **Headers** when only
a header template does. The pleat's title names only the sections present, so
a remote whose URL has no variables, with `Authorization: Bearer {token}` and a
fixed `token`, gets the title "Headers".

The saved config is an ordinary `streamable-http` or `sse` server with `url` and
`headers`. Nothing about the card is stored with it except, in the server's
settings, a **card source**, so surface 2 can revisit the same card instead of
guessing. The card source takes one of two forms:

- `{ kind: "url", cardUrl }` for a card fetched from its own URL
- `{ kind: "inline", catalogUrl, identifier }` for a card embedded in an AI
  Catalog entry. Such a card has no URL of its own (the SDK leaves `cardUrl`
  undefined), so surface 2 re-fetches the catalog and reads the entry with that
  identifier. An inline card is always untrusted for `extensionsInfo`.

### Error and empty states

All shown in place of step 2 or 3's body, with **Back** and **Retry**:

| Condition                                                | Message                                                                                                        |
| -------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------- |
| Domain has no catalog (400/404/405/406/410)              | "No AI Catalog at https://acme.com/.well-known/ai-catalog.json. Try the server's card URL or MCP URL instead." |
| Catalog has no card entries                              | "The AI Catalog at … lists no Server Cards."                                                                   |
| URL is not a card, and `<url>/server-card` is not either | "No Server Card at … or at …/server-card." with the status of each                                             |
| Card fails schema validation                             | Step 3 is shown with the errors in the Validation pleat and **Add Server** disabled                            |
| Destination refused by the fetch guard                   | The refusal message, as OAuth discovery shows it                                                               |
| Timeout or network error                                 | The error, plus a link to the request in the Network tab                                                       |

## Surface 2: The connected server's card (#3368)

### Placement

A **Server Card** section in the **Connection Info** modal
(`ConnectionInfoContent`), after **Discovery**. That modal already shows the live
values a card is compared with (server implementation, supported versions,
extensions), so the comparison sits next to the things it compares. It gets no
tab of its own: a card is a few lines of metadata, and the tab bar is already
ten tabs wide.

It appears only for `streamable-http` and `sse` connections. The card is fetched
when the modal opens, from the card source saved at import if there is one (a
card URL, or a catalog URL plus entry identifier for an inline card), otherwise
from `<connected-url>/server-card`. The source line names which. Opening the
modal again reuses the cache.

### Found

```
┌─────────────────────────────────────────────────────────────────────────────┐
│ Connection Info                                                         [×] │
├─────────────────────────────────────────────────────────────────────────────┤
│ ▸ Server Implementation · ▸ Connection Activity · ▸ Discovery               │
│ ▾ Server Card                                                               │
│ [Run hosting checks] [Refresh]                                              │
│ ⚠ 2 differences from the live connection (the live value is authoritative): │
│ ┌──────────────────┬─────────────────────────┬────────────────────────────┐ │
│ │ Field            │ Card says               │ Server says (live)         │ │
│ ├──────────────────┼─────────────────────────┼────────────────────────────┤ │
│ │ version          │ 1.0.0                   │ 1.2.0                      │ │
│ │ protocol version │ 2026-07-28, 2025-11-25  │ negotiated 2025-06-18,     │ │
│ │                  │                         │ not in the card's list     │ │
│ └──────────────────┴─────────────────────────┴────────────────────────────┘ │
│                                                                             │
│ Source       https://weather.example.com/mcp/server-card                    │
│              Same origin · HTTPS · fetched 2 min ago · ETag "a1b2"          │
│ Name         com.example/weather                                            │
│ Title        Weather                                                        │
│ Version      1.0.0                                                          │
│ Remotes      streamable-http  https://weather.example.com/mcp               │
│              protocol versions: 2026-07-28, 2025-11-25                      │
│ Extensions   io.modelcontextprotocol/events   [Trusted]  [View]             │
│ info                                                                        │
│                                                                             │
│ ▸ Card JSON                                                                 │
└─────────────────────────────────────────────────────────────────────────────┘
```

- **Layout (#3398):** the agreement with the live connection comes first,
  because it is what a reader opens the section for. The card's fields follow
  as a label/value table with a narrow, fixed label column, so long values (the
  source URL, the ETag, remotes) get most of the modal's width and wrap inside
  it. **Card JSON** is a closed accordion pleat, the same disclosure the import
  uses.
- **Which fields are compared:** `name` and `version` against `serverInfo`, but
  only when the server reported it. A modern server may omit `serverInfo`, and
  the modal then shows a fallback name (`serverInfoReported` is false in
  `ConnectionInfoContent`). The fallback is not live data, so those comparisons
  are skipped and listed as "not reported by the server". Then the
  card's `title`, `description` and `icons` against the live ones where the
  server reports them; `supportedProtocolVersions` against `server/discover`'s
  `supportedVersions` (modern) or the negotiated version (legacy); and the
  remote's `type` against the connected transport. The matching remote is the
  one whose substituted URL equals the connected URL. If none matches, that is
  shown as its own difference.
- **No differences** replaces the warning with "✓ Card matches the live
  connection".
- **Card JSON** opens the card in the read-only JSON viewer (`ContentViewer`).
- **Extensions info** lists each `extensionsInfo` key with a trust badge (see the
  [Events section](#events-trusted-extensionsinfo-3370)). **View** shows the
  entry's JSON.

### Not found, and errors

```
│ ▾ Server Card                                                               │
│ [Refresh]                                                                   │
│ This server doesn't publish a Server Card at                                │
│ https://weather.example.com/mcp/server-card (404).                          │
│ A card is optional. Learn more ↗                                            │
```

- **Not offered** (400/404/405/406/410) is a neutral state, never a warning.
  Most servers will be in it.
- **A card reached through a cross-origin redirect** is still shown, because a
  card is advisory, but its source line names every origin the fetch passed
  through ("Redirected: https://a.example → https://b.example"), and every
  `extensionsInfo` entry on it is marked **[Untrusted]** and never used. The
  hosting checks still grade the redirect as a failure. The line reads off the
  hops the cache records, so it is just as exact for plain HTTP, where trust
  is never granted: an HTTP card that stayed put says "Same origin", and one
  that left and came back says so too (#3383).
- **Any other status, or an invalid card**, shows as an error, with a pointer to
  **Run hosting checks** for the details.

## Surface 3: Hosting checks (#3369)

### Placement

A modal, opened from **Run hosting checks** in the Connection Info card section.
It can also be opened without a connection, from **Check** on the import
modal's step 1 Fetch / Check split button, because a server author may want to check a
card before anything connects. The report is a structured finding list produced
by `core/extension/server-card/checks.ts`, so the CLI can print the same list
(see [TUI, CLI and mcpdo](#tui-cli-and-mcpdo)).

```
┌─────────────────────────────────────────────────────────────────────────────┐
│ Server Card Hosting Checks                                              [×] │
├─────────────────────────────────────────────────────────────────────────────┤
│ https://weather.example.com/mcp/server-card                       [Re-run]  │
│ ┌─────────────────────────────────────────────────────────────────────────┐ │
│ │ ▾ Checks   12 passed · 1 warning · 2 failed · 1 skipped                 │ │
│ │   Card                                                                  │ │
│ │   ✓ Reachable          200 OK on a plain GET, no Origin header          │ │
│ │   ✓ Schema             Valid against the v1 Server Card schema          │ │
│ │   ⚠ Media type         Content-Type is application/json; expected       │ │
│ │                        application/mcp-server-card+json                 │ │
│ │   ✓ HTTPS              Served over HTTPS                                │ │
│ │                                                                         │ │
│ │   CORS preflight (OPTIONS, Origin: https://inspector.invalid)           │ │
│ │   ✓ Status             204 No Content                                   │ │
│ │   ✓ Allow-Origin       *                                                │ │
│ │   ✓ Allow-Methods      GET                                              │ │
│ │   ✓ Allow-Headers      Content-Type, If-None-Match (both requested)     │ │
│ │                                                                         │ │
│ │   CORS on GET (Origin: https://inspector.invalid)                       │ │
│ │   ✓ Allow-Origin       *                                                │ │
│ │   ✗ Expose-Headers     Missing ETag, so browser clients can't revalidate│ │
│ │                                                                         │ │
│ │   CORS (this browser)                                                   │ │
│ │   ✓ Readable           The card is readable from http://localhost:6274  │ │
│ │   ✗ ETag visible       The server sent an ETag, but this page can't     │ │
│ │                        read it                                          │ │
│ │                                                                         │ │
│ │   Caching                                                               │ │
│ │   ✓ Cache-Control      public, max-age=3600                             │ │
│ │   ✓ ETag               "a1b2c3"                                         │ │
│ │   ✓ 304 on revalidate  If-None-Match: "a1b2c3" → 304 Not Modified       │ │
│ │                                                                         │ │
│ │   Consistency (needs a connection)                                      │ │
│ │   – Skipped            Connect to compare the card with the live server │ │
│ └─────────────────────────────────────────────────────────────────────────┘ │
│ ▸ Requests   4 sent                                                         │
└─────────────────────────────────────────────────────────────────────────────┘
```

Everything below the target is one accordion (#3398): the checks sit in a pleat
whose header carries the summary, open by default; a catalog run adds one
closed pleat per entry; and **Requests** is a closed pleat listing every
request the run made.

**The checks**, following conformance#605's grading:

| Group                    | Check                                              | Pass                                                                                                                                                                                                                                                                                                     | Fail / warn                                                                                                                                |
| ------------------------ | -------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------ |
| Card                     | Reachable                                          | 2xx on a plain GET without `Origin`; same-origin redirects followed (up to 3)                                                                                                                                                                                                                            | 400/404/405/406/410 → every other check **skipped** ("no card offered"); any other status, a cross-origin redirect or no answer → **fail** |
| Card                     | Schema                                             | Valid against the v1 `$schema`                                                                                                                                                                                                                                                                           | Errors listed (fail)                                                                                                                       |
| Card                     | Media type                                         | Response `Content-Type` is `application/mcp-server-card+json` when requested with that `Accept`                                                                                                                                                                                                          | Warn                                                                                                                                       |
| Card                     | HTTPS                                              | HTTPS                                                                                                                                                                                                                                                                                                    | HTTP → warn ("local development only")                                                                                                     |
| CORS preflight (backend) | Status, Allow-Origin, Allow-Methods, Allow-Headers | An `OPTIONS` request with `Origin`, `Access-Control-Request-Method: GET` and `Access-Control-Request-Headers: content-type, if-none-match` (both, as conformance#605 sends, since a handler may echo back only the headers requested) gets a 2xx and the spec's `Allow-*` values                         | Fail, naming what is missing                                                                                                               |
| CORS on GET (backend)    | Allow-Origin, Expose-Headers                       | A `GET` with an `Origin` header gets a 2xx with `Access-Control-Allow-Origin: *` on every response of its redirect chain (only the preflight may echo the origin instead), and an `Access-Control-Expose-Headers` whose comma-separated tokens include `ETag` (case-insensitive) or `*`. The wildcard exposes every header to a credential-free fetch, which a card fetch is, and conformance#605 accepts it | Fail, naming what is missing                                                                                                               |
| CORS (browser)           | Readable                                           | A real `fetch` from the Inspector page reads the body                                                                                                                                                                                                                                                    | Fail with the browser's error. **Web only**                                                                                                |
| CORS (browser)           | ETag visible                                       | Checked only when the backend's GET received an `ETag`: the page can read it too                                                                                                                                                                                                                         | Fail. With no `ETag` at all this row is skipped and the Caching group's ETag warning covers it. **Web only**                               |
| Caching                  | Cache-Control                                      | `public` and `max-age=3600`                                                                                                                                                                                                                                                                              | Warn, naming the actual value                                                                                                              |
| Caching                  | ETag                                               | Present                                                                                                                                                                                                                                                                                                  | Warn                                                                                                                                       |
| Caching                  | 304                                                | `If-None-Match` with the returned ETag → 304                                                                                                                                                                                                                                                             | Warn                                                                                                                                       |
| Consistency              | The surface 2 comparisons                          | No differences                                                                                                                                                                                                                                                                                           | Warn per difference. Skipped without a connection                                                                                          |

**Why CORS is checked twice:** the backend probes (the preflight and the GET,
graded separately because `Allow-Methods` and `Allow-Headers` belong to the
preflight response) can read every header and say exactly what is wrong, but
only a browser enforces CORS, so the browser probe is the ground truth. A CLI run has only the first. The browser probe is the one
request in this design that does not go through `/api/fetch`.

**Domain targets:** when the target is a domain, the same Card, CORS and Caching
groups run against `/.well-known/ai-catalog.json` (media type
`application/ai-catalog+json`), followed by one collapsed group per card entry.

**Requests** lists every request the run made, each linking to its Network tab
entry.

## Events: trusted `extensionsInfo` (#3370)

SEP-3415 ("Webhook security") gives webhook receivers the server's **ed25519
signing keys (a JWK set, `signingKeys`)** and optional **egress IP ranges
(`egressIpRanges`)** at
`remotes[].extensionsInfo["io.modelcontextprotocol/events"].webhooks`, for an
optional `v1a,` signature sent alongside the `v1,` HMAC over the
client-generated `whsec_` secret. #3370 implements it in
`core/extension/events/serverIdentity.ts` (reading and checking the entry) and
the backend receiver (`core/mcp/remote/node/webhookReceiver.ts`, checking
`v1a,`). The HMAC stays the authority: a `v1a,` result is reported per
delivery (verified, failed, absent, or no trusted keys) and never refuses one.
Egress ranges are shown and not enforced.

- Displaying an entry and using it are separate reads (see
  [Core module](#core-module)). The card section lists every raw entry, including
  ones from untrusted and inline cards. Anything that acts on a value, such as the
  webhook receiver, reads it only through `trustedExtensionsInfo`. Each listed
  entry gets one of two badges:
  - **[Trusted]**: the card came over HTTPS from the remote URL's own origin,
    with no cross-origin redirect.
  - **[Untrusted]**, with the reason: "HTTP", "card hosted on another origin",
    "redirected from another origin" or "inline catalog entry".
- An untrusted value is shown for information and is never passed to the
  webhook receiver.
- The webhook subscribe form shows the trusted card's keys (by `kid`) and
  egress ranges, or why the entry is not used; each webhook occurrence in the
  log carries a `v1a` badge. A Standard Webhooks `v1a,` signature names no key,
  so the badge reports the outcome against the trusted card's keys rather than
  which one matched.
- Whether the server supports Events is still decided by negotiated
  capabilities. A card entry never enables or hides the Events tab.

```
│ Extensions   io.modelcontextprotocol/events   [Untrusted]  [View]           │
│ info         Card hosted on cards.example.net, not weather.example.com.     │
│              Its verification keys won't be used.                           │
```

## TUI, CLI and mcpdo

The core module is shared, so these are thin. None is in #3367–#3369's scope.
Each is a follow-up issue filed once the web surfaces land.

| Client | Proposal                                                                                                                                                                                                                                                                                                                                                                 |
| ------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| CLI    | `--server-card <url>` resolves a card into the connection, and errors on a missing required input, naming every one (the SDK's `missing-input` error carries them all). Inputs come from `--header` and a new `--card-var name=value`. A `server-card/check <url-or-domain>` method prints the hosting-check findings and exits non-zero on any failure, like `--strict` |
| mcpdo  | The same flag on `connect`, and a `card` command that prints the connected server's card and its differences                                                                                                                                                                                                                                                             |
| TUI    | A **Server Card** block in the Info tab (`InfoTab.tsx`) with the source, trust and differences, matching surface 2. The TUI has no Add Server flow, so no import                                                                                                                                                                                                         |

Discovery by domain stays web-only to begin with. It needs a picker, and a
terminal flag would have to pick for the user.

## Test fixtures (#3371)

`test-servers/` gains a card option on its streamable-HTTP configs, built with
the SDK's `buildServerCard` / `serverCardResponse` / `aiCatalogResponse`, plus
showcase configs for:

- a valid card: templated URL with `choices`, a required secret header, a fixed
  `value` header, `supportedProtocolVersions`, an `extensionsInfo` entry
- an AI Catalog with one entry by URL, one inline, and one pointing at a missing
  card
- broken variants, one per check: invalid schema, wrong media type, missing
  `Expose-Headers: ETag`, no ETag, no 304, a card whose `version` disagrees
  with `serverInfo`, a cross-origin redirect, and a card on a second origin
  (for the untrusted badge)

Every surface above is testable and demoable against these without an external
host.

## Open questions

1. **Secret headers' storage.** A card's `isSecret` header is saved in the
   server's `headers` like a hand-entered one: in plain text in `mcp.json`, and
   masked in the Network tab only if its name matches `core/mcp/sensitiveNames.ts`.
   A secret named `X-Acme-Tenant` would not be masked. Should the server's
   settings remember card-declared secret names so every masker treats them as
   sensitive? That would be a change to the masking module, and is better
   decided in #3367 than here.
2. **The fallback probe in step 1.** Trying `<url>/server-card` after an MCP URL
   fails as a card is a guess the spec says clients "never need" to make, since
   a catalog gives the URL. It is the reserved location, though, and saves the
   user typing it. Keep it, but label it in the result? (This spec assumes yes.)
3. **Placement of Run hosting checks.** If server authors use it heavily, it may
   deserve a place outside Connection Info. Revisit after #3369 ships.
4. **SDK API drift.** If #2527 changes before release, the module table above
   follows the SDK names.

## Issue map

| Issue        | Covers                                                 | Sections                                                                                                       |
| ------------ | ------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------- |
| #3366        | Parent                                                 | All                                                                                                            |
| #3372        | This spec                                              | All                                                                                                            |
| #3376        | Shared core module and SDK shim                        | [Status and dependencies](#status-and-dependencies), [Architecture](#architecture), [Caching](#caching)        |
| #3367        | Import                                                 | [Surface 1](#surface-1-import-from-a-card-or-a-domain-3367), [Architecture](#architecture), open questions 1–2 |
| #3368        | The connected server's card                            | [Surface 2](#surface-2-the-connected-servers-card-3368), [Caching](#caching)                                   |
| #3369        | Hosting checks                                         | [Surface 3](#surface-3-hosting-checks-3369)                                                                    |
| #3370        | Events `extensionsInfo`                                | [Events](#events-trusted-extensionsinfo-3370)                                                                  |
| #3371        | Test fixtures                                          | [Test fixtures](#test-fixtures-3371)                                                                           |
| #3374        | Adopt the released SDK, delete the shim                | [Status and dependencies](#status-and-dependencies)                                                            |
| #3375        | Re-sync the hosting-check grading with conformance#605 | [Surface 3](#surface-3-hosting-checks-3369)                                                                    |
| (follow-ups) | TUI, CLI, mcpdo                                        | [TUI, CLI and mcpdo](#tui-cli-and-mcpdo)                                                                       |
