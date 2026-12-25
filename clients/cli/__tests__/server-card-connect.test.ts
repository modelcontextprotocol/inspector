import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import {
  createEchoTool,
  createTestServerHttp,
} from "@modelcontextprotocol/inspector-test-server";
import { runCli } from "./helpers/cli-runner.js";
import { expectCliFailure, expectCliSuccess } from "./helpers/assertions.js";
import {
  parseCardVarPair,
  resolveServerCardConnection,
} from "../src/handlers/server-card-connect.js";
import { EXIT_CODES } from "@inspector/core/cli/exit-codes.js";
import { ServerCardCache } from "@inspector/core/extension/server-card/fetchCard.js";
import {
  SERVER_CARD_MEDIA_TYPE,
  SERVER_CARD_SCHEMA_URL,
} from "@inspector/core/extension/server-card/constants.js";

const SECRET = "s3cret-fixture-key";

/** The `message` of the error envelope the CLI writes to stderr. */
function envelopeMessage(stderr: string): string {
  const line = stderr.trim().split("\n").at(-1) ?? "";
  return (JSON.parse(line) as { error: { message: string } }).error.message;
}

/** The #3371 fixture: a card whose remote needs `X-Fixture-Api-Key`. */
function fixtureServer() {
  return createTestServerHttp({
    serverInfo: {
      name: "io.modelcontextprotocol.inspector/server-card-fixture",
      version: "1.0.0",
    },
    tools: [createEchoTool()],
    serverCard: true,
  });
}

describe("--server-card against the fixture", () => {
  let server: ReturnType<typeof fixtureServer>;

  beforeEach(async () => {
    server = fixtureServer();
    await server.start();
  });

  afterEach(async () => {
    await server.stop();
  });

  it("connects through the card, sending its fixed and filled headers", async () => {
    const result = await runCli([
      "--server-card",
      `${server.url}/server-card`,
      "--header",
      `X-Fixture-Api-Key: ${SECRET}`,
      "--card-var",
      "region=eu",
      "--method",
      "tools/list",
    ]);
    expectCliSuccess(result);
    expect(result.stdout).toContain("echo");
    const last = server.getRecordedRequests().at(-1);
    expect(last?.method).toBe("tools/list");
    expect(last?.headers?.["x-fixture-api-key"]).toBe(SECRET);
    expect(last?.headers?.["x-fixture-client"]).toBe("inspector");
  });

  it("finds the card at <url>/server-card when given the MCP endpoint", async () => {
    const result = await runCli([
      "--server-card",
      server.url,
      "--header",
      `x-fixture-api-key: ${SECRET}`,
      "--method",
      "tools/list",
    ]);
    expectCliSuccess(result);
    expect(
      server.getRecordedRequests().at(-1)?.headers?.["x-fixture-api-key"],
    ).toBe(SECRET);
  });

  it("names every missing required input and how to give it", async () => {
    const result = await runCli([
      "--server-card",
      `${server.url}/server-card`,
      "--method",
      "tools/list",
    ]);
    expect(result.exitCode).toBe(EXIT_CODES.USAGE);
    expect(envelopeMessage(result.stderr)).toContain(
      'X-Fixture-Api-Key (--header "X-Fixture-Api-Key: …")',
    );
  });

  it("rejects a value outside the declared choices without echoing secrets", async () => {
    const result = await runCli([
      "--server-card",
      `${server.url}/server-card`,
      "--header",
      `X-Fixture-Api-Key: ${SECRET}`,
      "--card-var",
      "region=mars",
      "--method",
      "tools/list",
    ]);
    expect(result.exitCode).toBe(EXIT_CODES.USAGE);
    expect(result.stderr).toContain("region must be one of: us, eu");
    expect(result.output).not.toContain(SECRET);
  });

  it("rejects a --card-var the remote does not declare", async () => {
    const result = await runCli([
      "--server-card",
      `${server.url}/server-card`,
      "--card-var",
      "tenant=acme",
      "--method",
      "tools/list",
    ]);
    expect(result.exitCode).toBe(EXIT_CODES.USAGE);
    expect(result.stderr).toContain("--card-var tenant is not an input");
    expect(result.stderr).toContain("It takes: region.");
  });

  it("reports a URL with no card, listing what it tried", async () => {
    const result = await runCli([
      "--server-card",
      `${new URL(server.url).origin}/server-card-variants/not-found/server-card`,
      "--method",
      "tools/list",
    ]);
    expect(result.exitCode).toBe(EXIT_CODES.USAGE);
    expect(result.stderr).toContain("No Server Card found. Tried:");
    expect(result.stderr).toContain("HTTP 404");
  });

  it("follows a cross-origin redirect to the card, as the web import does", async () => {
    const result = await runCli([
      "--server-card",
      `${new URL(server.url).origin}/server-card-variants/cross-origin-redirect/server-card`,
      "--header",
      `X-Fixture-Api-Key: ${SECRET}`,
      "--method",
      "tools/list",
    ]);
    expectCliSuccess(result);
    expect(result.stdout).toContain("echo");
  });

  it("refuses --transport sse when the card offers only streamable-http", async () => {
    const result = await runCli([
      "--server-card",
      `${server.url}/server-card`,
      "--transport",
      "sse",
      "--method",
      "tools/list",
    ]);
    expect(result.exitCode).toBe(EXIT_CODES.USAGE);
    expect(result.stderr).toContain(
      "no sse remote for --transport sse; it offers: streamable-http",
    );
  });
});

