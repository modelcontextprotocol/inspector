/**
 * Recognizes a Streamable HTTP server refusing the standalone `GET` stream
 * (#3422). The server-to-client counterpart of `subscriptionRefusal.ts`.
 *
 * After `initialize` the SDK opens a `GET` for server-initiated messages. A
 * server without one should answer 405, which the SDK accepts silently; many
 * answer 400, 404 or a 5xx instead, which it reports through `onerror`. Either
 * way only that channel is missing: every request still works over `POST`.
 */

import { SdkErrorCode, SdkHttpError } from "@modelcontextprotocol/client";

/**
 * Whether `error` is the server answering the stream's `GET` with an HTTP
 * error status.
 *
 * Any status but 401 counts, since the SDK does not retry the first open
 * whatever the status was. A 401 asks for credentials rather than refusing the
 * stream, and with no auth provider configured the SDK reports it under this
 * same code. A stream that opened and was then lost is not hidden by this:
 * the SDK follows a refused re-open with a plain `Failed to reconnect SSE
 * stream` error, which does not match. Neither does an auth challenge, which
 * carries the SDK's auth codes or is an `AuthChallengeError`.
 */
export function isNotificationStreamRefusal(error: unknown): boolean {
  return (
    SdkHttpError.isInstance(error) &&
    error.code === SdkErrorCode.ClientHttpFailedToOpenStream &&
    error.status !== 401
  );
}
