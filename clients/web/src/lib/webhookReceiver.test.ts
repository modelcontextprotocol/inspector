import { describe, it, expect, vi } from "vitest";
import {
  listenForWebhookDeliveries,
  registerWebhookSecret,
  setWebhookReceiverUrl,
  type WebhookStreamEvent,
} from "./webhookReceiver";

const SECRET = `whsec_${btoa("s".repeat(32))}`;

function fetchReturning(response: Response | Error) {
  return vi.fn<typeof fetch>(async () => {
    if (response instanceof Error) throw response;
    return response;
  });
}

function sseResponse(...frames: string[]): Response {
  return new Response(
    new ReadableStream<Uint8Array>({
      start(controller) {
        for (const frame of frames) {
          controller.enqueue(new TextEncoder().encode(frame));
        }
        controller.close();
      },
    }),
    { headers: { "content-type": "text/event-stream" } },
  );
}

describe("registerWebhookSecret", () => {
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

describe("listenForWebhookDeliveries", () => {
  it("hands over each well-formed event and skips the rest", async () => {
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
    const fetchFn = fetchReturning(
      sseResponse(
        ": primed\n\n",
        `event: delivery\ndata: ${JSON.stringify(delivery)}\n\n`,
        "data: not json\n\n",
        `data: ${JSON.stringify({ type: "delivery" })}\n\n`,
        `data: ${JSON.stringify({ type: "other" })}\n\n`,
        `event: rejected\ndata: ${JSON.stringify(rejected)}\n\n`,
      ),
    );
    const events: WebhookStreamEvent[] = [];
    await listenForWebhookDeliveries((e) => events.push(e), {
      baseUrl: "http://h",
      fetchFn,
      signal: new AbortController().signal,
    });
    expect(events).toEqual([delivery, rejected]);
    expect(fetchFn.mock.calls[0]![1]).toMatchObject({ method: "GET" });
  });

  it("throws when the stream cannot be opened", async () => {
    await expect(
      listenForWebhookDeliveries(() => {}, {
        baseUrl: "http://h",
        fetchFn: fetchReturning(new Response(null, { status: 404 })),
        signal: new AbortController().signal,
      }),
    ).rejects.toThrow(/Could not listen for webhook deliveries: HTTP 404/);
    await expect(
      listenForWebhookDeliveries(() => {}, {
        baseUrl: "http://h",
        fetchFn: fetchReturning(new Error("offline")),
        signal: new AbortController().signal,
      }),
    ).rejects.toThrow("offline");
  });

  it("resolves quietly once aborted, before or during the stream", async () => {
    const aborted = new AbortController();
    aborted.abort();
    await expect(
      listenForWebhookDeliveries(() => {}, {
        baseUrl: "http://h",
        fetchFn: fetchReturning(new Error("aborted")),
        signal: aborted.signal,
      }),
    ).resolves.toBeUndefined();

    const controller = new AbortController();
    const failing = new Response(
      new ReadableStream<Uint8Array>({
        pull() {
          controller.abort();
          throw new Error("reset");
        },
      }),
    );
    await expect(
      listenForWebhookDeliveries(() => {}, {
        baseUrl: "http://h",
        fetchFn: fetchReturning(failing),
        signal: controller.signal,
      }),
    ).resolves.toBeUndefined();
  });

  it("throws on a stream that fails while not aborted", async () => {
    const failing = new Response(
      new ReadableStream<Uint8Array>({
        pull() {
          throw new Error("reset");
        },
      }),
    );
    await expect(
      listenForWebhookDeliveries(() => {}, {
        baseUrl: "http://h",
        fetchFn: fetchReturning(failing),
        signal: new AbortController().signal,
      }),
    ).rejects.toThrow("reset");
  });
});
