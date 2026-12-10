/**
 * The browser's end of `GET /api/tab/stream` (#3107): one held-open response
 * per tab, carrying the server-list changes, webhook deliveries and MCP
 * session events that used to need a stream each. See `./tabStream.ts` for
 * why — a browser shares six HTTP/1.1 connections per host across every tab.
 *
 * It also answers the question the six-connection cap leaves open: can this
 * tab actually reach the backend? Once every connection is held, a request
 * does not fail — the browser queues it, silently and indefinitely — so the
 * channel measures it instead. When its stream's hello frame, or a probe
 * request after it, takes longer than {@link TabEventChannelOptions.starvedAfterMs}
 * to come back from a backend on the same machine, the tab is reported
 * starved; the report clears when the request finally completes, which is
 * exactly when a connection frees up.
 *
 * Browser-safe (no Node imports).
 */
import { parseSSE } from "./remoteClientTransport.js";
import {
  TAB_ATTACH_PATH,
  TAB_DETACH_PATH,
  TAB_PING_PATH,
  TAB_STREAM_EVENTS,
  TAB_STREAM_PATH,
  type TabAttachRequest,
  type TabHello,
  type TabSessionEnd,
  type TabSessionEvent,
} from "./tabStream.js";
import { REMOTE_AUTH_HEADER } from "./constants.js";

/** Reopen delay after the stream fails or ends. */
export const TAB_STREAM_RETRY_MS = 3000;
/**
 * How long a request to a backend on this machine may take before the tab is
 * reported starved of connections. Local requests answer in milliseconds, so
 * this is far past any real latency.
 */
export const TAB_STARVED_AFTER_MS = 5000;

export interface TabEventChannelOptions {
  baseUrl: string;
  authToken?: string;
  fetchFn?: typeof fetch;
  retryMs?: number;
  starvedAfterMs?: number;
}

/** Receives one attached session's events, as its own stream used to. */
export interface TabSessionHandler {
  /** One `/api/mcp/events` payload (a `RemoteEvent`), already parsed. */
  onEvent: (event: unknown) => void;
  /** The session's events have ended: the backend ended them, or the stream dropped. */
  onEnd: (error?: Error) => void;
}

type Listener<T> = (value: T) => void;

/**
 * Run a subscriber's callback so its throw cannot escape into the channel's
 * own bookkeeping (#3190). The callers are a timer, a `finally` and a stream
 * teardown: a throw there would skip the remaining subscribers and, in a
 * promise chain nobody awaits, surface only as an unhandled rejection. It is
 * reported on the console instead, which is where a throwing listener in a
 * browser event dispatch would land too.
 */
function notifySafely(notify: () => void): void {
  try {
    notify();
  } catch (err) {
    console.error("Tab event channel listener threw:", err);
  }
}

export class TabEventChannel {
  private readonly baseUrl: string;
  private readonly authToken: string | undefined;
  private readonly fetchFn: typeof fetch;
  private readonly retryMs: number;
  private readonly starvedAfterMs: number;

  private abort: AbortController | null = null;
  /**
   * Bumped by each {@link open}. A stream's end only touches the channel when
   * no newer stream has opened since — after a quick stop()/start(), the old
   * stream's end must not clear the new one's tab id and sessions, or queue a
   * second stream beside it.
   */
  private generation = 0;
  private retryTimer: ReturnType<typeof setTimeout> | undefined;
  private stopped = true;
  private tabId: string | undefined;
  private tabIdWaiters: Array<{
    resolve: (tabId: string) => void;
    reject: (error: Error) => void;
  }> = [];
  private readonly sessions = new Map<string, TabSessionHandler>();
  private readonly serverListeners = new Set<() => void>();
  private readonly webhookListeners = new Set<Listener<string>>();
  private readonly starvedListeners = new Set<Listener<boolean>>();
  /** Timed requests currently past {@link starvedAfterMs}. */
  private overdueChecks = 0;

