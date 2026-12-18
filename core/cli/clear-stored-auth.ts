/**
 * Clearing stored OAuth state from a Node CLI: deletes a server URL's entry
 * from the shared store and then, unless told not to, revokes its grant at the
 * authorization server (RFC 7009). The one-shot CLI's `--relogin` and mcpdo's
 * `auth/clear`, `connect --relogin` and `disconnect --clear-auth` all go
 * through here, so a clear means the same thing in both (#2144, #3257).
 */

import {
  NodeOAuthStorage,
  resetNodeOAuthStorageCache,
} from "../auth/node/storage-node.js";
import {
  DEFAULT_REVOCATION_TIMEOUT_MS,
  MIN_REVOCATION_REQUEST_BUDGET_MS,
  clearAndPlanRevocation,
  executeOAuthRevocation,
  type OAuthRevocationPlan,
  type TokenRevocationOutcome,
} from "../auth/revocation.js";
import { createGuardedFetch } from "../mcp/node/fetchGuard.js";
import {
  withServerOriginHeaders,
  type CustomHeaderRow,
} from "../auth/serverOriginHeaders.js";
import { sanitizeText } from "./sanitize.js";

/** Same canonicalisation as CLI `normalizeServerUrl` (avoid cycles). */
function normalizeServerUrl(serverUrl: string): string {
  try {
    return new URL(serverUrl).href;
  } catch {
    return serverUrl;
  }
}

/** Per-server settings that decide whether and how a grant is revoked. */
export interface ClearStoredAuthOptions {
  /** `false` deletes locally and sends nothing. */
  revoke?: boolean;
  /**
   * Total wall-clock budget for the revocation requests across both key
   * spellings. Defaults to {@link DEFAULT_REVOCATION_TIMEOUT_MS}; injectable
   * so the exhaustion path can be exercised without a five-second test.
   */
  budgetMs?: number;
  /**
   * The server's custom headers (#2985). This revocation runs with no
   * `InspectorClient`, so nothing else carries them to a revocation endpoint
   * on the server's own origin.
   */
  headers?: readonly CustomHeaderRow[];
}

/** One store entry to clear, named by its exact key in the store. */
export interface ClearStoredAuthTarget extends ClearStoredAuthOptions {
  serverUrl: string;
}

/** A server to clear, with every store key its state may sit under. */
interface ClearRequest extends ClearStoredAuthTarget {
  keys: readonly string[];
}

/**
 * Delete stored OAuth state for an HTTP(S) server URL from the shared store and
 * revoke its grant, so the next connect cannot silently reuse tokens. This
 * removes the store entry (not a per-run ignore). No-op when `serverUrl` is
 * missing.
 *
 * Returns what happened to the grant, or `undefined` when there was no URL or
 * revocation was turned off. A failed revocation is returned, never thrown: the
 * local delete has already happened by then. Only a failed *delete* rejects.
 */
export async function clearAndRevokeStoredAuth(
  serverUrl: string | undefined,
  options: ClearStoredAuthOptions = {},
): Promise<TokenRevocationOutcome | undefined> {
  if (!serverUrl?.trim()) return undefined;
  const [outcome] = await clearAndRevoke([
    { ...options, serverUrl, keys: storeKeys(serverUrl) },
  ]);
  return outcome;
}

/**
 * {@link clearAndRevokeStoredAuth} for several store entries, with one outcome
 * per target in the same order.
 *
 * Each target is cleared under exactly the key given, with no other spelling
 * tried: the caller is working from a listing of the store, where two spellings
 * of one URL are two entries. Trying both for each would let the first target
 * consume the second one's grant, and the second would then report "no tokens"
 * for a grant whose revocation may have failed.
 */
export async function clearAndRevokeStoredAuthEntries(
  targets: readonly ClearStoredAuthTarget[],
): Promise<(TokenRevocationOutcome | undefined)[]> {
  return clearAndRevoke(
    targets.map((target) => ({ ...target, keys: [target.serverUrl] })),
  );
}

/**
 * Clear and revoke each request, with one outcome per request in order.
 *
 * Every entry is deleted before any request goes out, and each target then has
 * its own budget, spent concurrently: the targets usually name unrelated
 * authorization servers, so one that hangs must neither use up another's time
 * nor add its timeout to the total.
 */
async function clearAndRevoke(
  targets: readonly ClearRequest[],
): Promise<(TokenRevocationOutcome | undefined)[]> {
  const storage = new NodeOAuthStorage();
  const planned: {
    target: ClearRequest;
    plans: OAuthRevocationPlan[];
  }[] = [];
  let clearError: { cause: unknown } | undefined;
  try {
    for (const target of targets) {
      // Pushed before it is filled, so a delete that fails part-way still
      // leaves the grants already taken in `planned`, to be revoked below.
      const plans: OAuthRevocationPlan[] = [];
      planned.push({ target, plans });
      for (const key of target.keys) {
        plans.push(
          await clearAndPlanRevocation({
            serverUrl: key,
            storage,
            enabled: target.revoke !== false,
          }),
        );
      }
    }
  } catch (cause) {
    clearError = { cause };
  } finally {
    // Drop the in-process singleton so the next connect cannot reuse a cleared
    // entry from the NodeOAuthStorage cache.
    resetNodeOAuthStorageCache();
  }

  const outcomes = await Promise.all(
    planned.map(({ target, plans }) =>
      target.revoke === false
        ? undefined
        : sendPlans(
            plans,
            target.budgetMs ?? DEFAULT_REVOCATION_TIMEOUT_MS,
            withServerOriginHeaders(
              // Revocation endpoints come from authorization-server metadata,
              // so they get the same destination guard as the rest of OAuth
              // (#2749); proxy-aware too.
              createGuardedFetch(),
              () => target.serverUrl.trim(),
              () => target.headers,
            ),
          ),
    ),
  );
  if (clearError) throw clearError.cause;
  return outcomes;
}

