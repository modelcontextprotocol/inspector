/**
 * The web backend's Events webhook receiver (SEP-3415, #3064): verifies each
 * POST an MCP server sends to the Inspector's callback URL and hands the
 * verified ones to the browser tabs listening for them.
 *
 * ## Why the backend verifies, not the browser
 *
 * The browser holds every subscription and generates every secret, so it
 * could verify a delivery itself — except that two answers have to be given
 * synchronously, on the server's own POST: the endpoint-verification
 * challenge (`{"type":"verification","challenge":…}`, echoed back in a 2xx
 * body before `events/subscribe` can succeed), and the status code that tells
 * the server whether to retry. So the browser registers each secret here
 * before subscribing ({@link WebhookReceiver.register}), and this module
 * answers the POST.
 *
 * ## The trust boundary is the signature
 *
 * The route is outside `/api/*` (the server cannot hold the API token), so a
 * request is acted on only once a `v1,` Standard Webhooks signature verifies
 * against a registered secret: HMAC-SHA256 over
 * `webhook-id.webhook-timestamp.<raw body>`, compared in constant time, with
 * the timestamp within {@link WEBHOOK_TIMESTAMP_TOLERANCE_S} of now. Anything
 * else is refused with 401 **and reported** to the listening tabs, so a
 * misconfigured sender is visible rather than silently dropped. An unverified
 * request discloses nothing: the refusal carries no detail.
 *
 * ## Routing
 *
 * One shared path; `X-MCP-Subscription-Id` names the subscription. A
 * subscription's first request (normally the challenge) carries an id this
 * receiver has not seen, so it is checked against every registered secret and
 * bound to the one that verifies; after that only the bound secret is tried,
 * since the id header is unsigned. A resubscribe with a regenerated secret
 * keeps the same id (spec), so the browser registers the new secret together
 * with the id it expects, which moves the binding. The browser routes the forwarded delivery to its subscription by
 * the same id, matched against the `id` the subscribe returned.
 *
 * ## What is forwarded, and what the server is told
 *
 * - The challenge is answered here and never forwarded (spec).
 * - A repeat `webhook-id` (a retry of something already forwarded) is
 *   acknowledged and not forwarded again.
 * - With no tab listening, or none that took the write, the answer is 503:
 *   the spec has the endpoint hold its 2xx until the delivery is forwarded,
 *   and 503 is retryable.
 * - Otherwise the parsed body is forwarded and the answer is 204.
 *
 * Secrets live for the process (a webhook grant can outlive a tab), capped at
 * {@link MAX_WEBHOOK_SECRETS} with the oldest dropped first.
 *
 * ## Server identity (`v1a,`, #3370)
 *
 * A secret may be registered with the ed25519 keys the connected server's
 * **trusted** Server Card publishes (`core/extension/events/serverIdentity.ts`
 * decides which keys qualify; this module never reads a card). Once a request
 * has passed the HMAC, its `v1a,` signatures over the same
 * `webhook-id.webhook-timestamp.<raw body>` are checked against those keys,
 * and the delivery carries the outcome as `serverIdentity`. It never refuses a
 * delivery: the HMAC is the authority, and endpoints that do not enforce
 * server identity ignore `v1a,` (spec). Standard Webhooks' `v1a,` carries no
 * key id, so every registered key is tried.
 */

import {
  createHmac,
  createPublicKey,
  timingSafeEqual,
  verify,
  type KeyObject,
} from "node:crypto";
import { Hono } from "hono";
import type {
  Ed25519Jwk,
  ServerIdentityStatus,
} from "../../../extension/events/serverIdentity.js";
import {
  isWebhookSecret,
  WEBHOOK_SECRET_PREFIX,
} from "../../../extension/events/webhookSecret.js";

/** How far a `webhook-timestamp` may be from now, in seconds (spec: 5 minutes). */
const WEBHOOK_TIMESTAMP_TOLERANCE_S = 5 * 60;
/** The largest delivery body accepted (spec: bodies SHOULD stay within 256 KiB). */
export const MAX_WEBHOOK_BODY_BYTES = 256 * 1024;
/** Registered secrets kept; the oldest is dropped past this. */
export const MAX_WEBHOOK_SECRETS = 256;
/** Recent `webhook-id`s remembered, to acknowledge a retry without re-forwarding. */
export const WEBHOOK_ID_WINDOW = 1000;
/**
 * Subscription ids bound to a secret at once. The id header is unsigned, so a
 * replayed signed request could name any number of ids; past this, a new id
 * is refused (retryable) rather than an existing binding evicted — forgetting
 * a live binding would let another registered secret claim its id.
 */
