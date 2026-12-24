import { createHmac, generateKeyPairSync, sign as edSign } from "node:crypto";
import { describe, it, expect, vi } from "vitest";
import {
  createWebhookReceiverApp,
  MAX_WEBHOOK_BINDINGS,
  MAX_WEBHOOK_BODY_BYTES,
  MAX_WEBHOOK_SECRETS,
  readCappedBytes,
  resolveWebhookReceiverUrl,
  WEBHOOK_ID_WINDOW,
  WebhookReceiver,
  type WebhookReceiverEvent,
} from "@inspector/core/mcp/remote/node/webhookReceiver.js";
import { WEBHOOK_RECEIVER_PATH } from "@inspector/core/mcp/remote/constants.js";
import type { Ed25519Jwk } from "@inspector/core/extension/events/serverIdentity.js";

/**
 * The backend webhook receiver (#3064): Standard Webhooks verification,
 * routing by `X-MCP-Subscription-Id`, the challenge, retry dedup, and the
 * HTTP route that wraps it.
 */

const NOW = Date.parse("2026-11-30T12:00:00.000Z");
const TS = String(Math.floor(NOW / 1000));

function secretOf(fill: string): string {
  return `whsec_${Buffer.from(fill.repeat(32)).toString("base64")}`;
}
const SECRET_A = secretOf("a");
const SECRET_B = secretOf("b");

function sign(secret: string, id: string, ts: string, body: string): string {
  const key = Buffer.from(secret.slice("whsec_".length), "base64");
  return createHmac("sha256", key)
    .update(`${id}.${ts}.${body}`)
    .digest("base64");
}

function signedHeaders(
  secret: string,
  body: string,
  {
    subscriptionId = "sub_1",
    webhookId = "msg_1",
    ts = TS,
    signature,
  }: {
    subscriptionId?: string;
    webhookId?: string;
    ts?: string;
    signature?: string;
  } = {},
): Headers {
  return new Headers({
    "webhook-id": webhookId,
    "webhook-timestamp": ts,
    "webhook-signature": signature ?? `v1,${sign(secret, webhookId, ts, body)}`,
    "x-mcp-subscription-id": subscriptionId,
  });
}

const enc = (s: string) => new TextEncoder().encode(s);

function receiverWithListener() {
  const receiver = new WebhookReceiver({ now: () => NOW });
  const events: WebhookReceiverEvent[] = [];
  receiver.subscribe((e) => {
    events.push(e);
  });
  return { receiver, events };
}

const occurrence = JSON.stringify({
  eventId: "e1",
  name: "incident.created",
  timestamp: "2026-11-30T12:00:00Z",
  data: {},
});

