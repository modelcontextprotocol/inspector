/**
 * The browser's half of the Events webhook receiver (#3064): registering a
 * subscription's signing secret with the backend, re-pointing the receiver's
 * public address, and listening for the deliveries the backend verified.
 *
 * This is `lib`, not `utils`: every function does network I/O against the
 * authenticated `/api/*` surface. The receiving and verifying happen in the
 * backend (`core/mcp/remote/node/webhookReceiver.ts`), because the server's
 * verification challenge and its retry decision both need an answer on the
 * server's own POST; the browser holds the subscriptions, so it is where a
 * verified delivery is routed and shown.
 */

import { parseSSE } from "@inspector/core/mcp/remote/remoteClientTransport.js";

export interface WebhookApiOptions {
  /** Base URL of the backend (typically `window.location.origin`). */
  baseUrl: string;
  /** Optional auth token for the `x-mcp-remote-auth` header. */
  authToken?: string;
  /** Fetch function to use (default: `globalThis.fetch`). Useful in tests. */
  fetchFn?: typeof fetch;
}

/** One event on the deliveries stream; mirrors the backend's `WebhookReceiverEvent`. */
export type WebhookStreamEvent =
  | {
      type: "delivery";
      subscriptionId: string;
      webhookId: string;
      receivedAt: string;
      body: unknown;
    }
  | {
      type: "rejected";
      subscriptionId?: string;
      receivedAt: string;
      status: number;
      reason: string;
    };

function request(
  opts: WebhookApiOptions,
  path: string,
  init: { method: string; body?: unknown; signal?: AbortSignal },
): Promise<Response> {
  const doFetch = opts.fetchFn ?? globalThis.fetch;
  const headers: Record<string, string> = {};
  if (init.body !== undefined) headers["Content-Type"] = "application/json";
  if (opts.authToken) headers["x-mcp-remote-auth"] = `Bearer ${opts.authToken}`;
  return doFetch(`${opts.baseUrl.replace(/\/$/, "")}${path}`, {
    method: init.method,
    headers,
    ...(init.body !== undefined && { body: JSON.stringify(init.body) }),
    ...(init.signal && { signal: init.signal }),
  });
}

async function errorOf(res: Response): Promise<string> {
  try {
    const body = (await res.json()) as { error?: unknown };
    if (typeof body.error === "string") return body.error;
  } catch {
    // Not JSON; the status is all there is.
  }
  return `HTTP ${res.status}`;
}

/**
 * Tell the receiver to accept deliveries signed with `secret`. Sent before
 * each webhook subscribe, since the server verifies the endpoint during it.
 * Throws when the backend refuses, so the subscribe is not sent to a callback
 * that would fail its challenge. `subscriptionId` is the id an earlier grant
 * of the same subscription returned: the server keeps it across a resubscribe,
 * so the receiver re-binds it to this (possibly regenerated) secret.
 */
export async function registerWebhookSecret(
  secret: string,
  opts: WebhookApiOptions,
  subscriptionId?: string,
): Promise<void> {
  const res = await request(opts, "/api/events/webhook/secrets", {
    method: "POST",
    body: { secret, ...(subscriptionId !== undefined && { subscriptionId }) },
  });
  if (!res.ok) {
    throw new Error(
      `The Inspector's webhook receiver refused the secret: ${await errorOf(res)}`,
    );
  }
}

/**
 * Re-point the receiver at a new public address for the life of the backend
 * process (`null` restores the configured one). Resolves to the callback URL
 * the backend now reports; throws with the backend's reason on a refusal.
 */
export async function setWebhookReceiverUrl(
  url: string | null,
  opts: WebhookApiOptions,
): Promise<string> {
  const res = await request(opts, "/api/events/webhook/receiver-url", {
    method: "PUT",
    body: { url },
  });
  if (!res.ok) throw new Error(await errorOf(res));
  const body = (await res.json()) as { url?: unknown };
  if (typeof body.url !== "string") {
    throw new Error("The backend did not report a webhook receiver URL.");
  }
  return body.url;
}

function parseStreamEvent(data: string): WebhookStreamEvent | undefined {
  try {
    const event = JSON.parse(data) as Partial<WebhookStreamEvent>;
    if (event.type === "delivery" && typeof event.subscriptionId === "string") {
      return event as WebhookStreamEvent;
    }
    if (event.type === "rejected" && typeof event.status === "number") {
      return event as WebhookStreamEvent;
    }
  } catch {
    // A frame that is not JSON is not one of ours.
  }
  return undefined;
}

/**
 * Listen for verified deliveries and refused POSTs until `signal` aborts.
 * Resolves when the stream ends (abort included); rejects when it cannot be
 * opened or fails mid-stream, so the caller can say so. Uses `fetch` rather
 * than `EventSource`, which cannot send the auth header.
 */
export async function listenForWebhookDeliveries(
  onEvent: (event: WebhookStreamEvent) => void,
  opts: WebhookApiOptions & { signal: AbortSignal },
): Promise<void> {
  let res: Response;
  try {
    res = await request(opts, "/api/events/webhook/deliveries", {
      method: "GET",
      signal: opts.signal,
    });
  } catch (err) {
    if (opts.signal.aborted) return;
    throw err;
  }
  if (!res.ok || !res.body) {
    throw new Error(
      `Could not listen for webhook deliveries: ${await errorOf(res)}`,
    );
  }
  try {
    for await (const { data } of parseSSE(res.body.getReader())) {
      const event = parseStreamEvent(data);
      if (event) onEvent(event);
    }
  } catch (err) {
    if (opts.signal.aborted) return;
    throw err;
  }
}