  constructor(options: TabEventChannelOptions) {
    this.baseUrl = options.baseUrl;
    this.authToken = options.authToken;
    this.fetchFn = options.fetchFn ?? ((...args) => globalThis.fetch(...args));
    this.retryMs = options.retryMs ?? TAB_STREAM_RETRY_MS;
    this.starvedAfterMs = options.starvedAfterMs ?? TAB_STARVED_AFTER_MS;
  }

  /** Open the stream, and keep reopening it until {@link stop}. */
  start(): void {
    if (!this.stopped) return;
    this.stopped = false;
    this.open();
  }

  stop(): void {
    this.stopped = true;
    if (this.retryTimer !== undefined) clearTimeout(this.retryTimer);
    this.retryTimer = undefined;
    this.abort?.abort();
    this.abort = null;
  }

  /** Whether a request to the backend is currently overdue. */
  isStarved(): boolean {
    return this.overdueChecks > 0;
  }

  onStarvedChange(listener: Listener<boolean>): () => void {
    this.starvedListeners.add(listener);
    return () => this.starvedListeners.delete(listener);
  }

  /** `mcp.json` changed on disk (or the stream reopened and may have missed one). */
  onServersChange(listener: () => void): () => void {
    this.serverListeners.add(listener);
    return () => this.serverListeners.delete(listener);
  }

  /** One webhook receiver event, as its JSON `data`. */
  onWebhook(listener: Listener<string>): () => void {
    this.webhookListeners.add(listener);
    return () => this.webhookListeners.delete(listener);
  }

  /**
   * Time one round trip to the backend and report starvation while it is
   * overdue. Runs after every hello; call it again whenever the tab may have
   * become starved since (another tab opened while this one was hidden).
   */
  probe(): void {
    // void: probe() is synchronous. The ping settles both ways and timed()
    // isolates its starved listeners, so the chain cannot reject.
    void this.timed(
      this.fetchFn(`${this.baseUrl}${TAB_PING_PATH}`, {
        headers: this.headers(false),
      }).then(
        () => undefined,
        () => undefined,
      ),
    );
  }

  /**
   * Route `sessionId`'s events to `handler`. Resolves once the backend has
   * switched the session onto this tab's stream; rejects when it refuses.
   * Returns the detach: after it, the handler hears nothing more, and the
   * backend takes the session off this tab's stream — leaving it to the
   * detach grace, as closing its own stream used to (#2824).
   */
  async attachSession(
    sessionId: string,
    handler: TabSessionHandler,
  ): Promise<() => void> {
    this.start();
    const tabId = await this.waitForTabId();
    this.sessions.set(sessionId, handler);
    const body: TabAttachRequest = { tabId, sessionId };
    let res: Response;
    try {
      res = await this.fetchFn(`${this.baseUrl}${TAB_ATTACH_PATH}`, {
        method: "POST",
        headers: this.headers(true),
        body: JSON.stringify(body),
      });
    } catch (err) {
      this.detach(sessionId, handler);
      throw err;
    }
    if (!res.ok) {
      this.detach(sessionId, handler);
      throw new Error(
        `Remote events stream failed (${res.status}): ${await res.text()}`,
      );
    }
    return () => {
      if (!this.detach(sessionId, handler)) return;
      this.fetchFn(`${this.baseUrl}${TAB_DETACH_PATH}`, {
        method: "POST",
        headers: this.headers(true),
        body: JSON.stringify(body),
      }).catch(() => {
        // Best-effort: a stream that is gone has detached everything already,
        // and the backend reaps a session nobody listens to either way.
      });
    };
  }

  /** Forget `handler` if it is still the session's; whether it was. */
  private detach(sessionId: string, handler: TabSessionHandler): boolean {
    if (this.sessions.get(sessionId) !== handler) return false;
    this.sessions.delete(sessionId);
    return true;
  }

  private headers(json: boolean): Record<string, string> {
    return {
      ...(json && { "Content-Type": "application/json" }),
      ...(this.authToken && {
        [REMOTE_AUTH_HEADER]: `Bearer ${this.authToken}`,
      }),
    };
  }

  private waitForTabId(): Promise<string> {
    if (this.tabId !== undefined) return Promise.resolve(this.tabId);
    return new Promise((resolve, reject) =>
      this.tabIdWaiters.push({ resolve, reject }),
    );
  }

