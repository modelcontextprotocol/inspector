// Toast ids that aren't owned by a feature-specific formatter module. The
// progress and task ids live beside their message formatters in
// `progressToasts.ts` / `taskToasts.ts`; these have no formatter of their
// own, so they land here.

// Stable toast id for the "response body dropped" warning, keyed per server so
// a request storm updates one persistent toast rather than stacking thousands
// (the drop event can fire rapidly). Mirrors the progress-toast dedupe pattern.
export function bodyDroppedToastId(serverId: string): string {
  return `fetch-body-dropped-${serverId}`;
}

// Stable toast id for the "custom headers changed, reconnect to apply" notice,
// keyed per server so repeated settings edits update one toast (#2460).
export function headersReconnectToastId(serverId: string): string {
  return `headers-reconnect-${serverId}`;
}

export const CLIENT_CONFIG_LOAD_ERROR_NOTIFICATION_ID =
  "client-config-load-error";

// One toast for a webhook POST the receiver refused that names no live
// subscription (#3064), so a burst of bad requests updates it rather than
// stacking. A refusal that does name one is logged on that subscription.
export const WEBHOOK_REJECTED_NOTIFICATION_ID = "events-webhook-rejected";

// The deliveries stream could not be opened or dropped (#3064).
export const WEBHOOK_STREAM_ERROR_NOTIFICATION_ID = "events-webhook-stream";
