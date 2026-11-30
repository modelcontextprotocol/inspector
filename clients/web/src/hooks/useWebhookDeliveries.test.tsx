import { describe, expect, it, vi, beforeEach, afterEach } from "vitest";
import { renderHook } from "@testing-library/react";
import { EventSubscriptionsState } from "@inspector/core/mcp/state/eventSubscriptionsState.js";
import { EventsEngineFakeClient } from "../test/core/mcp/state/eventsFake";
import type { WebhookStreamEvent } from "../lib/webhookReceiver";
import {
  useWebhookDeliveries,
  WEBHOOK_STREAM_RETRY_MS,
} from "./useWebhookDeliveries";

const listen = vi.hoisted(() =>
  vi.fn<
    (
      onEvent: (event: WebhookStreamEvent) => void,
      opts: { signal: AbortSignal },
    ) => Promise<void>
  >(),
);
vi.mock("../lib/webhookReceiver", () => ({
  listenForWebhookDeliveries: listen,
}));

describe("useWebhookDeliveries", () => {
  let store: EventSubscriptionsState;

  beforeEach(() => {
    vi.useFakeTimers();
    listen.mockReset();
    store = new EventSubscriptionsState(new EventsEngineFakeClient());
  });

  afterEach(() => {
    store.destroy();
    vi.useRealTimers();
  });

  function render(
    overrides: Partial<Parameters<typeof useWebhookDeliveries>[0]> = {},
  ) {
    const onUnroutedRejection = vi.fn();
    const onStreamError = vi.fn();
    const hook = renderHook(() =>
      useWebhookDeliveries({
        store,
        enabled: true,
        baseUrl: "http://h",
        onUnroutedRejection,
        onStreamError,
        ...overrides,
      }),
    );
    return { ...hook, onUnroutedRejection, onStreamError };
  }

  it("listens only with a store and a receiver", () => {
    render({ enabled: false });
    render({ store: null });
    expect(listen).not.toHaveBeenCalled();
  });

  it("routes deliveries and rejections, reporting an unrouted rejection", () => {
    let emit!: (event: WebhookStreamEvent) => void;
    listen.mockImplementation((onEvent) => {
      emit = onEvent;
      return new Promise(() => {});
    });
    const delivery = vi.spyOn(store, "receiveWebhookDelivery");
    const rejection = vi
      .spyOn(store, "receiveWebhookRejection")
      .mockReturnValueOnce(true)
      .mockReturnValueOnce(false);
    const { onUnroutedRejection } = render();
    emit({
      type: "delivery",
      subscriptionId: "sub_1",
      webhookId: "m1",
      receivedAt: "t",
      body: { a: 1 },
    });
    expect(delivery).toHaveBeenCalledWith("sub_1", { a: 1 });
    const routed: WebhookStreamEvent = {
      type: "rejected",
      subscriptionId: "sub_1",
      receivedAt: "t",
      status: 401,
      reason: "bad",
    };
    emit(routed);
    expect(rejection).toHaveBeenCalledWith("sub_1", 401, "bad");
    expect(onUnroutedRejection).not.toHaveBeenCalled();
    emit({ ...routed, subscriptionId: undefined });
    expect(onUnroutedRejection).toHaveBeenCalledTimes(1);
  });

  it("reports a failed stream and reopens it, and an ended one quietly", async () => {
    listen
      .mockRejectedValueOnce(new Error("down"))
      .mockResolvedValueOnce(undefined)
      .mockImplementation(() => new Promise(() => {}));
    const { onStreamError } = render();
    await vi.advanceTimersByTimeAsync(0);
    expect(onStreamError).toHaveBeenCalledWith(new Error("down"));
    await vi.advanceTimersByTimeAsync(WEBHOOK_STREAM_RETRY_MS);
    expect(listen).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(WEBHOOK_STREAM_RETRY_MS);
    expect(listen).toHaveBeenCalledTimes(3);
    expect(onStreamError).toHaveBeenCalledTimes(1);
  });

  it("aborts on unmount and neither reports nor retries after", async () => {
    let signal!: AbortSignal;
    let fail!: (err: unknown) => void;
    listen.mockImplementation(
      (_onEvent, opts) =>
        new Promise((_resolve, reject) => {
          signal = opts.signal;
          fail = reject;
        }),
    );
    const { unmount, onStreamError } = render();
    unmount();
    expect(signal.aborted).toBe(true);
    fail(new Error("aborted"));
    await vi.advanceTimersByTimeAsync(WEBHOOK_STREAM_RETRY_MS * 2);
    expect(onStreamError).not.toHaveBeenCalled();
    expect(listen).toHaveBeenCalledTimes(1);
  });

  it("clears a pending retry on unmount", async () => {
    listen.mockResolvedValue(undefined);
    const { unmount } = render();
    await vi.advanceTimersByTimeAsync(0);
    unmount();
    await vi.advanceTimersByTimeAsync(WEBHOOK_STREAM_RETRY_MS * 2);
    expect(listen).toHaveBeenCalledTimes(1);
  });
});
