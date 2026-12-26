/**
 * Ties a bridge to the lifetime of the view it was built for, so host work a
 * view asked for (a download confirmation above all) can be dropped the moment
 * that view is gone rather than acted on for a page that has since left.
 * See the comments on `watchAppView`, `currentPageSignal` and `endAppView`
 * below.
 */

import { isRecord } from "@inspector/core/json/isRecord.js";
import {
  SANDBOX_CLOSED_MESSAGE,
  SANDBOX_PAGE_GONE_MESSAGE,
} from "../../../utils/sandbox-csp";

/** What is tracked for one bridge: its view, and the page now in that view. */
interface TrackedView {
  view: AbortController;
  /** Replaced when a dedicated-origin app's page makes way for another. */
  page: AbortController;
}

/** The live view of each bridge, keyed by the bridge itself. */
const views = new WeakMap<object, TrackedView>();

/** Whether a `message` event's data is the given sandbox proxy signal. */
function isSignal(
  data: unknown,
  signal: { mcpInspectorSandbox: string },
): boolean {
  return (
    isRecord(data) && data.mcpInspectorSandbox === signal.mcpInspectorSandbox
  );
}

/**
 * Start tracking the view `bridge` serves through the sandbox proxy window
 * `proxyWindow`, and return a signal that aborts once that view is gone.
 *
 * Three things end a view, and each aborts the signal:
 *
 * - the proxy reports it closed the frame ({@link SANDBOX_CLOSED_MESSAGE}),
 *   which it does when the app navigates away from the document the host
 *   loaded. Only a message whose `source` is this bridge's proxy counts;
 * - the host disposes the bridge ({@link endAppView}), on a view switch, an
 *   unmount or a teardown. That is called BEFORE the bridge's own teardown
 *   round-trip, which a departed view never answers;
 * - the bridge's transport closes (`onclose`), as a backstop.
 *
 * A dedicated-origin app's page can also go away while its view lives on
 * ({@link SANDBOX_PAGE_GONE_MESSAGE}); see {@link currentPageSignal}.
 */
export function watchAppView(
  bridge: { onclose?: () => void },
  proxyWindow: Window,
): AbortSignal {
  const controller = new AbortController();
  const tracked = { view: controller, page: new AbortController() };
  views.set(bridge, tracked);
  const onMessage = (event: MessageEvent) => {
    if (event.source !== proxyWindow) return;
    if (isSignal(event.data, SANDBOX_CLOSED_MESSAGE)) {
      controller.abort();
    } else if (isSignal(event.data, SANDBOX_PAGE_GONE_MESSAGE)) {
      const gone = tracked.page;
      tracked.page = new AbortController();
      gone.abort();
    }
  };
  window.addEventListener("message", onMessage);
  controller.signal.addEventListener(
    "abort",
    () => {
      window.removeEventListener("message", onMessage);
      tracked.page.abort();
    },
    { once: true },
  );
  const priorOnClose = bridge.onclose;
  bridge.onclose = () => {
    controller.abort();
    priorOnClose?.();
  };
  return controller.signal;
}

/**
 * A signal that aborts once the page now in `bridge`'s view is gone, or the
 * whole view is. Read it when a request arrives and keep it for that request: a
 * dedicated-origin app may reload itself and carry on, and what its next page
 * asks for must outlive the page before it. Already aborted for a bridge that
 * was never watched, whose page nobody could report gone.
 */
export function currentPageSignal(bridge: object): AbortSignal {
  return views.get(bridge)?.page.signal ?? AbortSignal.abort();
}

/**
 * Mark the view `bridge` serves as gone. A no-op for a bridge that was never
 * watched (a test double, or a factory that does not track views), and
 * idempotent.
 */
export function endAppView(bridge: object): void {
  views.get(bridge)?.view.abort();
}
