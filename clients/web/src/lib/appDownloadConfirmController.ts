/**
 * Controller that routes an MCP App's `ui/download-file` confirmations from the
 * bridge factory — built once, outside any React tree — to the host modal that
 * asks the user. It lives in `lib` because it is a stateful adapter between a
 * callback and React, not a pure transform. See the comment on
 * `AppDownloadConfirmController` below.
 */

/** What the user is asked to approve for one `ui/download-file` request. */
export interface AppDownloadConfirmRequest {
  /** The requesting app's title, already sanitized for display. */
  appTitle: string;
  /** How many items the request carries. */
  count: number;
  /**
   * One display label per item, already sanitized for display. A link that
   * will be opened in a tab, rather than saved, is prefixed with "↗".
   */
  items: string[];
}

/** One confirmation awaiting the user's answer. */
export interface AppDownloadConfirmEntry extends AppDownloadConfirmRequest {
  /** Identifies the entry to {@link AppDownloadConfirmController.settle}. */
  id: string;
}

/**
 * Queues download confirmations for the host modal and resolves each with the
 * user's answer.
 *
 * Every request carries the signal of the view that made it. When it aborts —
 * the view left, or its bridge was disposed — the entry is removed, which
 * dismisses its prompt, and the request resolves `false`: an approval can
 * never be given for a view that is no longer there.
 */
export class AppDownloadConfirmController {
  private entries: AppDownloadConfirmEntry[] = [];
  private finishers = new Map<string, (approved: boolean) => void>();
  private listeners = new Set<() => void>();
  private nextId = 0;

  /** Current queue. Stable identity between changes, for `useSyncExternalStore`. */
  getEntries = (): AppDownloadConfirmEntry[] => this.entries;

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };

  private emit(): void {
    for (const listener of this.listeners) listener();
  }

  /**
   * Queue a confirmation and resolve with the user's answer, or `false` once
   * `signal` aborts. A request whose signal has already aborted is never
   * queued.
   */
  request = (
    request: AppDownloadConfirmRequest,
    signal: AbortSignal,
  ): Promise<boolean> =>
    new Promise<boolean>((resolve) => {
      if (signal.aborted) {
        resolve(false);
        return;
      }
      const id = `app-download-${this.nextId++}`;
      const onAbort = () => finish(false);
      const finish = (approved: boolean) => {
        signal.removeEventListener("abort", onAbort);
        this.finishers.delete(id);
        this.entries = this.entries.filter((e) => e.id !== id);
        this.emit();
        resolve(approved);
      };
      signal.addEventListener("abort", onAbort, { once: true });
      this.finishers.set(id, finish);
      this.entries = [...this.entries, { ...request, id }];
      this.emit();
    });

  /**
   * Answer a confirmation. A no-op for an entry already gone — answered, or
   * dismissed because its view left.
   */
  settle = (id: string, approved: boolean): void => {
    this.finishers.get(id)?.(approved);
  };
}
