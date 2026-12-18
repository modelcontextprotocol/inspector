/**
 * Ties a bridge to the lifetime of the view it was built for, so host work a
 * view asked for (a download confirmation above all) can be dropped the moment
 * that view is gone rather than acted on for a page that has since left.
 * See the comments on `watchAppView` and `endAppView` below.
 */

import { isRecord } from "@inspector/core/json/isRecord.js";
import { SANDBOX_CLOSED_MESSAGE } from "../../../utils/sandbox-csp";

/** The live-view controller of each bridge, keyed by the bridge itself. */
const views = new WeakMap<object, AbortController>();

/** Whether a `message` event is the sandbox proxy reporting its frame closed. */
function isClosedSignal(data: unknown): boolean {
  return (
    isRecord(data) &&
    data.mcpInspectorSandbox === SANDBOX_CLOSED_MESSAGE.mcpInspectorSandbox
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
 */
export function watchAppView(
  bridge: { onclose?: () => void },
  proxyWindow: Window,
): AbortSignal {
  const controller = new AbortController();
  views.set(bridge, controller);
  const onMessage = (event: MessageEvent) => {
    if (event.source !== proxyWindow || !isClosedSignal(event.data)) return;
    controller.abort();
  };
  window.addEventListener("message", onMessage);
  controller.signal.addEventListener(
    "abort",
    () => window.removeEventListener("message", onMessage),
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
 * Mark the view `bridge` serves as gone. A no-op for a bridge that was never
 * watched (a test double, or a factory that does not track views), and
 * idempotent.
 */
export function endAppView(bridge: object): void {
  views.get(bridge)?.abort();
}