/**
 * The store keys to clear for a server URL: the `new URL().href`-normalised
 * form and the raw one. Runtime OAuth storage is keyed by the transport's raw
 * `url` string, while some writers use the normalised key — mirroring
 * `findStoredServerState` in the one-shot CLI, which tries both on read. The
 * raw form is tried trimmed and as given, since a transport keys its state by
 * the configured string, surrounding whitespace included.
 *
 * Both spellings are cleared, so both are planned from — a stale entry under
 * the other key is a live grant at the authorization server, and deleting it
 * locally without revoking is exactly the leak this closes. The normalised
 * key goes first because that is the precedence `findStoredServerState` reads
 * with, so the grant actually in use is the one whose outcome is reported.
 * They are deliberately not deduplicated by token; see `sendPlans`.
 *
 * RFC 7009 (#2144) is ordered snapshot -> clear -> revoke. Each key's state is
 * taken and deleted in ONE atomic storage step, so the clear is never a
 * separate check-then-act over an already-read snapshot, and it never waits
 * behind the network. Waiting would hold this process's in-memory view of a
 * *shared*, file-backed store for up to five seconds, and another CLI/TUI
 * writing a fresh grant in that window would be erased by the clear that
 * followed.
 */
function storeKeys(serverUrl: string): string[] {
  const trimmed = serverUrl.trim();
  return [...new Set([normalizeServerUrl(trimmed), trimmed, serverUrl])];
}

/**
 * The stderr line for a grant that was cleared locally but may still be live at
 * its authorization server, or `undefined` when there is nothing to warn about.
 * `serverUrl` names the entry when one command cleared several. Sanitized,
 * since the detail can quote the authorization server's own status text.
 */
export function formatRevocationWarning(
  outcome: TokenRevocationOutcome | undefined,
  serverUrl?: string,
): string | undefined {
  if (outcome?.status !== "failed") return undefined;
  const subject = serverUrl === undefined ? "" : ` for ${serverUrl}`;
  return sanitizeText(
    `Warning: could not revoke the OAuth grant${subject} at the authorization server (${outcome.detail}); it may still be valid there.\n`,
  );
}

/**
 * Send each plan's requests, in order, and report the outcome that matters most.
 *
 * Both key spellings are cleared, so both are planned from: a stale entry under
 * the other spelling is still a live grant at the authorization server, and
 * deleting it locally without revoking is the leak this whole change closes.
 *
 * There is deliberately **no** cross-key deduplication. It looked cheap — the
 * two keys are usually two spellings of one server — but it can only be done by
 * pre-reading a single token, and a plan enumerates every issuer slot under a
 * key. So a shared *active* token would have skipped the second key entirely,
 * taking any additional issuer-bound grant under it with the local delete. A
 * duplicate RFC 7009 request is harmless (§2.2 makes an unknown token a
 * success), which is a much better trade than a missed one.
 *
 * One budget across both plans, for the same reason a plan shares one across
 * its grants: two keys would otherwise double the wait.
 *
 * Reporting prefers a **failure** over any success — a grant still live at the
 * authorization server is what the user needs to hear about, and a success
 * would otherwise silence the warning. Failing that it is the first plan's
 * outcome that was not "nothing to do", which with the keys in
 * `findStoredServerState` precedence means the grant the CLI would actually
 * have connected with. When no key held a token, the last "nothing to do"
 * answer is returned so the caller can still tell "no tokens" from "this
 * authorization server advertises no revocation endpoint".
 */
async function sendPlans(
  plans: OAuthRevocationPlan[],
  budgetMs: number,
  fetchFn: typeof fetch,
): Promise<TokenRevocationOutcome | undefined> {
  // Monotonic and epsilon-floored for the same reasons as the shared deadline
  // inside `executeOAuthRevocation` — see MIN_REVOCATION_REQUEST_BUDGET_MS.
  const deadlineAt = performance.now() + budgetMs;
  let reported: TokenRevocationOutcome | undefined;
  let lastSkip: TokenRevocationOutcome | undefined;
  for (const plan of plans) {
    const remainingMs = deadlineAt - performance.now();
    // A plan that already knows its answer needs no network, so the budget is
    // irrelevant to it. Synthesising exhaustion here would warn that a grant
    // may still be live when the key held no grant at all — a false alarm, and
    // one that outranks the real outcome under the failure-first rule below.
    const needsNetwork = plan.outcome === undefined;
    if (needsNetwork && remainingMs <= MIN_REVOCATION_REQUEST_BUDGET_MS) {
      // Overrides an earlier success rather than deferring to it: this key's
      // grant may still be live at the authorization server, and that is the
      // thing the user needs to hear about. Same failure-first rule as below.
      const exhausted: TokenRevocationOutcome = {
        status: "failed",
        detail: `the ${budgetMs}ms revocation budget was exhausted before "${plan.serverUrl}" was attempted`,
      };
      if (reported?.status !== "failed") reported = exhausted;
      continue;
    }
    const outcome = await executeOAuthRevocation(plan, {
      fetchFn,
      timeoutMs: needsNetwork ? remainingMs : undefined,
    });
    if (outcome.status === "skipped" && outcome.reason === "no_tokens") {
      lastSkip = outcome;
      continue;
    }
    if (outcome.status === "failed") {
      if (reported?.status !== "failed") reported = outcome;
    } else {
      reported ??= outcome;
    }
  }
  return reported ?? lastSkip;
}
