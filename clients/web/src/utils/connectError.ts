/**
 * The display form of a failed connect: the text for the server card and
 * `data-error-message`, plus the protocol era advice when the failure calls for
 * it (#3274). It is its own module because two hooks record one, the connect
 * path and the reconnect after `/oauth/callback` (#3305). The two parts travel
 * as one value so the advice can never outlive the error it explains.
 */

import type { ServerProtocolEra } from "@inspector/core/mcp/types.js";
import { errorMessage } from "./errorFormat";
import {
  protocolEraMismatchOf,
  type ProtocolEraMismatch,
} from "./protocolEraMismatch";

export interface ConnectError {
  message: string;
  eraMismatch?: ProtocolEraMismatch;
}

/** Classifies a thrown connect error against the era the attempt used. */
export function connectErrorOf(
  err: unknown,
  era: ServerProtocolEra,
): ConnectError {
  return {
    message: errorMessage(err),
    eraMismatch: protocolEraMismatchOf(err, era),
  };
}
