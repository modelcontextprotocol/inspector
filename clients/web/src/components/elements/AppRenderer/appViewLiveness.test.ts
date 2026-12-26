import { describe, it, expect, vi } from "vitest";
import { currentPageSignal, endAppView, watchAppView } from "./appViewLiveness";
import {
  SANDBOX_CLOSED_MESSAGE,
  SANDBOX_PAGE_GONE_MESSAGE,
} from "../../../utils/sandbox-csp";

/** Deliver a `message` event to the host window as if `source` posted it. */
function postFrom(source: object, data: unknown): void {
  window.dispatchEvent(
    new MessageEvent("message", { data, source: source as Window }),
  );
}

describe("appViewLiveness", () => {
  it("aborts when the bridge's own proxy reports its frame closed", () => {
    const proxy = {};
    const signal = watchAppView({}, proxy as Window);
    expect(signal.aborted).toBe(false);
    postFrom(proxy, { ...SANDBOX_CLOSED_MESSAGE });
    expect(signal.aborted).toBe(true);
  });

  it("ignores a closed report from another frame and unrelated messages", () => {
    const proxy = {};
    const signal = watchAppView({}, proxy as Window);
    postFrom({}, { ...SANDBOX_CLOSED_MESSAGE });
    postFrom(proxy, { mcpInspectorSandbox: "departing" });
    postFrom(proxy, { jsonrpc: "2.0", method: "ui/notifications/initialized" });
    postFrom(proxy, "closed");
    postFrom(proxy, null);
    expect(signal.aborted).toBe(false);
  });

  it("stops listening once the view has ended", () => {
    const proxy = {};
    const remove = vi.spyOn(window, "removeEventListener");
    const bridge = {};
    watchAppView(bridge, proxy as Window);
    endAppView(bridge);
    expect(remove).toHaveBeenCalledWith("message", expect.any(Function));
    remove.mockRestore();
  });

  it("aborts when the host ends the view, idempotently", () => {
    const bridge = {};
    const signal = watchAppView(bridge, {} as Window);
    const onAbort = vi.fn();
    signal.addEventListener("abort", onAbort);
    endAppView(bridge);
    endAppView(bridge);
    expect(signal.aborted).toBe(true);
    expect(onAbort).toHaveBeenCalledTimes(1);
  });

  it("is a no-op for a bridge that was never watched", () => {
    expect(() => endAppView({})).not.toThrow();
  });

  it("aborts when the transport closes, keeping any prior close handler", () => {
    const prior = vi.fn();
    const bridge: { onclose?: () => void } = { onclose: prior };
    const signal = watchAppView(bridge, {} as Window);
    bridge.onclose?.();
    expect(signal.aborted).toBe(true);
    expect(prior).toHaveBeenCalledTimes(1);
  });

  it("aborts on close for a bridge with no prior close handler", () => {
    const bridge: { onclose?: () => void } = {};
    const signal = watchAppView(bridge, {} as Window);
    bridge.onclose?.();
    expect(signal.aborted).toBe(true);
  });

  describe("the current page", () => {
    it("aborts a page reported gone, leaving the view and the next page live", () => {
      const proxy = {};
      const bridge = {};
      const view = watchAppView(bridge, proxy as Window);
      const first = currentPageSignal(bridge);
      expect(first.aborted).toBe(false);
      postFrom(proxy, { ...SANDBOX_PAGE_GONE_MESSAGE });
      const second = currentPageSignal(bridge);
      expect(first.aborted).toBe(true);
      expect(second.aborted).toBe(false);
      expect(view.aborted).toBe(false);
      // Every later page is tracked too.
      postFrom(proxy, { ...SANDBOX_PAGE_GONE_MESSAGE });
      expect(second.aborted).toBe(true);
    });

    it("has already moved on when the gone page's listeners run", () => {
      const proxy = {};
      const bridge = {};
      watchAppView(bridge, proxy as Window);
      let next: AbortSignal | undefined;
      currentPageSignal(bridge).addEventListener("abort", () => {
        next = currentPageSignal(bridge);
      });
      postFrom(proxy, { ...SANDBOX_PAGE_GONE_MESSAGE });
      expect(next?.aborted).toBe(false);
    });

    it("ignores a page-gone report from another frame", () => {
      const bridge = {};
      watchAppView(bridge, {} as Window);
      postFrom({}, { ...SANDBOX_PAGE_GONE_MESSAGE });
      expect(currentPageSignal(bridge).aborted).toBe(false);
    });

    it("aborts for good with the view", () => {
      const proxy = {};
      const bridge = {};
      watchAppView(bridge, proxy as Window);
      const page = currentPageSignal(bridge);
      endAppView(bridge);
      expect(page.aborted).toBe(true);
      postFrom(proxy, { ...SANDBOX_PAGE_GONE_MESSAGE });
      expect(currentPageSignal(bridge).aborted).toBe(true);
    });

    it("reads as gone for a bridge that was never watched", () => {
      expect(currentPageSignal({}).aborted).toBe(true);
    });
  });
});
