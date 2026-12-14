/**
 * The Events extension (`io.modelcontextprotocol/events`, SEP-3415) for the
 * Node runners: the one-shot CLI's `events/list` and `events/poll`, and the
 * connection CLI's `events/stream` (#3032).
 *
 * Shared here rather than written once per client because both clients reach
 * `runMethod`, and the decisions in this file are what a script sees: which
 * failures are usage errors, what an `events/list` result carries, and what one
 * NDJSON line of a push stream looks like.
 *
 * **Nothing here re-implements the protocol.** The wire calls are
 * `InspectorClient`'s (`listAllEvents`, `pollEvents`), and the push stream runs
 * on the shared subscription engine (`EventSubscriptionsState`), so routing by
 * subscription id, `eventId` dedup, payload validation, the heartbeat liveness
 * check and reconnect-from-cursor are the same code the TUI and the web client
 * run. What this module adds is the CLI's framing of them.
 */

import type { InspectorClient, JsonValue } from "../../mcp/index.js";
import type { RequestMetadata } from "../../mcp/types.js";
import {
  EventSubscriptionsState,
  type EventLogEntry,
  type EventSubscription,
  type EventSubscriptionsStateEventMap,
} from "../../mcp/state/eventSubscriptionsState.js";
import type { TypedEventGeneric } from "../../mcp/typedEventTarget.js";
import { EVENTS_EXTENSION_KEY } from "../../extension/events/constants.js";
import { eventSubscriptionKey } from "../../extension/events/canonicalJson.js";
import {
  knownDeliveryModes,
  type EventType,
} from "../../extension/events/schemas.js";
import { CliExitCodeError, EXIT_CODES } from "../error-handler.js";
import type { McpResponse, MethodOutcome } from "./method-types.js";

/**
 * Refuse an `events/*` method against a connection that does not offer the
 * extension — a server that never advertised it, or a legacy-era connection
 * (the extension is defined for 2026-07-28 and later only).
 *
 * Checked here as a usage error rather than left to `InspectorClient`'s own
 * gate, for the reason `skills/*` gives: "this server has no event types" and
 * "this connection cannot carry Events at all" are different answers a script
 * has to tell apart, and the client's gate throws a plain error that reads as a
 * failed request.
 */
export function assertEventsSupported(
  client: InspectorClient,
  method: string,
): void {
  if (!client.getEventsExtension()) {
    throw new CliExitCodeError(
      EXIT_CODES.USAGE,
      `Server does not offer the ${EVENTS_EXTENSION_KEY} extension on this connection, so ${method} is not available. The extension needs a modern-era connection (--protocol-era modern) to a server that advertises it.`,
      { code: "events_unsupported" },
    );
  }
}

/**
 * The `events/list` result: every page walked, plus the event types the client
 * left out for an invalid `x-mcp-header` annotation, each with its reason.
 *
 * `excluded` is always present (an empty array when nothing was dropped) so a
 * script reads one shape. Without it, a type the server listed and the client
 * refused would simply be missing, and "the server does not have it" would be
 * the only reading available.
 */
export async function listEventsResult(
  client: InspectorClient,
  metadata?: RequestMetadata,
): Promise<McpResponse> {
  const { events } = await client.listAllEvents({ metadata });
  const excluded = client.getExcludedEventTypes().map((entry) => ({
    name: entry.eventType.name,
    reason: entry.reason,
  }));
  return { events, excluded };
}

/**
 * Find the named event type, checking it advertises `mode`.
 *
 * A poll or stream needs the descriptor, not just the name: the `Mcp-Param-*`
 * headers are derived from its `inputSchema` annotations. A type the client
 * excluded for an invalid annotation is reported as such rather than as
 * unknown, since the server does list it.
 */
