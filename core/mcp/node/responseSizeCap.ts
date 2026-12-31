/**
 * Bound how much of any one HTTP response the Inspector will hold in memory.
 *
 * The SDK reads a reply with `response.json()` or `response.text()`, and
 * neither has a limit. The Inspector supplies the `fetch` underneath, so the
 * bound is applied here, on the body it hands back. Bytes are counted as they
 * are read, which is after any `Content-Encoding` has been undone: a small
 * compressed body is charged for what it expands to.
 *
 * What a response gets depends on what will be done with it:
 *
 * - **A body the SDK parses as an event stream** may run for as long as the
 *   connection does, so its total is not limited; each line and each event is
 *   (`sseLineCap.ts`). {@link createOversizedEventReplyFetch} turns that
 *   failure into the pending request's.
 * - **Any other successful body** is read whole. Past the limit the read fails
 *   with {@link ResponseTooLargeError}: a cut-off JSON reply is not a smaller
 *   valid one.
 * - **An error status** is cut at {@link MAX_ERROR_BODY_BYTES} (or the
 *   configured limit, if lower) and otherwise delivered as it came. The status
 *   is what matters there — to the user, and to the 401/403 and DPoP nonce
 *   handling above — so it must not be replaced by a complaint about size.
 *
 * Which of the first two applies is decided by what the SDK will do, not by
 * the `Content-Type` alone ({@link isParsedAsEventStream}). It also reads some
 * event-stream-labelled bodies to the end only to discard them — a 202, the
 * answer to a notification — and refuses others unread, which the Network
 * log's copy then goes on collecting. So the total limit is the rule, and a
 * response escapes it only when it is certain to be parsed event by event.
 *
 * In every case `fetch()` itself resolves with the server's status and headers
 * intact, and only reading the body can fail. A body nobody reads is never
 * started.
 */

import type { RequestId } from "@modelcontextprotocol/client";
import { isRecord } from "../../json/isRecord.js";
import {
  BYTES_PER_MB,
  DEFAULT_MAX_RESPONSE_SIZE_MB,
  RAISE_MAX_RESPONSE_SIZE_REMEDY,
  ResponseTooLargeError,
} from "../responseSize.js";
import { createSseLineCapStream, SseLineTooLongError } from "./sseLineCap.js";

/**
 * The most of an error body that is kept: 4 MB. It ends up in an error message
 * and in the Network log, where nothing near this size is useful.
 */
export const MAX_ERROR_BODY_BYTES = 4 * BYTES_PER_MB;

type FetchInput = Parameters<typeof fetch>[0];
type FetchInit = Parameters<typeof fetch>[1];

/**
 * Rebuild `response` around `body`, keeping what the constructor cannot set.
 *
 * It also refuses some values a server can send and `fetch` delivers: a status
 * of 600 or more, and a reason phrase with a character beyond Latin-1. Those
 * are put back afterwards like the rest, so the user still sees them.
 */
function withBody(
  response: Response,
  body: ReadableStream<Uint8Array>,
): Response {
  const { status, statusText, headers, ok, url, redirected, type } = response;
  let out: Response;
  let lost: Record<string, unknown> = {};
  try {
    out = new Response(body, { status, statusText, headers });
  } catch {
    out = new Response(body, { headers });
    lost = { status, statusText, ok };
  }
  const kept = { url, redirected, type, ...lost };
  for (const [key, value] of Object.entries(kept)) {
    Object.defineProperty(out, key, {
      value,
      configurable: true,
      enumerable: false,
    });
  }
  return out;
}

/**
 * `response`'s body, delivered up to `maxBytes`. When more arrives, the
 * upstream body is cancelled and `atLimit` is handed the part that still fits;
 * it has to end the stream one way or the other.
 *
 * The upstream reader is taken on the first read rather than up front: Node's
 * `fetch` releases the connection of a response that is garbage-collected
 * unread, but only while nothing has locked its body. For the same reason the
 * body is reached through `response`, which keeps it alive for as long as the
 * returned one is; holding the body alone would let it be emptied unread.
 */
