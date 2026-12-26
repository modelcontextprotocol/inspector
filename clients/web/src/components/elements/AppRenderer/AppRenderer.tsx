/**
 * Renders an MCP App in a sandbox iframe and owns its AppBridge's lifetime,
 * exposing an imperative handle for host-initiated tool input, results and
 * elicitations. The bridge build/reuse/dispose rules are subtle because of
 * StrictMode and the app handshake; see the comment on `AppRenderer` below.
 */

import { Alert, Box, Button, Stack, Text } from "@mantine/core";
import {
  useCallback,
  useEffect,
  useImperativeHandle,
  useRef,
  useState,
  type Ref,
  type RefObject,
} from "react";
import type {
  AppBridge,
  AppBridgeEventMap,
  McpUiDisplayMode,
  McpUiMessageRequest,
} from "@modelcontextprotocol/ext-apps/app-bridge";
import type {
  CallToolResult,
  ElicitRequest,
  ElicitResult,
  LoggingMessageNotification,
} from "@modelcontextprotocol/client";
import { installAppFocusGuard } from "../../../lib/appFocusGuard";
import { requestAppElicitation } from "./requestAppElicitation";
import { endAppView } from "./appViewLiveness";
import {
  appSourceTitle,
  sameAppSource,
  type AppRenderSource,
} from "./appRenderSource";

export type { AppRenderSource } from "./appRenderSource";
import {
  currentStyles,
  currentTheme,
  measureContainerDimensions,
} from "./hostContext";

/**
 * Constructs the `AppBridge` for a freshly mounted sandbox iframe. Wrap with
 * `useCallback` (or hoist out of render) — the renderer treats a new factory
 * identity as a signal to tear down the current bridge and rebuild, so an
 * unstable factory will thrash the iframe on every render.
 */
export type BridgeFactory = (
  iframe: HTMLIFrameElement,
  source: AppRenderSource,
) => AppBridge | Promise<AppBridge>;

export interface AppRendererHandle {
  sendToolInput(args: Record<string, unknown>): Promise<void>;
  sendToolResult(result: CallToolResult): Promise<void>;
  sendToolCancelled(reason: string): Promise<void>;
  /**
   * Forward a form-mode `elicitation/create` through THIS renderer's bridge and
   * resolve with the app's standard `ElicitResult` (#1854).
   *
   * Rejects — rather than resolving with anything invented — when the app is not
   * live, did not advertise `elicitation`, or fails the request, because the
   * caller's contract is that a rejection means "fall back to the native UI"
   * while a resolution is a real user decision.
   */
  requestElicitation(params: ElicitRequest["params"]): Promise<ElicitResult>;
  teardown(): Promise<void>;
}

/**
 * High-level lifecycle of a running app, surfaced so a host (or an automated
 * driver polling a `data-app-status` attribute) can wait for the right moment:
 * `loading` while the bridge is being built and the view's `ui/initialize`
 * handshake is in flight; `ready` once the view has fired
 * `notifications/initialized`; `error` when the bridge factory throws or
 * rejects (no live view to wait on); `stopped` when the focus guard closed the
 * app for taking the keyboard, until the user reopens it.
 */
export type AppRendererStatus = "loading" | "ready" | "error" | "stopped";