export const MAX_WEBHOOK_BINDINGS = 4096;

/** What a listening tab is told about one inbound POST. */
export type WebhookReceiverEvent =
  | {
      type: "delivery";
      /** `X-MCP-Subscription-Id`: the `id` the subscribe returned. */
      subscriptionId: string;
      webhookId: string;
      receivedAt: string;
      /** The verified body, parsed: an occurrence or a control envelope. */
      body: unknown;
      /** The `v1a,` check against the subscription's trusted card keys. */
      serverIdentity: ServerIdentityStatus;
    }
  | {
      type: "rejected";
      /** The id the request claimed, when it claimed one. Unverified. */
      subscriptionId?: string;
      receivedAt: string;
      /** The status the receiver answered with. */
      status: number;
      reason: string;
    };

/**
 * A listening tab. Returns (or resolves) once the event is written to the
 * tab; a throw or a rejection means it was not. A delivery is acknowledged to
 * the server only once at least one listener took it.
 */
export type WebhookReceiverListener = (
  event: WebhookReceiverEvent,
) => void | Promise<void>;

/** Every status the receiver answers with (413 is the route's, before this). */
export type WebhookReceiverStatus = 200 | 204 | 400 | 401 | 503;

/** The answer to one inbound POST. */
export interface WebhookReceiverResponse {
  status: WebhookReceiverStatus;
  /** A JSON body; only the challenge answer carries one. */
  body?: Record<string, unknown>;
}

export interface WebhookReceiveInput {
  headers: Headers;
  body: Uint8Array;
}

export interface WebhookReceiverOptions {
  /** The clock, in milliseconds; tests pass a fixed one. */
  now?: () => number;
}

const SUBSCRIPTION_ID_HEADER = "x-mcp-subscription-id";

/** The HMAC key a `whsec_` secret names: the base64 after the prefix. */
function secretKey(secret: string): Buffer {
  return Buffer.from(secret.slice(WEBHOOK_SECRET_PREFIX.length), "base64");
}

/** The `v1,` signatures in a `webhook-signature` header, decoded. */
function v1Signatures(header: string): Buffer[] {
  return header
    .split(" ")
    .filter((part) => part.startsWith("v1,"))
    .map((part) => Buffer.from(part.slice(3), "base64"));
}

/**
 * Whether one of `signatures` is HMAC-SHA256(`key`, `signed`). Every
 * signature is compared in constant time; a length mismatch is a mismatch.
 */
function verifies(key: Buffer, signed: Buffer, signatures: Buffer[]): boolean {
  const expected = createHmac("sha256", key).update(signed).digest();
  return signatures.some(
    (sig) => sig.length === expected.length && timingSafeEqual(sig, expected),
  );
}

/** The `v1a,` signatures in a `webhook-signature` header, decoded. */
function v1aSignatures(header: string): Buffer[] {
  return header
    .split(" ")
    .filter((part) => part.startsWith("v1a,"))
    .map((part) => Buffer.from(part.slice(4), "base64"));
}

/**
 * The outcome of checking `signatures` (`v1a,`) over `signed` against `keys`.
 * HMAC has already passed; this only reports.
 */
function serverIdentityOf(
  keys: readonly KeyObject[],
  signed: Buffer,
  signatures: Buffer[],
): ServerIdentityStatus {
  if (keys.length === 0) return "no-keys";
  if (signatures.length === 0) return "absent";
  return signatures.some((sig) =>
    keys.some((key) => {
      try {
        return verify(null, signed, key, sig);
      } catch {
        // A malformed signature is a failed one, not a crash.
        return false;
      }
    }),
  )
    ? "verified"
    : "failed";
}

/** Whether `body` is the endpoint-verification envelope. */
function challengeOf(body: unknown): string | undefined {
  if (body === null || typeof body !== "object") return undefined;
  const { type, challenge } = body as { type?: unknown; challenge?: unknown };
  return type === "verification" && typeof challenge === "string"
    ? challenge
    : undefined;
}

export class WebhookReceiver {
  /** Registered secrets, oldest first, each with its decoded key. */
  private readonly secrets = new Map<string, Buffer>();
  /** Each secret's trusted card keys (#3370); absent means none. */
  private readonly signingKeys = new Map<string, KeyObject[]>();
  /** Subscription id → the secret its first verified request used. */
  private readonly bound = new Map<string, string>();
  private readonly seen = new Set<string>();
  private readonly listeners = new Set<WebhookReceiverListener>();
  private readonly now: () => number;

  constructor(options: WebhookReceiverOptions = {}) {
    this.now = options.now ?? Date.now;
  }

