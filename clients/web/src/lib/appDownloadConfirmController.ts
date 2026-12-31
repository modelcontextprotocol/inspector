/**
 * Controller that routes an MCP App's `ui/download-file` confirmations from the
 * bridge factory — built once, outside any React tree — to the host modal that
 * asks the user. It lives in `lib` because it is a stateful adapter between a
 * callback and React, not a pure transform. See the comment on
 * `AppDownloadConfirmController` below.
 */

/**
 * How long a prompt that takes a withdrawn one's place cannot be approved,
 * counted from when it is shown: long enough for a click already aimed at the
 * earlier prompt to land harmlessly, and for the user to see the change. Only
 * time in which the page was responsive counts: see
 * {@link SWAPPED_PROMPT_HOLD_STEP_MS}.
 */
export const SWAPPED_PROMPT_HOLD_MS = 700;

/**
 * The hold is counted in timer steps of this length, each started when the one
 * before it fires. An app that shares a thread with the Inspector can freeze
 * it, and a single timer would come due during the freeze, ahead of the clicks
 * made meanwhile. A freeze uses up one step at most, however long it lasts.
 */
const SWAPPED_PROMPT_HOLD_STEP_MS = 50;

/**
 * How soon after a withdrawal a prompt counts as taking the withdrawn one's
 * place. Past this the dialog has visibly been gone, so nobody is still aiming
 * at it.
 */
export const SWAPPED_PROMPT_WINDOW_MS = 1_000;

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
  /**
   * The prompt cannot be approved yet, because it took the place of one that
   * was withdrawn. It can be declined. See {@link SWAPPED_PROMPT_HOLD_MS}.
   */
  approvalHeld?: boolean;
}

/**
 * Queues download confirmations for the host modal and resolves each with the
 * user's answer.
 *
 * Every request carries the signal of the view that made it. When it aborts —
 * the view left, or its bridge was disposed — the entry is removed, which
 * dismisses its prompt, and the request resolves `false`: an approval can
 * never be given for a view that is no longer there.
 *
 * An app can cause that on purpose (by reloading itself) and ask again, which
 * would put a different prompt under a click aimed at the first. So a prompt
 * shown right after a withdrawn one is held: it cannot be approved for
 * {@link SWAPPED_PROMPT_HOLD_MS} of responsive time. Each swap starts a new hold.
 */
export class AppDownloadConfirmController {
  private entries: AppDownloadConfirmEntry[] = [];
  private finishers = new Map<string, (approved: boolean) => void>();
  private listeners = new Set<() => void>();
  private nextId = 0;
  /** The entry being shown: the first in the queue. */
  private shownId: string | undefined;
  /** When a prompt was last withdrawn, unless one was answered since. */
  private withdrawnAt: number | undefined;
  private holdTimer: ReturnType<typeof setTimeout> | undefined;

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

  /** Replace the queue, holding a newly shown prompt that follows a withdrawn one. */
  private update(entries: AppDownloadConfirmEntry[]): void {
    const [shown, ...queued] = entries;
    this.entries = entries;
    if (shown?.id !== this.shownId) {
      this.shownId = shown?.id;
      clearTimeout(this.holdTimer);
      if (
        shown &&
        this.withdrawnAt !== undefined &&
        performance.now() - this.withdrawnAt < SWAPPED_PROMPT_WINDOW_MS
      ) {
        this.entries = [{ ...shown, approvalHeld: true }, ...queued];
        this.continueHold(SWAPPED_PROMPT_HOLD_MS);
      }
    }
    this.emit();
  }

  /** Hold the shown prompt for `remaining` ms more, then let it be approved. */
  private continueHold(remaining: number): void {
    if (remaining <= 0) {
      this.update(this.entries.map((e) => ({ ...e, approvalHeld: false })));
      return;
    }
    this.holdTimer = setTimeout(
      () => this.continueHold(remaining - SWAPPED_PROMPT_HOLD_STEP_MS),
      Math.min(remaining, SWAPPED_PROMPT_HOLD_STEP_MS),
    );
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
      const onAbort = () => {
        this.withdrawnAt = performance.now();
        finish(false);
      };
      const finish = (approved: boolean) => {
        signal.removeEventListener("abort", onAbort);
        this.finishers.delete(id);
        this.update(this.entries.filter((e) => e.id !== id));
        resolve(approved);
      };
      signal.addEventListener("abort", onAbort, { once: true });
      this.finishers.set(id, finish);
      this.update([...this.entries, { ...request, id }]);
    });

  /**
   * Answer a confirmation. A no-op for an entry already gone — answered, or
   * dismissed because its view left.
   */
  settle = (id: string, approved: boolean): void => {
    const finish = this.finishers.get(id);
    if (!finish) return;
    // The next prompt follows an answered one.
    this.withdrawnAt = undefined;
    finish(approved);
  };
}
