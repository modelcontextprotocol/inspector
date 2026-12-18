import { describe, it, expect, vi } from "vitest";
import { AppDownloadConfirmController } from "./appDownloadConfirmController";

const request = {
  appTitle: "Weather",
  count: 2,
  items: ["report.csv", "↗ https://example.com/a.pdf"],
};

describe("AppDownloadConfirmController", () => {
  it("queues a request and resolves it with the user's approval", async () => {
    const controller = new AppDownloadConfirmController();
    const listener = vi.fn();
    controller.subscribe(listener);
    const pending = controller.request(request, new AbortController().signal);
    const [entry] = controller.getEntries();
    expect(entry).toMatchObject(request);
    expect(listener).toHaveBeenCalledTimes(1);

    controller.settle(entry!.id, true);
    await expect(pending).resolves.toBe(true);
    expect(controller.getEntries()).toEqual([]);
    expect(listener).toHaveBeenCalledTimes(2);
  });

  it("resolves false when the user declines", async () => {
    const controller = new AppDownloadConfirmController();
    const pending = controller.request(request, new AbortController().signal);
    controller.settle(controller.getEntries()[0]!.id, false);
    await expect(pending).resolves.toBe(false);
  });

  it("dismisses a pending request and resolves false when its view's signal aborts", async () => {
    const controller = new AppDownloadConfirmController();
    const view = new AbortController();
    const pending = controller.request(request, view.signal);
    expect(controller.getEntries()).toHaveLength(1);
    view.abort();
    await expect(pending).resolves.toBe(false);
    expect(controller.getEntries()).toEqual([]);
  });

  it("never queues a request whose signal has already aborted", async () => {
    const controller = new AppDownloadConfirmController();
    const listener = vi.fn();
    controller.subscribe(listener);
    const view = new AbortController();
    view.abort();
    await expect(controller.request(request, view.signal)).resolves.toBe(false);
    expect(controller.getEntries()).toEqual([]);
    expect(listener).not.toHaveBeenCalled();
  });

  it("ignores an answer for an entry that is already gone", async () => {
    const controller = new AppDownloadConfirmController();
    const view = new AbortController();
    const pending = controller.request(request, view.signal);
    const id = controller.getEntries()[0]!.id;
    view.abort();
    await expect(pending).resolves.toBe(false);
    // A late approval for the dismissed prompt changes nothing.
    controller.settle(id, true);
    expect(controller.getEntries()).toEqual([]);
  });

  it("answers concurrent requests independently and keeps them in order", async () => {
    const controller = new AppDownloadConfirmController();
    const first = controller.request(request, new AbortController().signal);
    const second = controller.request(
      { ...request, appTitle: "Other" },
      new AbortController().signal,
    );
    const [a, b] = controller.getEntries();
    expect(a!.id).not.toBe(b!.id);
    expect(b!.appTitle).toBe("Other");
    controller.settle(b!.id, true);
    await expect(second).resolves.toBe(true);
    expect(controller.getEntries()).toEqual([a]);
    controller.settle(a!.id, false);
    await expect(first).resolves.toBe(false);
  });

  it("stops notifying a listener after it unsubscribes", () => {
    const controller = new AppDownloadConfirmController();
    const listener = vi.fn();
    const unsubscribe = controller.subscribe(listener);
    unsubscribe();
    // void: left pending on purpose; only the (absent) notification matters, and it never rejects.
    void controller.request(request, new AbortController().signal);
    expect(listener).not.toHaveBeenCalled();
  });
});