  /**
   * Accept deliveries signed with `secret`. Idempotent; refuses a value that
   * is not a `whsec_` secret (the subscribe would be refused for it anyway).
   * With `subscriptionId` — the id a previous grant of the same subscription
   * returned — that id is (re)bound to this secret.
   *
   * `signingKeys` are the trusted card's ed25519 keys, already checked by
   * `checkEd25519Jwk`; each registration replaces the secret's previous set,
   * so a card that dropped its keys stops verifying. Refused (false) when a
   * key will not import.
   */
  register(
    secret: string,
    subscriptionId?: string,
    signingKeys: readonly Ed25519Jwk[] = [],
  ): boolean {
    if (!isWebhookSecret(secret)) return false;
    let keys: KeyObject[];
    try {
      keys = signingKeys.map((jwk) =>
        createPublicKey({
          key: { kty: jwk.kty, crv: jwk.crv, x: jwk.x },
          format: "jwk",
        }),
      );
    } catch {
      return false;
    }
    if (keys.length > 0) this.signingKeys.set(secret, keys);
    else this.signingKeys.delete(secret);
    // A resubscribe the browser knows the server id of: bind it now, so the
    // new secret's challenge verifies against a binding the old one held.
    if (subscriptionId !== undefined) this.bound.set(subscriptionId, secret);
    if (this.secrets.has(secret)) return true;
    this.secrets.set(secret, secretKey(secret));
    if (this.secrets.size > MAX_WEBHOOK_SECRETS) {
      // Maps iterate in insertion order: the first key is the oldest.
      const oldest = this.secrets.keys().next().value!;
      this.secrets.delete(oldest);
      this.signingKeys.delete(oldest);
      for (const [id, s] of this.bound) {
        if (s === oldest) this.bound.delete(id);
      }
    }
    return true;
  }

  /** Listen for deliveries and rejections; returns the unsubscribe. */
  subscribe(listener: WebhookReceiverListener): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  /** Stop forwarding; registered secrets are kept. */
  close(): void {
    this.listeners.clear();
  }

  /** Verify one inbound POST and decide its answer. */
  async receive({
    headers,
    body,
  }: WebhookReceiveInput): Promise<WebhookReceiverResponse> {
    const subscriptionId = headers.get(SUBSCRIPTION_ID_HEADER) ?? undefined;
    const reject = (
      status: 400 | 401,
      reason: string,
    ): WebhookReceiverResponse => {
      // void: reported, not awaited — `emit` settles every listener and
      // never rejects, and the refusal is the answer either way.
      void this.emit({
        type: "rejected",
        ...(subscriptionId !== undefined && { subscriptionId }),
        receivedAt: new Date(this.now()).toISOString(),
        status,
        reason,
      });
      return { status };
    };

    const webhookId = headers.get("webhook-id");
    const timestamp = headers.get("webhook-timestamp");
    const signature = headers.get("webhook-signature");
    if (!webhookId || !timestamp || !signature || !subscriptionId) {
      return reject(
        401,
        "missing a Standard Webhooks header (webhook-id, webhook-timestamp, webhook-signature) or X-MCP-Subscription-Id",
      );
    }
    const seconds = /^\d+$/.test(timestamp) ? Number(timestamp) : NaN;
    if (
      !Number.isFinite(seconds) ||
      Math.abs(this.now() / 1000 - seconds) > WEBHOOK_TIMESTAMP_TOLERANCE_S
    ) {
      return reject(
        401,
        `webhook-timestamp is not within ${WEBHOOK_TIMESTAMP_TOLERANCE_S / 60} minutes of now`,
      );
    }

    // A bound id verifies only against its own secret: the id header is
    // unsigned, so letting any registered secret match a bound id would let
    // one sender act on another's subscription. A regenerated secret is
    // re-bound explicitly, through `register`, by the authenticated browser.
    const boundSecret = this.bound.get(subscriptionId);
    const candidates =
      boundSecret !== undefined ? [boundSecret] : [...this.secrets.keys()];
    if (candidates.length === 0) {
      return reject(
        401,
        "no webhook secret is registered with this Inspector — subscribe from the Events tab first",
      );
    }
    const signed = Buffer.concat([
      Buffer.from(`${webhookId}.${timestamp}.`, "utf8"),
      body,
    ]);
    const signatures = v1Signatures(signature);
    const matched = candidates.find((secret) =>
      verifies(this.secrets.get(secret)!, signed, signatures),
    );
    if (matched === undefined) {
      return reject(
        401,
        "the signature did not verify against the subscription's secret",
      );
    }
    if (boundSecret === undefined) {
      if (this.bound.size >= MAX_WEBHOOK_BINDINGS) {
        // Retryable: a binding frees up when its secret is dropped.
        return { status: 503 };
      }
      this.bound.set(subscriptionId, matched);
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(Buffer.from(body).toString("utf8"));
    } catch {
      return reject(400, "the signed body is not valid JSON");
    }

    const challenge = challengeOf(parsed);
    if (challenge !== undefined) return { status: 200, body: { challenge } };

    // A retry of something already forwarded: acknowledge, don't repeat.
    // Keyed per subscription, so two senders' ids cannot collide.
    const seenKey = `${subscriptionId}\u0000${webhookId}`;
    if (this.seen.has(seenKey)) return { status: 204 };
    if (this.listeners.size === 0) {
      // Nothing to forward to; retryable, so the server tries again later.
      return { status: 503 };
    }
    // Claimed before the forward, so a concurrent retry is not forwarded too;
    // released again if no tab took it, so the server's retry is.
    this.seen.add(seenKey);
    if (this.seen.size > WEBHOOK_ID_WINDOW) {
      this.seen.delete(this.seen.values().next().value!);
    }
    const forwarded = await this.emit({
      type: "delivery",
      subscriptionId,
      webhookId,
      receivedAt: new Date(this.now()).toISOString(),
      body: parsed,
      serverIdentity: serverIdentityOf(
        this.signingKeys.get(matched) ?? [],
        signed,
        v1aSignatures(signature),
      ),
    });
    if (!forwarded) {
      this.seen.delete(seenKey);
      return { status: 503 };
    }
    return { status: 204 };
  }

