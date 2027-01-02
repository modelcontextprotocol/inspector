# Inspector Roadmap: January to June 2027

The plan for the Inspector client family (Web, CLI, TUI and mcpdo) for the first half of
2027. It is built around one external date: the next MCP specification release, targeted
for **2027-03-30**.

**Owner:** [Inspector V2 WG](https://modelcontextprotocol.io/community/working-groups/inspector-v2)
**Status:** Draft for WG review
**Upstream state read on:** 2027-01-02

It replaces the
[August 2026 to February 2027 roadmap](https://github.com/modelcontextprotocol/inspector/blob/13cbb1a27/docs/inspector-roadmap-2026-h2.md).
This document sets direction. Each work item still gets its own issue, and its milestone
there is what commits us to it.

## Contents

- [The March specification release](#the-march-specification-release)
- [Extension support](#extension-support)
- [Gaps to close](#gaps-to-close)
- [Plan](#plan)
- [Waiting on upstream](#waiting-on-upstream)
- [What we are not doing](#what-we-are-not-doing)
- [Open questions](#open-questions)
- [What became of the last roadmap](#what-became-of-the-last-roadmap)
- [Sources](#sources)

## The March specification release

| Milestone   | Date       | What it means for us                                                |
| ----------- | ---------- | ------------------------------------------------------------------- |
| Soft freeze | 2027-01-15 | Included SEPs must be Final and merged. Scope is known after this.  |
| SDK beta    | 2027-02-13 | Tier 1 SDKs publish betas. Our integration work can start.          |
| Hard freeze | 2027-02-28 | Critical fixes only.                                                |
| Release     | 2027-03-30 | We should already support the revision.                              |

### SEPs targeted for the release

| SEP                                                                                                                  | State                | Effect on the Inspector                                                                                                              |
| -------------------------------------------------------------------------------------------------------------------- | -------------------- | ------------------------------------------------------------------------------------------------------------------------------------ |
| [SEP-3415](https://modelcontextprotocol.io/seps/3415-events-extension) Events extension                              | Final                | Shipped in [#3026](https://github.com/modelcontextprotocol/inspector/issues/3026).                                                   |
| [SEP-2792](https://github.com/modelcontextprotocol/modelcontextprotocol/pull/2792) Per-request language preference   | Accepted, not merged | Shipped in [#2979](https://github.com/modelcontextprotocol/inspector/issues/2979) and [#2987](https://github.com/modelcontextprotocol/inspector/issues/2987). Recheck against the merged text. |
| [SEP-3498](https://github.com/modelcontextprotocol/modelcontextprotocol/pull/3498) Data model separate from transport | Accepted, not merged | Preserves the existing wire formats. Reaches us through the SDK.                                                                     |
| [SEP-3371](https://github.com/modelcontextprotocol/modelcontextprotocol/pull/3371) SDK extension points              | Accepted, not merged | No wire change. May let us replace some of our own extension plumbing in `core/extension/`.                                          |

The release page also lists two process SEPs, 3392 and 3398, which need no work here.

### SEPs that could still make it, but probably will not

The first three are on the Core Maintainer agenda for 2027-01-06. An acceptance vote stays
open for seven days, which leaves about two days to reach Final before soft freeze. The
fourth has no meeting scheduled. Our working assumption is that all four move to the
September 2027 release.

| SEP                                                                                                       | Effect on the Inspector if it lands                                                                                                                                                                         |
| --------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| [SEP-3676](https://github.com/modelcontextprotocol/modelcontextprotocol/pull/3676) Unified typed results  | The largest change on the horizon. Replaces `content` and `structuredContent` with `result` and `resultSchema`, and requires `outputSchema` on every tool. Affects result display, validation and CLI output. |
| [SEP-3681](https://github.com/modelcontextprotocol/modelcontextprotocol/pull/3681) Version tags           | A new `_meta` key, a new HTTP header, a stale marker on results and a new error code to display.                                                                                                            |
| [SEP-2598](https://github.com/modelcontextprotocol/modelcontextprotocol/pull/2598) Pluggable transports   | Mostly SDK work. `stdio` and Streamable HTTP are unchanged.                                                                                                                                                 |
| [SEP-3646](https://github.com/modelcontextprotocol/modelcontextprotocol/pull/3646) HTTP/2 over stdio      | Changes how every stdio server connects, and would give stdio servers a meaningful Network view.                                                                                                           |

If SEP-3676 does make the freeze, it takes priority over everything in the February and
March phases below except protocol version selection.

### Deprecations

Roots, Sampling, Logging and Dynamic Client Registration can be removed in the first
revision released on or after 2027-07-28, so March cannot remove them and September could.
HTTP+SSE has been eligible for removal since 2026-09-03. Removal from a new revision does
not remove a feature from older ones: the Inspector keeps supporting these for servers
that use them, shown by protocol version.

## Extension support

Stages are from the
[extensions overview](https://modelcontextprotocol.io/extensions/overview).

| Extension                                     | Stage        | Inspector                                                                                                |
| --------------------------------------------- | ------------ | -------------------------------------------------------------------------------------------------------- |
| MCP Apps                                      | Stable       | Supported (rendering is web only)                                                                        |
| Enterprise-Managed Authorization              | Stable       | Supported                                                                                                |
| **OAuth Client Credentials**                  | **Stable**   | **Not supported.** The only Stable official extension we are missing.                                    |
| Tasks                                         | Beta         | Supported. [SEP-3570](https://github.com/modelcontextprotocol/modelcontextprotocol/pull/3570) proposes moving it into core in September 2027. |
| Skills                                        | Beta         | Supported                                                                                                |
| Events                                        | Beta         | Supported                                                                                                |
| Server Cards                                  | Beta         | Supported, on a temporary shim ([#3374](https://github.com/modelcontextprotocol/inspector/issues/3374))   |
| DPoP                                          | Experimental | Supported, off by default ([#2981](https://github.com/modelcontextprotocol/inspector/issues/2981))        |
| Workload Identity Federation                  | Experimental | Not supported. See [Waiting on upstream](#waiting-on-upstream).                                          |
| File uploads and downloads                    | Experimental | Not supported. See [Waiting on upstream](#waiting-on-upstream).                                          |

## Gaps to close

- **OAuth Client Credentials.** Client-secret and signed-JWT flows. The TypeScript SDK
  already ships a provider for each.
- **Protocol version selection.** The `modern` era is pinned to exactly `2026-07-28`
  (`MODERN_PROTOCOL_VERSION` in `core/mcp/types.ts`). With a second modern revision, a user
  needs to choose which one to test against.
- **Cache hints.** `ttlMs` and `cacheScope` ([SEP-2549](https://modelcontextprotocol.io/seps/2549-TTL-for-list-results),
  Final) are required on modern list and resource-read results. We parse them, but the web
  client does not show them, so a server author cannot see that theirs are wrong.
- **Structured results.** Three suspected defects, found by reading the code and still to
  be reproduced:
  - `validateToolOutput` checks `structuredContent` against `outputSchema` even when the
    result has `isError: true`. The draft specification clarifies that the schema does not
    apply there.
  - It also treats a `null` `structuredContent` as missing. Since 2026-07-28 any JSON value
    is allowed.
  - `ToolResultPanel` tests `structuredContent` for truthiness, so it hides `0`, `false` and
    the empty string.

## Plan

Versions assume the weekly release cadence holds.

### January: catch up (v2.23 to v2.26)

- Send feedback on SEP-3676 to the Core Primitives WG, before the 2027-01-06 review if
  possible. The Inspector has to display results that fail validation, which is a case the
  proposal's "clients MUST reject" rules should account for.
- Reproduce and fix the structured-result defects.
- Add OAuth Client Credentials across the clients.
- Show cache hints on lists and resource reads.
- Remove app-rendered elicitation
  ([#2360](https://github.com/modelcontextprotocol/inspector/issues/2360)).
- After soft freeze, revise this document against the frozen scope.

### February: prepare for the release (v2.27 to v2.30)

- Add protocol version selection.
- Move to the SDK beta on a branch once it is published, and report what we find before
  hard freeze.
- Add a **conformance runner**: run the official
  [conformance suite](https://github.com/modelcontextprotocol/conformance) against a server
  from the Inspector and show the results. The last roadmap held this back for lack of an
  agreed interface. The suite now has a documented `server --url` command to build on.

### March: support the release (v2.31 to v2.34)

- Finish `2027-03-30` support on the stable SDK, before the specification is published.
- Recheck language preference, CIMD and the other draft changelog items against the final
  text.
- Add **saving and reopening a session**: protocol log, network log and negotiated
  capabilities in one file, with secrets redacted, viewable with no server running. Logs
  can be exported today but not reopened.

### April to June: one larger feature, then September (v2.35 onward)

- Build a **small first version of the timeline**: requests, tasks and subscriptions as
  spans on a time axis, linking to the existing Protocol and Network entries. It reads the
  saved-session format, so it works on live and reopened sessions alike.
- Start on whatever is accepted for the September release. SEP-3676 and Tasks in core are
  the likely large ones.

The conformance runner comes before the timeline, which the last roadmap called its
headline. "Is my server correct?" is the question people have around a specification
release, and the answer is worth most in the weeks before it.

## Waiting on upstream

| Item                                                                                                                                    | Build when                                                |
| --------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------- |
| File uploads and downloads ([SEP-3635](https://github.com/modelcontextprotocol/modelcontextprotocol/pull/3635))                         | It reaches Beta                                           |
| [Workload Identity Federation](https://github.com/modelcontextprotocol/ext-auth/blob/main/specification/experimental/workload-identity-federation.mdx) | The TypeScript SDK supports it                            |
| Replacing the Server Card shim ([#3374](https://github.com/modelcontextprotocol/inspector/issues/3374))                                 | The SDK releases its server-card API                      |
| ETags, progressive discovery                                                                                                            | A SEP is accepted                                         |
| Interceptors ([SEP-2624](https://github.com/modelcontextprotocol/modelcontextprotocol/pull/2624)), variants, filesystems                 | It reaches Beta                                           |

## What we are not doing

These were in the last roadmap and are dropped, not deferred. Any of them can come back
through an issue that shows a real need.

- **Plugin architecture.** Closed in
  [#1025](https://github.com/modelcontextprotocol/inspector/issues/1025).
- **Server interface diff.** Declined in
  [#1034](https://github.com/modelcontextprotocol/inspector/issues/1034) and
  [#2727](https://github.com/modelcontextprotocol/inspector/issues/2727).
- **Multi-server workspace.**
- **OpenTelemetry export.**
- **Saved calls and collections.** Tool run history with re-run and diff
  ([#2830](https://github.com/modelcontextprotocol/inspector/issues/2830)) and the CLI cover
  much of the need.
- **Command palette.**

## Open questions

1. **Registry browsing.** The Server Card half of
   [#1857](https://github.com/modelcontextprotocol/inspector/issues/1857) has shipped. Do we
   still want to browse an MCP Registry from the Inspector?
2. **Conformance runner scope.** Web and CLI, or CLI first? And does the suite run as a
   dependency or through `npx`?
3. **The default era.** New connections default to `legacy`. When should that change?

## What became of the last roadmap

- **Shipped:** Events with a webhook receiver, DPoP, Server Cards, and Tasks in the CLI and
  TUI. Events delivery and Server Cards had been marked watch-only.
- **Shipped without being planned:** mcpdo
  ([#1432](https://github.com/modelcontextprotocol/inspector/issues/1432)) and load testing
  ([#2838](https://github.com/modelcontextprotocol/inspector/issues/2838)).
- **Not built:** the timeline, session replay, command palette, saved calls, assertions,
  OpenTelemetry export, registry browsing and the conformance runner.

The lesson we are applying is to plan fewer experience items and give each one an issue.

## Sources

- [Release 2027-03-30](https://voting.modelcontextprotocol.io/p/releases/2027-03-30),
  [review agenda](https://voting.modelcontextprotocol.io/p/agenda) and
  [SEP queue](https://voting.modelcontextprotocol.io/p/seps)
- [MCP roadmap](https://modelcontextprotocol.io/development/roadmap) (updated 2026-11-16) and
  [release cycle](https://modelcontextprotocol.io/community/release-cycle)
- [Draft changelog](https://modelcontextprotocol.io/specification/draft/changelog) and
  [deprecated features](https://modelcontextprotocol.io/specification/draft/deprecated)
- [Extensions overview](https://modelcontextprotocol.io/extensions/overview) and
  [support matrix](https://modelcontextprotocol.io/extensions/client-matrix)
