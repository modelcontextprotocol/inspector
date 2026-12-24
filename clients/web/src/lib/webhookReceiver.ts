/**
 * The browser's half of the Events webhook receiver (#3064): registering a
 * subscription's signing secret with the backend, re-pointing the receiver's
 * public address, and reading the deliveries the backend verified off the
 * tab event stream.
 *
 * This is `lib`, not `utils`: every function does network I/O against the
 * authenticated `/api/*` surface. The receiving and verifying happen in the
 * backend (`core/mcp/remote/node/webhookReceiver.ts`), because the server's
 * verification challenge and its retry decision both need an answer on the
 * server's own POST; the browser holds the subscriptions, so it is where a
 * verified delivery is routed and shown.
 */

import type {
  Ed25519Jwk,
  ServerIdentityStatus,
} from "@inspector/core/extension/events/serverIdentity.js";
import { REMOTE_AUTH_HEADER } from "@inspector/core/mcp/remote/constants.js";

/** Every `serverIdentity` a delivery frame may carry (#3370). */
const SERVER_IDENTITY_STATUSES: readonly ServerIdentityStatus[] = [
  "verified",
  "failed",
  "absent",
  "no-keys",
];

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
      /** The receiver's `v1a,` check (#3370); absent from an older backend. */
      serverIdentity?: ServerIdentityStatus;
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
  init: { method: string; body: unknown },
): Promise<Response> {
  const doFetch = opts.fetchFn ?? globalThis.fetch;
  const headers: Record<string, string> = {
    "Content-Type": "application/json",
  };
  if (opts.authToken) headers[REMOTE_AUTH_HEADER] = `Bearer ${opts.authToken}`;
  return doFetch(`${opts.baseUrl.replace(/\/$/, "")}${path}`, {
    method: init.method,
    headers,
    body: JSON.stringify(init.body),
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
 * `signingKeys` are the trusted Server Card's ed25519 keys (#3370), which the
 * receiver checks `v1a,` signatures against; only `trustedSigningKeys` should
 * produce them.
 */
export async function registerWebhookSecret(
  secret: string,
  opts: WebhookApiOptions,
  subscriptionId?: string,
  signingKeys: readonly Ed25519Jwk[] = [],
): Promise<void> {
  const res = await request(opts, "/api/events/webhook/secrets", {
    method: "POST",
    body: {
      secret,
      ...(subscriptionId !== undefined && { subscriptionId }),
      // Only what verification uses: a `kid` is unbounded card text, and
      // the receiver tries every key anyway (`v1a,` names none).
      ...(signingKeys.length > 0 && {
        signingKeys: signingKeys.map(({ kty, crv, x }) => ({ kty, crv, x })),
      }),
    },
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

/**
 * Read one webhook frame off the tab event stream (#3107). `undefined` for a
 * frame that is not one of ours.
 */
export function parseWebhookStreamEvent(
  data: string,
): WebhookStreamEvent | undefined {
  try {
    const event = JSON.parse(data) as Partial<WebhookStreamEvent>;
    if (event.type === "delivery" && typeof event.subscriptionId === "string") {
      // An identity value this build does not know is dropped, not shown as
      // a badge it has no label for.
      const { serverIdentity, ...rest } = event;
      return SERVER_IDENTITY_STATUSES.some((s) => s === serverIdentity)
        ? (event as WebhookStreamEvent)
        : (rest as WebhookStreamEvent);
    }
    if (event.type === "rejected" && typeof event.status === "number") {
      return event as WebhookStreamEvent;
    }
  } catch {
    // A frame that is not JSON is not one of ours.
  }
  return undefined;
}