describe("--server-card secret in the remote URL path (#3394)", () => {
  let host: { server: Server; base: string } | undefined;

  afterEach(async () => {
    const closing = host?.server;
    host = undefined;
    if (closing) await new Promise<void>((r) => closing.close(() => r()));
  });

  function pathSecretCard(variable: Record<string, unknown>) {
    return card([
      {
        type: "streamable-http",
        url: "https://mcp.example.com/mcp/{token}",
        variables: { token: { isSecret: true, ...variable } },
      },
    ]);
  }

  /**
   * `--use-stored-auth` with no stored token fails before any connection,
   * with the resolved server URL in both the envelope's `url` and `message`.
   */
  async function failWithoutStoredToken(cardVars: string[]) {
    const result = await runCli([
      "--server-card",
      `${host!.base}/card`,
      ...cardVars,
      "--use-stored-auth",
      "--method",
      "tools/list",
    ]);
    expectCliFailure(result);
    const line = result.stderr.trim().split("\n").at(-1) ?? "";
    return (JSON.parse(line) as { error: { url?: string; message: string } })
      .error;
  }

  it("masks an entered secret in the envelope's url and message", async () => {
    host = await cardHost(pathSecretCard({ isRequired: true }));
    const envelope = await failWithoutStoredToken([
      "--card-var",
      `token=${SECRET}`,
    ]);
    expect(envelope.url).toBe("https://mcp.example.com/mcp/********");
    expect(envelope.message).toContain("mcp.example.com/mcp/********");
    expect(JSON.stringify(envelope)).not.toContain(SECRET);
  });

  it("masks a defaulted secret the same way", async () => {
    host = await cardHost(pathSecretCard({ default: SECRET }));
    const envelope = await failWithoutStoredToken([]);
    expect(envelope.url).toBe("https://mcp.example.com/mcp/********");
    expect(JSON.stringify(envelope)).not.toContain(SECRET);
  });

  it("masks a secret in its percent-encoded form", async () => {
    host = await cardHost(pathSecretCard({ isRequired: true }));
    const envelope = await failWithoutStoredToken([
      "--card-var",
      "token=a b/c",
    ]);
    expect(envelope.url).toBe("https://mcp.example.com/mcp/********");
    expect(JSON.stringify(envelope)).not.toMatch(/a(%20| )b/);
  });

  it("masks the resolver's own mixed encoding of a secret", async () => {
    host = await cardHost(pathSecretCard({ isRequired: true }));
    const envelope = await failWithoutStoredToken([
      "--card-var",
      "token=a b[c]",
    ]);
    expect(envelope.url).toBe("https://mcp.example.com/mcp/********");
    expect(envelope.message).not.toContain("a%20b[c]");
  });

  it("masks a query secret that query redaction re-serializes", async () => {
    host = await cardHost(
      card([
        {
          type: "streamable-http",
          url: "https://mcp.example.com/mcp?key={token}&code=oauthcode",
          variables: { token: { isSecret: true, isRequired: true } },
        },
      ]),
    );
    const envelope = await failWithoutStoredToken(["--card-var", "token=a b"]);
    expect(envelope.url).not.toMatch(/a(\+|%20| )b/);
    expect(envelope.url).not.toContain("oauthcode");
    expect(envelope.url).toContain("key=********");
  });

  it("masks an already percent-encoded query secret query redaction rewrites", async () => {
    host = await cardHost(
      card([
        {
          type: "streamable-http",
          url: "https://mcp.example.com/mcp?key={token}&code=oauthcode",
          variables: { token: { isSecret: true, isRequired: true } },
        },
      ]),
    );
    const envelope = await failWithoutStoredToken([
      "--card-var",
      "token=a%20b",
    ]);
    expect(JSON.stringify(envelope)).not.toMatch(/a(\+|%20|%2520| )b/);
  });

  it("masks a secret that supplies the endpoint itself", async () => {
    host = await cardHost(
      card([
        {
          type: "streamable-http",
          url: "{token}/mcp",
          variables: { token: { isSecret: true, isRequired: true } },
        },
      ]),
    );
    const envelope = await failWithoutStoredToken([
      "--card-var",
      "token=https://EXAMPLE.com/a b[c]",
    ]);
    expect(JSON.stringify(envelope).toLowerCase()).not.toContain("example.com");
    expect(envelope.url).toBe("********");
  });

  it("masks an endpoint secret whole even after query redaction rewrites the URL", async () => {
    host = await cardHost(
      card([
        {
          type: "streamable-http",
          url: "{token}/mcp?code=oauthcode",
          variables: { token: { isSecret: true, isRequired: true } },
        },
      ]),
    );
    const envelope = await failWithoutStoredToken([
      "--card-var",
      "token=https://EXAMPLE.com/a b[c]",
    ]);
    expect(JSON.stringify(envelope).toLowerCase()).not.toContain("example.com");
    expect(JSON.stringify(envelope)).not.toContain("oauthcode");
  });

  it("masks a query secret whose own `&` lets query redaction split it", async () => {
    host = await cardHost(
      card([
        {
          type: "streamable-http",
          url: "https://mcp.example.com/mcp?note={token}",
          variables: { token: { isSecret: true, isRequired: true } },
        },
      ]),
    );
    const envelope = await failWithoutStoredToken([
      "--card-var",
      "token=s3cr3t&code=abc",
    ]);
    expect(JSON.stringify(envelope)).not.toContain("s3cr3t");
  });

  it("leaves a secret the card fixes readable: it is public in the card", async () => {
    host = await cardHost(pathSecretCard({ value: "published" }));
    const envelope = await failWithoutStoredToken([]);
    expect(envelope.url).toBe("https://mcp.example.com/mcp/published");
  });
});

