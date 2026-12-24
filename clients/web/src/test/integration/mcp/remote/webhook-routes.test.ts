import { createHmac, generateKeyPairSync, sign } from "node:crypto";
import { describe, it, expect } from "vitest";
import { createRemoteApp } from "@inspector/core/mcp/remote/node/server.js";
import { WEBHOOK_RECEIVER_PATH } from "@inspector/core/mcp/remote/constants.js";
import { parseSSE } from "@inspector/core/mcp/remote/remoteClientTransport.js";

/**
 * The backend's webhook receiver routes (#3064): the authenticated secret
 * registration, the receiver-URL override, and the deliveries stream, end to
 * end with the unauthenticated receiver app a server POSTs to.
 */

const RECEIVER = "http://localhost:6274/webhooks/events";
const { privateKey, publicKey } = generateKeyPairSync("ed25519");
const CARD_KEY = {
  kty: "OKP",
  crv: "Ed25519",
  kid: "k1",
  x: publicKey.export({ format: "jwk" }).x!,
};
const SECRET = `whsec_${Buffer.from("k".repeat(32)).toString("base64")}`;

function app(options: { webhookReceiverDefaultUrl?: string } = {}) {
  return createRemoteApp({
    dangerouslyOmitAuth: true,
    allowedOrigins: ["http://127.0.0.1:6274"],
    initialConfig: { defaultEnvironment: {} },
    webhookReceiverUrl: RECEIVER,
    ...options,
  });
}

const json = (method: string, path: string, body: unknown) =>
  new Request(`http://test${path}`, {
    method,
    headers: { "Content-Type": "application/json" },
    body: typeof body === "string" ? body : JSON.stringify(body),
  });

async function config(remote: ReturnType<typeof app>) {
  const res = await remote.app.request(new Request("http://test/api/config"));
  return (await res.json()) as {
    webhookReceiverUrl?: string;
    webhookReceiverDefaultUrl?: string;
  };
}

describe("webhook receiver routes", () => {
  it("are absent without a receiver URL", async () => {
    const remote = createRemoteApp({
      dangerouslyOmitAuth: true,
      allowedOrigins: ["http://127.0.0.1:6274"],
      initialConfig: { defaultEnvironment: {} },
    });
    expect(remote.webhookReceiverApp).toBeUndefined();
    expect(await config(remote)).not.toHaveProperty("webhookReceiverUrl");
    const res = await remote.app.request(
      json("POST", "/api/events/webhook/secrets", { secret: SECRET }),
    );
    expect(res.status).toBe(404);
  });

  it("reports the receiver URL and re-points it for the process", async () => {
    const remote = app({ webhookReceiverDefaultUrl: RECEIVER });
    expect(await config(remote)).toEqual(
      expect.objectContaining({
        webhookReceiverUrl: RECEIVER,
        webhookReceiverDefaultUrl: RECEIVER,
      }),
    );
    const set = await remote.app.request(
      json("PUT", "/api/events/webhook/receiver-url", {
        url: "https://abc.ngrok.app",
      }),
    );
    expect(await set.json()).toEqual({
      url: "https://abc.ngrok.app/webhooks/events",
    });
    expect((await config(remote)).webhookReceiverUrl).toBe(
      "https://abc.ngrok.app/webhooks/events",
    );
    const reset = await remote.app.request(
      json("PUT", "/api/events/webhook/receiver-url", { url: null }),
    );
    expect(await reset.json()).toEqual({ url: RECEIVER });
  });

  it.each([
    ["not JSON", "{", /Invalid JSON/],
    ["a number", { url: 7 }, /string or null/],
    ["a bad address", { url: "ftp://x" }, /Invalid address: it needs/],
  ])("refuses a receiver URL that is %s", async (_name, body, error) => {
    const res = await app().app.request(
      json("PUT", "/api/events/webhook/receiver-url", body),
    );
    expect(res.status).toBe(400);
    expect(((await res.json()) as { error: string }).error).toMatch(error);
  });

  it.each([
    ["not JSON", "{"],
    ["not a secret", { secret: "nope" }],
    ["missing", {}],
    [
      "with a non-string subscription id",
      { secret: SECRET, subscriptionId: 7 },
    ],
    [
      "with signingKeys that are not a list",
      { secret: SECRET, signingKeys: {} },
    ],
    [
      "with a signing key that is not ed25519",
      { secret: SECRET, signingKeys: [{ kty: "RSA" }] },
    ],
    [
      "with too many signing keys",
      { secret: SECRET, signingKeys: Array(17).fill(CARD_KEY) },
    ],
  ])("refuses a secret that is %s", async (_name, body) => {
    const res = await app().app.request(
      json("POST", "/api/events/webhook/secrets", body),
    );
    expect(res.status).toBe(400);
  });

  it("refuses an oversize request body", async () => {
    const res = await app().app.request(
      json("POST", "/api/events/webhook/secrets", {
        secret: "x".repeat(20_000),
      }),
    );
    expect(res.status).toBe(413);
  });

  it("streams a verified delivery to a listening tab", async () => {
    const remote = app();
    const registered = await remote.app.request(
      json("POST", "/api/events/webhook/secrets", {
        secret: SECRET,
        subscriptionId: "sub_1",
        signingKeys: [CARD_KEY],
      }),
    );
    expect(registered.status).toBe(204);

    const controller = new AbortController();
    const stream = await remote.app.request(
      new Request("http://test/api/events/webhook/deliveries", {
        signal: controller.signal,
      }),
    );
    expect(stream.headers.get("content-type")).toMatch(/text\/event-stream/);
    const reader = stream.body!.getReader();
    // The priming comment proves the subscription is registered.
    await reader.read();

    const body = JSON.stringify({
      eventId: "e1",
      name: "incident.created",
      timestamp: "2026-11-30T12:00:00Z",
      data: {},
    });
    const ts = String(Math.floor(Date.now() / 1000));
    const key = Buffer.from(SECRET.slice(6), "base64");
    const signature = createHmac("sha256", key)
      .update(`msg_1.${ts}.${body}`)
      .digest("base64");
    const posted = await remote.webhookReceiverApp!.fetch(
      new Request(`http://tunnel.example${WEBHOOK_RECEIVER_PATH}`, {
        method: "POST",
        headers: {
          "webhook-id": "msg_1",
          "webhook-timestamp": ts,
          "webhook-signature": `v1,${signature} v1a,${sign(null, Buffer.from(`msg_1.${ts}.${body}`), privateKey).toString("base64")}`,
          "x-mcp-subscription-id": "sub_1",
        },
        body,
      }),
    );
    expect(posted.status).toBe(204);

    const frames = parseSSE(reader);
    const first = await frames.next();
    expect(first.value?.event).toBe("delivery");
    expect(JSON.parse(first.value!.data)).toMatchObject({
      type: "delivery",
      subscriptionId: "sub_1",
      body: JSON.parse(body),
      serverIdentity: "verified",
    });
    controller.abort();
    await reader.cancel().catch(() => {});
    await remote.close();
  });
});
