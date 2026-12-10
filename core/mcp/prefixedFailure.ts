/**
 * Builds the error InspectorClient throws when it reports a failed request
 * under its own prefix. See the comment on `prefixedFailure` below for why a
 * server's JSON-RPC rejection must stay a `ProtocolError` (#3095, #3155).
 */

import { ProtocolError } from "@modelcontextprotocol/client";

/**
 * The error an `InspectorClient` method throws when it reports a failed request
 * under its own prefix (`Failed to get completions: …`), with the original as
 * `cause`.
 *
 * A server's JSON-RPC rejection (the SDK's `ProtocolError`) stays a
 * `ProtocolError` — same `code` and `data`, rebuilt through `fromError` so a
 * branded subclass survives — because the CLI's `classifyError` reads one only
 * at the **top level** and reports it as `server_error`, exit 5, with
 * `jsonRpcCode`/`jsonRpcData`. A plain wrapper hid it there, so a server that
 * said no exited 1 as a generic `error` (#3095 for subscribe, #3155 for
 * completions). Every other failure (a closed stream, a local fault) keeps the
 * plain wrapper, which is also what keeps a buried `ConnectionClosed` from
 * reading as a server process exit.
 *
 * `message` is the whole sentence to report; the caller builds it, since what
 * follows the prefix is caller-specific (subscribe substitutes its own wording
 * for the never-acknowledged close).
 */
export function prefixedFailure(message: string, error: unknown): Error {
  if (ProtocolError.isInstance(error)) {
    const rejection = ProtocolError.fromError(error.code, message, error.data);
    rejection.cause = error;
    return rejection;
  }
  return new Error(message, { cause: error });
}
