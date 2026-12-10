/**
 * Tests for the shared test helper `partialMock` (`core/__tests__/partialMock.ts`,
 * #3217). Its runtime is the identity; what it is for is the type check it
 * keeps on the members a stub supplies, so the `@ts-expect-error` lines below
 * are the real assertions — `tsc` fails this file if any of them stops erroring.
 */
import { describe, expect, it, vi } from "vitest";
import { partialMock } from "@inspector/core/__tests__/partialMock.js";

class Service {
  private secret = 1;
  name = "real";
  fetch(id: string): Promise<number> {
    return Promise.resolve(id.length + this.secret);
  }
}

describe("partialMock", () => {
  it("returns the stub itself, typed as the full class", async () => {
    const fetch = vi.fn(async () => 7);
    const stub = { fetch };
    const service = partialMock<Service>(stub);
    expect(service).toBe(stub);
    await expect(service.fetch("x")).resolves.toBe(7);
    expect(fetch).toHaveBeenCalledWith("x");
  });

  it("still type-checks the members the stub supplies", () => {
    // @ts-expect-error — a member `Service` does not have.
    partialMock<Service>({ fetchAll: vi.fn() });
    // @ts-expect-error — a member of the wrong type.
    partialMock<Service>({ name: 42 });
    // @ts-expect-error — a method whose result does not match.
    partialMock<Service>({ fetch: async () => "seven" });
    expect(partialMock<Service>({}).name).toBeUndefined();
  });
});
