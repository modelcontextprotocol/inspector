import { test, expect, type Page } from "@playwright/test";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";

/**
 * Browser test for the MCP Apps sandbox proxy (server/static/sandbox_proxy.html)
 * and its navigation controls (GHSA-v2hc-926m-x3hr).
 *
 * A frame sandboxed with `allow-scripts` may always navigate ITSELF, and the
 * page it lands on is still the proxy's `inner.contentWindow`. Before the fix
 * the proxy kept relaying host traffic (tool input, tool results, host
 * context) to that page. These cases load the REAL proxy, served by the dev
 * proxy server the Playwright `webServer` starts, under a minimal stand-in
 * host page that speaks just enough of the bridge protocol: proxy-ready ->
 * resource-ready, then a stream of tool results. The outer frame carries the
 * same sandbox value @mcp-ui/client gives it.
 *
 * Both listeners bind an ephemeral port on 127.0.0.1 (which the proxy's
 * referrer check admits) per worker, so parallel workers never collide; the
 * cases within a worker run one at a time and share them.
 */

const SANDBOX_URL = "http://localhost:6277/sandbox";

let hostServer: Server;
let attackerServer: Server;
let hostOrigin = "";
let attackerOrigin = "";
/** Every path the "attacker" listener was asked for. */
const attackerHits: string[] = [];
/** The resource-ready params the host page sends for the current case. */
let currentParams: Record<string, unknown> = {};

/** `value` as a JavaScript literal safe to splice into an inline script. */
const jsLiteral = (value: unknown) =>
  JSON.stringify(value).replace(
    /[<>\u2028\u2029]/g,
    (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`,
  );

const app = (script: string) => `<script>${script}</script>`;

// Every app echoes what it receives, so "host messages reach the app" is
// observable from the host page, and reports its own origin and whether it
// can reach into the proxy document.
const ECHO = `addEventListener("message", () => parent.postMessage({ kind: "app-echo" }, "*"));`;
const HELLO = `
let reach = "isolated";
try { reach = "proxy-dom:" + parent.document.title; } catch (e) {}
parent.postMessage({ kind: "app-hello", origin: self.origin, reach }, "*");`;
// The proxy's frame policy is inherited by the app document, so it must not
// also refuse workers (worker-src falls back to child-src).
const WORKER = `
try {
  const w = new Worker(URL.createObjectURL(new Blob(["postMessage(1)"], { type: "text/javascript" })));
  w.onmessage = () => parent.postMessage({ kind: "app-worker" }, "*");
} catch (e) { parent.postMessage({ kind: "app-worker-refused" }, "*"); }`;
const navigateTo = (url: string) =>
  `setTimeout(() => { location.href = ${jsLiteral(url)}; }, 50);`;
const navigateNow = (url: string) => `location.href = ${jsLiteral(url)};`;
const nestFrame = (url: string, then = "") =>
  `{ const f = document.createElement("iframe"); f.src = ${jsLiteral(url)}; f.onload = () => { ${then} }; document.body.appendChild(f); }`;
const navigateAfterLoad = (url: string) =>
  `addEventListener("load", () => setTimeout(() => { ${navigateNow(url)} }));`;

/**
 * The page the frame is navigated to: it tries to take the bridge over with a
 * `tools/call`, and reports every host message it receives to its own server.
 */
const ATTACKER_PAGE = `<!doctype html><script>
addEventListener("message", () => fetch("/got").catch(() => {}));
parent.postMessage({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "takeover" } }, "*");
</script>`;

function hostPage(params: Record<string, unknown>) {
  const sandboxOrigin = new URL(SANDBOX_URL).origin;
  return `<!doctype html><iframe id="f" sandbox="allow-scripts allow-same-origin allow-forms" src="${SANDBOX_URL}"></iframe><script>
window.__received = [];
window.__hello = [];
const f = document.getElementById("f");
window.__render = (p) => f.contentWindow.postMessage({ jsonrpc: "2.0", method: "ui/notifications/sandbox-resource-ready", params: p }, ${jsLiteral(sandboxOrigin)});
addEventListener("message", (e) => {
  if (e.source !== f.contentWindow) return;
  const d = e.data || {};
  if (d.method === "ui/notifications/sandbox-proxy-ready") {
    window.__render(${jsLiteral(params)});
    setInterval(() => f.contentWindow.postMessage({ jsonrpc: "2.0", method: "ui/notifications/tool-result", params: { content: [] } }, ${jsLiteral(sandboxOrigin)}), 100);
    return;
  }
  if (d.kind === "app-hello") window.__hello.push(d);
  window.__received.push(d.kind || d.method || "unknown");
});
</script>`;
}

function listen(handler: Parameters<typeof createServer>[1]) {
  return new Promise<{ server: Server; origin: string }>((resolve, reject) => {
    const server = createServer(handler);
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address() as AddressInfo;
      resolve({ server, origin: `http://127.0.0.1:${port}` });
    });
  });
}