export async function resolveEventType(
  client: InspectorClient,
  name: string | undefined,
  mode: "poll" | "push",
  method: string,
  metadata?: RequestMetadata,
): Promise<EventType> {
  if (!name) {
    throw new CliExitCodeError(
      EXIT_CODES.USAGE,
      `Event type name is required for ${method}. Use --event-name to specify it.`,
      { code: "usage" },
    );
  }
  const { events } = await client.listAllEvents({ metadata });
  const eventType = events.find((candidate) => candidate.name === name);
  if (!eventType) {
    const excluded = client
      .getExcludedEventTypes()
      .find((entry) => entry.eventType.name === name);
    throw new CliExitCodeError(
      EXIT_CODES.USAGE,
      excluded
        ? `Event type '${name}' was excluded from events/list: ${excluded.reason}`
        : `Event type '${name}' not found on server.`,
      { code: "event_type_not_found" },
    );
  }
  if (!knownDeliveryModes(eventType).includes(mode)) {
    throw new CliExitCodeError(
      EXIT_CODES.USAGE,
      `Event type '${name}' does not advertise ${mode} delivery (it offers: ${eventType.delivery.join(", ")}).`,
      { code: "delivery_mode_unsupported" },
    );
  }
  return eventType;
}

/**
 * One NDJSON line of `events/stream` for a log entry of the subscription
 * engine. `type` is the entry's kind; the bookkeeping fields (`seq`, the
 * registry key) are dropped, since they mean nothing outside the store.
 *
 * An occurrence's `data` is passed through as the server sent it — JSON in,
 * JSON out, never interpreted (spec, Security: payloads are untrusted).
 */
export function eventStreamLine(entry: EventLogEntry): Record<string, unknown> {
  const at = entry.at.toISOString();
  switch (entry.kind) {
    case "event":
      // The occurrence is spread first so the Inspector-owned fields win:
      // `EventOccurrenceSchema` is loose, so a server-sent `type`, `at` or
      // `payloadError` or `payload` survives parsing and would otherwise relabel the line.
      return {
        ...entry.occurrence,
        type: "event",
        // Always the engine's verdict: a server-sent `payloadError` on a valid
        // occurrence must not read as an Inspector diagnostic. `undefined` is
        // dropped when the line is serialized.
        payloadError: entry.payloadError,
        // `valid`, `invalid` or `unchecked` — the engine's verdict as it ran,
        // so a missing `payloadError` is never read as "checked and valid".
        payload: entry.payload,
        at,
      };
    case "gap":
      return { type: "gap", cursor: entry.cursor, at };
    case "error":
      return { type: "error", error: entry.error, at };
    case "reconnect":
      return { type: "reconnect", reason: entry.reason, at };
    case "terminated":
      return {
        type: "terminated",
        reason: entry.reason,
        error: entry.error,
        at,
      };
  }
}

/**
 * `client`, with its `streamEvents` run outside any ambient request signal.
 *
 * The mcpdo daemon sets an ambient abort signal on the client for the span of
 * each serialized command (#1783), and every request made meanwhile folds it
 * in. A push stream outlives the command that opened it, and its engine
 * reconnects in the background — possibly while some unrelated command holds
 * the ambient scope — so without this, cancelling that command would abort the
 * stream and send it round a spurious error and reconnect. The stream keeps
 * its own cancellation: the engine's stop signal, and the connection closing.
 *
 * Clearing the scope around the call is enough because `streamEvents` reads
 * the ambient signal synchronously, when it builds the request options.
 */