describe("--server-card flag validation", () => {
  it.each([
    [
      ["--card-var", "a=b", "--server-url", "http://x/mcp"],
      "--card-var is only valid with --server-card",
    ],
    [
      ["--server-card", "http://x/mcp", "--server-url", "http://x/mcp"],
      "cannot be combined with --server-url",
    ],
    [
      ["--server-card", "http://x/mcp", "http://x/mcp"],
      "cannot be combined with a server target",
    ],
    [
      ["--server-card", "http://x/mcp", "--server", "a", "--config", "c.json"],
      "cannot be combined with --server, --config",
    ],
    [
      ["--server-card", "http://x/mcp", "--catalog", "c.json"],
      "cannot be combined with --catalog",
    ],
    [
      ["--server-card", "http://x/mcp", "--list-stored-auth"],
      "cannot be combined with --list-stored-auth",
    ],
    [
      ["--server-card", "http://x/mcp", "--print-handoff"],
      "cannot be combined with --print-handoff",
    ],
  ])("refuses %j", async (args, message) => {
    const result = await runCli([...args, "--method", "tools/list"]);
    expect(result.exitCode).toBe(EXIT_CODES.USAGE);
    expect(result.stderr).toContain(message);
  });

  it.each(["servers/list", "server-card/check"])(
    "refuses --method %s, which makes no connection",
    async (method) => {
      const result = await runCli([
        "--server-card",
        "http://x/mcp",
        "--method",
        method,
      ]);
      expect(result.exitCode).toBe(EXIT_CODES.USAGE);
      expect(result.stderr).toContain(`--method ${method} makes no connection`);
    },
  );

  it("refuses a malformed --card-var without echoing it", async () => {
    const result = await runCli([
      "--server-card",
      "http://x/mcp",
      "--card-var",
      SECRET,
      "--method",
      "tools/list",
    ]);
    expectCliFailure(result);
    expect(result.stderr).toContain(
      "Invalid --card-var: use key=value format.",
    );
    expect(result.stderr).not.toContain(SECRET);
  });
});

