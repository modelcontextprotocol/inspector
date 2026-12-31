/**
 * An SSE client transport whose `start()` rejects with the
 * {@link AuthChallengeError} the auth-challenge intercept threw, rather than
 * with an `SseError` that only quotes its message (#3292).
 *
 * The SDK opens the stream through an `EventSource`, which reports a failed
 * fetch as an event carrying text alone. The SDK builds its rejection from that
 * event, so the challenge is gone by then — not even a `cause` — and neither
 * the direct clients nor the web backend can tell a refused token from any
 * other failure. Streamable HTTP has no such step: its fetch rejection reaches
 * the caller as it was thrown. Only `start()` is affected here too, since the
 * SSE transport's POSTs go through the same fetch directly.
 *
 * It also completes two things the SDK leaves undone around the response size
 * limit (`responseSizeCap.ts`):
 *
 * - An over-limit event ends the stream, and with it every reply still to come.
 *   The SDK leaves those requests to time out; here they fail with the limit's
 *   error.
 * - A stream `EventSource` refuses (a wrong status or type) is marked closed
 *   without being aborted, so `close()` left its body arriving. Here `close()`
 *   releases it.
 */
import { SSEClientTransport, SseError } from "@modelcontextprotocol/client";
import type {
  JSONRPCMessage,
  RequestId,
  SSEClientTransportOptions,
} from "@modelcontextprotocol/client";
import { AuthChallengeError } from "../../auth/challenge.js";
import {
  interceptOversizedEvent,
  oversizedReplyFor,
} from "./responseSizeCap.js";
import type { SseLineTooLongError } from "./sseLineCap.js";

/**
 * How long `close()` lets the body of an error status go on arriving. The
 * Network log is still copying it, and it is the server's explanation.
 */
const ERROR_BODY_GRACE_MS = 2_000;

interface ChallengeAwareSseTransportOptions extends Omit<
  SSEClientTransportOptions,
  "eventSourceInit"
> {
  /** `fetch` is required: it is where the challenge is thrown. */
  eventSourceInit: NonNullable<SSEClientTransportOptions["eventSourceInit"]> & {
    fetch: typeof fetch;
  };
}

export class ChallengeAwareSSEClientTransport extends SSEClientTransport {
  /** What the latest stream request was refused with, if it was. */
  private streamChallenge: AuthChallengeError | undefined;
  /** The latest stream request, for `close()` to release. */
  private stream: { abort: AbortController; refused: boolean } | undefined;
  /** Requests sent and not yet answered. */
  private readonly unanswered = new Set<RequestId>();

  constructor(url: URL, options: ChallengeAwareSseTransportOptions) {
    const streamFetch: typeof fetch = options.eventSourceInit.fetch;
    super(url, {
      ...options,
      eventSourceInit: {
        ...options.eventSourceInit,
        fetch: async (input, init) => {
          // Each request speaks for itself: a failure that follows an earlier
          // challenge must not be reported as that challenge.
          this.streamChallenge = undefined;
          const stream = { abort: new AbortController(), refused: false };
          this.stream = stream;
          const signals = [stream.abort.signal];
          if (init?.signal) signals.push(init.signal);
          try {
            const response = await streamFetch(input, {
              ...init,
              signal: AbortSignal.any(signals),
            });
            stream.refused = !response.ok;
            return interceptOversizedEvent(response, (error, controller) => {
              this.failUnanswered(error);
              controller.error(error);
            });
          } catch (err) {
            if (err instanceof AuthChallengeError) this.streamChallenge = err;
            throw err;
          }
        },
      },
    });
  }

  override async send(message: JSONRPCMessage): Promise<void> {
    const id = "method" in message && "id" in message ? message.id : undefined;
    if (id !== undefined) this.unanswered.add(id);
    try {
      await super.send(message);
    } catch (err) {
      if (id !== undefined) this.unanswered.delete(id);
      throw err;
    }
  }

  override async close(): Promise<void> {
    const { stream } = this;
    await super.close();
    if (!stream) return;
    if (stream.refused) {
      setTimeout(() => stream.abort.abort(), ERROR_BODY_GRACE_MS).unref();
    } else {
      stream.abort.abort();
    }
  }

  /** Answer every outstanding request with the error that ended the stream. */
  private failUnanswered(error: SseLineTooLongError): void {
    const ids = [...this.unanswered];
    this.unanswered.clear();
    for (const id of ids) this.onmessage?.(oversizedReplyFor(id, error));
  }

  override async start(): Promise<void> {
    // Callers set `onmessage` before `start()`, as the SDK requires.
    const deliver = this.onmessage;
    this.onmessage = (message) => {
      if (!("method" in message) && message.id !== undefined) {
        this.unanswered.delete(message.id);
      }
      deliver?.(message);
    };
    try {
      await super.start();
    } catch (err) {
      const challenge = this.streamChallenge;
      if (!challenge || !SseError.isInstance(err)) throw err;
      await this.stopStream();
      throw challenge;
    }
  }

  /**
   * Stop the `EventSource`, which otherwise goes on re-sending the refused
   * token every few seconds for as long as the user takes to authorize. The
   * session never opened, so `onclose` is held back: the rejection reports the
   * failure, and a close event would end a connect that is being recovered.
   */
  private async stopStream(): Promise<void> {
    const { onclose } = this;
    this.onclose = undefined;
    try {
      await this.close();
    } finally {
      this.onclose = onclose;
    }
  }
}
