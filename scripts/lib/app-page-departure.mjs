/**
 * The dedicated-origin half of `smoke:web:sandbox`: an MCP App that declares
 * `_meta.ui.domain`, driven through the real Inspector UI, loses its page while
 * its download confirmation is open.
 *
 * An ordinary (`srcdoc`) app that leaves its document has its frame removed. A
 * dedicated-origin app may reload itself and carry on, so there the frame stays
 * and the sandbox proxy only tells the host that the page is gone. The host
 * must then dismiss what that page left pending, and must NOT dismiss what the
 * next page asks for. Nor may an app use this to swap its prompt under a click
 * the user already aimed: it cannot send the proxy's own signals to the host
 * (an ordinary app cannot either), and a prompt that follows a withdrawn one
 * cannot be approved at once, nor after the page was frozen for a while. Which
 * event an engine fires when a page goes away, and in what order, is the whole
 * question, so this belongs in a browser.
 *
 * The MCP server is a few dozen lines of JSON-RPC served here rather than a
 * `test-servers` fixture: every case is a different app page, and none of them
 * is an example anybody should copy. An app acts when the Inspector page posts
 * it a `smoke/go` message (relayed like any host message), so nothing depends
 * on a timer beating the prompt, and the app acts without a user gesture.
 */

import { readFile } from "node:fs/promises";
import { setTimeout as delay } from "node:timers/promises";
import { BROWSER_TIMEOUTS } from "./browser-timeouts.mjs";
import {
  buildConnectDeepLink,
  connectViaDeepLink,
} from "./deep-link-connect.mjs";
import { buildAppDeepLink, driveAppFlow } from "./mcp-app-flow.mjs";

/**
 * How long a prompt that must stay open is watched. There is no event to wait
 * for when nothing should happen; too short a window only weakens the check.
 */
const STAYS_OPEN_MS = 750;

/**
 * A second prompt this soon after the first was withdrawn must be held. Less
 * than the host's own window (`SWAPPED_PROMPT_WINDOW_MS`), as a page that takes
 * longer than that to reload is not a swap.
 */
const SWAP_MS = 800;

/**
 * How long a `freeze` case blocks the Inspector's thread, as an app sharing it
 * can. Longer than the hold on a swapped prompt (`SWAPPED_PROMPT_HOLD_MS`).
 */
const FREEZE_MS = 1_000;

const REPLACED = "<h1>replaced</h1>";

/** A `ui/download-file` request for one text file named after its content. */
const downloadRequest = (id, name) =>
  `send({ id: ${id}, method: "ui/download-file", params: { contents: [{ type: "resource", resource: { uri: "file:///${name}.txt", mimeType: "text/plain", text: "${name}" } }] } });`;

/** The app claims to be a new page, to swap its own prompt. */
const FORGE_ARRIVAL = `parent.postMessage({ mcpInspectorSandbox: "arrived" }, "*");
      ${downloadRequest(6, "second")}`;

/**
 * Every signal only the proxy may send the host, and values it never sends,
 * each followed up with the prompt the app would put in the first one's place.
 */
const FORGE_HOST_SIGNALS = `
      for (const value of ["page-gone", "closed", "loaded", "other", null, undefined]) {
        parent.postMessage({ mcpInspectorSandbox: value, event: "beforeunload" }, "*");
      }
      ${downloadRequest(6, "second")}`;

/**
 * What the app does while its prompt is open, and what must become of the
 * prompt. `late` makes the page ask for one more download as it leaves;
 * `holdLoad` keeps the page's own `load` pending while it acts. An `ordinary`
 * app declares no dedicated origin. `freeze` blocks the Inspector's thread as
 * the second prompt appears, and clicks once it is over.
 */
