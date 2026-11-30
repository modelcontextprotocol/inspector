import { describe, it, expect, beforeEach } from "vitest";
import {
  BrowserSessionFetchLogStorage,
  fetchLogSessionKey,
} from "./fetchLogSessionStorage";
import type { InspectorClientSessionState } from "@inspector/core/mcp/sessionStorage.js";

const state = (): InspectorClientSessionState => ({
  fetchRequests: [
    {
      id: "a",
      timestamp: new Date("2026-01-01T00:00:00Z"),
      method: "POST",
      url: "https://as.example/register",
      requestHeaders: { Authorization: "Bearer live" },
      category: "auth",
      stream: { eventCount: 2, closedAt: new Date("2026-01-01T00:00:05Z") },
    },
  ],
  createdAt: 1,
  updatedAt: 2,
});

describe("BrowserSessionFetchLogStorage (#3023)", () => {
  beforeEach(() => {
    window.sessionStorage.clear();
  });

  it("round-trips the log through the tab's sessionStorage, reviving Dates", async () => {
    const storage = new BrowserSessionFetchLogStorage();
    await storage.saveSession("auth-1", state());
    expect(
      window.sessionStorage.getItem(fetchLogSessionKey("auth-1")),
    ).not.toBeNull();

    const loaded = await storage.loadSession("auth-1");
    const entry = loaded!.fetchRequests[0]!;
    expect(entry.timestamp).toBeInstanceOf(Date);
    expect(entry.timestamp.toISOString()).toBe("2026-01-01T00:00:00.000Z");
    expect(entry.stream?.closedAt).toBeInstanceOf(Date);
    // Kept whole: the restored entry is revealable like a live one.
    expect(entry.requestHeaders.Authorization).toBe("Bearer live");
  });

  it("revives an entry with no stream untouched", async () => {
    const storage = new BrowserSessionFetchLogStorage();
    const s = state();
    delete s.fetchRequests[0]!.stream;
    await storage.saveSession("auth-2", s);
    const loaded = await storage.loadSession("auth-2");
    expect(loaded!.fetchRequests[0]).not.toHaveProperty("stream");
  });

  it("returns undefined for an unknown session and deletes on request", async () => {
    const storage = new BrowserSessionFetchLogStorage();
    expect(await storage.loadSession("missing")).toBeUndefined();
    await storage.saveSession("auth-3", state());
    await storage.deleteSession("auth-3");
    expect(await storage.loadSession("auth-3")).toBeUndefined();
  });

  it("rejects when the store throws (a quota error, unparseable data)", async () => {
    const failing: Storage = {
      length: 0,
      clear: () => undefined,
      key: () => null,
      setItem: () => {
        throw new DOMException("full", "QuotaExceededError");
      },
      getItem: () => "{not json",
      removeItem: () => {
        throw "blocked";
      },
    };
    const storage = new BrowserSessionFetchLogStorage(() => failing);
    await expect(storage.saveSession("x", state())).rejects.toThrow("full");
    await expect(storage.loadSession("x")).rejects.toThrow();
    await expect(storage.deleteSession("x")).rejects.toThrow("blocked");
  });

  it("constructs without touching storage, so a blocked store never throws during render", async () => {
    const blocked = () => {
      throw new DOMException("storage is blocked", "SecurityError");
    };
    const storage = new BrowserSessionFetchLogStorage(blocked);
    await expect(storage.saveSession("x", state())).rejects.toThrow(
      "storage is blocked",
    );
    await expect(storage.loadSession("x")).rejects.toThrow(
      "storage is blocked",
    );
    await expect(storage.deleteSession("x")).rejects.toThrow(
      "storage is blocked",
    );
  });
});