describe("WebhookReceiver", () => {
  it("registers only whsec_ secrets, idempotently", async () => {
    const receiver = new WebhookReceiver();
    expect(receiver.register("nope")).toBe(false);
    expect(receiver.register(SECRET_A)).toBe(true);
    expect(receiver.register(SECRET_A)).toBe(true);
  });

  it("answers the verification challenge without forwarding it", async () => {
    const { receiver, events } = receiverWithListener();
    receiver.register(SECRET_A);
    const body = JSON.stringify({ type: "verification", challenge: "n0nce" });
    expect(
      await receiver.receive({
        headers: signedHeaders(SECRET_A, body),
        body: enc(body),
      }),
    ).toEqual({ status: 200, body: { challenge: "n0nce" } });
    expect(events).toEqual([]);
  });

  it("forwards a verified delivery once, acknowledging a retry", async () => {
    const { receiver, events } = receiverWithListener();
    receiver.register(SECRET_A);
    const input = {
      headers: signedHeaders(SECRET_A, occurrence),
      body: enc(occurrence),
    };
    expect(await receiver.receive(input)).toEqual({ status: 204 });
    expect(await receiver.receive(input)).toEqual({ status: 204 });
    expect(events).toEqual([
      {
        type: "delivery",
        subscriptionId: "sub_1",
        webhookId: "msg_1",
        receivedAt: new Date(NOW).toISOString(),
        body: JSON.parse(occurrence),
        serverIdentity: "no-keys",
      },
    ]);
  });

  it("accepts any one of several signatures (rotation)", async () => {
    const { receiver, events } = receiverWithListener();
    receiver.register(SECRET_A);
    const good = sign(SECRET_A, "msg_1", TS, occurrence);
    const headers = signedHeaders(SECRET_A, occurrence, {
      signature: `v1,AAAA v1a,ignored v1,${good}`,
    });
    expect(
      (await receiver.receive({ headers, body: enc(occurrence) })).status,
    ).toBe(204);
    expect(events).toHaveLength(1);
  });

  it("holds a bound id to its secret until the browser re-binds it", async () => {
    const { receiver, events } = receiverWithListener();
    receiver.register(SECRET_A);
    receiver.register(SECRET_B);
    const first = signedHeaders(SECRET_A, occurrence);
    expect(
      (await receiver.receive({ headers: first, body: enc(occurrence) }))
        .status,
    ).toBe(204);
    // Another registered secret cannot act on the bound id: the id header is
    // unsigned, so this is one sender spoofing another's subscription.
    const spoof = signedHeaders(SECRET_B, occurrence, { webhookId: "msg_s" });
    expect(
      await receiver.receive({ headers: spoof, body: enc(occurrence) }),
    ).toEqual({ status: 401 });
    expect(events.at(-1)).toMatchObject({
      type: "rejected",
      reason: expect.stringMatching(/did not verify/),
    });
    // A resubscribe with a regenerated secret: the browser re-binds the id
    // (the server keeps it), and the new secret's challenge verifies.
    receiver.register(SECRET_B, "sub_1");
    const challenge = JSON.stringify({ type: "verification", challenge: "c" });
    expect(
      await receiver.receive({
        headers: signedHeaders(SECRET_B, challenge, { webhookId: "msg_c" }),
        body: enc(challenge),
      }),
    ).toEqual({ status: 200, body: { challenge: "c" } });
    const old = signedHeaders(SECRET_A, occurrence, { webhookId: "msg_o" });
    expect(
      (await receiver.receive({ headers: old, body: enc(occurrence) })).status,
    ).toBe(401);
  });

  it("dedups a webhook-id per subscription, not across them", async () => {
    const { receiver, events } = receiverWithListener();
    receiver.register(SECRET_A);
    for (const subscriptionId of ["sub_1", "sub_2", "sub_1"]) {
      await receiver.receive({
        headers: signedHeaders(SECRET_A, occurrence, { subscriptionId }),
        body: enc(occurrence),
      });
    }
    expect(
      events.map((e) => e.type === "delivery" && e.subscriptionId),
    ).toEqual(["sub_1", "sub_2"]);
  });

  it.each([
    ["no headers", new Headers(), /missing a Standard Webhooks header/],
    [
      "a stale timestamp",
      signedHeaders(SECRET_A, occurrence, { ts: String(Number(TS) - 301) }),
      /not within 5 minutes/,
    ],
    [
      "a future timestamp",
      signedHeaders(SECRET_A, occurrence, { ts: String(Number(TS) + 301) }),
      /not within 5 minutes/,
    ],
    [
      "a non-numeric timestamp",
      signedHeaders(SECRET_A, occurrence, { ts: "soon" }),
      /not within 5 minutes/,
    ],
    [
      "a bad signature",
      signedHeaders(SECRET_A, occurrence, { signature: "v1,AAAA" }),
      /did not verify/,
    ],
  ])("refuses %s, and reports it", async (_name, headers, reason) => {
    const { receiver, events } = receiverWithListener();
    receiver.register(SECRET_A);
    expect(await receiver.receive({ headers, body: enc(occurrence) })).toEqual({
      status: 401,
    });
    expect(events).toEqual([
      expect.objectContaining({
        type: "rejected",
        status: 401,
        reason: expect.stringMatching(reason),
      }),
    ]);
  });

  it("refuses everything while no secret is registered", async () => {
    const { receiver, events } = receiverWithListener();
    expect(
      (
        await receiver.receive({
          headers: signedHeaders(SECRET_A, occurrence),
          body: enc(occurrence),
        })
      ).status,
    ).toBe(401);
    expect(events[0]).toMatchObject({
      reason: expect.stringMatching(/no webhook secret is registered/),
    });
  });

  it("refuses a signed body that is not JSON", async () => {
    const { receiver, events } = receiverWithListener();
    receiver.register(SECRET_A);
    expect(
      await receiver.receive({
        headers: signedHeaders(SECRET_A, "{nope"),
        body: enc("{nope"),
      }),
    ).toEqual({ status: 400 });
    expect(events[0]).toMatchObject({ status: 400 });
  });

  it("answers 503 with no tab listening, then forwards the retry", async () => {
    const receiver = new WebhookReceiver({ now: () => NOW });
    receiver.register(SECRET_A);
    const input = {
      headers: signedHeaders(SECRET_A, occurrence),
      body: enc(occurrence),
    };
    expect(await receiver.receive(input)).toEqual({ status: 503 });
    const listener = vi.fn();
    const unsubscribe = receiver.subscribe(listener);
    expect(await receiver.receive(input)).toEqual({ status: 204 });
    expect(listener).toHaveBeenCalledTimes(1);
    unsubscribe();
    // A tab whose write fails did not take it: 503, and the retry is
    // forwarded once a tab does.
    receiver.subscribe(() => {
      throw new Error("a broken tab");
    });
    const failed = vi.fn(() => Promise.reject(new Error("stream closed")));
    receiver.subscribe(failed);
    const other = signedHeaders(SECRET_A, occurrence, { webhookId: "msg_2" });
    expect(
      await receiver.receive({ headers: other, body: enc(occurrence) }),
    ).toEqual({ status: 503 });
    const good = vi.fn();
    receiver.subscribe(good);
    expect(
      await receiver.receive({ headers: other, body: enc(occurrence) }),
    ).toEqual({ status: 204 });
    expect(good).toHaveBeenCalledTimes(1);
    receiver.close();
    const third = signedHeaders(SECRET_A, occurrence, { webhookId: "msg_3" });
    expect(
      await receiver.receive({ headers: third, body: enc(occurrence) }),
    ).toEqual({ status: 503 });
  });

  it("refuses a new subscription id past the binding cap, keeping existing ones", async () => {
    const { receiver } = receiverWithListener();
    receiver.register(SECRET_A);
    const challenge = JSON.stringify({ type: "verification", challenge: "c" });
    for (let i = 0; i < MAX_WEBHOOK_BINDINGS; i++) {
      await receiver.receive({
        headers: signedHeaders(SECRET_A, challenge, {
          subscriptionId: `sub_${i}`,
        }),
        body: enc(challenge),
      });
    }
    expect(
      await receiver.receive({
        headers: signedHeaders(SECRET_A, challenge, { subscriptionId: "new" }),
        body: enc(challenge),
      }),
    ).toEqual({ status: 503 });
    expect(
      (
        await receiver.receive({
          headers: signedHeaders(SECRET_A, occurrence, {
            subscriptionId: "sub_0",
          }),
          body: enc(occurrence),
        })
      ).status,
    ).toBe(204);
  });

  it("forgets the oldest webhook ids past the window", async () => {
    const { receiver, events } = receiverWithListener();
    receiver.register(SECRET_A);
    for (let i = 0; i <= WEBHOOK_ID_WINDOW; i++) {
      await receiver.receive({
        headers: signedHeaders(SECRET_A, occurrence, { webhookId: `m${i}` }),
        body: enc(occurrence),
      });
    }
    // m0 fell out of the window, so a retry of it is forwarded again.
    await receiver.receive({
      headers: signedHeaders(SECRET_A, occurrence, { webhookId: "m0" }),
      body: enc(occurrence),
    });
    expect(events).toHaveLength(WEBHOOK_ID_WINDOW + 2);
  });

  it("drops the oldest secret, and its bindings, past the cap", async () => {
    const { receiver } = receiverWithListener();
    receiver.register(SECRET_A);
    await receiver.receive({
      headers: signedHeaders(SECRET_A, occurrence),
      body: enc(occurrence),
    });
    for (let i = 0; i < MAX_WEBHOOK_SECRETS; i++) {
      receiver.register(
        `whsec_${Buffer.from(String(i).padStart(32, "x")).toString("base64")}`,
      );
    }
    const again = signedHeaders(SECRET_A, occurrence, { webhookId: "msg_2" });
    expect(
      (await receiver.receive({ headers: again, body: enc(occurrence) }))
        .status,
    ).toBe(401);
  });
});

