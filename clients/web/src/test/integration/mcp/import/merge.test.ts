import { describe, it, expect } from "vitest";
import {
  planImport,
  splitImportedServer,
  uniqueId,
} from "@inspector/core/mcp/import/merge.js";
import { parseClientConfig } from "@inspector/core/mcp/import/index.js";
import { storedFieldsToInspectorSettings } from "@inspector/core/mcp/serverList.js";
import type { MCPConfig } from "@inspector/core/mcp/types.js";

const incoming: MCPConfig = {
  mcpServers: {
    alpha: { type: "stdio", command: "a" },
    beta: { type: "stdio", command: "b" },
    gamma: { type: "stdio", command: "g" },
  },
};

describe("planImport", () => {
  it("splits incoming servers into additions and conflicts", () => {
    const plan = planImport(incoming, ["beta"]);
    expect(plan.additions.map((a) => a.id)).toEqual(["alpha", "gamma"]);
    expect(plan.conflicts.map((c) => c.id)).toEqual(["beta"]);
    expect(plan.conflicts[0].config).toEqual({ type: "stdio", command: "b" });
  });

  it("treats everything as an addition when nothing collides", () => {
    const plan = planImport(incoming, []);
    expect(plan.additions).toHaveLength(3);
    expect(plan.conflicts).toHaveLength(0);
  });

  it("preserves source map order", () => {
    const plan = planImport(incoming, []);
    expect(plan.additions.map((a) => a.id)).toEqual(["alpha", "beta", "gamma"]);
  });
});

describe("splitImportedServer (#3277)", () => {
  const url = "https://x.test/mcp";

  it("moves headers and the other Inspector fields into settings", () => {
    const { config, settings } = splitImportedServer({
      type: "streamable-http",
      url,
      headers: { Authorization: "Bearer x" },
      oauth: { clientId: "id", clientSecret: "shh" },
    });
    expect(config).toEqual({ type: "streamable-http", url });
    expect(settings).toMatchObject({
      headers: [{ key: "Authorization", value: "Bearer x" }],
      oauthClientId: "id",
      oauthClientSecret: "shh",
    });
  });

  it("returns no settings for an entry with only transport fields", () => {
    const entry = { type: "stdio", command: "a", env: { K: "v" } } as const;
    expect(splitImportedServer(entry)).toEqual({ config: entry });
  });

  it("takes fields the source lacks from the existing settings", () => {
    const existing = storedFieldsToInspectorSettings({
      headers: { Old: "0" },
      requestTimeout: 5,
      oauth: { clientId: "kept" },
    });
    const { settings } = splitImportedServer(
      { type: "sse", url, headers: { New: "1" } },
      existing,
    );
    expect(settings).toMatchObject({
      headers: [{ key: "New", value: "1" }],
      requestTimeout: 5,
      oauthClientId: "kept",
    });
  });

  it("mirrors a stdio entry's env and cwd into its settings", () => {
    const { config, settings } = splitImportedServer({
      type: "stdio",
      command: "a",
      env: { K: "v" },
      cwd: "/w",
      requestTimeout: 5,
    });
    expect(config).toMatchObject({ env: { K: "v" }, cwd: "/w" });
    expect(settings).toMatchObject({
      env: [{ key: "K", value: "v" }],
      cwd: "/w",
      requestTimeout: 5,
    });
  });

  it("accepts metadata in the older pair-array shape", () => {
    const { mcpServers } = parseClientConfig(
      JSON.stringify({
        mcpServers: { a: { url, metadata: [{ key: "k", value: "v" }] } },
      }),
    );
    expect(splitImportedServer(mcpServers.a).settings?.metadata).toEqual({
      k: "v",
    });
  });

  it.each([
    ["oauth", "oops"],
    ["metadata", "oops"],
    ["metadata", ["oops"]],
    ["metadata", [{ value: "v" }]],
  ])("refuses a malformed %s: %j", (field, value) => {
    const { mcpServers } = parseClientConfig(
      JSON.stringify({ mcpServers: { a: { url, [field]: value } } }),
    );
    expect(() => splitImportedServer(mcpServers.a)).toThrow(
      `\`${field}\` must be an object`,
    );
  });

  it.each([["Bearer x"], [{ Authorization: ["Bearer x"] }]])(
    "refuses malformed headers without quoting them",
    (headers) => {
      const { mcpServers } = parseClientConfig(
        JSON.stringify({ mcpServers: { a: { url, headers } } }),
      );
      const split = () => splitImportedServer(mcpServers.a);
      expect(split).toThrow(/`headers` must be an object/);
      expect(split).not.toThrow(/Bearer/);
    },
  );
});

describe("uniqueId", () => {
  it("returns the base when free", () => {
    expect(uniqueId("github", ["slack"])).toBe("github");
  });

  it("suffixes -2, -3 … when taken", () => {
    expect(uniqueId("github", ["github"])).toBe("github-2");
    expect(uniqueId("github", ["github", "github-2"])).toBe("github-3");
  });

  it("sanitizes the base to the allowed charset", () => {
    expect(uniqueId("My Server!", [])).toBe("My-Server");
  });

  it("falls back to 'server' for an all-invalid base", () => {
    expect(uniqueId("!!!", [])).toBe("server");
    expect(uniqueId("!!!", ["server"])).toBe("server-2");
  });
});