describe("parseCardVarPair", () => {
  it("keeps the value verbatim and accumulates repeats", () => {
    const first = parseCardVarPair("a=1");
    expect(parseCardVarPair("b=x=y", first)).toEqual({ a: "1", b: "x=y" });
    expect(parseCardVarPair("c=")).toEqual({ c: "" });
  });

  it.each(["novalue", "=x"])("refuses %s", (value) => {
    expect(() => parseCardVarPair(value)).toThrow(/key=value/);
  });
});

/** A loopback host serving `card` at `/card`, and 500 at `/boom`. */
function cardHost(card: unknown): Promise<{ server: Server; base: string }> {
  const server = createServer((req, res) => {
    if (req.url === "/boom") {
      res.writeHead(500).end();
      return;
    }
    if (req.url !== "/card") {
      res.writeHead(404).end();
      return;
    }
    res
      .writeHead(200, { "content-type": SERVER_CARD_MEDIA_TYPE })
      .end(JSON.stringify(card));
  });
  return new Promise((resolve) =>
    server.listen(0, "127.0.0.1", () =>
      resolve({
        server,
        base: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
      }),
    ),
  );
}

function card(remotes?: unknown[]) {
  return {
    $schema: SERVER_CARD_SCHEMA_URL,
    name: "example-org/weather",
    version: "1.0.0",
    description: "Weather data.",
    ...(remotes === undefined ? {} : { remotes }),
  };
}

