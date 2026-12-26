import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import {
  EventSubscriptionsState,
  MAX_PENDING_WEBHOOK_DELIVERIES,
} from "@inspector/core/mcp/state/eventSubscriptionsState.js";
import { EVENTS_ERROR_CODES } from "@inspector/core/extension/events/constants.js";
import type { EventType } from "@inspector/core/extension/events/schemas.js";
import { eventSubscriptionKey } from "@inspector/core/extension/events/canonicalJson.js";
import { EventsEngineFakeClient } from "./eventsFake";

/**
 * Webhook deliveries the host's receiver forwarded (#3064): routed by the id
 * the subscribe returned, logged like any occurrence, the `gap` and
 * `terminated` control envelopes, malformed bodies, deliveries that beat
 * their subscribe answer, and refused POSTs.
 */

const hooked: EventType = {
  name: "incident.created",
  delivery: ["webhook"],
  inputSchema: { type: "object" },
  payloadSchema: {
    type: "object",
    properties: { title: { type: "string" } },
    required: ["title"],
  },
};

const URL_A = "https://hooks.example.com/a";
const NOW = Date.parse("2026-11-24T12:00:00.000Z");
const HOUR = 3_600_000;

const occurrence = (eventId: string, extra: Record<string, unknown> = {}) => ({
  eventId,
  name: "incident.created",
  timestamp: "2026-11-24T12:00:00Z",
  data: { title: "pool exhausted" },
  ...extra,
});

const flush = () => vi.advanceTimersByTimeAsync(0);

