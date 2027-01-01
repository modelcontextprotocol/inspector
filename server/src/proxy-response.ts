/**
 * Bounded body reading for the /fetch reverse proxy, and for the upstream
 * responses the proxy hands to the MCP SDK's transports.
 *
 * Extracted from index.ts so it can be unit-tested independently, alongside
 * proxy-security.ts.
 *
 * /fetch buffers the upstream response in full, because it hands the body back
 * to the browser inside a JSON envelope. Reading it with `response.text()`
 * puts no ceiling on that buffer, so an upstream that streams (or announces)
 * an arbitrarily large body grows the proxy's memory without limit. This
 * module reads the body through its stream instead and stops at a fixed cap.
 *
 * The SDK's HTTP transports do the same with `response.json()` and
 * `response.text()`, so their bodies pass through createBodyCapTransform. Event
 * streams are long-lived and are bounded per line and per event instead, in
 * sse-line-cap.ts.
 */

/**
 * Largest upstream response body /fetch will buffer, in bytes (5 MiB).
 *
 * The proxy exists to carry OAuth traffic past browser CORS restrictions:
 * protected-resource and authorization-server metadata, client registration
 * and token responses. Those documents are a few kilobytes at most, so 5 MiB
 * leaves three orders of magnitude of headroom for any legitimate response
 * while keeping the per-request buffer small enough that concurrent requests
 * cannot exhaust the process.
 */
export const MAX_PROXY_RESPONSE_BYTES = 5 * 1024 * 1024;

/** Thrown when an upstream response body exceeds the configured cap. */
export class ProxyResponseTooLargeError extends Error {
  constructor(maxBytes: number) {
    super(`Upstream response body exceeds the ${maxBytes}-byte limit`);
    this.name = "ProxyResponseTooLargeError";
  }
}

/**
 * The subset of a node-fetch Response this module reads. node-fetch exposes
 * the body as a Node Readable, which is async-iterable and has `destroy()`.
 */
export interface CappedReadableResponse {
  headers: { get(name: string): string | null };
  body:
    | (AsyncIterable<Uint8Array | string> & {
        destroy?: (error?: Error) => void;
      })
    | null;
}

/**
 * Reads `response`'s body as UTF-8 text, refusing to buffer more than
 * `maxBytes`.
 *
 * - A `Content-Length` larger than the cap is rejected before any of the body
 *   is read, unless the body is compressed.
 * - Otherwise the body is accumulated chunk by chunk, and the moment the
 *   running total passes the cap the stream is destroyed and the read fails.
 *   `destroy()` is synchronous and is deliberately not awaited on anything:
 *   waiting for a stream to acknowledge teardown can block indefinitely if the
 *   source never settles.
 *
 * Throws {@link ProxyResponseTooLargeError} in both cases.
 */
export async function readCappedBody(
  response: CappedReadableResponse,
  maxBytes: number = MAX_PROXY_RESPONSE_BYTES,
): Promise<string> {
  const { body } = response;

  // The declared length of a compressed body is its compressed size, which says
  // nothing about the size after decompression that the cap is about.
  const contentLength = response.headers.get("content-encoding")
    ? null
    : response.headers.get("content-length");
  if (contentLength !== null) {
    const declared = Number(contentLength);
    if (Number.isFinite(declared) && declared > maxBytes) {
      body?.destroy?.();
      throw new ProxyResponseTooLargeError(maxBytes);
    }
  }

  if (body === null) {
    return "";
  }

  // Iterate by hand rather than with `for await`: leaving a `for await` loop
  // early awaits the iterator's `return()`, which is exactly the teardown wait
  // described above. On overflow we destroy the stream and walk away.
  const iterator = body[Symbol.asyncIterator]();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await iterator.next();
    if (done) {
      break;
    }
    const chunk = typeof value === "string" ? Buffer.from(value) : value;
    total += chunk.byteLength;
    if (total > maxBytes) {
      body.destroy?.();
      throw new ProxyResponseTooLargeError(maxBytes);
    }
    chunks.push(chunk);
  }

  // Decode the way node-fetch's response.text() does (a default TextDecoder),
  // so a leading UTF-8 BOM is still stripped; Buffer#toString would keep it
  // and break JSON.parse on BOM-prefixed documents downstream.
  return new TextDecoder().decode(Buffer.concat(chunks));
}

