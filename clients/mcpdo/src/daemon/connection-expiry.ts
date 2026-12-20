/**
 * Per-connection idle timers behind `connect --idle-timeout` (#3329). Only a
 * connection that opted in is tracked here; for any other, every method is a
 * no-op, so the default stays "open until disconnected".
 *
 * A connection is idle while nobody holds it. Whatever depends on it (a queued
 * or running call, an open stream, a parked elicitation) takes a hold, and the
 * interval starts over when the last hold is released.
 */

type Entry = {
  timeoutMs: number;
  holds: number;
  /** Set while the interval is running; `null` while held, or once it ran out. */
  timer: ReturnType<typeof setTimeout> | null;
};

export class ConnectionExpiry<K extends object> {
  private readonly entries = new Map<K, Entry>();
  private readonly onExpire: (key: K) => void;

  /**
   * `onExpire` runs when an interval runs out. Closing the connection may have
   * to wait for a lock, so it must check {@link isDue} again before acting.
   */
  constructor(onExpire: (key: K) => void) {
    this.onExpire = onExpire;
  }

  /** Track `key`, starting its first interval now. */
  start(key: K, timeoutMs: number): void {
    const entry: Entry = { timeoutMs, holds: 0, timer: null };
    this.entries.set(key, entry);
    this.restart(key, entry);
  }

  /** Forget `key`; a hold still out on it is released without effect. */
  stop(key: K): void {
    const entry = this.entries.get(key);
    if (!entry) return;
    this.clear(entry);
    this.entries.delete(key);
  }

  /** Start the interval over, unless `key` is held. */
  touch(key: K): void {
    const entry = this.entries.get(key);
    if (entry) this.restart(key, entry);
  }

  /**
   * Keep `key` from expiring until the returned function is called. Calling it
   * more than once is harmless.
   */
  hold(key: K): () => void {
    const entry = this.entries.get(key);
    if (!entry) return () => {};
    entry.holds++;
    this.clear(entry);
    let released = false;
    return () => {
      if (released) return;
      released = true;
      entry.holds--;
      if (this.entries.get(key) === entry) this.restart(key, entry);
    };
  }

  /** Whether `key`'s interval ran out and nothing has used it since. */
  isDue(key: K): boolean {
    const entry = this.entries.get(key);
    return entry !== undefined && entry.holds === 0 && entry.timer === null;
  }

  private restart(key: K, entry: Entry): void {
    this.clear(entry);
    if (entry.holds > 0) return;
    entry.timer = setTimeout(() => {
      entry.timer = null;
      this.onExpire(key);
    }, entry.timeoutMs);
    // The daemon's socket server is what keeps the process alive.
    entry.timer.unref();
  }

  private clear(entry: Entry): void {
    if (entry.timer) clearTimeout(entry.timer);
    entry.timer = null;
  }
}