function detachedStreams(client: InspectorClient): InspectorClient {
  const streamEvents: InspectorClient["streamEvents"] = (...args) => {
    const restore = client.setAmbientRequestSignal(undefined);
    try {
      return client.streamEvents(...args);
    } finally {
      restore();
    }
  };
  return new Proxy(client, {
    get(target, property) {
      if (property === "streamEvents") return streamEvents;
      const value: unknown = Reflect.get(target, property, target);
      // Bound to the real client: an EventTarget method called on the proxy
      // would fail its receiver check.
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
}

/** `entry`, an auth challenge's message replaced by the client's own (#3293). */
function withClientAuthMessage(
  entry: EventLogEntry,
  describe: ((error: unknown) => string | undefined) | undefined,
): EventLogEntry {
  if (entry.kind !== "terminated" || entry.authError === undefined) {
    return entry;
  }
  const message = describe?.(entry.authError);
  return message === undefined
    ? entry
    : { ...entry, error: { ...entry.error, message } };
}

/** The line written when the stream is confirmed (`notifications/events/active`). */
function activeLine(subscription: EventSubscription): Record<string, unknown> {
  return {
    type: "active",
    name: subscription.name,
    cursor: subscription.cursor,
    ...(subscription.grantedHeartbeatMs !== undefined && {
      heartbeatMs: subscription.grantedHeartbeatMs,
    }),
  };
}

/**
 * `events/stream`: one push subscription on the subscription engine, written
 * as NDJSON until the caller stops it or the server terminates it.
 *
 * Lines, in the order they can arrive:
 *
 * - `subscribed` — written once, as the stream is requested;
 * - `active` — each time the server confirms the stream (again after a
 *   reconnect), with the cursor and the granted heartbeat;
 * - `event`, `gap`, `error`, `reconnect` — the engine's log, as it happens;
 * - `terminated` — the server ended the subscription, or challenged it for
 *   authorization (`auth_required`, #3293), in which case the message names the
 *   calling client's remedy. It is the last line: the
 *   stream ends after it (through `end`), so a script reading to EOF learns
 *   that it is over rather than waiting forever on a subscription that cannot
 *   deliver again.
 *
 * The engine is created in `start` and destroyed by the returned stop, so its
 * stream lives exactly as long as the caller is attached.
 */
export function eventsStreamOutcome(
  client: InspectorClient,
  eventType: EventType,
  args: {
    arguments?: Record<string, JsonValue>;
    cursor?: string;
    /** `--metadata`: sent on the stream and on every reconnect (#3062). */
    metadata?: RequestMetadata;
    /** See `RunMethodOptions.describeAuthError`. */
    describeAuthError?: (error: unknown) => string | undefined;
  },
): MethodOutcome {
  let wasActive = false;
  return {
    kind: "stream",
    label: "events/stream",
    isAwaitingServer: () => !wasActive,
    start: (writeLine, end) => {
      const engine = new EventSubscriptionsState(detachedStreams(client));
      const eventArgs = args.arguments ?? {};
      // The registry key, known before subscribing, so no report can arrive
      // for this subscription before the listeners can recognise it.
      const subscriptionId = eventSubscriptionKey(
        eventType.name,
        eventArgs,
        "push",
      );
      let closed = false;
      const stop = (): void => {
        if (closed) return;
        closed = true;
        engine.removeEventListener("logEntry", onEntry);
        engine.removeEventListener("subscriptionsChange", onSubscriptions);
        engine.destroy();
      };
      const onEntry = (
        event: TypedEventGeneric<EventSubscriptionsStateEventMap, "logEntry">,
      ): void => {
        const entry = withClientAuthMessage(
          event.detail,
          args.describeAuthError,
        );
        writeLine(eventStreamLine(entry));
        if (entry.kind === "terminated") {
          stop();
          end?.();
        }
      };
      const onSubscriptions = (
        event: TypedEventGeneric<
          EventSubscriptionsStateEventMap,
          "subscriptionsChange"
        >,
      ): void => {
        const current = event.detail.find((s) => s.id === subscriptionId);
        const active = current?.status === "active";
        if (current && active && !wasActive) writeLine(activeLine(current));
        wasActive = active;
      };
      engine.addEventListener("logEntry", onEntry);
      engine.addEventListener("subscriptionsChange", onSubscriptions);
      writeLine({
        type: "subscribed",
        name: eventType.name,
        mode: "push",
        arguments: eventArgs,
      });
      try {
        engine.subscribe(eventType, {
          mode: "push",
          arguments: eventArgs,
          // Omitted → the engine's `null` ("start from now").
          ...(args.cursor !== undefined && { cursor: args.cursor }),
          ...(args.metadata !== undefined && { metadata: args.metadata }),
        });
      } catch (error) {
        stop();
        throw error;
      }
      return stop;
    },
  };
}
