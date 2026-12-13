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
 */
import { SSEClientTransport, SseError } from "@modelcontextprotocol/client";
import type { SSEClientTransportOptions } from "@modelcontextprotocol/client";
import { AuthChallengeError } from "../../auth/challenge.js";

export interface ChallengeAwareSseTransportOptions extends Omit<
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

  constructor(url: URL, options: ChallengeAwareSseTransportOptions) {
    const streamFetch = options.eventSourceInit.fetch;
    super(url, {
      ...options,
      eventSourceInit: {
        ...options.eventSourceInit,
        fetch: async (input, init) => {
          // Each request speaks for itself: a failure that follows an earlier
          // challenge must not be reported as that challenge.
          this.streamChallenge = undefined;
          try {
            return await streamFetch(input, init);
          } catch (err) {
            if (err instanceof AuthChallengeError) this.streamChallenge = err;
            throw err;
          }
        },
      },
    });
  }

  override async start(): Promise<void> {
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
