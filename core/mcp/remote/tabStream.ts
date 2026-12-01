/**
 * Wire format of the per-tab event stream, `GET /api/tab/stream` (#3107).
 *
 * Browsers cap HTTP/1.1 connections at six per host, shared by every tab of
 * the origin, and a held-open SSE response occupies one for as long as it
 * lives. A tab used to hold three of them (`/api/servers/events`,
 * `/api/events/webhook/deliveries`, and `/api/mcp/events` per connected
 * session), so two connected tabs exhausted the pool and every further
 * request — including the other tab's — queued in the browser forever. The
 * tab stream folds all three into one response per tab; a session is routed
 * onto it with `POST /api/tab/attach` instead of opening a stream of its own.
 *
 * Browser-safe: shared by the Node route (`node/server.ts`) and the browser's
 * `TabEventChannel`, so the two cannot drift.
 */

export const TAB_STREAM_PATH = "/api/tab/stream";
export const TAB_ATTACH_PATH = "/api/tab/attach";
/**
 * Take one session off a tab's stream without closing it — what aborting the
 * session's own `/api/mcp/events` stream used to do. Same body as attach.
 */
export const TAB_DETACH_PATH = "/api/tab/detach";
/**
 * A request that does nothing, timed by the browser to tell a tab starved of
 * connections from a working one.
 */
export const TAB_PING_PATH = "/api/tab/ping";

/** SSE `event:` names carried on the tab stream. */
export const TAB_STREAM_EVENTS = {
  /** First frame: `{ tabId }`, the id `POST /api/tab/attach` takes. */
  hello: "hello",
  /** `mcp.json` changed on disk: `{ type: "change" }`. */
  servers: "servers",
  /** A webhook receiver event, as `/api/events/webhook/deliveries` sends it. */
  webhook: "webhook",
  /** One session event: `{ sessionId, event }`, as `/api/mcp/events` sends `event`. */
  mcp: "mcp",
  /** A session's events end here, as its own stream used to: `{ sessionId }`. */
  sessionEnd: "session_end",
} as const;

export interface TabHello {
  tabId: string;
}

export interface TabSessionEnd {
  sessionId: string;
}

export interface TabSessionEvent {
  sessionId: string;
  event: unknown;
}

export interface TabAttachRequest {
  tabId: string;
  sessionId: string;
}
