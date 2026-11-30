import { useEffect } from "react";
import type { EventSubscriptionsState } from "@inspector/core/mcp/state/eventSubscriptionsState.js";
import {
  listenForWebhookDeliveries,
  type WebhookApiOptions,
  type WebhookStreamEvent,
} from "../lib/webhookReceiver";
import { useLatestCallback } from "./useLatestCallback";

/** The wait before reopening a deliveries stream that failed or ended. */
export const WEBHOOK_STREAM_RETRY_MS = 5000;

export interface UseWebhookDeliveriesOptions extends WebhookApiOptions {
  /**
   * The session's subscription engine; `null` between sessions, when there
   * is nothing to route a delivery to and the stream is closed.
   */
  store: EventSubscriptionsState | null;
  /** Whether the backend runs a receiver (it reported a receiver URL). */
  enabled: boolean;
  /** A refused POST that named no live subscription. */
  onUnroutedRejection: (
    event: Extract<WebhookStreamEvent, { type: "rejected" }>,
  ) => void;
  /** The stream could not be opened, or failed; it is retried. */
  onStreamError: (error: unknown) => void;
}

/**
 * Feed the backend's verified webhook deliveries into the session's
 * subscription engine (#3064), for as long as there is a session and a
 * receiver. Each delivery is routed by its `X-MCP-Subscription-Id`; each
 * refused POST is logged on the subscription it named, or reported through
 * `onUnroutedRejection` when it named none. A stream that fails or ends is
 * reopened after {@link WEBHOOK_STREAM_RETRY_MS}.
 */
export function useWebhookDeliveries({
  store,
  enabled,
  baseUrl,
  authToken,
  fetchFn,
  onUnroutedRejection,
  onStreamError,
}: UseWebhookDeliveriesOptions): void {
  const reportRejection = useLatestCallback(onUnroutedRejection);
  const reportError = useLatestCallback(onStreamError);

  useEffect(() => {
    if (!store || !enabled) return;
    const controller = new AbortController();
    const { signal } = controller;
    let timer: ReturnType<typeof setTimeout> | undefined;

    const onEvent = (event: WebhookStreamEvent): void => {
      if (event.type === "delivery") {
        store.receiveWebhookDelivery(event.subscriptionId, event.body);
      } else if (
        !store.receiveWebhookRejection(
          event.subscriptionId,
          event.status,
          event.reason,
        )
      ) {
        reportRejection(event);
      }
    };

    const retry = (): void => {
      if (!signal.aborted) timer = setTimeout(open, WEBHOOK_STREAM_RETRY_MS);
    };
    const open = (): void => {
      listenForWebhookDeliveries(onEvent, {
        baseUrl,
        authToken,
        fetchFn,
        signal,
      }).then(retry, (err: unknown) => {
        if (!signal.aborted) reportError(err);
        retry();
      });
    };
    open();

    return () => {
      controller.abort();
      if (timer !== undefined) clearTimeout(timer);
    };
  }, [
    store,
    enabled,
    baseUrl,
    authToken,
    fetchFn,
    reportRejection,
    reportError,
  ]);
}