  /** Hand `event` to every tab; whether at least one took it. */
  private async emit(event: WebhookReceiverEvent): Promise<boolean> {
    const results = await Promise.allSettled(
      [...this.listeners].map(async (listener) => listener(event)),
    );
    // One tab's broken stream must not keep the rest from hearing it.
    return results.some((r) => r.status === "fulfilled");
  }
}

/**
 * Read a request body as bytes, or `undefined` once it passes `maxBytes`.
 * Raw bytes, not text: the signature covers the body exactly as sent.
 */
export async function readCappedBytes(
  body: ReadableStream<Uint8Array> | null,
  maxBytes: number,
): Promise<Uint8Array | undefined> {
  if (!body) return new Uint8Array(0);
  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > maxBytes) {
      await reader.cancel().catch(() => {});
      return undefined;
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks);
}

/**
 * The unauthenticated receiver route, as a Hono app answering `POST` on
 * `path`. Mounted by the web backends ahead of their Host allow-list: a
 * tunnel forwards with its own public `Host`, and the signature, not the
 * Host, is what this route trusts.
 */
export function createWebhookReceiverApp(
  receiver: WebhookReceiver,
  path: string,
): Hono {
  const app = new Hono();
  app.post(path, async (c) => {
    const declared = Number(c.req.header("content-length"));
    const body =
      Number.isFinite(declared) && declared > MAX_WEBHOOK_BODY_BYTES
        ? undefined
        : await readCappedBytes(c.req.raw.body, MAX_WEBHOOK_BODY_BYTES);
    if (body === undefined) return c.body(null, 413);
    const result = await receiver.receive({
      headers: c.req.raw.headers,
      body,
    });
    return result.body ? c.json(result.body, 200) : c.body(null, result.status);
  });
  return app;
}

/** A resolved receiver URL, or why the value was refused. */
export type WebhookReceiverUrlResult = { url: string } | { reason: string };

/**
 * The callback URL deliveries reach the receiver at, from a public base the
 * user supplies (`--webhook-public-address`, `MCP_WEBHOOK_PUBLIC_ADDRESS`, or
 * the Settings field): an absolute `http(s)` URL with no credentials, query
 * or fragment. The receiver path is appended to the base's path, unless the
 * value already ends in it (a pasted full callback URL), so a tunnel's bare
 * origin and a full callback URL both work.
 *
 * Plain `http` is accepted here: it is the bind-derived default, and a
 * conformant server refuses it at subscribe with a message that says why.
 */
export function resolveWebhookReceiverUrl(
  raw: string,
  receiverPath: string,
): WebhookReceiverUrlResult {
  let url: URL;
  try {
    url = new URL(raw.trim());
  } catch {
    return { reason: "it is not an absolute URL" };
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    return { reason: "it needs an http:// or https:// scheme" };
  }
  if (url.username || url.password) {
    return { reason: "it must not carry credentials" };
  }
  if (url.search || url.hash) {
    return { reason: "it must not carry a query string or fragment" };
  }
  const base = url.pathname.replace(/\/+$/, "");
  url.pathname = base.endsWith(receiverPath) ? base : `${base}${receiverPath}`;
  return { url: url.href };
}