const CASES = {
  stay: { act: "", prompt: "stays" },
  pushstate: {
    act: `history.pushState({}, "", location.pathname + "?p=1");`,
    prompt: "stays",
  },
  // WebKit fires `load` on the frame for a fragment change, which the proxy
  // cannot tell from a replaced document; either outcome is accepted there.
  hash: { act: `location.hash = "x";`, prompt: "stays", webkit: "either" },
  // Not the app's frame, so not its page leaving.
  nested_report: {
    act: `const f = document.createElement("iframe");
      f.srcdoc = "<script>parent.parent.postMessage({ mcpInspectorSandbox: 'departing', event: 'beforeunload' }, '*')</" + "script>";
      document.body.append(f);`,
    prompt: "stays",
  },
  same_origin_404: { act: `location.href = "/gone";`, prompt: "dismissed" },
  same_url_query: {
    act: `location.href = location.pathname + "?again=1";`,
    prompt: "replaced",
  },
  about_blank: { act: `location.href = "about:blank";`, prompt: "dismissed" },
  document_write: {
    act: `document.open(); document.write("${REPLACED}"); document.close();`,
    prompt: "dismissed",
  },
  document_write_then_leave: {
    act: `document.open(); document.write("${REPLACED}<script>setTimeout(() => { location.href = '/gone'; }, 100)</" + "script>"); document.close();`,
    prompt: "dismissed",
  },
  javascript_url: {
    act: `location.href = "javascript:'${REPLACED}'";`,
    prompt: "dismissed",
  },
  request_while_leaving: {
    act: `location.href = "/gone";`,
    late: true,
    holdLoad: true,
    prompt: "dismissed",
  },
  undeclared_origin: {
    act: `location.href = SERVER + "/undeclared";`,
    prompt: "dismissed",
    frameRemoved: true,
  },
  reload: { act: `location.reload();`, late: true, prompt: "replaced" },
  forged_arrival: {
    act: FORGE_ARRIVAL,
    prompt: "replaced",
    samePage: true,
  },
  forged_arrival_then_freeze: {
    act: FORGE_ARRIVAL,
    prompt: "replaced",
    samePage: true,
    freeze: true,
  },
  forged_host_signals: { act: FORGE_HOST_SIGNALS, prompt: "queued" },
  forged_host_signals_ordinary: {
    act: FORGE_HOST_SIGNALS,
    prompt: "queued",
    ordinary: true,
  },
};

const toolFor = (name) => `leave_${name}`;
const ELICIT_TOOL = "elicit_download";

/**
 * One case's app page. The first page asks for `first.txt` and acts on
 * `smoke/go`. A page the app loaded again calls a tool and asks for
 * `second.txt`, while the `/hold` image keeps its own `load` pending.
 */
function appPage({ act, late, holdLoad }, origin, elicitation = false) {
  const hold = `document.body.append(Object.assign(new Image(), { src: SERVER + "/hold" }));`;
  return `<h1>app</h1><script>
const again = location.search === "?again=1" || performance.getEntriesByType("navigation")[0]?.type === "reload";
const SERVER = "${origin}";
const send = (m) => parent.postMessage({ jsonrpc: "2.0", ...m }, "*");
if (${holdLoad ? "true" : "again"}) { ${hold} }
addEventListener("message", ({ data: m }) => {
  if (!m) return;
  if (m.id === 1 && m.result) {
    send({ method: "ui/notifications/initialized" });
    if (again) {
      send({ id: 2, method: "tools/call", params: { name: "ping", arguments: {} } });
    } else {
      ${downloadRequest(3, "first")}
    }
  } else if (again && m.id === 2 && m.result) {
    ${downloadRequest(4, "second")}
  } else if (m.method === "smoke/go") {
    ${late ? `addEventListener("beforeunload", () => { ${downloadRequest(5, "late")} });` : ""}
    ${act}
  }
});
send({ id: 1, method: "ui/initialize", params: { protocolVersion: "2026-01-26", appInfo: { name: "smoke", version: "1" }, appCapabilities: ${elicitation ? "{ elicitation: {} }" : "{}"} } });
</script>`;
}

/**
 * The MCP server (`/mcp`), and the image a page can hold its `load` on
 * (`/hold`, answered when {@link releaseHeld} is called).
 */
