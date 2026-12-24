/**
 * React hook over a `ServerCardDocument` store: the connected server's Server
 * Card state (#3368), read during render with `useStoreSnapshot`.
 */

import {
  SERVER_CARD_IDLE,
  type ServerCardDocument,
  type ServerCardDocumentState,
} from "../extension/server-card/serverCardDocument.js";
import { useStoreSnapshot } from "./useStoreSnapshot.js";

// Module scope: part of the snapshot's cache key (see `useStoreSnapshot`).
const readState = (store: ServerCardDocument): ServerCardDocumentState =>
  store.getState();

/**
 * The card state of `store`: `idle | loading | none | found | error`, with the
 * card, where it was looked up, its trust verdicts and its differences from the
 * live connection. `idle` when there is no store.
 */
export function useServerCardDocument(
  store: ServerCardDocument | null,
): ServerCardDocumentState {
  return useStoreSnapshot(
    store,
    "serverCardDocumentChange",
    readState,
    SERVER_CARD_IDLE,
  );
}
