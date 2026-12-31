import { afterEach, beforeEach, describe, it, expect, vi } from "vitest";
import {
  AppDownloadConfirmController,
  SWAPPED_PROMPT_HOLD_MS,
  SWAPPED_PROMPT_WINDOW_MS,
} from "./appDownloadConfirmController";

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

describe("AppDownloadConfirmController, a prompt following a withdrawn one", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  /** Queue a prompt from a page of its own; `withdraw` takes that page away. */
  function ask(controller: AppDownloadConfirmController, item: string) {
    const page = new AbortController();
    const answer = controller.request(
      { ...request, items: [item] },
      page.signal,
    );
    return { answer, withdraw: () => page.abort() };
  }

  /** The shown prompt, as `[item, approvalHeld]`. */
  function shown(controller: AppDownloadConfirmController) {
    const [entry] = controller.getEntries();
    return entry && [entry.items[0], entry.approvalHeld === true];
  }

  it("does not hold a first prompt", () => {
    const controller = new AppDownloadConfirmController();
    ask(controller, "first");
    expect(shown(controller)).toEqual(["first", false]);
  });

  it("holds it from when it is shown, then releases it", async () => {
    const controller = new AppDownloadConfirmController();
    const first = ask(controller, "first");
    first.withdraw();
    vi.advanceTimersByTime(SWAPPED_PROMPT_WINDOW_MS - 1);
    const second = ask(controller, "second");
    const listener = vi.fn();
    controller.subscribe(listener);
    const { id } = controller.getEntries()[0]!;

    vi.advanceTimersByTime(SWAPPED_PROMPT_HOLD_MS - 1);
    expect(shown(controller)).toEqual(["second", true]);
    expect(listener).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(shown(controller)).toEqual(["second", false]);
    expect(listener).toHaveBeenCalledTimes(1);

    // The same entry, so the dialog stays mounted.
    expect(controller.getEntries()[0]!.id).toBe(id);
    controller.settle(id, true);
    await expect(second.answer).resolves.toBe(true);
  });

  it("does not hold one that comes later than the window", () => {
    const controller = new AppDownloadConfirmController();
    ask(controller, "first").withdraw();
    vi.advanceTimersByTime(SWAPPED_PROMPT_WINDOW_MS);
    ask(controller, "second");
    expect(shown(controller)).toEqual(["second", false]);
  });

  it("holds one that was already queued behind the withdrawn prompt", () => {
    const controller = new AppDownloadConfirmController();
    const first = ask(controller, "first");
    ask(controller, "second");
    vi.advanceTimersByTime(5 * SWAPPED_PROMPT_HOLD_MS);
    first.withdraw();
    expect(shown(controller)).toEqual(["second", true]);
    vi.advanceTimersByTime(SWAPPED_PROMPT_HOLD_MS);
    expect(shown(controller)).toEqual(["second", false]);
  });

  it("gives every prompt of a series of swaps a full hold of its own", () => {
    const controller = new AppDownloadConfirmController();
    let current = ask(controller, "p0");
    for (let i = 1; i <= 5; i++) {
      // Just before the previous hold would end.
      vi.advanceTimersByTime(SWAPPED_PROMPT_HOLD_MS - 1);
      current.withdraw();
      current = ask(controller, `p${i}`);
      expect(shown(controller)).toEqual([`p${i}`, true]);
    }
    vi.advanceTimersByTime(SWAPPED_PROMPT_HOLD_MS - 1);
    expect(shown(controller)).toEqual(["p5", true]);
    vi.advanceTimersByTime(1);
    expect(shown(controller)).toEqual(["p5", false]);
  });

  it("does not count the time the page was frozen", async () => {
    // Real timers: fake ones fire every step that came due while time moved,
    // which is what a frozen thread does not do.
    vi.useRealTimers();
    const freeze = () => {
      const until = performance.now() + SWAPPED_PROMPT_HOLD_MS + 1;
      while (performance.now() < until);
    };
    /** Let timers that came due run, as they would before a queued click. */
    const thaw = () => new Promise((resolve) => setTimeout(resolve, 0));

    const controller = new AppDownloadConfirmController();
    ask(controller, "first").withdraw();
    const second = ask(controller, "second");
    freeze();
    await thaw();
    expect(shown(controller)).toEqual(["second", true]);

    // A swap made during a freeze is held no less.
    freeze();
    second.withdraw();
    const third = ask(controller, "third");
    freeze();
    await thaw();
    expect(shown(controller)).toEqual(["third", true]);
    third.withdraw();
  });

  it("keeps the hold while more prompts are queued behind it", () => {
    const controller = new AppDownloadConfirmController();
    ask(controller, "first").withdraw();
    ask(controller, "second");
    vi.advanceTimersByTime(SWAPPED_PROMPT_HOLD_MS - 1);
    ask(controller, "third").withdraw();
    expect(shown(controller)).toEqual(["second", true]);
    vi.advanceTimersByTime(1);
    expect(shown(controller)).toEqual(["second", false]);
  });

  it("does not hold the next prompt after an answer", () => {
    const controller = new AppDownloadConfirmController();
    ask(controller, "first").withdraw();
    ask(controller, "second");
    ask(controller, "third");
    controller.settle(controller.getEntries()[0]!.id, false);
    expect(shown(controller)).toEqual(["third", false]);
  });

  it("still holds the next prompt after a late answer to the withdrawn one", () => {
    const controller = new AppDownloadConfirmController();
    const first = ask(controller, "first");
    const { id } = controller.getEntries()[0]!;
    first.withdraw();
    controller.settle(id, true);
    ask(controller, "second");
    expect(shown(controller)).toEqual(["second", true]);
  });
});
