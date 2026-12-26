import { describe, it, expect, vi } from "vitest";
import { renderHook } from "@testing-library/react";
import { usePaginatedList } from "./usePaginatedList";

interface Params {
  connected: boolean;
  paginated: boolean;
  managedItems: string[];
  managedRefresh: () => Promise<unknown>;
  managedError: Error | null;
  managedLoaded: boolean;
  managedMultiPage: boolean;
  pagedItems: string[];
  pagedNextCursor?: string;
  pagedPageCount: number;
  pagedError: Error | null;
  loadPage: (cursor?: string) => Promise<unknown>;
}

function makeParams(over: Partial<Params> = {}): Params {
  return {
    connected: true,
    paginated: false,
    managedItems: ["m1", "m2"],
    managedRefresh: vi.fn(async () => []),
    managedError: null,
    managedLoaded: true,
    managedMultiPage: false,
    pagedItems: ["p1"],
    pagedNextCursor: undefined,
    pagedPageCount: 0,
    pagedError: null,
    loadPage: vi.fn(async () => ({})),
    ...over,
  };
}

describe("usePaginatedList", () => {
  it("shows the managed list and no paging in all-pages mode", () => {
    const params = makeParams();
    const { result } = renderHook(() => usePaginatedList(params));
    expect(result.current.items).toEqual(["m1", "m2"]);
    expect(result.current.paginated).toBe(false);
    expect(result.current.canLoadMore).toBe(false);
  });

  it("shows the paged list and derives paging in paginated mode", () => {
    const params = makeParams({
      paginated: true,
      pagedNextCursor: "c1",
      pagedPageCount: 2,
    });
    const { result } = renderHook(() => usePaginatedList(params));
    expect(result.current.items).toEqual(["p1"]);
    expect(result.current.canLoadMore).toBe(true);
    expect(result.current.loadedPages).toBe(2);
  });

  it("masks paging progress while disconnected", () => {
    const params = makeParams({
      connected: false,
      paginated: true,
      pagedNextCursor: "c1",
      pagedPageCount: 2,
    });
    const { result } = renderHook(() => usePaginatedList(params));
    expect(result.current.canLoadMore).toBe(false);
    expect(result.current.loadedPages).toBe(0);
  });

  it("onLoadMore fetches the next page from the current cursor", () => {
    const loadPage = vi.fn(async () => ({}));
    const params = makeParams({
      paginated: true,
      pagedNextCursor: "c1",
      loadPage,
    });
    const { result } = renderHook(() => usePaginatedList(params));
    void result.current.onLoadMore();
    expect(loadPage).toHaveBeenCalledWith("c1");
  });

  it("onLoadMore is a no-op with no next cursor", () => {
    const loadPage = vi.fn(async () => ({}));
    const params = makeParams({ paginated: true, loadPage });
    const { result } = renderHook(() => usePaginatedList(params));
    void result.current.onLoadMore();
    expect(loadPage).not.toHaveBeenCalled();
  });

  it("onRefresh reloads page 1 in paginated mode", () => {
    const loadPage = vi.fn(async () => ({}));
    const params = makeParams({ paginated: true, loadPage });
    const { result } = renderHook(() => usePaginatedList(params));
    void result.current.onRefresh();
    expect(loadPage).toHaveBeenCalledWith(undefined);
  });

  // #1998: the managed store deliberately never fetches in paginated mode, so
  // reading its (permanently null) error there would leave a failed page load
  // showing an empty panel with no alert and no Retry.
  it("reports the managed error in all-pages mode", () => {
    const managedError = new Error("aggregate failed");
    const pagedError = new Error("page failed");
    const params = makeParams({ managedError, pagedError });
    const { result } = renderHook(() => usePaginatedList(params));
    expect(result.current.error).toBe(managedError);
  });

  it("reports the paged error in paginated mode", () => {
    const managedError = new Error("aggregate failed");
    const pagedError = new Error("page failed");
    const params = makeParams({ paginated: true, managedError, pagedError });
    const { result } = renderHook(() => usePaginatedList(params));
    expect(result.current.error).toBe(pagedError);
  });

  it("reports no error when the active source succeeded", () => {
    const params = makeParams({
      paginated: true,
      managedError: new Error("aggregate failed"),
      pagedError: null,
    });
    const { result } = renderHook(() => usePaginatedList(params));
    expect(result.current.error).toBeNull();
  });

  // #2607: `loaded` follows the active source, so a list header can tell an
  // in-flight first load from a server that has none.
  it("reports the aggregate's loaded state in all-pages mode", () => {
    const pending = makeParams({ managedLoaded: false, pagedPageCount: 1 });
    expect(
      renderHook(() => usePaginatedList(pending)).result.current.loaded,
    ).toBe(false);
    const done = makeParams({ managedLoaded: true });
    expect(renderHook(() => usePaginatedList(done)).result.current.loaded).toBe(
      true,
    );
  });

  it("reports loaded once page 1 has landed in paginated mode", () => {
    const pending = makeParams({ paginated: true, pagedPageCount: 0 });
    expect(
      renderHook(() => usePaginatedList(pending)).result.current.loaded,
    ).toBe(false);
    const done = makeParams({
      paginated: true,
      managedLoaded: false,
      pagedPageCount: 1,
    });
    expect(renderHook(() => usePaginatedList(done)).result.current.loaded).toBe(
      true,
    );
  });

  it("is never loaded while disconnected", () => {
    const params = makeParams({ connected: false, managedLoaded: true });
    const { result } = renderHook(() => usePaginatedList(params));
    expect(result.current.loaded).toBe(false);
  });

  // #3364: the active store decides once loaded; the other stands in before.
  describe("multiPage", () => {
    it("is false for a single-page list in both stores", () => {
      const all = renderHook(() => usePaginatedList(makeParams()));
      expect(all.result.current.multiPage).toBe(false);
      const paged = renderHook(() =>
        usePaginatedList(makeParams({ paginated: true, pagedPageCount: 1 })),
      );
      expect(paged.result.current.multiPage).toBe(false);
    });

    it("is true once the aggregate walk ran past page one", () => {
      const { result } = renderHook(() =>
        usePaginatedList(makeParams({ managedMultiPage: true })),
      );
      expect(result.current.multiPage).toBe(true);
    });

    it("is true when the paged store holds a next cursor", () => {
      const { result } = renderHook(() =>
        usePaginatedList(
          makeParams({
            paginated: true,
            pagedPageCount: 1,
            pagedNextCursor: "c1",
          }),
        ),
      );
      expect(result.current.multiPage).toBe(true);
    });

    it("is true when the paged store loaded more than one page", () => {
      const { result } = renderHook(() =>
        usePaginatedList(makeParams({ paginated: true, pagedPageCount: 3 })),
      );
      expect(result.current.multiPage).toBe(true);
    });

    it("keeps the other store's evidence right after a mode switch", () => {
      // Just switched to paginated: page 1 has not landed (0 pages), but the
      // aggregate already proved a second page, so the switch stays put.
      const { result } = renderHook(() =>
        usePaginatedList(
          makeParams({
            paginated: true,
            pagedPageCount: 0,
            managedMultiPage: true,
          }),
        ),
      );
      expect(result.current.multiPage).toBe(true);
    });

    it("lets the paged store's fresh single page override the aggregate", () => {
      // Multi-page aggregate, then paginated mode reloads a list that has
      // shrunk to one page: the stale aggregate evidence must not keep it.
      const { result } = renderHook(() =>
        usePaginatedList(
          makeParams({
            paginated: true,
            pagedPageCount: 1,
            managedMultiPage: true,
          }),
        ),
      );
      expect(result.current.multiPage).toBe(false);
    });

    it("lets a loaded single-page aggregate override stale paged evidence", () => {
      const { result } = renderHook(() =>
        usePaginatedList(
          makeParams({ pagedPageCount: 3, pagedNextCursor: "c3" }),
        ),
      );
      expect(result.current.multiPage).toBe(false);
    });

    it("uses paged evidence in all-pages mode until the aggregate loads", () => {
      const { result } = renderHook(() =>
        usePaginatedList(
          makeParams({ managedLoaded: false, pagedPageCount: 2 }),
        ),
      );
      expect(result.current.multiPage).toBe(true);
    });

    it("is false while disconnected", () => {
      const { result } = renderHook(() =>
        usePaginatedList(
          makeParams({ connected: false, managedMultiPage: true }),
        ),
      );
      expect(result.current.multiPage).toBe(false);
    });
  });

  it("onRefresh re-fetches the aggregate in all-pages mode", () => {
    const managedRefresh = vi.fn(async () => []);
    const params = makeParams({ managedRefresh });
    const { result } = renderHook(() => usePaginatedList(params));
    void result.current.onRefresh();
    expect(managedRefresh).toHaveBeenCalledTimes(1);
  });
});
