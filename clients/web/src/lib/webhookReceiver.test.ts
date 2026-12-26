import { describe, it, expect, vi } from "vitest";
import {
  parseWebhookStreamEvent,
  registerWebhookSecret,
  setWebhookReceiverUrl,
} from "./webhookReceiver";

const SECRET = `whsec_${btoa("s".repeat(32))}`;

function fetchReturning(response: Response | Error) {
  return vi.fn<typeof fetch>(async () => {
    if (response instanceof Error) throw response;
    return response;
  });
}

describe("registerWebhookSecret", () => {
  it("sends the trusted card's signing keys, and omits an empty list (#3370)", async () => {
    const fetchFn = fetchReturning(new Response(null, { status: 204 }));
    const key = { kty: "OKP", crv: "Ed25519", kid: "k1", x: "x" } as const;
    await registerWebhookSecret(
      SECRET,
      { baseUrl: "http://h", fetchFn },
      "s1",
      [key],
    );
    await registerWebhookSecret(
      SECRET,
      { baseUrl: "http://h", fetchFn },
      "s1",
      [],
    );
    expect(fetchFn.mock.calls.map(([, init]) => init?.body)).toEqual([
      JSON.stringify({
        secret: SECRET,
        subscriptionId: "s1",
        signingKeys: [{ kty: "OKP", crv: "Ed25519", x: "x" }],
      }),
      JSON.stringify({ secret: SECRET, subscriptionId: "s1" }),
    ]);
  });

  it("POSTs the secret with the auth header", async () => {
    const fetchFn = fetchReturning(new Response(null, { status: 204 }));
    await registerWebhookSecret(SECRET, {
      baseUrl: "http://h/",
      authToken: "tok",
      fetchFn,
    });
    expect(fetchFn).toHaveBeenCalledWith(
      "http://h/api/events/webhook/secrets",
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "x-mcp-remote-auth": "Bearer tok",
        },
        body: JSON.stringify({ secret: SECRET }),
      },
    );
  });

  it("throws with the backend's reason, or the status", async () => {
    await expect(
      registerWebhookSecret(SECRET, {
        baseUrl: "http://h",
        fetchFn: fetchReturning(
          Response.json({ error: "secret must be whsec_" }, { status: 400 }),
        ),
      }),
    ).rejects.toThrow(/refused the secret: secret must be whsec_/);
    await expect(
      registerWebhookSecret(SECRET, {
        baseUrl: "http://h",
        fetchFn: fetchReturning(new Response("oops", { status: 500 })),
      }),
    ).rejects.toThrow(/HTTP 500/);
  });
});

it("sends the subscription id to re-bind, when given", async () => {
  const fetchFn = fetchReturning(new Response(null, { status: 204 }));
  await registerWebhookSecret(
    SECRET,
    { baseUrl: "http://h", fetchFn },
    "sub_1",
  );
  expect(fetchFn.mock.calls[0]![1]).toMatchObject({
    body: JSON.stringify({ secret: SECRET, subscriptionId: "sub_1" }),
  });
});

describe("setWebhookReceiverUrl", () => {
  it("PUTs the address and returns the URL the backend reports", async () => {
    const fetchFn = fetchReturning(
      Response.json({ url: "https://t.example/webhooks/events" }),
    );
    await expect(
      setWebhookReceiverUrl("https://t.example", {
        baseUrl: "http://h",
        fetchFn,
      }),
    ).resolves.toBe("https://t.example/webhooks/events");
    expect(fetchFn.mock.calls[0]![1]).toMatchObject({
      method: "PUT",
      body: JSON.stringify({ url: "https://t.example" }),
    });
  });

  it("throws on a refusal, and on a response with no URL", async () => {
    await expect(
      setWebhookReceiverUrl("ftp://x", {
        baseUrl: "http://h",
        fetchFn: fetchReturning(
          Response.json({ error: "Invalid address" }, { status: 400 }),
        ),
      }),
    ).rejects.toThrow("Invalid address");
    await expect(
      setWebhookReceiverUrl(null, {
        baseUrl: "http://h",
        fetchFn: fetchReturning(Response.json({})),
      }),
    ).rejects.toThrow(/did not report/);
  });
});

describe("parseWebhookStreamEvent", () => {
  it("returns each well-formed event and skips the rest", () => {
    const delivery = {
      type: "delivery",
      subscriptionId: "sub_1",
      webhookId: "m1",
      receivedAt: "t",
      body: {},
    };
    const rejected = {
      type: "rejected",
      receivedAt: "t",
      status: 401,
      reason: "bad",
    };
    expect(parseWebhookStreamEvent(JSON.stringify(delivery))).toEqual(delivery);
    expect(parseWebhookStreamEvent(JSON.stringify(rejected))).toEqual(rejected);
    expect(parseWebhookStreamEvent("not json")).toBeUndefined();
    expect(
      parseWebhookStreamEvent(JSON.stringify({ type: "delivery" })),
    ).toBeUndefined();
    expect(
      parseWebhookStreamEvent(JSON.stringify({ type: "other" })),
    ).toBeUndefined();
  });

  it("keeps a known serverIdentity and drops an unknown one (#3370)", () => {
    const delivery = {
      type: "delivery",
      subscriptionId: "sub_1",
      webhookId: "m1",
      receivedAt: "t",
      body: {},
    };
    expect(
      parseWebhookStreamEvent(
        JSON.stringify({ ...delivery, serverIdentity: "verified" }),
      ),
    ).toEqual({ ...delivery, serverIdentity: "verified" });
    expect(
      parseWebhookStreamEvent(
        JSON.stringify({ ...delivery, serverIdentity: "bogus" }),
      ),
    ).toEqual(delivery);
  });
});
