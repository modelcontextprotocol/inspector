import { describe, it, expect } from "vitest";
import type { InspectorServerSettings } from "@inspector/core/mcp/types.js";
import { tuiServerSettings } from "../src/utils/tuiServerSettings.js";

// #3041: the TUI has no Paged*States, so web's page-at-a-time setting must not
// reach the client — with it on, core defers the tools/resources/prompts/events
// connect-time load to a paged state that never exists.
const base: InspectorServerSettings = {
  headers: [],
  metadata: {},
  env: [],
  connectionTimeout: 0,
  requestTimeout: 0,
  taskTtl: 0,
  maxFetchRequests: 1000,
  autoRefreshOnListChanged: true,
  paginatedLists: false,
  roots: [],
};

describe("tuiServerSettings", () => {
  it("clears paginatedLists and keeps every other setting", () => {
    const saved = {
      ...base,
      paginatedLists: true,
      requestTimeout: 5000,
      maxResponseSizeMb: 2,
    };
    const out = tuiServerSettings(saved);
    expect(out).toEqual({ ...saved, paginatedLists: false });
  });

  it("does not mutate the saved settings it was given", () => {
    const saved = { ...base, paginatedLists: true };
    tuiServerSettings(saved);
    expect(saved.paginatedLists).toBe(true);
  });

  it("returns settings without the flag as they are", () => {
    expect(tuiServerSettings(base)).toBe(base);
    const absent: InspectorServerSettings = { ...base };
    delete absent.paginatedLists;
    expect(tuiServerSettings(absent)).toBe(absent);
  });
});
