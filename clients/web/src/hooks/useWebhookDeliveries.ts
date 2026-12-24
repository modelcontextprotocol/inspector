/**
 * Routes the backend's verified webhook deliveries, received on the tab's
 * event stream, into the session's subscription engine. See the comment on
 * `useWebhookDeliveries` below.
 */

import { useEffect } from "react";
import type { EventSubscriptionsState } from "@inspector/core/mcp/state/eventSubscriptionsState.js";
import {
  parseWebhookStreamEvent,
  type WebhookStreamEvent,
} from "../lib/webhookReceiver";
import { useLatestCallback } from "./useLatestCallback";

export interface UseWebhookDeliveriesOptions {
  /**
   * The session's subscription engine; `null` between sessions, when there
   * is nothing to route a delivery to.
   */
  store: EventSubscriptionsState | null;
  /** Whether the backend runs a receiver (it reported a receiver URL). */
  enabled: boolean;
  /**
   * Subscribe to the webhook frames on the tab's event stream (#3107), each
   * as its JSON `data`; returns the unsubscribe. The stream itself — opening,
   * reopening, reporting a tab that cannot reach the backend — belongs to
   * the tab event channel, so this hook only routes.
   */
  subscribe: (listener: (data: string) => void) => () => void;
  /** A refused POST that named no live subscription. */
  onUnroutedRejection: (
    event: Extract<WebhookStreamEvent, { type: "rejected" }>,
  ) => void;
}

/**
 * Feed the backend's verified webhook deliveries into the session's
 * subscription engine (#3064), for as long as there is a session and a
 * receiver. Each delivery is routed by its `X-MCP-Subscription-Id`; each
 * refused POST is logged on the subscription it named, or reported through
 * `onUnroutedRejection` when it named none.
 */
export function useWebhookDeliveries({
  store,
  enabled,
  subscribe,
  onUnroutedRejection,
}: UseWebhookDeliveriesOptions): void {
  const reportRejection = useLatestCallback(onUnroutedRejection);

  useEffect(() => {
    if (!store || !enabled) return;
    return subscribe((data) => {
      const event = parseWebhookStreamEvent(data);
      if (!event) return;
      if (event.type === "delivery") {
        store.receiveWebhookDelivery(
          event.subscriptionId,
          event.body,
          event.serverIdentity,
        );
      } else if (
        !store.receiveWebhookRejection(
          event.subscriptionId,
          event.status,
          event.reason,
        )
      ) {
        reportRejection(event);
      }
    });
  }, [store, enabled, subscribe, reportRejection]);
}