describe("readCappedBytes", () => {
  const streamOf = (...chunks: string[]) =>
    new ReadableStream<Uint8Array>({
      start(controller) {
        for (const c of chunks) controller.enqueue(enc(c));
        controller.close();
      },
    });

  it("reads every chunk, and an absent body as empty", async () => {
    expect(
      Buffer.from((await readCappedBytes(streamOf("ab", "cd"), 4))!).toString(),
    ).toBe("abcd");
    expect(await readCappedBytes(null, 4)).toEqual(new Uint8Array(0));
  });

  it("stops past the cap", async () => {
    expect(await readCappedBytes(streamOf("ab", "cde"), 4)).toBeUndefined();
  });
});

describe("createWebhookReceiverApp", () => {
  const url = `http://localhost${WEBHOOK_RECEIVER_PATH}`;

  it("answers the challenge with a JSON body, and a delivery with 204", async () => {
    const { receiver } = receiverWithListener();
    receiver.register(SECRET_A);
    const app = createWebhookReceiverApp(receiver, WEBHOOK_RECEIVER_PATH);
    {
      const challenge = JSON.stringify({
        type: "verification",
        challenge: "x",
      });
      const res = await app.fetch(
        new Request(url, {
          method: "POST",
          headers: signedHeaders(SECRET_A, challenge),
          body: challenge,
        }),
      );
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ challenge: "x" });
      const delivered = await app.fetch(
        new Request(url, {
          method: "POST",
          headers: signedHeaders(SECRET_A, occurrence),
          body: occurrence,
        }),
      );
      expect(delivered.status).toBe(204);
    }
  });

  it("refuses an oversize body by its declared length or its bytes", async () => {
    const app = createWebhookReceiverApp(
      new WebhookReceiver(),
      WEBHOOK_RECEIVER_PATH,
    );
    const big = "x".repeat(MAX_WEBHOOK_BODY_BYTES + 1);
    const declared = await app.fetch(
      new Request(url, {
        method: "POST",
        headers: { "content-length": String(big.length) },
        body: big,
      }),
    );
    expect(declared.status).toBe(413);
    const streamed = await app.fetch(
      new Request(url, {
        method: "POST",
        body: new ReadableStream({
          start(controller) {
            controller.enqueue(enc(big));
            controller.close();
          },
        }),
        // @ts-expect-error -- `duplex` is required for a stream body in Node's fetch but missing from the DOM RequestInit type
        duplex: "half",
      }),
    );
    expect(streamed.status).toBe(413);
  });

  it("answers an unsigned POST with a bare 401", async () => {
    const app = createWebhookReceiverApp(
      new WebhookReceiver(),
      WEBHOOK_RECEIVER_PATH,
    );
    const res = await app.fetch(new Request(url, { method: "POST" }));
    expect(res.status).toBe(401);
    expect(await res.text()).toBe("");
  });
});