describe("resolveServerCardConnection", () => {
  let host: { server: Server; base: string } | undefined;

  afterEach(async () => {
    const closing = host?.server;
    host = undefined;
    if (closing) await new Promise<void>((r) => closing.close(() => r()));
  });

  async function resolveAgainst(
    remotes: unknown[] | undefined,
    extra: {
      cardVars?: Record<string, string>;
      headers?: Record<string, string>;
      transport?: "http" | "sse" | "stdio";
      path?: string;
    } = {},
  ) {
    host = await cardHost(card(remotes));
    return resolveServerCardConnection({
      cardUrl: `${host.base}${extra.path ?? "/card"}`,
      cardVars: extra.cardVars ?? {},
      headers: extra.headers ?? {},
      transport: extra.transport,
      fetch,
      cache: new ServerCardCache(),
    });
  }

  it("substitutes URL variables and lets the run's own headers win", async () => {
    const connection = await resolveAgainst(
      [
        {
          type: "streamable-http",
          url: "https://{tenant}.example.com/mcp",
          variables: { tenant: { isRequired: true } },
          headers: [{ name: "X-Client", value: "card" }],
        },
      ],
      {
        cardVars: { tenant: "acme" },
        headers: { "X-Client": "mine", "X-Extra": "1" },
      },
    );
    expect(connection).toEqual({
      serverUrl: "https://acme.example.com/mcp",
      transport: "http",
      headers: { "X-Client": "mine", "X-Extra": "1" },
      secretValues: [],
    });
  });

  it("sends a --header in place of a fixed header, without resolving its template", async () => {
    const connection = await resolveAgainst(
      [
        {
          type: "streamable-http",
          url: "https://example.com/mcp",
          headers: [
            {
              name: "Authorization",
              value: "Bearer {token}",
              variables: { token: { isRequired: true, isSecret: true } },
            },
            { name: "X-Client", value: "card" },
          ],
        },
      ],
      { headers: { authorization: "Bearer mine" } },
    );
    expect(connection.headers).toEqual({
      "X-Client": "card",
      authorization: "Bearer mine",
    });
  });

  it("still masks a secret declared on an overridden fixed header", async () => {
    const error = await resolveAgainst(
      [
        {
          type: "streamable-http",
          url: "https://{tenant}.example.com/mcp",
          headers: [
            {
              name: "Authorization",
              value: "Bearer {tenant}",
              variables: { tenant: { isRequired: true, isSecret: true } },
            },
          ],
        },
      ],
      {
        cardVars: { tenant: "not a host" },
        headers: { Authorization: "Bearer mine" },
      },
    ).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).toContain("Server Card input rejected");
    expect((error as Error).message).not.toContain("not a host");
    expect((error as Error).message).not.toContain("not%20a%20host");
  });

  it("keeps a user-filled header's default when --header gives it empty", async () => {
    const connection = await resolveAgainst(
      [
        {
          type: "streamable-http",
          url: "https://example.com/mcp",
          headers: [{ name: "X-Region", default: "us", choices: ["us", "eu"] }],
        },
      ],
      { headers: { "x-region": "" } },
    );
    expect(connection.headers).toEqual({ "X-Region": "us" });
  });

  it("picks the remote matching --transport", async () => {
    const connection = await resolveAgainst(
      [
        { type: "streamable-http", url: "https://example.com/mcp" },
        { type: "sse", url: "https://example.com/sse" },
      ],
      { transport: "sse" },
    );
    expect(connection.serverUrl).toBe("https://example.com/sse");
    expect(connection.transport).toBe("sse");
  });

  it("names inputs for a fixed header's variables as --card-var", async () => {
    await expect(
      resolveAgainst([
        {
          type: "streamable-http",
          url: "https://example.com/mcp",
          headers: [
            {
              name: "Authorization",
              value: "Bearer {token}",
              variables: { token: { isRequired: true, isSecret: true } },
            },
          ],
        },
      ]),
    ).rejects.toThrow("token (--card-var token=…)");
  });

  it("says a remote takes no --card-var values when it has none", async () => {
    await expect(
      resolveAgainst(
        [{ type: "streamable-http", url: "https://example.com/mcp" }],
        {
          cardVars: { a: "1", b: "2" },
        },
      ),
    ).rejects.toThrow(
      "--card-var a, b are not inputs of this card's remote. It takes no --card-var values.",
    );
  });

  it("refuses a card with no remotes", async () => {
    await expect(resolveAgainst(undefined)).rejects.toThrow(
      "The card declares no remote endpoint to connect to.",
    );
  });

  it("exits unreachable when the card host fails", async () => {
    await expect(resolveAgainst([], { path: "/boom" })).rejects.toMatchObject({
      exitCode: EXIT_CODES.UNREACHABLE,
      envelope: { code: "server_card_unavailable", status: 500 },
    });
  });

  it("exits unreachable when the card host does not answer in time", async () => {
    const hung = createServer(() => {
      // Never answers.
    });
    await new Promise<void>((r) => hung.listen(0, "127.0.0.1", () => r()));
    try {
      const port = (hung.address() as AddressInfo).port;
      await expect(
        resolveServerCardConnection({
          cardUrl: `http://127.0.0.1:${port}/card`,
          cardVars: {},
          headers: {},
          fetch,
          cache: new ServerCardCache(),
          timeoutMs: 50.5,
        }),
      ).rejects.toMatchObject({
        exitCode: EXIT_CODES.UNREACHABLE,
        envelope: { code: "server_card_unavailable" },
      });
    } finally {
      hung.closeAllConnections();
      await new Promise<void>((r) => hung.close(() => r()));
    }
  });

  it("rethrows an error that is not a lookup failure", async () => {
    await expect(
      resolveServerCardConnection({
        cardUrl: "https://example.com/card",
        cardVars: {},
        headers: {},
        fetch: () => Promise.reject(new RangeError("bug")),
        cache: new ServerCardCache(),
      }),
    ).rejects.toThrow(RangeError);
  });

  it("exits unreachable on a network error", async () => {
    await expect(
      resolveServerCardConnection({
        cardUrl: "https://example.com/card",
        cardVars: {},
        headers: {},
        fetch: () => Promise.reject(new TypeError("boom")),
        cache: new ServerCardCache(),
      }),
    ).rejects.toMatchObject({ exitCode: EXIT_CODES.UNREACHABLE });
  });

  it.each(["not a url", "ftp://example.com/card"])(
    "refuses a target that is not an http(s) URL: %s",
    async (cardUrl) => {
      await expect(
        resolveServerCardConnection({
          cardUrl,
          cardVars: {},
          headers: {},
          fetch,
        }),
      ).rejects.toThrow("--server-card needs an http(s) URL");
    },
  );

  it("refuses --transport stdio", async () => {
    await expect(
      resolveServerCardConnection({
        cardUrl: "https://example.com/card",
        cardVars: {},
        headers: {},
        transport: "stdio",
        fetch,
      }),
    ).rejects.toThrow("--transport stdio does not apply");
  });
});
