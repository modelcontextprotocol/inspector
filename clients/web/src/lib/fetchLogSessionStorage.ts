/**
 * Carries the Network (fetch) log across the OAuth full-page redirect in the
 * browser tab's own `sessionStorage` (#3023).
 *
 * The first half of an OAuth handshake — protected-resource and
 * authorization-server discovery, Dynamic Client Registration — runs on the
 * page that then navigates away to the authorization server. Those `auth`
 * entries are saved right before the navigation and restored on
 * `/oauth/callback`, which loads in the same tab.
 *
 * This used to go through the backend's `/api/storage` to a file under
 * `~/.mcp-inspector/storage`, which was never deleted. The fetch log now keeps
 * real header and body values so the Network tab can reveal them, and a copy
 * of those on disk for the life of the machine is not something to keep. A
 * tab's `sessionStorage` is the right home for the few seconds the entries are
 * in transit:
 *
 * - **It never leaves the browser.** No request carries it, and it is scoped
 *   to this origin *and this tab*; another tab, window or site cannot read it.
 * - **It is already where this tab keeps a stronger credential.** The
 *   backend API token (`lib/authToken`) lives there — a token that drives the
 *   backend, including launching stdio servers — so anything able to read this
 *   entry can already read that one. Storing the log here adds no new reader.
 * - **It is read once.** `FetchRequestLogState` deletes the entry as soon as it
 *   has restored it, and the browser drops the rest when the tab closes.
 *
 * The trade is size: `sessionStorage` holds a few MB per origin. The write is
 * best-effort exactly as the keepalive POST it replaces was (whose body was
 * capped at 64KB): a log too large to store is dropped, and the callback page
 * simply starts without the pre-redirect entries.
 */

import type {
  InspectorClientSessionState,
  InspectorClientStorage,
} from "@inspector/core/mcp/sessionStorage.js";

/** The `sessionStorage` key for one OAuth attempt's carried log. */
export function fetchLogSessionKey(sessionId: string): string {
  return `inspector-fetch-log-${sessionId}`;
}

/**
 * Rebuild the `Date`s `JSON.stringify` turned into ISO strings: the entry
 * timestamp and a long-lived stream's `closedAt` (#2318). Left as strings
 * they would fail the `getTime()` every consumer performs.
 */
function reviveSessionState(
  data: InspectorClientSessionState,
): InspectorClientSessionState {
  return {
    ...data,
    fetchRequests: data.fetchRequests.map((req) => ({
      ...req,
      timestamp: new Date(req.timestamp),
      ...(req.stream?.closedAt !== undefined && {
        stream: { ...req.stream, closedAt: new Date(req.stream.closedAt) },
      }),
    })),
  };
}

/**
 * Run a synchronous storage call as a settled promise. `Storage` throws
 * synchronously (a quota error, a blocked store) and `JSON.parse` throws on a
 * damaged entry; every caller treats a rejection as a lost, best-effort log.
 */
function settle<T>(run: () => T): Promise<T> {
  try {
    return Promise.resolve(run());
  } catch (error) {
    return Promise.reject(
      error instanceof Error ? error : new Error(String(error)),
    );
  }
}

/** {@link InspectorClientStorage} over a tab's `sessionStorage`. */
export class BrowserSessionFetchLogStorage implements InspectorClientStorage {
  private readonly getStorage: () => Storage;

  /**
   * Takes a getter, not the store: merely *reading* `window.sessionStorage`
   * throws a `SecurityError` where the browser blocks storage, and this is
   * constructed during render. Resolved inside each settled call, a blocked
   * store costs the best-effort log, never the page.
   */
  constructor(getStorage: () => Storage = () => window.sessionStorage) {
    this.getStorage = getStorage;
  }

  /**
   * Synchronous on purpose: it runs as the redirect is scheduled, and a write
   * that finished before `window.location.href` is assigned cannot be cut off
   * by the unload.
   */
  saveSession(
    sessionId: string,
    state: InspectorClientSessionState,
  ): Promise<void> {
    return settle(() =>
      this.getStorage().setItem(
        fetchLogSessionKey(sessionId),
        JSON.stringify(state),
      ),
    );
  }

  loadSession(
    sessionId: string,
  ): Promise<InspectorClientSessionState | undefined> {
    return settle(() => {
      const raw = this.getStorage().getItem(fetchLogSessionKey(sessionId));
      if (raw === null) return undefined;
      return reviveSessionState(JSON.parse(raw) as InspectorClientSessionState);
    });
  }

  deleteSession(sessionId: string): Promise<void> {
    return settle(() =>
      this.getStorage().removeItem(fetchLogSessionKey(sessionId)),
    );
  }
}