export interface AppRendererProps {
  sandboxPath: string;
  source: AppRenderSource;
  bridgeFactory: BridgeFactory;
  onError?: (err: Error) => void;
  /**
   * Reports the renderer's high-level lifecycle (see {@link AppRendererStatus}).
   * Fires `loading` at the start of every (re)build, `ready` when the view
   * signals `initialized`, `error` on a factory throw/rejection, and `stopped`
   * when the focus guard closed the app.
   */
  onAppStatusChange?: (status: AppRendererStatus) => void;
  /**
   * Called when the running view reports a new rendered content size via
   * `ui/notifications/size-changed` (typically driven by its `ResizeObserver`).
   * Width and height (px) are both optional. The host uses this to resize the
   * iframe's container so the widget is neither clipped nor padded with dead
   * space.
   */
  onSizeChange?: (size: AppBridgeEventMap["sizechange"]) => void;
  /**
   * Current host display mode for the app frame. Pushed to the running view
   * via `host-context-changed` whenever it changes (e.g. Maximize/Restore), so
   * an app can adapt its layout to inline vs fullscreen.
   */
  displayMode?: McpUiDisplayMode;
  /**
   * Handles a view-originated `ui/request-display-mode`. Return the mode the
   * host actually applied — the spec lets the host decline an unsupported mode
   * by returning its current one.
   */
  onRequestDisplayMode?: (requested: McpUiDisplayMode) => McpUiDisplayMode;
  /**
   * Called when the running view submits a user-role message via
   * `ui/message`. The renderer returns the spec-required empty result on
   * the host's behalf, so the callback is fire-and-forget.
   */
  onMessage?: (params: McpUiMessageRequest["params"]) => void;
  /**
   * Called for each MCP log notification (`notifications/message`) the
   * running view emits. Backs the advertised `logging` host capability.
   */
  onLog?: (params: LoggingMessageNotification["params"]) => void;
  /**
   * Ordered tool-input fragments to replay via
   * `ui/notifications/tool-input-partial` BEFORE the complete `tool-input`,
   * exercising widgets that render progressively. Captured at bridge-build
   * time (see `pendingPartialsRef`) so prop churn never rebuilds the iframe.
   * Nothing is sent when omitted/empty.
   */
  partialInputs?: Record<string, unknown>[];
  /**
   * The host-controlled box the app renders within, used to derive
   * `hostContext.containerDimensions`. This MUST be an element whose size is
   * driven by the host's layout (window resize, sidebar toggle, maximize) and
   * NOT by the view's own `size-changed` reports — otherwise the two signals
   * couple into a feedback loop. Falls back to the iframe element when omitted.
   */
  containerRef?: RefObject<HTMLElement | null>;
  ref?: Ref<AppRendererHandle>;
}

/**
 * What the focus guard watches: the box that holds the app's frame. It is
 * focusable so that a closing dialog can return focus to it.
 */
const FrameBox = Stack.withProps({
  w: "100%",
  h: "100%",
  gap: 0,
  tabIndex: -1,
});

const StoppedNotice = Alert.withProps({
  color: "red",
  title: "This app was closed",
});

const StoppedStack = Stack.withProps({ gap: "sm", align: "flex-start" });

const ReopenButton = Button.withProps({ variant: "default", size: "xs" });

function toError(err: unknown): Error {
  return err instanceof Error ? err : new Error(String(err));
}

/**
 * Terminates a host-to-view notification nobody can await (#3190). They are
 * fire-and-forget by protocol, with no response to wait for, and one fails
 * only when the view can no longer receive it — its transport has closed,
 * which the bridge lifecycle already handles — so the failure is dropped
 * here rather than left an unhandled rejection.
 */
function dropUndeliverable(sent: Promise<void> | void): void {
  Promise.resolve(sent).catch(() => {});
}

async function disposeBridge(bridge: AppBridge): Promise<void> {
  // The view is gone from the host's side the moment disposal starts — before
  // the teardown round-trip below, which a view that has already left never
  // answers — so anything still pending for it (a download confirmation) is
  // dropped now rather than when that request finally times out.
  endAppView(bridge);
  // Best-effort: still close the transport even if teardownResource fails,
  // otherwise the iframe unmount would leak MessagePort listeners.
  try {
    await bridge.teardownResource({});
  } catch {
    /* swallow — closing transport below is the load-bearing step */
  }
  try {
    await bridge.close();
  } catch {
    /* swallow — already disposing */
  }
}

/**
 * Bridge lifecycle (the interlocking refs below):
 *
 *   mount ─▶ build (buildId++) ─▶ factory(iframe,source) ─async─▶ bridgeRef set
 *                                                              │ on "initialized"
 *                                                              ▼ → flushPending
 *   cleanup ─▶ scheduleDispose() ──microtask──▶ dispose (unless cancelled)
 *                     ▲                                  │
 *                     └── re-setup with SAME inputs ─────┘  cancel + REUSE bridge
 *
 * - `buildId` (monotonic): a bridge resolved from an older build self-disposes.
 * - `disposeScheduled`: a dispose is queued (microtask); a synchronous re-setup
 *   (StrictMode double-invoke, or a transient re-render) cancels it and reuses
 *   the live bridge instead of rebuilding (rebuild double-loads the sandbox and
 *   races the app handshake). A re-setup with CHANGED inputs disposes + rebuilds.
 * - `lastDeps`: distinguishes "same inputs → reuse" from "changed → rebuild".
 * - `initialized`: gates flushing buffered input/result until the view is ready.
 * - `pendingInput`/`pendingResult`: latest-wins buffer for host-initiated open.
 * - `teardownStarted`: makes the imperative teardown() idempotent vs unmount.
 */
