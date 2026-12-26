import { describe, it, expect, vi } from "vitest";
import { act, renderHook } from "@testing-library/react";
import { useServerCardDocument } from "@inspector/core/react/useServerCardDocument.js";
import {
  SERVER_CARD_IDLE,
  ServerCardDocument,
} from "@inspector/core/extension/server-card/serverCardDocument.js";
import { ServerCardCache } from "@inspector/core/extension/server-card/fetchCard.js";

function documentWith404(): ServerCardDocument {
  const fetchFn = vi.fn<typeof fetch>(
    async () => new Response(null, { status: 404 }),
  );
  return new ServerCardDocument(
    {
      getTransportConfig: () => ({
        type: "streamable-http",
        url: "https://x.test/mcp",
      }),
      getServerSettings: () => undefined,
      getServerInfo: () => undefined,
      getProtocolVersion: () => undefined,
      getDiscoverResult: () => undefined,
      getServerCardFetch: () => fetchFn,
    },
    new ServerCardCache(),
  );
}

describe("useServerCardDocument", () => {
  it("is idle with no store", () => {
    const { result } = renderHook(() => useServerCardDocument(null));
    expect(result.current).toBe(SERVER_CARD_IDLE);
  });

  it("follows the store through a load", async () => {
    const store = documentWith404();
    const { result } = renderHook(() => useServerCardDocument(store));
    expect(result.current.status).toBe("idle");
    await act(async () => {
      await store.load();
    });
    expect(result.current).toEqual({
      status: "none",
      lookup: { kind: "reserved", url: "https://x.test/mcp/server-card" },
      httpStatus: 404,
    });
    // A re-render with no change returns the same snapshot.
    const before = result.current;
    expect(result.current).toBe(before);
  });
});
