import { describe, it, expect, vi, beforeEach } from "vitest";
import { ServerListReloadError } from "@inspector/core/react/useServers.js";
import { warnOnListReload } from "./warnOnListReload";

const { show } = vi.hoisted(() => ({ show: vi.fn() }));
vi.mock("@mantine/notifications", () => ({ notifications: { show } }));

describe("warnOnListReload", () => {
  beforeEach(() => show.mockClear());

  it("passes a successful save through silently", async () => {
    const persist = vi
      .fn<(id: string) => Promise<void>>()
      .mockResolvedValue(undefined);
    await warnOnListReload(persist)("weather");
    expect(persist).toHaveBeenCalledWith("weather");
    expect(show).not.toHaveBeenCalled();
  });

  it("warns that the server was saved when only the list reload failed, and rethrows", async () => {
    const reload = new ServerListReloadError(
      "The server was saved, but the server list could not be reloaded: disk full",
    );
    const persist = vi.fn<() => Promise<void>>().mockRejectedValue(reload);
    await expect(warnOnListReload(persist)()).rejects.toBe(reload);
    expect(show).toHaveBeenCalledWith(
      expect.objectContaining({
        title: "Server saved",
        color: "yellow",
        message: expect.stringContaining("could not be reloaded: disk full"),
      }),
    );
  });

  it("doesn't double the period when the cause ends in one", async () => {
    const persist = vi
      .fn<() => Promise<void>>()
      .mockRejectedValue(
        new ServerListReloadError(
          "The server was saved, but the server list could not be reloaded: offline.",
        ),
      );
    await expect(warnOnListReload(persist)()).rejects.toBeInstanceOf(
      ServerListReloadError,
    );
    expect(show).toHaveBeenCalledWith(
      expect.objectContaining({
        message: expect.stringContaining("reloaded: offline. Reload the page"),
      }),
    );
  });

  it("leaves any other failure to the dialog, without a toast", async () => {
    const failure = new Error("disk full");
    const persist = vi.fn<() => Promise<void>>().mockRejectedValue(failure);
    await expect(warnOnListReload(persist)()).rejects.toBe(failure);
    expect(show).not.toHaveBeenCalled();
  });
});