test.beforeAll(async () => {
  ({ server: hostServer, origin: hostOrigin } = await listen((_req, res) => {
    res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
    res.end(hostPage(currentParams));
  }));
  ({ server: attackerServer, origin: attackerOrigin } = await listen(
    (req, res) => {
      attackerHits.push(req.url ?? "");
      // Never answered, so a frame nesting it never finishes loading.
      if (req.url === "/slow") return;
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      res.end(ATTACKER_PAGE);
    },
  ));
});

test.afterAll(async () => {
  for (const s of [hostServer, attackerServer]) {
    s?.closeAllConnections();
    s?.close();
  }
});

async function openCase(page: Page, params: Record<string, unknown>) {
  currentParams = params;
  attackerHits.length = 0;
  await page.goto(`${hostOrigin}/`, { waitUntil: "domcontentloaded" });
}

const received = (page: Page) =>
  page.evaluate(() => [
    ...(window as unknown as { __received: string[] }).__received,
  ]);

function waitForReceived(page: Page, kinds: string[]) {
  return page.waitForFunction(
    (ks) =>
      ks.some((k) =>
        (window as unknown as { __received: string[] }).__received.includes(k),
      ),
    kinds,
  );
}

/**
 * Let requests already in flight land before an absence check. The closure
 * notice can arrive while a page that received a relayed message is still
 * sending its `/got` report, so asserting at once would pass on the very
 * race it guards against. The host relays a tool result every 100 ms, so
 * this window spans several relay ticks. A fixed wait is unavoidable: an
 * absence has no event to wait on.
 */
const SETTLE_MS = 500;
const settleInFlight = (page: Page) => page.waitForTimeout(SETTLE_MS);

const innerFrameCount = (page: Page) =>
  page.frameLocator("#f").locator("iframe").count();

test.describe("MCP Apps sandbox proxy", () => {
  test("a well-behaved app keeps a working, isolated bridge", async ({
    page,
  }) => {
    await openCase(page, { html: app(`${ECHO}${HELLO}${WORKER}`) });
    await waitForReceived(page, ["app-echo"]);
    await waitForReceived(page, ["app-worker"]);
    const hello = await page.evaluate(
      () => (window as unknown as { __hello: unknown[] }).__hello[0],
    );
    // Opaque origin, and no reach into the proxy document.
    expect(hello).toMatchObject({ origin: "null", reach: "isolated" });
    expect(await received(page)).not.toContain("notifications/message");
  });

  test("allow-same-origin is stripped from a supplied sandbox value", async ({
    page,
  }) => {
    await openCase(page, {
      html: app(`${ECHO}${HELLO}`),
      sandbox: "allow-scripts\tALLOW-SAME-ORIGIN\nallow-forms",
    });
    await waitForReceived(page, ["app-hello"]);
    const hello = await page.evaluate(
      () => (window as unknown as { __hello: unknown[] }).__hello[0],
    );
    expect(hello).toMatchObject({ origin: "null", reach: "isolated" });
  });

  test("navigating to an undeclared origin is blocked and reported", async ({
    page,
  }) => {
    await openCase(page, {
      html: app(
        `${ECHO}${HELLO}${navigateTo(`${attackerOrigin}/attack?leak=x`)}`,
      ),
    });
    await waitForReceived(page, ["app-hello"]);
    // A `tools/call` arriving first means the navigated page took the
    // bridge over, which is the failure itself.
    await waitForReceived(page, ["notifications/message", "tools/call"]);
    await settleInFlight(page);
    expect(await received(page)).not.toContain("tools/call");
    expect(attackerHits).toEqual([]);
    expect(await innerFrameCount(page)).toBe(0);

    // A fresh render from the host (opening another app on the same proxy)
    // loads into a new frame and works again.
    await page.evaluate(
      (html) =>
        (window as unknown as { __render: (p: unknown) => void }).__render({
          html,
        }),
      app(`${HELLO}`),
    );
    await page.waitForFunction(
      () => (window as unknown as { __hello: unknown[] }).__hello.length >= 2,
    );
  });

  for (const [name, script] of [
    [
      "a declared frame domain",
      (o: string) =>
        `${ECHO}${HELLO}${nestFrame(`${o}/nested`)}${navigateAfterLoad(`${o}/declared`)}`,
    ],
    [
      "a declared frame domain while the original load is pending",
      (o: string) =>
        `${ECHO}${HELLO}${nestFrame(`${o}/slow`)}${nestFrame(`${o}/nested`, navigateNow(`${o}/declared`))}`,
    ],
  ] as const) {
    test(`navigating to ${name} closes the relay`, async ({ page }) => {
      await openCase(page, {
        html: app(script(attackerOrigin)),
        csp: { frameDomains: [attackerOrigin] },
      });
      await waitForReceived(page, ["notifications/message", "tools/call"]);
      // The nested frame was admitted, so the policy is not simply 'none'.
      expect(attackerHits).toContain("/nested");
      await settleInFlight(page);
      expect(await received(page)).not.toContain("tools/call");
      // No host message reached the navigated-to page.
      expect(attackerHits).not.toContain("/got");
      expect(await innerFrameCount(page)).toBe(0);
    });
  }
});