/**
 * Converts a node-fetch body to the web ReadableStream the SDK expects.
 *
 * The source is paused while a chunk waits to be read. Without that, a body
 * nobody reads, or reads slowly, would collect in this stream's queue, ahead of
 * any cap applied to what comes out of it.
 */
export function createWebReadableStream(
  nodeStream: NodeJS.ReadableStream & { destroy?: () => unknown },
): ReadableStream<Uint8Array | string> {
  let closed = false;
  return new ReadableStream<Uint8Array | string>({
    start(controller) {
      nodeStream.on("data", (chunk: Uint8Array | string) => {
        if (closed) {
          return;
        }
        controller.enqueue(chunk);
        if ((controller.desiredSize ?? 0) <= 0) {
          nodeStream.pause();
        }
      });
      nodeStream.on("end", () => {
        if (!closed) {
          closed = true;
          controller.close();
        }
      });
      nodeStream.on("error", (err: Error) => {
        if (!closed) {
          closed = true;
          controller.error(err);
        }
      });
    },
    pull() {
      nodeStream.resume();
    },
    cancel() {
      closed = true;
      nodeStream.destroy?.();
    },
  });
}

/**
 * Largest successful upstream body the SDK may read whole, in bytes (16 MiB).
 *
 * A JSON reply carries one JSON-RPC message, as an SSE event does, so this is
 * the size sse-line-cap.ts allows an event (MAX_SSE_LINE_BYTES).
 */
export const MAX_TRANSPORT_RESPONSE_BYTES = 16 * 1024 * 1024;

/** Ends an error body that was cut at the cap. */
export const TRUNCATED_BODY_NOTE = "\n[response body truncated by the proxy]";

/**
 * Returns a pass-through TransformStream that stops once more than `maxBytes`
 * have arrived. Bytes are counted as read, so after any decompression.
 *
 * - `"error"` fails the stream with {@link ProxyResponseTooLargeError}. Part of
 *   a JSON reply is not usable.
 * - `"truncate"` passes the first `maxBytes`, adds {@link TRUNCATED_BODY_NOTE}
 *   and ends the stream. An error body is only diagnostic text, and the SDK
 *   would report a failed read of one as `null`.
 */
export function createBodyCapTransform(
  maxBytes: number,
  onOverflow: "error" | "truncate",
): TransformStream<Uint8Array | string, Uint8Array> {
  const encoder = new TextEncoder();
  let total = 0;
  return new TransformStream<Uint8Array | string, Uint8Array>({
    transform(chunk, controller) {
      const bytes = typeof chunk === "string" ? encoder.encode(chunk) : chunk;
      const room = maxBytes - total;
      total += bytes.byteLength;
      if (total <= maxBytes) {
        controller.enqueue(bytes);
        return;
      }
      if (onOverflow === "error") {
        controller.error(new ProxyResponseTooLargeError(maxBytes));
        return;
      }
      controller.enqueue(bytes.subarray(0, room));
      controller.enqueue(encoder.encode(TRUNCATED_BODY_NOTE));
      controller.terminate();
    },
  });
}

/**
 * Wraps a web `fetch` so that a non-2xx body is truncated at `maxBytes`. A 2xx
 * response is returned untouched.
 *
 * For the `sse` transport's POSTs: the SDK reads the body of a failed one whole
 * and cancels the body of a successful one unread.
 */
export function createErrorBodyCapFetch(
  baseFetch: typeof globalThis.fetch,
  maxBytes: number = MAX_PROXY_RESPONSE_BYTES,
): typeof globalThis.fetch {
  return async (input, init) => {
    const response = await baseFetch(input, init);
    if (response.ok || response.body === null) {
      return response;
    }
    return new Response(
      response.body.pipeThrough(createBodyCapTransform(maxBytes, "truncate")),
      {
        status: response.status,
        statusText: response.statusText,
        headers: response.headers,
      },
    );
  };
}