function limitBody(
  response: Response,
  maxBytes: number,
  atLimit: (
    controller: ReadableStreamDefaultController<Uint8Array>,
    rest: Uint8Array,
  ) => void,
): Response {
  let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
  let bytes = 0;
  const upstream = () => (reader ??= response.body!.getReader());
  // Started, never awaited: `cancel()` adopts the source's own promise, which
  // may never settle, and nobody ending this body should have to wait on it.
  const release = (reason?: unknown) => {
    // void: the callee owns its failure, through the `catch`.
    void upstream()
      .cancel(reason)
      .catch(() => {});
  };
  return withBody(
    response,
    new ReadableStream<Uint8Array>(
      {
        async pull(controller) {
          const next = await upstream().read();
          if (next.done) {
            controller.close();
            return;
          }
          const room = maxBytes - bytes;
          bytes += next.value.byteLength;
          if (bytes <= maxBytes) {
            controller.enqueue(next.value);
            return;
          }
          release();
          atLimit(controller, next.value.subarray(0, room));
        },
        cancel: release,
      },
      // Read only on demand, so an unread body is left alone.
      { highWaterMark: 0 },
    ),
  );
}

/**
 * Whether the headers alone settle that the body is over `maxBytes`.
 *
 * Only for a body sent as it is: the declared length of a compressed one is
 * its compressed size, which says nothing about what it expands to. An absent
 * or understated length is no evidence either, and the count while reading is
 * what enforces the limit.
 */
function declaresMoreThan(response: Response, maxBytes: number): boolean {
  const encoding = response.headers.get("content-encoding");
  if (encoding !== null && encoding.trim().toLowerCase() !== "identity") {
    return false;
  }
  const length = response.headers.get("content-length");
  return (
    length !== null && /^\s*\d+\s*$/.test(length) && Number(length) > maxBytes
  );
}

/**
 * `response` with its body limited, for a caller that reads it whole. See the
 * module comment for what a success and an error status each get. `remedy` ends
 * the over-limit message: what, if anything, the user can do about it.
 */
export function limitWholeBody(
  response: Response,
  maxBytes: number,
  remedy: string,
): Response {
  const { body } = response;
  if (!body) return response;
  if (!response.ok) {
    const errorLimit = Math.min(maxBytes, MAX_ERROR_BODY_BYTES);
    return limitBody(response, errorLimit, (controller, rest) => {
      controller.enqueue(rest);
      controller.enqueue(
        new TextEncoder().encode(
          `\n[truncated: error body longer than ${errorLimit / BYTES_PER_MB} MB]`,
        ),
      );
      controller.close();
    });
  }
  const tooLarge = new ResponseTooLargeError(maxBytes, remedy);
  if (declaresMoreThan(response, maxBytes)) {
    // Refused without reading a byte. Reported through the body, not by
    // rejecting `fetch()`, so the status and headers still reach the log.
    // void: the callee owns its failure, through the `catch`; not awaited
    // because a cancel may never settle.
    void body.cancel().catch(() => {});
    return withBody(
      response,
      new ReadableStream<Uint8Array>(
        { pull: (controller) => controller.error(tooLarge) },
        { highWaterMark: 0 },
      ),
    );
  }
  return limitBody(response, maxBytes, (controller) =>
    controller.error(tooLarge),
  );
}

/** The ids of the JSON-RPC requests in `body`, a message or a batch of them. */
function jsonRpcRequestIds(body: unknown): RequestId[] {
  if (typeof body !== "string") return [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(body);
  } catch {
    return [];
  }
  return (Array.isArray(parsed) ? parsed : [parsed]).flatMap(
    (message: unknown) =>
      isRecord(message) &&
      "method" in message &&
      (typeof message.id === "string" || typeof message.id === "number")
        ? [message.id]
        : [],
  );
}

/**
 * Whether the SDK is certain to hand this successful response to its
 * event-stream parser, which holds one event at a time. Each case repeats the
 * test the reader itself applies:
 *
 * - a legacy SSE `GET`: `eventsource` parses only a 200 whose `Content-Type`
 *   starts with `text/event-stream`, compared as sent;
 * - a Streamable HTTP `GET` that asked for `text/event-stream`: its standalone
 *   stream is parsed without looking at the reply's type; and
 * - a Streamable HTTP `POST` carrying a request, answered with that type and
 *   not with a 202. A comma, which two `Content-Type` headers become, can make
 *   the SDK reject a header that starts well, so any comma counts as a no.
 *
 * Any other body is read whole, or left unread, however it is labelled. A
 * wrong `false` ends a stream early; a wrong `true` would leave it unlimited.
 */