function createAppServer(origin) {
  let pings = 0;
  let held = [];
  let answerElicitation = null;
  const resource = (uri, { text, ordinary }) => ({
    uri,
    mimeType: "text/html;profile=mcp-app",
    text,
    _meta: {
      ui: {
        ...(ordinary ? {} : { domain: "app.example.com" }),
        csp: { resourceDomains: [origin] },
      },
    },
  });
  const uriFor = (tool) => `ui://smoke/${tool}`;
  const inputSchema = { type: "object" };
  const tools = [
    { name: "ping", inputSchema },
    { name: ELICIT_TOOL, inputSchema },
  ];
  const pages = new Map([
    [
      uriFor(ELICIT_TOOL),
      { text: appPage({ act: `location.href = "/gone";` }, origin, true) },
    ],
  ]);
  for (const [name, spec] of Object.entries(CASES)) {
    const uri = uriFor(toolFor(name));
    tools.push({
      name: toolFor(name),
      inputSchema,
      _meta: { ui: { resourceUri: uri } },
    });
    pages.set(uri, { text: appPage(spec, origin), ordinary: spec.ordinary });
  }
  const text = (value) => ({ content: [{ type: "text", text: value }] });
  const results = {
    initialize: ({ protocolVersion }) => ({
      protocolVersion,
      capabilities: {
        tools: {},
        resources: {},
        extensions: { "io.modelcontextprotocol/ui": { elicitation: {} } },
      },
      serverInfo: { name: "app-page-departure", version: "1.0.0" },
    }),
    ping: () => ({}),
    "tools/list": () => ({ tools }),
    "tools/call": ({ name }) => {
      if (name === "ping") pings += 1;
      return text("ok");
    },
    "resources/list": () => ({
      resources: [...pages.keys()].map((uri) => ({ uri, name: uri })),
    }),
    "resources/templates/list": () => ({ resourceTemplates: [] }),
    "resources/read": ({ uri }) => ({
      contents: [resource(uri, pages.get(uri))],
    }),
  };

  /** Answer the elicitation tool: ask, wait for the reply, then finish. */
  async function elicit(id, res) {
    res.writeHead(200, { "Content-Type": "text/event-stream" });
    const event = (message) =>
      res.write(`event: message\ndata: ${JSON.stringify(message)}\n\n`);
    event({
      jsonrpc: "2.0",
      id: "elicit-1",
      method: "elicitation/create",
      params: {
        message: "Choose",
        requestedSchema: {
          type: "object",
          properties: { choice: { type: "string" } },
        },
        _meta: { ui: { resourceUri: uriFor(ELICIT_TOOL) } },
      },
    });
    await new Promise((resolve) => (answerElicitation = resolve));
    event({ jsonrpc: "2.0", id, result: text("answered") });
    res.end();
  }

  async function handler(req, res) {
    if (req.url === "/hold") {
      held.push(res);
      return;
    }
    if (req.method !== "POST") {
      res.writeHead(405).end();
      return;
    }
    let body = "";
    for await (const chunk of req) body += chunk;
    const { id, method, params } = JSON.parse(body);
    if (id === undefined || method === undefined) {
      if (method === undefined) answerElicitation?.();
      res.writeHead(202).end();
      return;
    }
    if (method === "tools/call" && params.name === ELICIT_TOOL) {
      await elicit(id, res);
      return;
    }
    const result = results[method]?.(params);
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(
      JSON.stringify(
        result
          ? { jsonrpc: "2.0", id, result }
          : { jsonrpc: "2.0", id, error: { code: -32601, message: method } },
      ),
    );
  }

  return {
    handler,
    /** How often a page called the `ping` tool since the last time asked. */
    takePings() {
      const count = pings;
      pings = 0;
      return count;
    },
    releaseHeld() {
      for (const res of held) res.writeHead(404).end();
      held = [];
    },
  };
}

/**
 * Runs in the Inspector page. Resolves once the prompt for `second.txt` is
 * shown, with how long no prompt was shown before it. If that is under
 * `swapMs`, its Download button has been clicked in the same moment, as a click
 * aimed at the first prompt would. With `freezeMs`, the page is blocked for that
 * long first, and the click comes after whatever timers came due meanwhile.
 */
