/**
 * React hook over a {@link HostingChecksStore}: the latest Server Card
 * hosting-check run and whether one is running (#3369).
 */

import { useCallback, useSyncExternalStore } from "react";
import type {
  HostingChecksState,
  HostingChecksStore,
} from "../extension/server-card/checksStore.js";

const IDLE: HostingChecksState = { status: "idle" };

/**
 * Subscribe to a hosting-check store's state, read during render.
 *
 * Built on `useSyncExternalStore` directly, the way `useListError` is: the
 * store replaces its state object on every change, so the snapshot is already
 * referentially stable and needs no revision cache. A `null` store reads as
 * idle.
 */
export function useServerCardChecks(
  store: HostingChecksStore | null,
): HostingChecksState {
  const subscribe = useCallback(
    (onStoreChange: () => void) => {
      if (!store) return () => {};
      const listener = () => onStoreChange();
      store.addEventListener("stateChange", listener);
      return () => {
        store.removeEventListener("stateChange", listener);
      };
    },
    [store],
  );
  const getSnapshot = useCallback(() => store?.getState() ?? IDLE, [store]);
  // Same read for the server snapshot: no SSR path, as in useListError.
  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
}
