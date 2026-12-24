import { afterEach, beforeEach, describe, it, expect } from "vitest";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { runCli } from "./helpers/cli-runner.js";
import { expectCliSuccess } from "./helpers/assertions.js";
import { formatHostingCheckReport } from "../src/handlers/server-card-check.js";
import { EXIT_CODES } from "@inspector/core/cli/exit-codes.js";
import {
  SERVER_CARD_MEDIA_TYPE,
  SERVER_CARD_SCHEMA_URL,
} from "@inspector/core/extension/server-card/constants.js";
import type { HostingCheckReport } from "@inspector/core/extension/server-card/checks.js";

const CARD = {
  $schema: SERVER_CARD_SCHEMA_URL,
  name: "example-org/weather",
  version: "1.0.0",
  description: "Weather data.",
};

/** A loopback host serving a card at /good (well hosted) and /bare (no CORS). */
let server: Server;
let base: string;

beforeEach(async () => {
  server = createServer((req, res) => {
    const good = req.url === "/good";
    if (req.url === "/boom") {
      res.writeHead(500).end();
      return;
    }
    if (req.url !== "/good" && req.url !== "/bare") {
      res.writeHead(404).end();
      return;
    }
    const cors: Record<string, string> = good
      ? {
          "access-control-allow-origin": "*",
          "access-control-expose-headers": "ETag",
        }
      : {};
    if (req.method === "OPTIONS") {
      res
        .writeHead(good ? 204 : 405, {
          ...cors,
          ...(good && {
            "access-control-allow-methods": "GET",
            "access-control-allow-headers": "Content-Type, If-None-Match",
          }),
        })
        .end();
      return;
    }
    if (req.headers["if-none-match"] === '"v1"') {
      res.writeHead(304, cors).end();
      return;
    }
    res
      .writeHead(200, {
        ...cors,
        "content-type": SERVER_CARD_MEDIA_TYPE,
        "cache-control": "public, max-age=3600",
        etag: '"v1"',
      })
      .end(JSON.stringify(CARD));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterEach(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

describe("--method server-card/check", () => {
  it("prints the report and exits 0 when nothing failed", async () => {
    const result = await runCli([
      "--method",
      "server-card/check",
      `${base}/good`,
    ]);
    expectCliSuccess(result);
    expect(result.stdout).toContain(`Server Card hosting checks: ${base}/good`);
    expect(result.stdout).toMatch(/✓ Reachable\s+200 on a plain GET/);
    // Plain HTTP warns; a CLI run has no browser group.
    expect(result.stdout).toMatch(/⚠ HTTPS/);
    expect(result.stdout).not.toContain("CORS (this browser)");
    expect(result.stdout).toContain(
      `OPTIONS ${base}/good → 204 · CORS preflight`,
    );
  });

  it("exits 15 with server_card_check_failed when a check fails", async () => {
    const result = await runCli([
      "--method",
      "server-card/check",
      `${base}/bare`,
      "--format",
      "json",
    ]);
    expect(result.exitCode).toBe(EXIT_CODES.SERVER_CARD_CHECK_FAILED);
    const body = JSON.parse(result.stdout) as { result: HostingCheckReport };
    expect(body.result.summary.fail).toBeGreaterThan(0);
    const envelope = JSON.parse(
      result.stderr.trim().split("\n").pop() ?? "",
    ) as {
      error: { code: string; url: string; message: string };
    };
    expect(envelope.error).toMatchObject({
      code: "server_card_check_failed",
      url: `${base}/bare`,
    });
    expect(envelope.error.message).toMatch(/hosting checks failed$/);
  });

  it("treats a 404 as no card offered and exits 0", async () => {
    const result = await runCli([
      "--method",
      "server-card/check",
      `${base}/missing`,
    ]);
    expectCliSuccess(result);
    expect(result.stdout).toContain("404: no card offered here");
  });

  it("names a single failure in the singular", async () => {
    const result = await runCli([
      "--method",
      "server-card/check",
      `${base}/boom`,
    ]);
    expect(result.exitCode).toBe(EXIT_CODES.SERVER_CARD_CHECK_FAILED);
    expect(result.stderr).toContain("1 Server Card hosting check failed");
  });

  it("refuses a missing or extra target and a bad one", async () => {
    const none = await runCli(["--method", "server-card/check"]);
    expect(none.exitCode).toBe(EXIT_CODES.USAGE);
    expect(none.stderr).toContain("takes exactly one target");
    const bad = await runCli([
      "--method",
      "server-card/check",
      "ftp://x.test/c",
    ]);
    expect(bad.exitCode).toBe(EXIT_CODES.USAGE);
    expect(bad.stderr).toContain("Only http and https URLs can be checked");
  });

  it("refuses --output, which it would otherwise ignore", async () => {
    const result = await runCli([
      "--method",
      "server-card/check",
      "--output",
      "report.json",
      `${base}/good`,
    ]);
    expect(result.exitCode).toBe(EXIT_CODES.USAGE);
    expect(result.stderr).toContain("--output has no effect");
  });

  it("lists the method in the unsupported-method error", async () => {
    const result = await runCli(["--method", "nope/nope"]);
    expect(result.stderr).toContain("server-card/check");
  });
});

describe("formatHostingCheckReport", () => {
  const report: HostingCheckReport = {
    kind: "catalog",
    url: "https://x.test/.well-known/ai-catalog.json",
    checks: [
      {
        group: "document",
        id: "reachable",
        label: "Reachable",
        status: "pass",
        detail: "200 on a plain GET",
        source: "discovery",
      },
    ],
    requests: [
      {
        purpose: "Plain GET",
        method: "GET",
        url: "https://x.test/a",
        error: "reset",
      },
      { purpose: "Plain GET", method: "GET", url: "https://x.test/b" },
    ],
    entries: [
      {
        identifier: "w",
        displayName: "Weather",
        carriage: "url",
        report: {
          kind: "card",
          url: "https://x.test/w",
          checks: [
            {
              group: "document",
              id: "schema",
              label: "Schema",
              status: "fail",
              detail: "bad",
              source: "discovery",
            },
          ],
          requests: [
            {
              purpose: "Plain GET",
              method: "GET",
              url: "https://x.test/w",
              status: 200,
            },
          ],
          summary: { pass: 0, warn: 0, fail: 1, skip: 0 },
        },
      },
      {
        identifier: "i",
        carriage: "inline",
        report: {
          kind: "card",
          url: "https://x.test/#i",
          checks: [],
          requests: [],
          summary: { pass: 0, warn: 0, fail: 0, skip: 0 },
        },
      },
    ],
    summary: { pass: 1, warn: 0, fail: 1, skip: 0 },
  };

  it("prints the catalog, each entry and every request", () => {
    const text = formatHostingCheckReport(report);
    expect(text).toContain("AI Catalog hosting checks:");
    expect(text).toContain("Entry Weather (w), https://x.test/w: 1 failed");
    expect(text).toMatch(/ {4}✗ Schema\s+bad/);
    expect(text).toContain("Entry i, inline card: No checks ran");
    expect(text).toContain(
      "GET https://x.test/a → no answer (reset) · Plain GET",
    );
    expect(text).toContain("no answer (unknown error)");
    // An entry's own requests are listed under it, not dropped.
    expect(text).toMatch(
      /\n {2}Requests\n {4}GET https:\/\/x\.test\/w → 200 · Plain GET/,
    );
  });
});
