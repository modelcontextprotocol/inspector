/**
 * The dedicated-origin half of `smoke:web:sandbox`: an MCP App that declares
 * `_meta.ui.domain`, driven through the real Inspector UI, loses its page while
 * its download confirmation is open.
 *
 * An ordinary (`srcdoc`) app that leaves its document has its frame removed. A
 * dedicated-origin app may reload itself and carry on, so there the frame stays
 * and the sandbox proxy only tells the host that the page is gone. The host
 * must then dismiss what that page left pending, and must NOT dismiss what the
 * next page asks for. Which event an engine fires when a page goes away, and in
 * what order, is the whole question, so this belongs in a browser.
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

const REPLACED = "<h1>replaced</h1>";

/**
 * What the app does while its prompt is open, and what must become of the
 * prompt. `late` makes the page ask for one more download as it leaves;
 * `holdLoad` keeps the page's own `load` pending while it acts.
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
};

const toolFor = (name) => `leave_${name}`;
const ELICIT_TOOL = "elicit_download";

/** A `ui/download-file` request for one text file named after its content. */
const downloadRequest = (id, name) =>
  `send({ id: ${id}, method: "ui/download-file", params: { contents: [{ type: "resource", resource: { uri: "file:///${name}.txt", mimeType: "text/plain", text: "${name}" } }] } });`;

/**
 * One case's app page. The first page asks for `first.txt` and acts on
 * `smoke/go`. A page the app loaded again calls a tool and asks for
 * `second.txt`, while the `/hold` image keeps its own `load` pending.
 */
function appPage({ act, late, holdLoad }, origin, elicitation = false) {
  const hold = `document.body.append(Object.assign(new Image(), { src: SERVER + "/hold" }));`;
  return `<h1>app</h1><script>
const again = location.search === "?again=1" || performance.getEntriesByType("navigation")[0].type === "reload";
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
  const resource = (uri, text) => ({
    uri,
    mimeType: "text/html;profile=mcp-app",
    text,
    _meta: {
      ui: { domain: "app.example.com", csp: { resourceDomains: [origin] } },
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
      appPage({ act: `location.href = "/gone";` }, origin, true),
    ],
  ]);
  for (const [name, spec] of Object.entries(CASES)) {
    const uri = uriFor(toolFor(name));
    tools.push({
      name: toolFor(name),
      inputSchema,
      _meta: { ui: { resourceUri: uri } },
    });
    pages.set(uri, appPage(spec, origin));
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
      const saving = page.waitForEvent("download", {
        timeout: BROWSER_TIMEOUTS.roundTrip,
      });
      await dialog
        .getByRole("button", { name: "Download", exact: true })
        .click();
      const content = await readFile(await (await saving).path(), "utf8");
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
        await t.promptFor("second");
        if (app.takePings() !== 1) {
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
    try {
      outcome = await runCase(name, spec);
    } catch (err) {
      throw new Error(`dedicated-origin app, ${name}: ${err.message}`, {
        cause: err,
      });
    }
    log(`dedicated-origin app, ${name}: prompt ${outcome}`);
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
