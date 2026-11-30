import { describe, expect, it, vi } from "vitest";
import { renderHook, waitFor } from "@testing-library/react";
import type { OAuthTokens } from "@modelcontextprotocol/client";
import type { OAuthStorage } from "@inspector/core/auth/storage.js";
import {
  useStoredOAuthServerIds,
  type StoredOAuthServer,
} from "./useStoredOAuthServerIds";

const A_URL = "https://a.example.com/mcp";
const B_URL = "https://b.example.com/mcp";

const servers: StoredOAuthServer[] = [
  { id: "a", config: { type: "streamable-http", url: A_URL } },
  { id: "b", config: { type: "sse", url: B_URL } },
  { id: "local", config: { type: "stdio", command: "echo" } },
];

const token: OAuthTokens = { access_token: "tok", token_type: "Bearer" };

/** A store answering from a URL → tokens map that the test can change. */
function fakeStorage(stored: Map<string, OAuthTokens>): {
  storage: Pick<OAuthStorage, "getTokens">;
  getTokens: ReturnType<typeof vi.fn>;
} {
  const getTokens = vi.fn((url: string) => Promise.resolve(stored.get(url)));
  return { storage: { getTokens }, getTokens };
}

describe("useStoredOAuthServerIds", () => {
  it("starts empty and reports only servers with a stored access token", async () => {
    const { storage, getTokens } = fakeStorage(new Map([[A_URL, token]]));
    const { result } = renderHook(() =>
      useStoredOAuthServerIds(storage, servers, 0),
    );
    expect(result.current).toEqual([]);
    await waitFor(() => expect(result.current).toEqual(["a"]));
    // A stdio server has no OAuth URL, so the store is never asked about it.
    expect(getTokens).toHaveBeenCalledTimes(2);
    expect(getTokens).toHaveBeenCalledWith(A_URL);
    expect(getTokens).toHaveBeenCalledWith(B_URL);
  });

  it("ignores stored tokens that carry no access token", async () => {
    const { storage } = fakeStorage(
      new Map([[B_URL, { ...token, access_token: "" }]]),
    );
    const { result } = renderHook(() =>
      useStoredOAuthServerIds(storage, servers, 0),
    );
    await waitFor(() => expect(storage.getTokens).toHaveBeenCalledTimes(2));
    expect(result.current).toEqual([]);
  });

  it("re-reads when the revision changes", async () => {
    const stored = new Map([[A_URL, token]]);
    const { storage } = fakeStorage(stored);
    const { result, rerender } = renderHook(
      ({ revision }) => useStoredOAuthServerIds(storage, servers, revision),
      { initialProps: { revision: 0 } },
    );
    await waitFor(() => expect(result.current).toEqual(["a"]));
    stored.delete(A_URL);
    stored.set(B_URL, token);
    rerender({ revision: 1 });
    await waitFor(() => expect(result.current).toEqual(["b"]));
  });

  it("does not re-read for a new array holding the same servers", async () => {
    const { storage, getTokens } = fakeStorage(new Map([[A_URL, token]]));
    const { result, rerender } = renderHook(
      ({ list }) => useStoredOAuthServerIds(storage, list, 0),
      { initialProps: { list: servers } },
    );
    await waitFor(() => expect(result.current).toEqual(["a"]));
    rerender({ list: [...servers] });
    expect(getTokens).toHaveBeenCalledTimes(2);
  });

  it("offers nothing when the store cannot be read", async () => {
    const stored = new Map([[A_URL, token]]);
    const { storage, getTokens } = fakeStorage(stored);
    const { result, rerender } = renderHook(
      ({ revision }) => useStoredOAuthServerIds(storage, servers, revision),
      { initialProps: { revision: 0 } },
    );
    await waitFor(() => expect(result.current).toEqual(["a"]));
    getTokens.mockImplementation(() =>
      Promise.reject(new Error("backend down")),
    );
    rerender({ revision: 1 });
    await waitFor(() => expect(result.current).toEqual([]));
  });

  it("drops a read that lands after a newer one started", async () => {
    let resolveSlow: (tokens: OAuthTokens | undefined) => void = () => {};
    const getTokens = vi
      .fn<(url: string) => Promise<OAuthTokens | undefined>>()
      // The first read hangs until released; every later one answers at once.
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolveSlow = resolve;
          }),
      )
      .mockImplementation(() => Promise.resolve(undefined));
    const one = [servers[0]];
    // One storage object for the test's life: a fresh one per render would be
    // a new dependency each time, and every read would start another.
    const storage = { getTokens };
    const { result, rerender } = renderHook(
      ({ revision }) => useStoredOAuthServerIds(storage, one, revision),
      { initialProps: { revision: 0 } },
    );
    rerender({ revision: 1 });
    await waitFor(() => expect(getTokens).toHaveBeenCalledTimes(2));
    resolveSlow(token);
    // Let the abandoned read settle; it must not publish its stale answer.
    await Promise.resolve();
    await Promise.resolve();
    expect(result.current).toEqual([]);
  });

  it("drops a failed read that lands after a newer one started", async () => {
    let rejectSlow: (err: Error) => void = () => {};
    const getTokens = vi
      .fn<(url: string) => Promise<OAuthTokens | undefined>>()
      .mockImplementationOnce(
        () =>
          new Promise((_resolve, reject) => {
            rejectSlow = reject;
          }),
      )
      .mockImplementation(() => Promise.resolve(token));
    const one = [servers[0]];
    // One storage object for the test's life: a fresh one per render would be
    // a new dependency each time, and every read would start another.
    const storage = { getTokens };
    const { result, rerender } = renderHook(
      ({ revision }) => useStoredOAuthServerIds(storage, one, revision),
      { initialProps: { revision: 0 } },
    );
    rerender({ revision: 1 });
    await waitFor(() => expect(result.current).toEqual(["a"]));
    rejectSlow(new Error("late"));
    await Promise.resolve();
    await Promise.resolve();
    expect(result.current).toEqual(["a"]);
  });
});