export function AppRenderer({
  sandboxPath,
  source,
  bridgeFactory,
  onError,
  onAppStatusChange,
  onSizeChange,
  displayMode,
  onRequestDisplayMode,
  onMessage,
  onLog,
  partialInputs,
  containerRef,
  ref,
}: AppRendererProps) {
  const iframeRef = useRef<HTMLIFrameElement | null>(null);
  const frameBoxRef = useRef<HTMLDivElement | null>(null);
  // The focus guard closed the app (see appFocusGuard.ts). The frame is then
  // already out of the document, so this must swap the box that held it, not
  // the frame itself, which React could no longer remove.
  const [stopped, setStopped] = useState(false);
  const bridgeRef = useRef<AppBridge | null>(null);
  const initializedRef = useRef(false);
  const pendingPartialsRef = useRef<Record<string, unknown>[]>([]);
  const pendingInputRef = useRef<Record<string, unknown> | null>(null);
  const pendingResultRef = useRef<CallToolResult | null>(null);
  // The last values the host sent, so a reopened app gets them again without
  // the tool being called a second time.
  const lastInputRef = useRef<Record<string, unknown> | null>(null);
  const lastResultRef = useRef<CallToolResult | null>(null);
  const teardownStartedRef = useRef(false);
  // Bridge-lifecycle bookkeeping for the deferred-dispose / reuse dance that
  // keeps a single bridge alive across React StrictMode's dev-only
  // setup→cleanup→setup double-invoke (see the build effect below).
  const buildIdRef = useRef(0);
  const disposeScheduledRef = useRef(false);
  const lastDepsRef = useRef<{
    bridgeFactory: BridgeFactory;
    sandboxPath: string;
    source: AppRenderSource;
  } | null>(null);
  const onErrorRef = useRef(onError);
  const onAppStatusChangeRef = useRef(onAppStatusChange);
  const onSizeChangeRef = useRef(onSizeChange);
  const displayModeRef = useRef(displayMode);
  const onRequestDisplayModeRef = useRef(onRequestDisplayMode);
  const onMessageRef = useRef(onMessage);
  const onLogRef = useRef(onLog);
  const partialInputsRef = useRef(partialInputs);
  useEffect(() => {
    onErrorRef.current = onError;
    onAppStatusChangeRef.current = onAppStatusChange;
    onSizeChangeRef.current = onSizeChange;
    displayModeRef.current = displayMode;
    onRequestDisplayModeRef.current = onRequestDisplayMode;
    onMessageRef.current = onMessage;
    onLogRef.current = onLog;
    partialInputsRef.current = partialInputs;
  });

  // Flush buffered tool input/result to the view, but only once the bridge
  // exists AND the view has signalled `initialized`. The spec requires tool
  // input/result to arrive after initialization, yet a host-initiated open
  // (the Open App click) fires before the iframe's app has loaded — so we
  // buffer the latest values and release them when the view is ready. Input is
  // always sent before result.
  const flushPending = useCallback(() => {
    const bridge = bridgeRef.current;
    if (!bridge || !initializedRef.current) return;
    // Partial-input fragments first, in staged order, BEFORE the complete
    // tool-input — the spec requires partials to precede the final input.
    for (const args of pendingPartialsRef.current) {
      dropUndeliverable(bridge.sendToolInputPartial({ arguments: args }));
    }
    pendingPartialsRef.current = [];
    if (pendingInputRef.current !== null) {
      const args = pendingInputRef.current;
      pendingInputRef.current = null;
      dropUndeliverable(bridge.sendToolInput({ arguments: args }));
    }
    if (pendingResultRef.current !== null) {
      const result = pendingResultRef.current;
      pendingResultRef.current = null;
      dropUndeliverable(bridge.sendToolResult(result));
    }
  }, []);

  // Dispose the live bridge, but deferred to a microtask. React StrictMode runs
  // effects setup→cleanup→setup synchronously in dev; deferring lets the
  // re-setup cancel the disposal and keep the SAME bridge, instead of tearing
  // it down and rebuilding. A rebuild here spins up a second transport that
  // re-posts sandbox-resource-ready (the sandbox loads the app twice) and
  // races the app's ui/initialize handshake — which is what left apps stuck on
  // an empty shell ("handshake timed out") in dev.
  const scheduleDispose = useCallback(() => {
    disposeScheduledRef.current = true;
    queueMicrotask(() => {
      if (!disposeScheduledRef.current) return; // cancelled by a re-setup
      disposeScheduledRef.current = false;
      // Invalidate any in-flight factory so a late-resolving bridge disposes
      // itself instead of attaching to a torn-down component.
      buildIdRef.current++;
      const bridge = bridgeRef.current;
      bridgeRef.current = null;
      initializedRef.current = false;
      lastDepsRef.current = null;
      pendingPartialsRef.current = [];
      // void: a microtask cannot await; disposeBridge swallows its own failures.
      if (bridge) void disposeBridge(bridge);
    });
  }, []);

  useEffect(() => {
    const iframe = iframeRef.current;
    if (!iframe) return;

    const prev = lastDepsRef.current;
    const sameInputs =
      prev !== null &&
      prev.bridgeFactory === bridgeFactory &&
      prev.sandboxPath === sandboxPath &&
      sameAppSource(prev.source, source);

    // A disposal scheduled by the immediately-preceding cleanup means we are in
    // a synchronous re-setup. If the inputs are identical (StrictMode's
    // double-invoke, or a transient re-render) keep the live bridge: cancel the
    // disposal and re-deliver any buffered input/result to it.
    // This reuse path provably runs under React StrictMode's synchronous
    // setup→cleanup→setup double-invoke (the "builds a single bridge… StrictMode"
    // test proves the bridge is reused, not rebuilt — factory called once). v8
    // cannot attribute coverage to the body of an effect that React replays for
    // the StrictMode dev-only double-invoke, so the branch + its three
    // statements read as uncovered despite executing.
    /* v8 ignore next 4 */
    if (disposeScheduledRef.current && sameInputs) {
      disposeScheduledRef.current = false;
      flushPending();
      return scheduleDispose;
    }

    // Otherwise this is a real (re)build. If a disposal was pending (inputs
    // changed), run it synchronously before building the replacement.
    if (disposeScheduledRef.current) {
      disposeScheduledRef.current = false;
      buildIdRef.current++;
      const old = bridgeRef.current;
      bridgeRef.current = null;
      initializedRef.current = false;
      // void: an effect body cannot await; disposeBridge swallows its own failures.
      if (old) void disposeBridge(old);
    }

    lastDepsRef.current = { bridgeFactory, sandboxPath, source };
    const buildId = ++buildIdRef.current;
    teardownStartedRef.current = false;
    initializedRef.current = false;
    onAppStatusChangeRef.current?.("loading");
    // Snapshot the staged partial-input fragments for THIS bridge build (read
    // via the ref so the prop is not a dep — adding/removing fragments must not
    // rebuild the iframe). The StrictMode reuse path above returned before
    // reaching here, so a reused bridge keeps the queue it was built with.
    pendingPartialsRef.current = [...(partialInputsRef.current ?? [])];

    let pending: Promise<AppBridge>;
    try {
      pending = Promise.resolve(bridgeFactory(iframe, source));
    } catch (err) {
      onAppStatusChangeRef.current?.("error");
      onErrorRef.current?.(toError(err));
      return scheduleDispose;
    }

    pending
      .then((bridge) => {
        if (buildIdRef.current !== buildId) {
          // void: disposeBridge swallows its own failures.
          void disposeBridge(bridge);
          return;
        }
        bridgeRef.current = bridge;
        // Registered before the inner app can finish loading (which only
        // happens after the sandbox-resource-ready round-trip the factory
        // drives), so the view's `initialized` signal is never missed.
        bridge.addEventListener("initialized", () => {
          initializedRef.current = true;
          onAppStatusChangeRef.current?.("ready");
          // The factory already seeded theme/styles/displayMode into the
          // handshake hostContext; the observers below cover any subsequent
          // changes. Only containerDimensions can plausibly differ between
          // bridge construction and initialization (layout settles), so push
          // that one field now via the SDK's partial-change notification.
          const container = containerRef?.current ?? iframeRef.current;
          const containerDimensions = container
            ? measureContainerDimensions(container)
            : undefined;
          if (containerDimensions) {
            dropUndeliverable(
              bridge.sendHostContextChange({ containerDimensions }),
            );
          }
          flushPending();
        });
        // Forward the view's content-size reports (ui/notifications/size-changed)
        // so the host can resize the iframe container to fit the rendered widget.
        bridge.addEventListener("sizechange", (size) => {
          onSizeChangeRef.current?.(size);
        });
        // Forward the view's MCP log notifications so the host can honor the
        // advertised `logging` capability instead of dropping them.
        bridge.addEventListener("loggingmessage", (params) => {
          onLogRef.current?.(params);
        });
        // Handle ui/request-display-mode: let the host (AppsScreen) decide what
        // mode to actually apply and return that. With no handler the request is
        // declined by returning the current host-side mode.
        bridge.onrequestdisplaymode = async ({ mode }) => {
          const handler = onRequestDisplayModeRef.current;
          const applied = handler
            ? handler(mode)
            : (displayModeRef.current ?? "inline");
          return { mode: applied };
        };
        // Handle ui/message: surface the submitted content and return the
        // spec-required empty result. With no handler the submission is
        // declined by returning isError.
        bridge.onmessage = async (params) => {
          const handler = onMessageRef.current;
          if (!handler) return { isError: true };
          handler(params);
          return {};
        };
        flushPending();
      })
      .catch((err) => {
        if (buildIdRef.current !== buildId) return;
        onAppStatusChangeRef.current?.("error");
        onErrorRef.current?.(toError(err));
      });

    return scheduleDispose;
    // `containerRef` is listed for exhaustive-deps completeness, but a change to
    // its identity does NOT force a rebuild: the `sameInputs` check above
    // ignores it, so a new ref object hits the StrictMode reuse path (the
    // `initialized` handler reads `containerRef?.current` lazily, so the live
    // ref is always used regardless). The other deps are the real rebuild keys.
  }, [
    bridgeFactory,
    sandboxPath,
    source,
    containerRef,
    flushPending,
    scheduleDispose,
    // Reopening mounts a new iframe, which needs a bridge of its own.
    stopped,
  ]);

  // Keep the app from taking the keyboard while the user is in the Inspector.
  useEffect(() => {
    const box = frameBoxRef.current;
    if (stopped || !box) return;
    return installAppFocusGuard(box, () => {
      setStopped(true);
      onAppStatusChangeRef.current?.("stopped");
    });
  }, [stopped]);

  function handleReopen() {
    pendingInputRef.current = lastInputRef.current;
    pendingResultRef.current = lastResultRef.current;
    setStopped(false);
  }

  // Push live host-context changes to the running view as discrete partial
  // updates via AppBridge.sendHostContextChange (the SDK's
  // ui/notifications/host-context-changed sender). Each effect observes one
  // host signal and sends only the field(s) it owns, so the view receives the
  // spec's "only changed fields" partials without any host-side snapshot
  // bookkeeping. Reading `bridgeRef.current` at callback time (not capturing a
  // bridge) means the observers always target the live bridge, even though it
  // resolves asynchronously after these effects run.

  // Theme + styles: Mantine writes the resolved scheme to
  // `<html data-mantine-color-scheme>`; observe that attribute and forward
  // changes through the live bridge. Gated on the view's `initialized` signal
  // — like the container and displayMode pushes below — so a theme flip in the
  // window between bridge construction and the handshake doesn't race
  // `ui/initialize`. Nothing is lost by waiting: the factory seeds the
  // construction-time theme/styles into the handshake hostContext, and the
  // first post-init flip carries the current value.
  useEffect(() => {
    /* v8 ignore next 5 -- SSR/non-DOM guard: MutationObserver and document are
       always defined under happy-dom, so this early return is unreachable in
       the test environment. */
    if (
      typeof MutationObserver === "undefined" ||
      typeof document === "undefined"
    ) {
      return;
    }
    const observer = new MutationObserver(() => {
      if (!initializedRef.current) return;
      const styles = currentStyles();
      dropUndeliverable(
        bridgeRef.current?.sendHostContextChange({
          theme: currentTheme(),
          ...(styles ? { styles } : {}),
        }),
      );
    });
    observer.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ["data-mantine-color-scheme"],
    });
    return () => observer.disconnect();
  }, []);

  // Container size: observes the host-controlled container (or the iframe as a
  // fallback) — NOT an element whose height is driven by the view's own
  // size-changed reports, which would couple the two signals into a feedback
  // loop. Gated on the view's `initialized` signal so the notification only
  // fires once the handshake is complete; a 0×0 (not-yet-laid-out) measurement
  // and a value-equal repeat are both skipped.
  useEffect(() => {
    const target = containerRef?.current ?? iframeRef.current;
    /* v8 ignore next -- SSR/non-DOM guard: ResizeObserver is stubbed/defined
       and the iframe (or containerRef) target is always present after mount in
       tests, so neither disjunct is reachable here. */
    if (typeof ResizeObserver === "undefined" || !target) return;
    let last: { width: number; height: number } | undefined;
    const observer = new ResizeObserver(() => {
      if (!initializedRef.current) return;
      const next = measureContainerDimensions(target);
      if (!next) return;
      if (last && last.width === next.width && last.height === next.height) {
        return;
      }
      last = next;
      dropUndeliverable(
        bridgeRef.current?.sendHostContextChange({ containerDimensions: next }),
      );
    });
    observer.observe(target);
    return () => observer.disconnect();
  }, [containerRef, stopped]);

  // Display mode: pushes whenever the prop changes (Maximize/Restore). Gated on
  // `initialized` for the same reason as the other host-context pushes.
  useEffect(() => {
    if (displayMode === undefined) return;
    if (!initializedRef.current) return;
    dropUndeliverable(
      bridgeRef.current?.sendHostContextChange({ displayMode }),
    );
  }, [displayMode]);

  useImperativeHandle(
    ref,
    () => ({
      async sendToolInput(args) {
        // Buffered (latest-wins) and released by flushPending once the view is
        // initialized — the handle may be invoked before the bridge resolves.
        pendingInputRef.current = args;
        lastInputRef.current = args;
        flushPending();
      },
      async sendToolResult(result) {
        pendingResultRef.current = result;
        lastResultRef.current = result;
        flushPending();
      },
      async requestElicitation(params) {
        const bridge = bridgeRef.current;
        // Not "not ready yet, buffer it" like tool input/result: an elicitation
        // has a server waiting on it, so a caller that arrives before the
        // handshake must learn that now and fall back, not block.
        if (!bridge || !initializedRef.current) {
          throw new Error(
            "MCP App is not ready to receive an elicitation request",
          );
        }
        return requestAppElicitation(bridge, params);
      },
      async sendToolCancelled(reason) {
        const bridge = bridgeRef.current;
        if (!bridge) return;
        await bridge.sendToolCancelled({ reason });
      },
      async teardown() {
        const bridge = bridgeRef.current;
        if (!bridge || teardownStartedRef.current) return;
        teardownStartedRef.current = true;
        // Null the ref synchronously so a concurrent unmount cleanup cannot
        // see a still-live bridge and dispose it a second time. Bumping the
        // build id makes any in-flight factory self-dispose, and clearing the
        // pending-dispose flag/cached deps prevents the deferred dispose from
        // acting on an already torn-down bridge.
        buildIdRef.current++;
        disposeScheduledRef.current = false;
        lastDepsRef.current = null;
        bridgeRef.current = null;
        initializedRef.current = false;
        pendingInputRef.current = null;
        pendingResultRef.current = null;
        await disposeBridge(bridge);
      },
    }),
    [flushPending],
  );

  if (stopped) {
    return (
      <StoppedNotice data-testid="app-stopped">
        <StoppedStack>
          <Text size="sm">
            It took keyboard focus while you were using the Inspector. It may
            have been trying to read what you type.
          </Text>
          <ReopenButton onClick={handleReopen}>Reopen app</ReopenButton>
        </StoppedStack>
      </StoppedNotice>
    );
  }

  // The iframe deliberately has no `sandbox` attribute: `sandboxPath` resolves
  // to the inspector's own bundled sandbox-proxy page (trusted, same-origin),
  // which then loads the untrusted MCP App content into a nested sandboxed
  // iframe. Sandboxing this outer frame would block the postMessage bridge
  // that `AppBridge` relies on.
  return (
    <FrameBox ref={frameBoxRef}>
      {/* Box+iframe is a native element (not a Mantine primitive), so the
          `.withProps()` extraction rule doesn't apply. */}
      <Box
        component="iframe"
        ref={iframeRef}
        src={sandboxPath}
        title={appSourceTitle(source)}
        w="100%"
        h="100%"
        bd={0}
        display="block"
      />
    </FrameBox>
  );
}
