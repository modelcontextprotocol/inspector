import { describe, expect, it, vi, beforeEach, afterEach } from "vitest";
import { renderHook } from "@testing-library/react";
import { EventSubscriptionsState } from "@inspector/core/mcp/state/eventSubscriptionsState.js";
import { EventsEngineFakeClient } from "../test/core/mcp/state/eventsFake";
import type { WebhookStreamEvent } from "../lib/webhookReceiver";
import { useWebhookDeliveries } from "./useWebhookDeliveries";

describe("useWebhookDeliveries", () => {
  let store: EventSubscriptionsState;
  let emit: ((data: string) => void) | undefined;
  const unsubscribe = vi.fn();
  const subscribe = vi.fn((listener: (data: string) => void) => {
    emit = listener;
    return unsubscribe;
  });

  beforeEach(() => {
    emit = undefined;
    subscribe.mockClear();
    unsubscribe.mockClear();
    store = new EventSubscriptionsState(new EventsEngineFakeClient());
  });

  afterEach(() => {
    store.destroy();
  });

  function render(
    overrides: Partial<Parameters<typeof useWebhookDeliveries>[0]> = {},
  ) {
    const onUnroutedRejection = vi.fn();
    const hook = renderHook(() =>
      useWebhookDeliveries({
        store,
        enabled: true,
        subscribe,
        onUnroutedRejection,
        ...overrides,
      }),
    );
    return { ...hook, onUnroutedRejection };
  }

  const send = (event: WebhookStreamEvent | string): void =>
    emit!(typeof event === "string" ? event : JSON.stringify(event));

  it("listens only with a store and a receiver", () => {
    render({ enabled: false });
    render({ store: null });
    expect(subscribe).not.toHaveBeenCalled();
  });

  it("routes deliveries and rejections, reporting an unrouted rejection", () => {
    const delivery = vi.spyOn(store, "receiveWebhookDelivery");
    const rejection = vi
      .spyOn(store, "receiveWebhookRejection")
      .mockReturnValueOnce(true)
      .mockReturnValueOnce(false);
    const { onUnroutedRejection } = render();
    send({
      type: "delivery",
      subscriptionId: "sub_1",
      webhookId: "m1",
      receivedAt: "t",
      body: { a: 1 },
      serverIdentity: "verified",
    });
    expect(delivery).toHaveBeenCalledWith("sub_1", { a: 1 }, "verified");
    const routed: WebhookStreamEvent = {
      type: "rejected",
      subscriptionId: "sub_1",
      receivedAt: "t",
      status: 401,
      reason: "bad",
    };
    send(routed);
    expect(rejection).toHaveBeenCalledWith("sub_1", 401, "bad");
    expect(onUnroutedRejection).not.toHaveBeenCalled();
    send({ ...routed, subscriptionId: undefined });
    expect(onUnroutedRejection).toHaveBeenCalledTimes(1);
  });

  it("ignores a frame that is not a webhook event", () => {
    const delivery = vi.spyOn(store, "receiveWebhookDelivery");
    render();
    send("not json");
    expect(delivery).not.toHaveBeenCalled();
  });

  it("unsubscribes on unmount", () => {
    const { unmount } = render();
    unmount();
    expect(unsubscribe).toHaveBeenCalledTimes(1);
  });
});
