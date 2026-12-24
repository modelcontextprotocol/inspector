import { describe, it, expect, vi } from "vitest";
import type { Transport } from "@modelcontextprotocol/client";
import { InspectorClient } from "@inspector/core/mcp/inspectorClient.js";
import type { FetchRequestEntry } from "@inspector/core/mcp/types.js";
import { FetchTargetError } from "@inspector/core/auth/fetchRefusal.js";

/**
 * `getServerCardFetch()` (#3368): Server Card requests are recorded in the
 * Network tab under their own `discovery` category, carry none of the
 * server's custom headers (a card is public metadata), and report a
 * destination-guard refusal like the client's other chains.
 */
function createClient(environment: {
  fetch?: typeof fetch;
  oauthFetch?: typeof fetch;
}): InspectorClient {
  return new InspectorClient(
    { type: "streamable-http", url: "https://mcp.example/mcp" },
    {
      environment: {
        transport: () => ({ transport: {} as Transport }),
        ...environment,
      },
      serverSettings: {
        headers: [{ key: "X-Secret", value: "s3cret" }],
        metadata: {},
        env: [],
        connectionTimeout: 0,
        requestTimeout: 0,
        taskTtl: 0,
        maxFetchRequests: 1000,
        roots: [],
      },
    },
  );
}

function captured(client: InspectorClient): FetchRequestEntry[] {
  const entries: FetchRequestEntry[] = [];
  client.addEventListener("fetchRequest", (event) => {
    entries.push((event as CustomEvent<FetchRequestEntry>).detail);
  });
  return entries;
}

describe("InspectorClient getServerCardFetch", () => {
  it("records card requests under the discovery category, without custom headers", async () => {
    const fetchFn = vi.fn<typeof fetch>(
      async () => new Response("{}", { status: 200 }),
    );
    const client = createClient({ fetch: fetchFn });
    const entries = captured(client);
    await client.getServerCardFetch()("https://mcp.example/mcp/server-card");
    expect(entries).toHaveLength(1);
    expect(entries[0]?.category).toBe("discovery");
    expect(entries[0]?.url).toBe("https://mcp.example/mcp/server-card");
    const sent = new Headers(fetchFn.mock.calls[0]?.[1]?.headers);
    expect(sent.has("x-secret")).toBe(false);
  });

  it("prefers the OAuth base and reports its refusals", async () => {
    const fetchFn = vi.fn<typeof fetch>();
    const oauthFetch = vi
      .fn<typeof fetch>()
      .mockRejectedValue(
        new FetchTargetError(
          "Refusing to fetch a link-local address",
          "http://169.254.169.254/server-card",
        ),
      );
    const client = createClient({ fetch: fetchFn, oauthFetch });
    await expect(
      client.getServerCardFetch()("http://169.254.169.254/server-card"),
    ).rejects.toThrow(/link-local/);
    expect(fetchFn).not.toHaveBeenCalled();
    expect(client.getFetchRefusals()).toHaveLength(1);
  });
});