function clickIfSwapped({ swapMs, freezeMs, timeout }) {
  let goneAt = null;
  return new Promise((resolve, reject) => {
    const observer = new MutationObserver(() => {
      const dialog = document.querySelector('[role="dialog"]');
      if (!dialog) {
        goneAt ??= performance.now();
        return;
      }
      if (!dialog.textContent.includes("second.txt")) {
        goneAt = null;
        return;
      }
      observer.disconnect();
      const gap = goneAt === null ? 0 : performance.now() - goneAt;
      const click = () => {
        if (gap < swapMs) {
          [...dialog.querySelectorAll("button")]
            .find((button) => button.textContent === "Download")
            .click();
        }
        resolve(Math.round(gap));
      };
      if (!freezeMs) {
        click();
        return;
      }
      const until = performance.now() + freezeMs;
      while (performance.now() < until);
      // Not 0: Chromium runs a timer without a delay ahead of ones overdue, and
      // the click would then miss a hold that ended during the freeze.
      setTimeout(click, 10);
    });
    observer.observe(document.body, { childList: true, subtree: true });
    setTimeout(
      () => reject(new Error("no prompt for second.txt was shown")),
      timeout,
    );
  });
}

/**
 * Drive every case. `listen(handler)` starts an HTTP listener and resolves with
 * its origin; the caller owns its shutdown. Throws on the first failure.
 */