describe("resolveWebhookReceiverUrl", () => {
  it.each([
    ["https://abc.ngrok.app", "https://abc.ngrok.app/webhooks/events"],
    ["https://abc.ngrok.app/", "https://abc.ngrok.app/webhooks/events"],
    [
      "https://h.example/inspector/",
      "https://h.example/inspector/webhooks/events",
    ],
    ["https://h.example/webhooks/events", "https://h.example/webhooks/events"],
    ["https://h.example/webhooks/events/", "https://h.example/webhooks/events"],
    ["  http://localhost:6274 ", "http://localhost:6274/webhooks/events"],
  ])("resolves %s", (raw, url) => {
    expect(resolveWebhookReceiverUrl(raw, WEBHOOK_RECEIVER_PATH)).toEqual({
      url,
    });
  });

  it.each([
    ["not a url", /not an absolute URL/],
    ["ftp://h.example", /http:\/\/ or https:\/\//],
    ["https://u:p@h.example", /credentials/],
    ["https://h.example?x=1", /query string/],
    ["https://h.example#x", /query string/],
  ])("refuses %s", (raw, reason) => {
    const result = resolveWebhookReceiverUrl(raw, WEBHOOK_RECEIVER_PATH);
    expect("reason" in result && result.reason).toMatch(reason);
  });
});

/** An ed25519 key pair, with the public half as the card would publish it. */
function edKeyPair(kid?: string) {
  const { privateKey, publicKey } = generateKeyPairSync("ed25519");
  const { x } = publicKey.export({ format: "jwk" });
  const jwk: Ed25519Jwk = {
    kty: "OKP",
    crv: "Ed25519",
    x: x!,
    ...(kid !== undefined && { kid }),
  };
  const v1a = (id: string, ts: string, body: string): string =>
    `v1a,${edSign(null, Buffer.from(`${id}.${ts}.${body}`), privateKey).toString("base64")}`;
  return { jwk, v1a };
}

describe("WebhookReceiver server identity (v1a, #3370)", () => {
  async function deliver(
    receiver: WebhookReceiver,
    signature: string,
  ): Promise<number> {
    return (
      await receiver.receive({
        headers: signedHeaders(SECRET_A, occurrence, { signature }),
        body: enc(occurrence),
      })
    ).status;
  }
  const hmac = `v1,${sign(SECRET_A, "msg_1", TS, occurrence)}`;

  it("reports verified when a v1a signature matches a registered key", async () => {
    const { receiver, events } = receiverWithListener();
    const old = edKeyPair("old");
    const current = edKeyPair("new");
    expect(receiver.register(SECRET_A, undefined, [old.jwk, current.jwk])).toBe(
      true,
    );
    expect(
      await deliver(
        receiver,
        `${hmac} ${current.v1a("msg_1", TS, occurrence)}`,
      ),
    ).toBe(204);
    expect(events[0]).toMatchObject({ serverIdentity: "verified" });
  });

  it("reports failed for a v1a over other content, or malformed, but still accepts", async () => {
    const { receiver, events } = receiverWithListener();
    const pair = edKeyPair();
    receiver.register(SECRET_A, undefined, [pair.jwk]);
    expect(
      await deliver(
        receiver,
        `${hmac} ${pair.v1a("msg_1", TS, "other")} v1a,%%%`,
      ),
    ).toBe(204);
    expect(events[0]).toMatchObject({ serverIdentity: "failed" });
  });

  it("reports failed for a signature by a key the card does not publish", async () => {
    const { receiver, events } = receiverWithListener();
    receiver.register(SECRET_A, undefined, [edKeyPair().jwk]);
    await deliver(
      receiver,
      `${hmac} ${edKeyPair().v1a("msg_1", TS, occurrence)}`,
    );
    expect(events[0]).toMatchObject({ serverIdentity: "failed" });
  });

  it("reports absent when keys exist but no v1a was sent", async () => {
    const { receiver, events } = receiverWithListener();
    receiver.register(SECRET_A, undefined, [edKeyPair().jwk]);
    await deliver(receiver, hmac);
    expect(events[0]).toMatchObject({ serverIdentity: "absent" });
  });

  it("keeps HMAC the authority: a valid v1a never rescues a bad v1", async () => {
    const { receiver, events } = receiverWithListener();
    const pair = edKeyPair();
    receiver.register(SECRET_A, undefined, [pair.jwk]);
    expect(
      await deliver(receiver, `v1,AAAA ${pair.v1a("msg_1", TS, occurrence)}`),
    ).toBe(401);
    expect(events[0]).toMatchObject({ type: "rejected" });
  });

  it("replaces a secret's keys on re-registration, and drops them when none are sent", async () => {
    const { receiver, events } = receiverWithListener();
    const pair = edKeyPair();
    receiver.register(SECRET_A, undefined, [pair.jwk]);
    receiver.register(SECRET_A);
    await deliver(receiver, `${hmac} ${pair.v1a("msg_1", TS, occurrence)}`);
    expect(events[0]).toMatchObject({ serverIdentity: "no-keys" });
  });

  it("refuses a registration whose key will not import", () => {
    const receiver = new WebhookReceiver({ now: () => NOW });
    expect(
      receiver.register(SECRET_A, undefined, [
        { kty: "OKP", crv: "Ed25519", x: "AAAA" },
      ]),
    ).toBe(false);
  });
});

describe("WebhookReceiver across a reconnect (#3370)", () => {
  // A reconnected session resubscribes without the previous webhook id (its
  // fresh store never saw it), and the server hands back the same
  // deterministic id. Only the same secret keeps that id's binding valid,
  // which is why the browser keeps one secret per server.
  const second = JSON.stringify({ ...JSON.parse(occurrence), eventId: "e2" });

  async function bindThenReconnect(reconnectSecret: string): Promise<number> {
    const { receiver } = receiverWithListener();
    receiver.register(SECRET_A);
    expect(
      (
        await receiver.receive({
          headers: signedHeaders(SECRET_A, occurrence),
          body: enc(occurrence),
        })
      ).status,
    ).toBe(204);
    receiver.register(reconnectSecret);
    return (
      await receiver.receive({
        headers: signedHeaders(reconnectSecret, second, { webhookId: "msg_2" }),
        body: enc(second),
      })
    ).status;
  }

  it("verifies a delivery after a reconnect that reuses the server's secret", async () => {
    expect(await bindThenReconnect(SECRET_A)).toBe(204);
  });

  it("refuses one signed with a rotated secret the id was never re-bound to", async () => {
    expect(await bindThenReconnect(SECRET_B)).toBe(401);
  });
});