function isParsedAsEventStream(
  response: Response,
  input: FetchInput,
  init: FetchInit,
  postRepliesStream: boolean,
): boolean {
  const request = input instanceof Request ? input : undefined;
  const method = (init?.method ?? request?.method ?? "GET").toUpperCase();
  const contentType = response.headers.get("content-type") ?? "";
  if (method === "GET") {
    const accept = new Headers(init?.headers ?? request?.headers).get("accept");
    if (!accept?.toLowerCase().includes("text/event-stream")) return false;
    return (
      postRepliesStream ||
      (response.status === 200 && contentType.startsWith("text/event-stream"))
    );
  }
  return (
    postRepliesStream &&
    method === "POST" &&
    response.status !== 202 &&
    !contentType.includes(",") &&
    contentType.split(";", 1)[0]!.trim().toLowerCase() ===
      "text/event-stream" &&
    jsonRpcRequestIds(init?.body).length > 0
  );
}

export interface ResponseSizeCapOptions {
  /** The most of one body, SSE line or SSE event to accept, in bytes. */
  maxBytes?: number;
  /**
   * Whether a `POST` may be answered with an event stream. True for Streamable
   * HTTP; legacy SSE delivers its replies on the `GET` stream and reads what a
   * `POST` returns whole.
   */
  postRepliesStream?: boolean;
}

/** Wrap a transport's `baseFetch` so every body it returns is bounded. */
export function createResponseSizeCapFetch(
  baseFetch: typeof fetch,
  {
    maxBytes = DEFAULT_MAX_RESPONSE_SIZE_MB * BYTES_PER_MB,
    postRepliesStream = true,
  }: ResponseSizeCapOptions = {},
): typeof fetch {
  return async (input, init) => {
    const response = await baseFetch(input, init);
    if (
      response.ok &&
      response.body &&
      isParsedAsEventStream(response, input, init, postRepliesStream)
    ) {
      return withBody(
        response,
        response.body.pipeThrough(createSseLineCapStream(maxBytes)),
      );
    }
    return limitWholeBody(response, maxBytes, RAISE_MAX_RESPONSE_SIZE_REMEDY);
  };
}

/**
 * `response` with `onOversized` deciding how its body ends when an event in it
 * was over the limit. It must close the stream or error it.
 */
export function interceptOversizedEvent(
  response: Response,
  onOversized: (
    error: SseLineTooLongError,
    controller: ReadableStreamDefaultController<Uint8Array>,
  ) => void,
): Response {
  if (!response.body) return response;
  let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
  const upstream = () => (reader ??= response.body!.getReader());
  return withBody(
    response,
    new ReadableStream<Uint8Array>(
      {
        async pull(controller) {
          try {
            const next = await upstream().read();
            if (next.done) controller.close();
            else controller.enqueue(next.value);
          } catch (error) {
            if (!(error instanceof SseLineTooLongError)) throw error;
            onOversized(error, controller);
          }
        },
        cancel(reason) {
          // void: the callee owns its failure, through the `catch`; not
          // awaited because a cancel may never settle.
          void upstream()
            .cancel(reason)
            .catch(() => {});
        },
      },
      { highWaterMark: 0 },
    ),
  );
}

/**
 * Wrap a Streamable HTTP transport's fetch so that a request whose event-stream
 * reply was cut off at the limit fails with that error.
 *
 * The SDK reports a failed reply stream through `onerror` alone. Nothing
 * settles the request, which then waits out its timeout, and a stream the
 * server gave event ids to is requested again, over-limit event included. So
 * instead of failing, the stream ends with a placeholder reply, under the id
 * that `placeholderFor` returns for the request. The transport replaces it
 * with the error (`oversizedReplies.ts`).
 *
 * It goes above the network tracker, so the log never shows this event as
 * something the server sent. A `POST` with several requests is left alone:
 * which of them this reply was for is not known here.
 */
export function createOversizedEventReplyFetch(
  inner: typeof fetch,
  placeholderFor: (id: RequestId, limitBytes: number) => RequestId,
): typeof fetch {
  return async (input, init) => {
    const response = await inner(input, init);
    const [id, ...others] = jsonRpcRequestIds(init?.body);
    if (!response.ok || id === undefined || others.length > 0) return response;
    return interceptOversizedEvent(response, (error, controller) => {
      const reply = JSON.stringify({
        jsonrpc: "2.0",
        id: placeholderFor(id, error.limitBytes),
        error: { code: -32603, message: error.name },
      });
      // The parser may be holding part of the over-limit event, whether or not
      // it broke off in mid-line. A colon ends a partial line without making a
      // whole one blank, which would dispatch the event as a message; ending it
      // under a name of its own makes the SDK skip it.
      controller.enqueue(
        new TextEncoder().encode(`:\nevent: over-limit\n\ndata: ${reply}\n\n`),
      );
      controller.close();
    });
  };
}