export async function runAppPageDepartureCases({
  browser,
  engine,
  baseUrl,
  token,
  listen,
  log,
}) {
  let app = null;
  const origin = await listen((req, res) => app.handler(req, res));
  app = createAppServer(origin);
  const mcpUrl = `${origin}/mcp`;

  /** Run `drive` on a fresh page, with the pieces every case needs. */
  async function withPage(drive) {
    const context = await browser.newContext({ acceptDownloads: true });
    const page = await context.newPage();
    const saved = [];
    page.on("download", (d) => saved.push(d));
    const dialog = page.getByRole("dialog", { name: "Download from MCP App" });
    const promptFor = (name) =>
      dialog
        .getByText(`${name}.txt`)
        .waitFor({ state: "visible", timeout: BROWSER_TIMEOUTS.roundTrip });
    /** Post the app its cue through the relay, as a host message. */
    const go = (frame) =>
      page.locator(frame).evaluate((f) => {
        f.contentWindow.postMessage(
          { method: "smoke/go" },
          new URL(f.src).origin,
        );
      });
    const dismissed = () =>
      dialog
        .waitFor({ state: "detached", timeout: BROWSER_TIMEOUTS.nested })
        .catch(() => {
          throw new Error("the prompt of a page that is gone stayed open");
        });
    const approve = async (name) => {
      // Awaited together: a click that fails would otherwise leave the download
      // wait to reject unhandled, which ends this process without stopping the
      // web server, and anything piping its output then waits forever.
      const timeout = BROWSER_TIMEOUTS.roundTrip;
      const [download] = await Promise.all([
        page.waitForEvent("download", { timeout }),
        dialog
          .getByRole("button", { name: "Download", exact: true })
          .click({ timeout }),
      ]);
      const content = await readFile(await download.path(), "utf8");
      if (content !== name) {
        throw new Error(`the download held "${content}", expected "${name}"`);
      }
    };
    try {
      await drive({ page, dialog, saved, promptFor, go, dismissed, approve });
    } finally {
      app.releaseHeld();
      await context.close();
    }
  }

  /** Run one case and return what became of the prompt. */
  async function runCase(name, spec) {
    let outcome = spec.prompt;
    await withPage(async (t) => {
      await driveAppFlow({
        page: t.page,
        url: buildAppDeepLink({
          baseUrl,
          mcpUrl,
          token,
          appTool: toolFor(name),
        }),
      });
      await t.promptFor("first");
      const frame = '[data-testid="apps-form"] iframe';

      if (spec.prompt === "queued") {
        await t.page.evaluate(() => {
          window.smokeSignals = [];
          addEventListener("message", ({ data }) => {
            if (
              data &&
              typeof data === "object" &&
              "mcpInspectorSandbox" in data
            )
              window.smokeSignals.push(String(data.mcpInspectorSandbox));
          });
        });
        await t.go(frame);
        await delay(STAYS_OPEN_MS);
        const relayed = await t.page.evaluate(() => window.smokeSignals);
        if (relayed.length > 0) {
          throw new Error(`the host was sent the app's ${relayed.join(", ")}`);
        }
        // The click aimed at the first prompt gets the first file, and the app
        // is still connected: its second request is asked about next.
        await t.approve("first");
        await t.promptFor("second");
        return;
      }

      const swapped =
        spec.prompt === "replaced"
          ? t.page.evaluate(clickIfSwapped, {
              swapMs: SWAP_MS,
              freezeMs: spec.freeze ? FREEZE_MS : 0,
              timeout: BROWSER_TIMEOUTS.roundTrip,
            })
          : null;
      // Reported by the `await` below, unless an earlier step fails first.
      swapped?.catch(() => {});
      await t.go(frame);

      if (spec.prompt === "stays") {
        await delay(STAYS_OPEN_MS);
        if (engine === "webkit" && spec.webkit === "either") {
          const open = await t.dialog.isVisible();
          outcome = open ? "stays" : "dismissed (accepted on webkit)";
          return;
        }
        if (!(await t.dialog.isVisible())) {
          throw new Error("the prompt was dismissed though its page is live");
        }
        await t.approve("first");
        return;
      }

      if (spec.prompt === "replaced") {
        // The next page's own prompt, with its `load` still held.
        const gap = await swapped;
        await delay(STAYS_OPEN_MS);
        if (t.saved.length > 0 || !(await t.dialog.isVisible())) {
          throw new Error(
            `a click ${gap} ms after the first prompt went approved the second`,
          );
        }
        outcome =
          gap < SWAP_MS
            ? `replaced, not approved by a click ${spec.freeze ? "after a freeze" : "at once"}`
            : `replaced (${gap} ms later, so not clicked)`;
        await t.promptFor("second");
        if (!spec.samePage && app.takePings() !== 1) {
          throw new Error("the reloaded app could not call a tool");
        }
        app.releaseHeld();
        await delay(STAYS_OPEN_MS);
        if (!(await t.dialog.isVisible())) {
          throw new Error("the next page's own prompt was dismissed");
        }
        await t.approve("second");
        // Nothing the old page asked for is queued behind it.
        await t.dismissed();
        return;
      }

      await t.dismissed();
      // A request made while leaving may prompt briefly; it must not remain.
      await delay(STAYS_OPEN_MS);
      if (await t.dialog.isVisible()) {
        throw new Error("a prompt was left open for a page that is gone");
      }
      if (t.saved.length > 0) throw new Error("a file was saved unasked");
      const frames = await t.page.frameLocator(frame).locator("iframe").count();
      if (frames !== (spec.frameRemoved ? 0 : 1)) {
        throw new Error(`the proxy holds ${frames} app frame(s) afterwards`);
      }
    });
    return outcome;
  }

  for (const [name, spec] of Object.entries(CASES)) {
    let outcome;
    const label = `${spec.ordinary ? "ordinary" : "dedicated-origin"} app, ${name}`;
    try {
      outcome = await runCase(name, spec);
    } catch (err) {
      throw new Error(`${label}: ${err.message}`, {
        cause: err,
      });
    }
    log(`${label}: prompt ${outcome}`);
  }

  // The same, for an app shown to answer an elicitation: its bridge comes from
  // a factory of its own.
  await withPage(async (t) => {
    await connectViaDeepLink({
      page: t.page,
      url: buildConnectDeepLink({ baseUrl, mcpUrl, token }),
    });
    await t.page.locator('label[for$="-Tools"]').first().click();
    await t.page
      .getByRole("button", { name: ELICIT_TOOL, exact: true })
      .click();
    await t.page.getByRole("button", { name: /execute tool/i }).click();
    await t.promptFor("first");
    await t.go('[data-testid="app-elicitation"] iframe');
    await t.dismissed();
    if (
      (await t.page.locator('[data-testid="app-elicitation"]').count()) !== 1
    ) {
      throw new Error("the elicitation itself was dropped with the prompt");
    }
  }).catch((err) => {
    throw new Error(`app in an elicitation: ${err.message}`, { cause: err });
  });
  log("app in an elicitation: prompt dismissed, elicitation kept");
}
