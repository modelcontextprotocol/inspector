/**
 * Selects a list's display source and pagination controls between the
 * managed (all-pages) and paged stores by the `paginatedLists` setting. Pure
 * derivation from store state; loading stays with the stores. See the comment
 * on `usePaginatedList` below.
 */

import { useCallback } from "react";

/**
 * The list + pagination controls a screen renders, produced by
 * {@link usePaginatedList}. `items` is already the correct source for the
 * active mode (the aggregate list in all-pages mode, the accumulated paged
 * list in paginated mode).
 */
export interface PaginatedListModel<T> {
  items: T[];
  /** True when fetching one page at a time (the `paginatedLists` setting). */
  paginated: boolean;
  /** Paginated mode: the server returned a `nextCursor` still to load. */
  canLoadMore: boolean;
  /** Paginated mode: pages loaded so far. */
  loadedPages: number;
  /**
   * Whether the active source has committed a list this connection — page 1
   * in paginated mode, the aggregate otherwise. False while the connect-time
   * load is in flight, so an empty `items` is not read as "the server has
   * none" (#2607).
   */
  loaded: boolean;
  /**
   * Whether the list is known to span more than one page: the aggregate walk
   * asked for a page by cursor, or the paged store holds a `nextCursor` or
   * more than one page. The active store decides once it has loaded; the
   * other only stands in before then. Only then does the sidebar offer the
   * Paginated switch — on a single-page list both modes make the same request
   * and show the same list (#3364).
   */
  multiPage: boolean;
  /**
   * Paginated mode: fetch the next page (no-op otherwise). Returns the load
   * promise so the caller can wrap it in auth recovery.
   */
  onLoadMore: () => Promise<unknown>;
  /**
   * The active source's last load failure, or `null`. Selected by mode for the
   * same reason `items` is: in paginated mode the managed store never fetches,
   * so its error is permanently `null` and reading it would leave a failed page
   * showing an empty panel with no alert and no Retry (#1998).
   */
  error: Error | null;
  /**
   * Refresh the list: reload page 1 in paginated mode, or re-fetch the whole
   * aggregate in all-pages mode. This is what the list-changed indicator's
   * Refresh button calls. Returns the underlying promise so the caller can wrap
   * it in auth recovery.
   */
  onRefresh: () => Promise<unknown>;
}

export interface UsePaginatedListParams<T> {
  /** Whether the client is connected (masks the paged progress when not). */
  connected: boolean;
  /** The `paginatedLists` server setting (the active mode). */
  paginated: boolean;
  /** The auto-aggregated list (all-pages mode display source). */
  managedItems: T[];
  /** Re-fetch the whole aggregate (all-pages mode Refresh). */
  managedRefresh: () => Promise<unknown>;
  /** The aggregate store's last-fetch error (all-pages mode). */
  managedError: Error | null;
  /** Whether the aggregate store has committed a list (all-pages mode). */
  managedLoaded: boolean;
  /** Whether the aggregate store's last walk ran past page one (#3364). */
  managedMultiPage: boolean;
  /** The accumulated paged list (paginated mode display source). */
  pagedItems: T[];
  /** The paged store's current `nextCursor` (undefined = at the end). */
  pagedNextCursor?: string;
  /** The paged store's page count (page 1 = 1). */
  pagedPageCount: number;
  /** The paged store's last page-load error (paginated mode). */
  pagedError: Error | null;
  /** Fetch one page; `undefined` cursor = page 1 (replaces the paged list). */
  loadPage: (cursor?: string) => Promise<unknown>;
}

/**
 * Select a list's display source and pagination controls between the managed
 * (auto-aggregate-all-pages) and paged (one-page-at-a-time) state stores,
 * driven by the `paginatedLists` server setting (#1721).
 *
 * Loading is owned by the state stores, not this hook: the paged store
 * auto-loads page 1 on connect in paginated mode (and the managed store skips
 * its all-page walk there), so this hook is pure — it derives the display list,
 * the load-more affordance, and a mode-aware Refresh from store state. Mode
 * *changes* (which trigger a load) are driven from the sidebar toggle handler
 * in App, keeping data-loading out of React effects.
 */
export function usePaginatedList<T>({
  connected,
  paginated,
  managedItems,
  managedRefresh,
  managedError,
  managedLoaded,
  managedMultiPage,
  pagedItems,
  pagedNextCursor,
  pagedPageCount,
  pagedError,
  loadPage,
}: UsePaginatedListParams<T>): PaginatedListModel<T> {
  const onLoadMore = useCallback((): Promise<unknown> => {
    if (pagedNextCursor === undefined) return Promise.resolve();
    return loadPage(pagedNextCursor);
  }, [pagedNextCursor, loadPage]);

  const onRefresh = useCallback((): Promise<unknown> => {
    return paginated ? loadPage(undefined) : managedRefresh();
  }, [paginated, loadPage, managedRefresh]);

  const pagedMultiPage = pagedNextCursor !== undefined || pagedPageCount > 1;

  return {
    items: paginated ? pagedItems : managedItems,
    error: paginated ? pagedError : managedError,
    paginated,
    // Masked by `connected`: while disconnected there is no page to load and no
    // meaningful page count (the store resets on disconnect).
    canLoadMore: connected && paginated && pagedNextCursor !== undefined,
    loadedPages: connected ? pagedPageCount : 0,
    // The paged store counts page 1 as its first committed page.
    loaded: connected && (paginated ? pagedPageCount > 0 : managedLoaded),
    // The active store's evidence once it has loaded: a list that shrank to one
    // page must hide the switch, whatever the other store last saw. Until it
    // has loaded (right after a mode switch), the other store's evidence
    // stands in, so the switch the user just pressed doesn't vanish mid-load.
    multiPage:
      connected &&
      (paginated
        ? pagedPageCount > 0
          ? pagedMultiPage
          : managedMultiPage
        : managedLoaded
          ? managedMultiPage
          : pagedMultiPage),
    onLoadMore,
    onRefresh,
  };
}
