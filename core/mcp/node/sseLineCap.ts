/**
 * Bound the size of a single line, and of a single event, on every
 * Server-Sent Events body the SDK transports parse.
 *
 * Both SDK SSE paths buffer without limit. The legacy `SSEClientTransport`
 * reads through `eventsource`, and the Streamable HTTP transport pipes its POST
 * replies and its standalone `GET` stream through `EventSourceParserStream`;
 * both sit on `eventsource-parser`, which collects the bytes since the last
 * line terminator, and appends every `data:` line to the pending event until a
 * blank line dispatches it — and never enforces its optional `maxBufferSize`
 * because nothing passes one. So a server that sends `data: ` followed by an
 * endless run of bytes with no CR or LF, or endless short `data:` lines with no
 * blank line, grows the process until V8 aborts it — on the web backend,
 * taking every session on it down with the one that connected to the hostile
 * server.
 *
 * The Inspector supplies the `fetch` those transports use, so the cap is
 * enforced here, below the parser: the body handed back counts the bytes since
 * the last CR or LF and the bytes since the last blank line and, once either
 * exceeds the limit, errors the stream with
 * {@link SseLineTooLongError} (its `kind` and message say which bound was
 * crossed) instead of delivering any more. The parser then holds at most about
 * one cap's worth of a line or an event. The error rejects `start()` when it
 * happens before the connection is up. After that, the requests waiting on the
 * stream fail with it (see `createOversizedEventReplyFetch` and
 * `challengeAwareSseTransport.ts`), and where it does not come with a request
 * to answer it surfaces through the transport's `onerror`.
 *
 * `responseSizeCap.ts` decides which responses get this and which get a limit on
 * the whole body, and passes both the same per-server limit, so a result too
 * large for one is too large for the other. That limit defaults to
 * `DEFAULT_MAX_RESPONSE_SIZE_MB`.
 */

import { RAISE_MAX_RESPONSE_SIZE_REMEDY } from "../responseSize.js";

/** Which bound an over-limit SSE body crossed. */
export type SseLimitKind = "line" | "event";

/** The error a capped SSE body fails with. */
export class SseLineTooLongError extends Error {
  readonly limitBytes: number;
  readonly kind: SseLimitKind;

  constructor(limitBytes: number, kind: SseLimitKind = "line") {
    super(
      kind === "line"
        ? `SSE line exceeded the ${limitBytes}-byte line-length limit ` +
            `without a line terminator; the stream was closed to protect the ` +
            `Inspector's memory. The server sent a single line larger than ` +
            `the Inspector accepts. ${RAISE_MAX_RESPONSE_SIZE_REMEDY}`
        : `SSE event exceeded the ${limitBytes}-byte event-size limit ` +
            `without a blank line to end it; the stream was closed to protect ` +
            `the Inspector's memory. The server sent a single event larger ` +
            `than the Inspector accepts. ${RAISE_MAX_RESPONSE_SIZE_REMEDY}`,
    );
    // Not "AbortError": `eventsource` treats that name as an intentional
    // abort and swallows it, which would turn this into a silent stall.
    this.name = "SseLineTooLongError";
    this.limitBytes = limitBytes;
    this.kind = kind;
  }
}

const LF = 0x0a;
const CR = 0x0d;

/**
 * A pass-through transform that bounds both a line and an event. It errors
 * once more than `maxBytes` bytes arrive without a CR or LF (a line), or
 * without a blank line (an event).
 *
 * It takes both, because the parser buffers both. A line is held until its
 * terminator arrives; an event's `data:` lines are each appended to the pending
 * event and released only at the blank line that dispatches it, so capping the
 * line alone would be bypassed by many short `data:` lines. The event count
 * includes comment and `id:`/`event:` lines too, which the parser does not
 * accumulate: conservative, but no keepalive pattern comes near the limit
 * without a blank line in between.
 *
 * LF, CR and CRLF each end a line, and CRLF is ONE terminator even when the CR
 * ends one chunk and the LF starts the next — so that split is never read as
 * an empty line. A blank line is a terminator that ends an empty line, i.e. a
 * terminator immediately following another (`\n\n`, `\r\r`, `\r\n\r\n`);
 * it dispatches the pending event, so it resets the event count. The stream's
 * very first byte being a terminator is also an empty line, as for the parser.
 */
export function createSseLineCapStream(
  maxBytes: number,
): TransformStream<Uint8Array, Uint8Array> {
  // Bytes since the last terminator, and since the last blank line.
  let line = 0;
  let event = 0;
  // Whether the last byte seen — in this chunk or the previous one — was a CR,
  // so an LF right after it is the second half of a CRLF, not a new line end.
  let afterCr = false;
  return new TransformStream<Uint8Array, Uint8Array>({
    transform(chunk, controller) {
      // Native `indexOf` for both terminators, each re-searched only once the
      // scan passes its last hit, so a chunk is scanned in linear time.
      let pos = 0;
      let nextLf = chunk.indexOf(LF);
      let nextCr = chunk.indexOf(CR);
      let exceeded: SseLimitKind | undefined;
      for (;;) {
        if (nextLf !== -1 && nextLf < pos) nextLf = chunk.indexOf(LF, pos);
        if (nextCr !== -1 && nextCr < pos) nextCr = chunk.indexOf(CR, pos);
        const next =
          nextLf === -1
            ? nextCr
            : nextCr === -1
              ? nextLf
              : Math.min(nextLf, nextCr);
        const end = next === -1 ? chunk.length : next;
        const segment = end - pos;
        if (segment > 0) afterCr = false;
        line += segment;
        event += segment;
        if (line > maxBytes) {
          exceeded = "line";
          break;
        }
        // Checked only when content arrives: a terminator that takes the
        // count over the cap may be followed by the blank line that resets
        // it, and the parser holds nothing more until content does arrive.
        if (segment > 0 && event > maxBytes) {
          exceeded = "event";
          break;
        }
        if (next === -1) break;
        if (chunk[next] === LF && afterCr) {
          // The LF of a CRLF: the CR already ended the line.
          afterCr = false;
        } else {
          // An empty line ending here is a blank line: the event dispatches.
          // Otherwise the terminator joins the pending event.
          event = line === 0 ? 0 : event + 1;
          line = 0;
          afterCr = chunk[next] === CR;
        }
        pos = next + 1;
      }
      if (exceeded) {
        // Nothing of this chunk is delivered: the parser already holds at most
        // `maxBytes` of the line or event. Erroring the readable side also
        // errors the writable one, which makes the pipe cancel the upstream
        // body and release the connection.
        controller.error(new SseLineTooLongError(maxBytes, exceeded));
        return;
      }
      controller.enqueue(chunk);
    },
  });
}
