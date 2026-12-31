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
 *   (`sseLineCap.ts`).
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
 * answer to a notification — and those need the total limit.
 *
 * In every case `fetch()` itself resolves with the server's status and headers
 * intact, and only reading the body can fail. A body nobody reads is never
 * started.
 */

import {
  BYTES_PER_MB,
  DEFAULT_MAX_RESPONSE_SIZE_MB,
  RAISE_MAX_RESPONSE_SIZE_REMEDY,
} from "../responseSize.js";
import { createSseLineCapStream } from "./sseLineCap.js";

/**
 * The most of an error body that is kept: 4 MB. It ends up in an error message
 * and in the Network log, where nothing near this size is useful.
 */
export const MAX_ERROR_BODY_BYTES = 4 * BYTES_PER_MB;

/** The error reading an over-limit body fails with. */
export class ResponseTooLargeError extends Error {
  readonly limitBytes: number;

  constructor(limitBytes: number, remedy: string) {
    super(
      `The server's response is larger than the ` +
        `${limitBytes / BYTES_PER_MB} MB limit, so it was not read to the ` +
        `end. ${remedy}`,
    );
    // Not "AbortError", which callers treat as a deliberate cancellation.
    this.name = "ResponseTooLargeError";
    this.limitBytes = limitBytes;
  }
}

type FetchInput = Parameters<typeof fetch>[0];
type FetchInit = Parameters<typeof fetch>[1];

/** Rebuild `response` around `body`, keeping what the constructor cannot set. */
function withBody(
  response: Response,
  body: ReadableStream<Uint8Array>,
): Response {
  const out = new Response(body, {
    status: response.status,
    statusText: response.statusText,
    headers: response.headers,
  });
  for (const [key, value] of [
    ["url", response.url],
    ["redirected", response.redirected],
    ["type", response.type],
  ] as const) {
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
 * The upstream reader is taken on the first read rather than up front, and
 * `response` stays referenced from here. Node's `fetch` releases the connection
 * of a response that is garbage-collected unread, but only while nothing has
 * locked its body.
 */
function limitBody(
  response: Response,
  source: ReadableStream<Uint8Array>,
  maxBytes: number,
  atLimit: (
    controller: ReadableStreamDefaultController<Uint8Array>,
    rest: Uint8Array,
  ) => void,
): Response {
  let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
  let bytes = 0;
  const upstream = () => (reader ??= source.getReader());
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
    return limitBody(response, body, errorLimit, (controller, rest) => {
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
  return limitBody(response, body, maxBytes, (controller) =>
    controller.error(tooLarge),
  );
}

/** Whether `body` is a JSON-RPC message, or a batch, that awaits a reply. */
function carriesJsonRpcRequest(body: unknown): boolean {
  if (typeof body !== "string") return false;
  let parsed: unknown;
  try {
    parsed = JSON.parse(body);
  } catch {
    return false;
  }
  return (Array.isArray(parsed) ? parsed : [parsed]).some(
    (message: unknown) =>
      typeof message === "object" &&
      message !== null &&
      "method" in message &&
      "id" in message,
  );
}

/**
 * Whether the SDK will hand this successful response to its event-stream
 * parser, which holds one event at a time, rather than read it whole:
 *
 * - a `GET` that asked for `text/event-stream`, whatever the reply's
 *   `Content-Type`: Streamable HTTP parses its standalone stream without
 *   checking it, and legacy SSE refuses any other type unread; and
 * - over Streamable HTTP, a `POST` carrying a request, answered with that type
 *   and not with a 202.
 *
 * Any other body is read whole however it is labelled. A wrong `false` ends a
 * stream early; a wrong `true` would leave a whole-body read unlimited.
 */
function isParsedAsEventStream(
  response: Response,
  input: FetchInput,
  init: FetchInit,
  postRepliesStream: boolean,
): boolean {
  const request = input instanceof Request ? input : undefined;
  const method = (init?.method ?? request?.method ?? "GET").toUpperCase();
  if (method === "GET") {
    const headers = new Headers(init?.headers ?? request?.headers);
    return (
      headers.get("accept")?.toLowerCase().includes("text/event-stream") ===
      true
    );
  }
  const mediaType = response.headers
    .get("content-type")
    ?.split(";", 1)[0]
    ?.trim()
    .toLowerCase();
  return (
    postRepliesStream &&
    method === "POST" &&
    response.status !== 202 &&
    mediaType === "text/event-stream" &&
    carriesJsonRpcRequest(init?.body)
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
