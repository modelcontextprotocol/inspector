/**
 * The Inspector's own error replies to requests whose real reply was over the
 * response size limit (`responseSizeCap.ts`), for the two HTTP transports.
 *
 * {@link UnansweredRequests} says which requests still want one: a request that
 * was answered, whose send failed, or that was cancelled must not get another.
 *
 * {@link OversizedReplyStreamableHTTPClientTransport} delivers them on
 * Streamable HTTP. There the reply has to pass through the SDK's stream parser,
 * which keeps it behind the events before it and lets the SDK see the request
 * as answered, so it does not ask for the stream again. What goes through is
 * only a placeholder under a random id that never leaves this process. Its
 * delivery is what triggers the real error, so nothing a server sends can be
 * taken for one. Legacy SSE needs no placeholder; see
 * `challengeAwareSseTransport.ts`.
 */
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import type {
  JSONRPCMessage,
  RequestId,
  StreamableHTTPClientTransportOptions,
} from "@modelcontextprotocol/client";
import { oversizedReply } from "../responseSize.js";
import { createOversizedEventReplyFetch } from "./responseSizeCap.js";

/** The requests sent and not yet answered, cancelled or failed. */
export class UnansweredRequests {
  private readonly ids = new Set<RequestId>();

  /** Run `send`, which sends `message`, and record what that changes. */
  async sending(
    message: JSONRPCMessage | JSONRPCMessage[],
    send: () => Promise<void>,
  ): Promise<void> {
    const added: RequestId[] = [];
    for (const one of Array.isArray(message) ? message : [message]) {
      if (!("method" in one)) continue;
      if ("id" in one) added.push(one.id);
      else if (one.method === "notifications/cancelled") {
        // The sender has given up on it, and a cancelled request is not
        // answered.
        this.ids.delete(one.params?.requestId as RequestId);
      }
    }
    for (const id of added) this.ids.add(id);
    try {
      await send();
    } catch (err) {
      for (const id of added) this.ids.delete(id);
      throw err;
    }
  }

  /** Note a message from the server, which may answer a request. */
  received(message: JSONRPCMessage): void {
    if (!("method" in message) && message.id !== undefined) {
      this.ids.delete(message.id);
    }
  }

  /** Stop waiting for `id`. Whether it was still unanswered. */
  take(id: RequestId): boolean {
    return this.ids.delete(id);
  }

  /** Stop waiting for every request, and return their ids. */
  takeAll(): RequestId[] {
    const ids = [...this.ids];
    this.ids.clear();
    return ids;
  }
}

/** See the module comment. `fetch` is required: the limit is applied in it. */
export class OversizedReplyStreamableHTTPClientTransport extends StreamableHTTPClientTransport {
  private readonly unanswered = new UnansweredRequests();
  /** By placeholder id, the reply it stands for. */
  private readonly placeholders = new Map<
    RequestId,
    { id: RequestId; limitBytes: number }
  >();

  constructor(
    url: URL,
    options: StreamableHTTPClientTransportOptions & { fetch: typeof fetch },
  ) {
    super(url, {
      ...options,
      fetch: createOversizedEventReplyFetch(options.fetch, (id, limitBytes) => {
        const placeholder = crypto.randomUUID();
        this.placeholders.set(placeholder, { id, limitBytes });
        return placeholder;
      }),
    });
  }

  override send(
    message: JSONRPCMessage | JSONRPCMessage[],
    options?: Parameters<StreamableHTTPClientTransport["send"]>[1],
  ): Promise<void> {
    return this.unanswered.sending(message, () => super.send(message, options));
  }

  override async start(): Promise<void> {
    // Callers set `onmessage` before `start()`, as the SDK requires.
    const deliver = this.onmessage;
    this.onmessage = (message) => {
      const id = "id" in message ? message.id : undefined;
      const cut = id !== undefined ? this.placeholders.get(id) : undefined;
      if (id === undefined || !cut) {
        this.unanswered.received(message);
        deliver?.(message);
        return;
      }
      this.placeholders.delete(id);
      if (this.unanswered.take(cut.id)) {
        deliver?.(oversizedReply(cut.id, cut.limitBytes));
      }
    };
    await super.start();
  }
}
