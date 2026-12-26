import type { ListPaginationControlsProps } from "../../components/elements/ListPaginationControls/ListPaginationControls";

/**
 * A no-op, all-pages-mode pagination model for tests and stories that don't
 * exercise paginated-mode fetching but must satisfy the required `pagination`
 * prop threaded through the list screens/controls (#1721).
 */
export const noopPagination: ListPaginationControlsProps = {
  paginated: false,
  onPaginatedChange: () => {},
  canLoadMore: false,
  loadedPages: 0,
  onLoadMore: () => {},
  // Shown, as every list's switch was before #3364, so the screens' own tests
  // keep exercising it.
  multiPage: true,
};
