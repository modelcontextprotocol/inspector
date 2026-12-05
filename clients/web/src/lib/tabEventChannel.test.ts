import { afterEach, describe, expect, it, vi } from "vitest";
import { TabEventChannel } from "@inspector/core/mcp/remote/index.js";
import {
  getTabEventChannel,
  resetTabEventChannelForTests,
} from "./tabEventChannel";

describe("getTabEventChannel", () => {
  afterEach(() => {
    resetTabEventChannelForTests();
    vi.restoreAllMocks();
  });

  it("creates one started channel for the page", () => {
    const start = vi
      .spyOn(TabEventChannel.prototype, "start")
      .mockImplementation(() => {});
    const first = getTabEventChannel();
    expect(getTabEventChannel()).toBe(first);
    expect(start).toHaveBeenCalledTimes(1);
  });

  it("re-probes when the tab comes back into view", () => {
    vi.spyOn(TabEventChannel.prototype, "start").mockImplementation(() => {});
    const probe = vi
      .spyOn(TabEventChannel.prototype, "probe")
      .mockImplementation(() => {});
    getTabEventChannel();
    vi.spyOn(document, "visibilityState", "get").mockReturnValue("visible");
    document.dispatchEvent(new Event("visibilitychange"));
    expect(probe).toHaveBeenCalledTimes(1);
  });

  it("stops the page's channel on reset, and tolerates no channel", () => {
    vi.spyOn(TabEventChannel.prototype, "start").mockImplementation(() => {});
    const stop = vi.spyOn(TabEventChannel.prototype, "stop");
    resetTabEventChannelForTests();
    getTabEventChannel();
    resetTabEventChannelForTests();
    expect(stop).toHaveBeenCalledTimes(1);
  });
});
