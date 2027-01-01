/**
 * The per-server limit on how much of one server response the Inspector will
 * buffer (`maxResponseSizeMb`): its default, its range, the check every entry
 * path applies, the error an over-limit reply fails with, and the sentence that
 * tells a user how to raise it. Isomorphic, so the web form, the web backend,
 * the config loader and the command-line flags cannot disagree. The enforcement is `core/mcp/node/responseSizeCap.ts`.
 */

import type {
  JSONRPCErrorResponse,
  RequestId,
} from "@modelcontextprotocol/client";
import { isRecord } from "../json/isRecord.js";
import type { InspectorServerSettings } from "./types.js";

/** One MB, as the setting counts it: 1024 * 1024 bytes. */
export const BYTES_PER_MB = 1024 * 1024;

/**
 * The limit when a server sets none: 16 MB.
 *
 * The text of a reply is not what it costs. A body made of small objects takes
 * far more memory parsed than on the wire: measured on a 24 GB machine (V8
 * heap limit 4.4 GB), parsing 100 MB of `{},` elements took 2.2 GB of heap and
 * blocked the event loop for 8.6 s, against 361 MB of heap for 16 MB. On the
 * web backend that heap and that event loop are shared by every connected
 * session, so the default stays low and a server that needs more is raised on
 * its own.
 *
 * 16 MB is also four times the 4 MB request-body limit the SDK's reference
 * server transports apply, and holds roughly 12 MB of binary content after
 * base64, so a tool result with an embedded image fits.
 */
export const DEFAULT_MAX_RESPONSE_SIZE_MB = 16;

/**
 * The largest limit a server can be given. There is deliberately no
 * "unlimited": a body has to fit in one JavaScript string to be parsed, and V8
 * caps a string at about 512 MB. This stays at half of that, so an over-limit
 * reply is always reported as one instead of as a V8 string error.
 */
export const MAX_RESPONSE_SIZE_MB_CEILING = 256;

/** What a valid value is, for the error messages that refuse any other. */
export const MAX_RESPONSE_SIZE_MB_EXPECTED = `a whole number of MB from 1 to ${MAX_RESPONSE_SIZE_MB_CEILING}`;

/** Appended to an over-limit error: every place the limit can be raised. */
export const RAISE_MAX_RESPONSE_SIZE_REMEDY =
  `To accept larger responses from this server, raise Max Response Size in ` +
  `the web client's Server Settings, pass --max-response-size <mb> on the ` +
  `command line, or set maxResponseSizeMb on the server's catalog or config ` +
  `entry (at most ${MAX_RESPONSE_SIZE_MB_CEILING}), then reconnect.`;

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

/** The error behind each {@link oversizedReply}, by its `error.data` object. */
const oversizedReplyErrors = new WeakMap<object, ResponseTooLargeError>();

/**
 * A JSON-RPC error reply, made by the Inspector, that settles request `id`
 * when the server's own reply was over the limit.
 *
 * It is told apart from an error the server sent by the identity of its `data`
 * object, which the SDK carries over onto the error it rejects the request
 * with. A server can send the same content but not the same object. Identity
 * does not survive serialization, so the web backend says which replies are its
 * own in a field beside the message, and the browser makes the reply anew.
 */
export function oversizedReply(
  id: RequestId,
  limitBytes: number,
): JSONRPCErrorResponse {
  const error = new ResponseTooLargeError(
    limitBytes,
    RAISE_MAX_RESPONSE_SIZE_REMEDY,
  );
  const data = { limitBytes };
  oversizedReplyErrors.set(data, error);
  return {
    jsonrpc: "2.0",
    id,
    // Internal error is the nearest standard code.
    error: { code: -32603, message: error.message, data },
  };
}

/**
 * The size-limit error that `value` stands for, when it is an
 * {@link oversizedReply} or the SDK's rejection made from one.
 */
export function oversizedReplyError(
  value: unknown,
): ResponseTooLargeError | undefined {
  const error = isRecord(value) && "error" in value ? value.error : value;
  return isRecord(error) && isRecord(error.data)
    ? oversizedReplyErrors.get(error.data)
    : undefined;
}

/** Whether `value` is a usable `maxResponseSizeMb`. */
export function isMaxResponseSizeMb(value: unknown): value is number {
  return (
    typeof value === "number" &&
    Number.isInteger(value) &&
    value >= 1 &&
    value <= MAX_RESPONSE_SIZE_MB_CEILING
  );
}

/**
 * The limit in bytes a connection applies. An absent or unusable value resolves
 * to the default, so no path can turn the limit off by sending a bad one.
 */
export function resolveMaxResponseBytes(
  settings: Pick<InspectorServerSettings, "maxResponseSizeMb"> | undefined,
): number {
  const mb = settings?.maxResponseSizeMb;
  return (
    (isMaxResponseSizeMb(mb) ? mb : DEFAULT_MAX_RESPONSE_SIZE_MB) * BYTES_PER_MB
  );
}