describe("EventSubscriptionsState webhook deliveries (#3064)", () => {
  let client: EventsEngineFakeClient;
  let state: EventSubscriptionsState;

  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
    client = new EventsEngineFakeClient();
    state = new EventSubscriptionsState(client, { random: () => 0 });
  });

  afterEach(() => {
    state.destroy();
    vi.useRealTimers();
  });

  async function granted(id = "sub_1") {
    client.subscribeResults.push({
      id,
      refreshBefore: new Date(NOW + HOUR).toISOString(),
      cursor: "c0",
      truncated: false,
    });
    const sub = state.subscribe(hooked, {
      mode: "webhook",
      webhook: { url: URL_A },
    });
    await flush();
    return sub.id;
  }

  it("logs a routed occurrence, validates it, dedups it and moves the cursor", async () => {
    const id = await granted();
    expect(
      state.receiveWebhookDelivery("sub_1", occurrence("e1", { cursor: "c1" })),
    ).toBe(true);
    expect(state.receiveWebhookDelivery("sub_1", occurrence("e1"))).toBe(true);
    state.receiveWebhookDelivery("sub_1", {
      ...occurrence("e2"),
      data: { nope: 1 },
    });
    const sub = state.getSubscription(id)!;
    expect(sub.cursor).toBe("c1");
    expect(sub.lastMessageAt).toBeInstanceOf(Date);
    expect(sub.counts).toMatchObject({
      events: 2,
      duplicates: 1,
      invalidPayloads: 1,
    });
    const events = state.getLog().filter((e) => e.kind === "event");
    expect(events.map((e) => e.kind === "event" && e.payload)).toEqual([
      "valid",
      "invalid",
    ]);
    // The next refresh resumes from the delivered cursor.
    await vi.advanceTimersByTimeAsync(HOUR);
    expect(client.subscribeEvents.mock.calls[1]![1]).toMatchObject({
      cursor: "c1",
    });
  });

  it("applies a gap envelope's cursor, with a null for a missing one", async () => {
    const id = await granted();
    state.receiveWebhookDelivery("sub_1", { type: "gap", cursor: "c9" });
    expect(state.getSubscription(id)!.cursor).toBe("c9");
    state.receiveWebhookDelivery("sub_1", { type: "gap" });
    const sub = state.getSubscription(id)!;
    expect(sub.cursor).toBeNull();
    expect(sub.counts.gaps).toBe(2);
    expect(state.getLog().map((e) => e.kind)).toEqual(["gap", "gap"]);
  });

  it("ends the subscription on a terminated envelope", async () => {
    const id = await granted();
    state.receiveWebhookDelivery("sub_1", {
      type: "terminated",
      error: { code: EVENTS_ERROR_CODES.Forbidden, message: "Revoked" },
    });
    const sub = state.getSubscription(id)!;
    expect(sub.status).toBe("terminated");
    expect(sub.termination?.reason).toBe("forbidden");
    // Ended: a later delivery for the id is held, not routed.
    expect(state.receiveWebhookDelivery("sub_1", occurrence("e1"))).toBe(false);
  });

  it("reads a malformed terminated error as NotFound", async () => {
    const id = await granted();
    state.receiveWebhookDelivery("sub_1", { type: "terminated", error: 7 });
    const sub = state.getSubscription(id)!;
    expect(sub.termination?.error.code).toBe(EVENTS_ERROR_CODES.NotFound);
    await flush();
  });

  it.each([
    [{ type: "mystery" }, /unknown control type: mystery/],
    [{ type: { toString: null } }, /unknown control type: \{"toString":null\}/],
    [{ eventId: 1 }, /not an event occurrence/],
    ["text", /not an event occurrence/],
    [null, /not an event occurrence/],
  ])("logs %j as an error", async (body, message) => {
    const id = await granted();
    state.receiveWebhookDelivery("sub_1", body);
    const [entry] = state.getLog();
    expect(entry).toMatchObject({ kind: "error" });
    expect(entry!.kind === "error" && entry!.error.message).toMatch(message);
    expect(state.getSubscription(id)!.counts.errors).toBe(1);
  });

  it("keeps a cursor when an occurrence carries none", async () => {
    const id = await granted();
    state.receiveWebhookDelivery("sub_1", occurrence("e1"));
    expect(state.getSubscription(id)!.cursor).toBe("c0");
  });

  it("holds a delivery that beats its subscribe answer, then replays it", async () => {
    let answer!: () => void;
    client.subscribeEvents.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          answer = () =>
            resolve({
              id: "sub_late",
              refreshBefore: new Date(NOW + HOUR).toISOString(),
              cursor: null,
              truncated: false,
            });
        }),
    );
    const sub = state.subscribe(hooked, {
      mode: "webhook",
      webhook: { url: URL_A },
    });
    expect(state.receiveWebhookDelivery("sub_late", occurrence("e1"))).toBe(
      false,
    );
    expect(state.receiveWebhookDelivery("other", occurrence("e2"))).toBe(false);
    expect(state.getLog()).toEqual([]);
    answer();
    await flush();
    expect(state.getSubscription(sub.id)!.counts.events).toBe(1);
    // The other id's delivery is still held, and a later refresh finds
    // nothing more for this one.
    await vi.advanceTimersByTimeAsync(HOUR);
    expect(state.getSubscription(sub.id)!.counts.events).toBe(1);
  });

  it("records the receiver's server-identity check on the occurrence (#3370)", async () => {
    await granted();
    state.receiveWebhookDelivery("sub_1", occurrence("e1"), "verified");
    state.receiveWebhookDelivery("sub_1", occurrence("e2"));
    const events = state.getLog().filter((e) => e.kind === "event");
    expect(events.map((e) => e.kind === "event" && e.serverIdentity)).toEqual([
      "verified",
      undefined,
    ]);
  });

  it("keeps a held delivery's server-identity check for its replay (#3370)", async () => {
    let answer!: () => void;
    client.subscribeEvents.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          answer = () =>
            resolve({
              id: "sub_late",
              refreshBefore: new Date(NOW + HOUR).toISOString(),
              cursor: null,
              truncated: false,
            });
        }),
    );
    state.subscribe(hooked, { mode: "webhook", webhook: { url: URL_A } });
    state.receiveWebhookDelivery("sub_late", occurrence("e1"), "failed");
    state.receiveWebhookDelivery("sub_late", occurrence("e2"));
    answer();
    await flush();
    const events = state.getLog().filter((e) => e.kind === "event");
    expect(events.map((e) => e.kind === "event" && e.serverIdentity)).toEqual([
      "failed",
      undefined,
    ]);
  });

  it("stops replaying held deliveries once one ends the subscription", async () => {
    let answer!: () => void;
    client.subscribeEvents.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          answer = () =>
            resolve({
              id: "sub_late",
              refreshBefore: new Date(NOW + HOUR).toISOString(),
              cursor: null,
              truncated: false,
            });
        }),
    );
    const sub = state.subscribe(hooked, {
      mode: "webhook",
      webhook: { url: URL_A },
    });
    state.receiveWebhookDelivery("sub_late", {
      type: "terminated",
      error: { code: EVENTS_ERROR_CODES.Forbidden, message: "no" },
    });
    state.receiveWebhookDelivery("sub_late", occurrence("e1"));
    answer();
    await flush();
    const current = state.getSubscription(sub.id)!;
    expect(current.status).toBe("terminated");
    expect(current.counts.events).toBe(0);
  });

  it("caps the held deliveries, dropping the oldest", async () => {
    for (let i = 0; i <= MAX_PENDING_WEBHOOK_DELIVERIES; i++) {
      state.receiveWebhookDelivery("sub_1", occurrence(`e${i}`));
    }
    const id = await granted();
    expect(state.getSubscription(id)!.counts.events).toBe(
      MAX_PENDING_WEBHOOK_DELIVERIES,
    );
    expect(
      state
        .getLog()
        .some((e) => e.kind === "event" && e.occurrence.eventId === "e0"),
    ).toBe(false);
  });

  it("logs a refused POST on the subscription it named", async () => {
    const id = await granted();
    expect(state.receiveWebhookRejection("sub_1", 401, "bad signature")).toBe(
      true,
    );
    const [entry] = state.getLog();
    expect(entry).toMatchObject({
      kind: "error",
      error: {
        code: 401,
        message:
          "Webhook delivery refused by the Inspector receiver: bad signature",
      },
    });
    expect(state.getSubscription(id)!.counts.errors).toBe(1);
    expect(state.receiveWebhookRejection("other", 401, "x")).toBe(false);
    expect(state.receiveWebhookRejection(undefined, 401, "x")).toBe(false);
  });

  it("drops held deliveries on disconnect", async () => {
    state.receiveWebhookDelivery("sub_1", occurrence("e1"));
    client.dispatchTypedEvent("disconnect");
    const id = await granted();
    expect(state.getSubscription(id)!.counts.events).toBe(0);
  });

  it("names the server id an earlier grant of the same subscription returned", async () => {
    expect(
      state.previousWebhookId(hooked.name, {
        mode: "webhook",
        webhook: { url: URL_A },
      }),
    ).toBeUndefined();
    await granted("sub_9");
    // Live: a subscribe would return it as is, so nothing re-binds.
    expect(
      state.previousWebhookId(hooked.name, {
        mode: "webhook",
        webhook: { url: URL_A },
      }),
    ).toBeUndefined();
    state.stop(eventSubscriptionKey(hooked.name, {}, "webhook", URL_A));
    // The URL is normalized as the registry key is.
    expect(
      state.previousWebhookId(hooked.name, {
        mode: "webhook",
        webhook: { url: "https://HOOKS.example.com/a" },
      }),
    ).toBe("sub_9");
    expect(
      state.previousWebhookId(hooked.name, { mode: "poll" }),
    ).toBeUndefined();
    expect(
      state.previousWebhookId(hooked.name, {
        mode: "webhook",
        webhook: { url: "not a url" },
      }),
    ).toBeUndefined();
  });
});