  /** Track `work` for starvation: overdue past the threshold, cleared on settle. */
  private async timed(work: Promise<unknown>): Promise<void> {
    let overdue = false;
    const timer = setTimeout(() => {
      overdue = true;
      this.overdueChecks += 1;
      if (this.overdueChecks === 1) this.emitStarved();
    }, this.starvedAfterMs);
    try {
      await work;
    } finally {
      clearTimeout(timer);
      if (overdue) {
        this.overdueChecks -= 1;
        if (this.overdueChecks === 0) this.emitStarved();
      }
    }
  }

  private emitStarved(): void {
    const starved = this.isStarved();
    for (const listener of this.starvedListeners) {
      notifySafely(() => listener(starved));
    }
  }

  private open(): void {
    this.generation += 1;
    const generation = this.generation;
    const controller = new AbortController();
    this.abort = controller;
    let resolveHello: () => void = () => {};
    const hello = new Promise<void>((resolve) => {
      resolveHello = resolve;
    });
    // The hello frame is this tab's first proof it holds a connection.
    // void: open() is synchronous; `hello` only resolves and timed() isolates
    // its starved listeners, so the chain cannot reject.
    void this.timed(hello);
    // void: open() is synchronous. consume() catches stream failures and
    // dropped() isolates each session's onEnd, so the chain cannot reject.
    void this.consume(controller, resolveHello).finally(() => {
      resolveHello();
      if (generation === this.generation) this.dropped(controller);
    });
  }

  private async consume(
    controller: AbortController,
    onHello: () => void,
  ): Promise<void> {
    try {
      const res = await this.fetchFn(`${this.baseUrl}${TAB_STREAM_PATH}`, {
        headers: this.headers(false),
        signal: controller.signal,
      });
      if (!res.ok || !res.body) return;
      for await (const { event, data } of parseSSE(res.body.getReader())) {
        this.dispatch(event, data, onHello);
      }
    } catch {
      // Aborted by stop(), or the stream failed: either way `dropped` decides.
    }
  }

  private dispatch(event: string, data: string, onHello: () => void): void {
    let parsed: unknown;
    try {
      parsed = JSON.parse(data);
    } catch {
      return;
    }
    switch (event) {
      case TAB_STREAM_EVENTS.hello: {
        this.tabId = (parsed as TabHello).tabId;
        onHello();
        for (const waiter of this.tabIdWaiters.splice(0)) {
          waiter.resolve(this.tabId);
        }
        // A stream that reopened may have missed a change in between.
        for (const listener of this.serverListeners) listener();
        this.probe();
        return;
      }
      case TAB_STREAM_EVENTS.servers:
        for (const listener of this.serverListeners) listener();
        return;
      case TAB_STREAM_EVENTS.webhook:
        for (const listener of this.webhookListeners) listener(data);
        return;
      case TAB_STREAM_EVENTS.mcp: {
        const { sessionId, event: sessionEvent } = parsed as TabSessionEvent;
        this.sessions.get(sessionId)?.onEvent(sessionEvent);
        return;
      }
      case TAB_STREAM_EVENTS.sessionEnd: {
        const { sessionId } = parsed as TabSessionEnd;
        const handler = this.sessions.get(sessionId);
        this.sessions.delete(sessionId);
        handler?.onEnd();
        return;
      }
    }
  }

  /** The stream is gone: end every attached session, then reopen. */
  private dropped(controller: AbortController): void {
    if (this.abort === controller) this.abort = null;
    this.tabId = undefined;
    const error = new Error("Tab event stream closed");
    // An attach waiting on this stream's hello fails, as opening its own
    // stream against an unreachable backend would have.
    for (const waiter of this.tabIdWaiters.splice(0)) waiter.reject(error);
    const ended = [...this.sessions.values()];
    this.sessions.clear();
    for (const handler of ended) notifySafely(() => handler.onEnd(error));
    if (this.stopped) return;
    this.retryTimer = setTimeout(() => {
      this.retryTimer = undefined;
      if (!this.stopped) this.open();
    }, this.retryMs);
  }
}
