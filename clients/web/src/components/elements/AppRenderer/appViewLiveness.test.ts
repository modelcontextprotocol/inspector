import { describe, it, expect, vi } from "vitest";
import { endAppView, watchAppView } from "./appViewLiveness";
import { SANDBOX_CLOSED_MESSAGE } from "../../../utils/sandbox-csp";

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
});
