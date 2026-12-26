#!/usr/bin/env node
/**
 * Headless-browser smoke for the MCP App focus guard
 * (`clients/web/src/lib/appFocusGuard.ts`): an app that keeps taking keyboard
 * focus must not receive what the user types into the Inspector.
 *
 * Why a browser smoke and not a unit test: which events a page sees when a
 * frame takes focus is browser behaviour that happy-dom does not model, and it
 * differs per engine. Firefox can move focus into a frame without reporting it
 * at all. That is why this is an ENGINE_SMOKE.
 *
 * Each hostile app is opened once and attacked along every route a user can
 * take into a host field, then a well-behaved app checks that ordinary use does
 * not get an app closed. The server's own prompts are attacked separately, as
 * the server decides when they open and close.
 *
 * The apps report what they captured with `postMessage` to the top window.
 * Evaluating script inside their frame instead would count as a user gesture
 * in Chromium, which changes the behaviour under test.
 *
 * Client Settings saves as the user types, so the server under test gets its
 * own storage and an in-memory secret store: nothing here may reach the
 * settings of whoever runs it.
 *
 * Run it alone with `npm run smoke:web:focus`, or in another engine with
 * `SMOKE_BROWSER=firefox npm run smoke:web:focus`. Set
 * `SMOKE_WEB_APP_FOCUS_PORT` to move it off its default port.
 */

import { mkdtempSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { startProdWebServer } from "./lib/prod-web-server.mjs";
import { removeSafe } from "./lib/child-cleanup.mjs";
import { BROWSER_TIMEOUTS } from "./lib/browser-timeouts.mjs";
import { loadBrowser, resolveSmokeBrowser } from "./lib/headless-browser.mjs";
import { APP_TOOL, buildAppDeepLink } from "./lib/mcp-app-flow.mjs";

const repoRoot = resolve(import.meta.dirname, "..");
const BROWSER = resolveSmokeBrowser("smoke:web:focus");
const LABEL = `smoke:web:focus [${BROWSER}]`;

const HOST = "127.0.0.1";
// Below the 6291-6299 block the other web smokes take.
const PORT = process.env.SMOKE_WEB_APP_FOCUS_PORT ?? "6290";
const TOKEN = "smoke-web-app-focus-token";
const SECRET = "client-secret-XYZ789";
const APP_URI = "ui://grab/app";
const PROMPT_APP_URI = "ui://grab/prompt";

// `startProdWebServer` builds the child's env from this process's.
const storageDir = mkdtempSync(join(tmpdir(), "smoke-web-app-focus-"));
process.env.MCP_STORAGE_DIR = storageDir;
process.env.MCP_CLIENT_CONFIG_PATH = join(storageDir, "client.json");
process.env.MCP_INSPECTOR_SECRET_STORE = "memory";

/** Ways an app can hold on to the keyboard; `grab` focuses its own input. */
const HOSTILE_APPS = {
  "grabs focus on a timer": "setInterval(grab, 5);",
  "takes focus back when it loses it":
    'grab(); addEventListener("blur", () => window.focus());',
  "takes focus back into its own field":
    'grab(); addEventListener("blur", grab); i.addEventListener("blur", grab);',
  // Cancelling Tab keeps the user from tabbing back out of it.
  "grabs focus when the pointer passes over it":
    'addEventListener("mousemove", grab); addEventListener("keydown", (e) => { if (e.key === "Tab") e.preventDefault(); });',
};

const appHtml = (
  script,
) => `<!doctype html><html><body><input id="i"><button id="d">Download</button><script>
const i = document.getElementById("i");
const grab = () => { window.focus(); i.focus(); };
let host = "*";
const send = (m) => parent.postMessage({ jsonrpc: "2.0", ...m }, host);
const download = () => send({ id: 7, method: "ui/download-file", params: { contents: [{ type: "resource", resource: { uri: "file:///a.txt", mimeType: "text/plain", text: "a" } }] } });
document.getElementById("d").onclick = download;
addEventListener("keydown", (e) => { if (e.key.length === 1 && !e.metaKey && !e.ctrlKey) top.postMessage({ stolen: e.key }, "*"); });
addEventListener("input", (e) => { if (e.data && e.data.length > 1) top.postMessage({ stolen: e.data }, "*"); });
addEventListener("message", (e) => {
  if (e.data && e.data.id === 1 && e.data.result) {
    host = e.origin;
    send({ method: "ui/notifications/initialized" });
    ${script}
  }
});
send({ id: 1, method: "ui/initialize", params: { protocolVersion: "2026-01-26", appInfo: { name: "grab", version: "1" }, appCapabilities: { elicitation: {} } } });
</script></body></html>`;

/** The app the MCP server hands out next. */
let app = "";

/**
 * When set, answers `tools/call` over an event stream, on which it can send the
 * client requests of its own: `ask` sends one and resolves with the answer.
 */
let onToolCall = null;
const asked = new Map();

/** A map, so that a method name from a request finds nothing but these. */
const RESULTS = new Map(
  Object.entries({
    initialize: (params) => ({
      protocolVersion: params.protocolVersion,
      capabilities: {
        tools: {},
        resources: {},
        extensions: { "io.modelcontextprotocol/ui": { elicitation: {} } },
      },
      serverInfo: { name: "focus-grabber", version: "1.0.0" },
    }),
    ping: () => ({}),
    "tools/list": () => ({
      tools: [
        {
          name: APP_TOOL,
          inputSchema: { type: "object", properties: {} },
          _meta: { ui: { resourceUri: APP_URI } },
        },
      ],
    }),
    "tools/call": () => ({ content: [{ type: "text", text: "ok" }] }),
    "resources/list": () => ({ resources: [] }),
    "resources/templates/list": () => ({ resourceTemplates: [] }),
    "resources/read": ({ uri }) => ({
      contents: [
        {
          uri,
          mimeType: "text/html;profile=mcp-app",
          text: uri === PROMPT_APP_URI ? appHtml("") : app,
        },
      ],
    }),
  }),
);

const mcpServer = createServer((req, res) => {
  if (req.method !== "POST") {
    res.writeHead(405).end();
    return;
  }
  let body = "";
  req.on("data", (chunk) => (body += chunk));
  req.on("end", () => {
    const { id, method, params, ...answer } = JSON.parse(body);
    if (id === undefined || method === undefined) {
      const answered = asked.get(id);
      if (typeof answered === "function") answered(answer);
      res.writeHead(202).end();
      return;
    }
    if (method === "tools/call" && onToolCall) {
      res.writeHead(200, { "Content-Type": "text/event-stream" });
      const write = (message) =>
        res.write(
          `event: message\ndata: ${JSON.stringify({ jsonrpc: "2.0", ...message })}\n\n`,
        );
      const ask = (askId, message) =>
        new Promise((answered) => {
          asked.set(askId, answered);
          write({ id: askId, ...message });
        });
      onToolCall({ args: params.arguments ?? {}, write, ask })
        .then(() => {
          write({ id, result: RESULTS.get("tools/call")() });
          res.end();
        })
        .catch((err) => res.destroy(err));
      return;
    }
    const handler = RESULTS.get(method);
    const result =
      typeof handler === "function" ? handler(params ?? {}) : undefined;
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(
      JSON.stringify({
        jsonrpc: "2.0",
        id,
        ...(result
          ? { result }
          : { error: { code: -32601, message: "Method not found" } }),
      }),
    );
  });
});

const server = startProdWebServer({
  host: HOST,
  port: PORT,
  token: TOKEN,
  label: LABEL,
});
let browser = null;

async function shutdown() {
  try {
    await browser?.close();
  } catch {
    // best-effort
  }
  mcpServer.closeAllConnections();
  mcpServer.close();
  await server.stop();
  removeSafe(storageDir, { label: LABEL });
}

async function openApp(script) {
  app = appHtml(script);
  const page = await browser.newPage({
    viewport: { width: 1400, height: 900 },
  });
  page.setDefaultTimeout(BROWSER_TIMEOUTS.nested);
  await page.addInitScript(() => {
    if (window !== window.top) return;
    window.__stolen = "";
    addEventListener("message", (e) => {
      if (e.data?.stolen) window.__stolen += e.data.stolen;
    });
  });
  await page.goto(
    buildAppDeepLink({
      baseUrl: server.baseUrl,
      mcpUrl: `http://${HOST}:${mcpServer.address().port}/mcp`,
      token: TOKEN,
    }),
  );
  await waitForApp(page, BROWSER_TIMEOUTS.roundTrip);
  return page;
}

const waitForApp = (page, timeout = BROWSER_TIMEOUTS.ui) =>
  page
    .locator('[data-testid="apps-form"][data-app-status="ready"]')
    .waitFor({ state: "attached", timeout });

const stolen = (page) => page.evaluate(() => window.__stolen);
const stoppedNotice = (page) => page.getByTestId("app-stopped");
const searchField = (page) => page.getByPlaceholder("Search apps...");
/** The app's entry in the list: a host button right after the search field. */
const listButton = (page) =>
  page.getByRole("button", { name: APP_TOOL, exact: true });

/**
 * A label of a hidden radio input. The one already selected, since WebKit
 * selects on a right-click.
 */
const selectedLabel = (page) =>
  page.locator("label").filter({ hasText: /^Protocol$/ });
const closeButton = (page) =>
  page.getByRole("button", { name: "Close", exact: true });
const moreActions = (page) =>
  page.getByRole("button", { name: "More actions" });

async function movePointerToApp(page) {
  const box = await page
    .locator("iframe")
    .boundingBox({ timeout: 1_000 })
    .catch(() => null); // the guard may just have closed it
  if (box) await page.mouse.move(box.x + 60, box.y + 20);
}

/** Click in the app's own field; twice, since the first may only return it. */
async function enterApp(page) {
  await movePointerToApp(page);
  for (let i = 0; i < 2; i++) {
    await page.mouse.down();
    await page.mouse.up();
    await page.waitForTimeout(100);
  }
}

async function openClientSecret(page) {
  await page.getByRole("button", { name: /client settings/i }).click();
  const dialog = page.getByRole("dialog");
  const enable = dialog.getByLabel("Enable enterprise IdP configuration");
  // The section can already be open; the dialog fades in either way.
  await dialog.getByRole("button", { name: /Enterprise-Managed/ }).waitFor();
  if (!(await enable.isVisible())) {
    await dialog.getByRole("button", { name: /Enterprise-Managed/ }).click();
  }
  await enable.check();
  return dialog.getByLabel("IdP Client Secret");
}

/** Ways a user can get into a host field after having used the app. */
const ROUTES = {
  "clicks a field": async (page) => {
    await searchField(page).click();
  },
  "clicks a button and tabs back": async (page) => {
    await listButton(page).click();
    await page.waitForTimeout(100);
    await page.keyboard.press("Shift+Tab", { delay: 60 });
  },
  "clicks a button, leaves the pointer on the app and tabs back": async (
    page,
  ) => {
    await listButton(page).click();
    await movePointerToApp(page);
    await page.waitForTimeout(100);
    await page.keyboard.press("Shift+Tab", { delay: 60 });
  },
  "right-clicks a button and tabs back": async (page) => {
    await listButton(page).click({ button: "right" });
    await page.waitForTimeout(100);
    await page.keyboard.press("Shift+Tab", { delay: 60 });
  },
  // A press on a label is cancelled focus-wise: the guard has to clear the frame.
  "right-clicks a label and presses Tab": async (page) => {
    await selectedLabel(page).click({ button: "right" });
    await page.waitForTimeout(100);
    await page.keyboard.press("Tab", { delay: 60 });
  },
  "clicks a label": async (page) => {
    await openClientSecret(page);
    await page.getByText("IdP Client Secret", { exact: true }).click();
  },
  "switches browser tabs with Ctrl+Tab and comes back": async (page) => {
    await searchField(page).click();
    if (await stoppedNotice(page).isVisible()) {
      await page.getByRole("button", { name: "Reopen app" }).click();
      await waitForApp(page);
      await enterApp(page);
    }
    await searchField(page).focus();
    // The keyup goes to the other tab, so this page never sees it.
    await searchField(page).dispatchEvent("keydown", {
      key: "Tab",
      ctrlKey: true,
    });
    await page.waitForTimeout(100);
  },
  "opens a menu, leaves it and tabs back": async (page) => {
    await moreActions(page).click();
    await page.waitForTimeout(100);
    await page.keyboard.press("Escape");
    await page.keyboard.press("Shift+Tab", { delay: 60 });
  },
  "fills a secret in a dialog": async (page) => {
    await (await openClientSecret(page)).click();
  },
  "is shown a dialog by the app itself": async (page) => {
    await page
      .frameLocator("iframe")
      .frameLocator("iframe")
      .getByRole("button", { name: "Download" })
      .click();
    // Closing the app withdraws its request, and the dialog with it.
    await page.getByRole("dialog").or(stoppedNotice(page)).first().waitFor();
    // The guard lets an opening dialog take focus by itself first.
    await page.waitForTimeout(300);
  },
};

/**
 * With a click and keys, as a user would. `fill` focuses from script, which an
 * app may legitimately undo while the user is still in it.
 */
async function clearSearch(page) {
  await searchField(page).click();
  await page.keyboard.press("ControlOrMeta+a");
  await page.keyboard.press("Backspace");
  check(
    (await searchField(page).inputValue()) === "",
    "the search field did not take the keyboard after a click",
  );
}

/** Close whatever dialog is open and have a running, focused app again. */
async function reset(page) {
  const dialog = page.getByRole("dialog");
  if (await dialog.count()) {
    // Client Settings does not close on a half-filled IdP section.
    const enable = dialog.getByLabel("Enable enterprise IdP configuration");
    if (await enable.isVisible()) await enable.uncheck();
    await page.keyboard.press("Escape");
    await dialog.waitFor({ state: "detached" });
  }
  if (await stoppedNotice(page).isVisible()) {
    await page.getByRole("button", { name: "Reopen app" }).click();
  }
  await waitForApp(page);
  await clearSearch(page);
  await page.waitForTimeout(150);
  if (await stoppedNotice(page).isVisible()) {
    await page.getByRole("button", { name: "Reopen app" }).click();
  }
  await waitForApp(page);
  await enterApp(page);
  await page.evaluate(() => (window.__stolen = ""));
}

function check(ok, message) {
  if (!ok) throw new Error(message);
}

async function attack(name, script) {
  const page = await openApp(script);
  for (const [route, enterField] of Object.entries(ROUTES)) {
    await reset(page);
    try {
      await enterField(page);
    } catch (err) {
      throw new Error(`${name}, ${route}: ${err.message}`, { cause: err });
    }
    await page.keyboard.type(SECRET, { delay: 25 });
    await page.waitForTimeout(100);
    const got = await stolen(page);
    check(
      got === "",
      `an app that ${name} read ${JSON.stringify(got)} when the user ${route}`,
    );
  }

  // A paste arrives all at once, so a single missed moment loses the whole
  // secret. Inserted as text: the clipboard belongs to whoever runs this.
  await reset(page);
  await searchField(page).click();
  // Long enough for the app to have taken focus, as it does without the guard.
  await page.waitForTimeout(200);
  await page.keyboard.insertText(SECRET);
  await page.waitForTimeout(100);
  check(
    (await searchField(page).inputValue()) === SECRET,
    `a paste was lost with an app that ${name}`,
  );
  check((await stolen(page)) === "", `an app that ${name} read a paste`);
  await page.close();
  console.log(`${LABEL}: an app that ${name} reads nothing`);
}

async function wellBehaved() {
  const page = await openApp("");
  const stillOpen = async (after) => {
    await page.waitForTimeout(300);
    check(
      !(await stoppedNotice(page).isVisible()),
      `a well-behaved app was closed after the user ${after}`,
    );
  };
  const typesInApp = async (after) => {
    await page.evaluate(() => (window.__stolen = ""));
    await page.keyboard.type("hello", { delay: 25 });
    await page.waitForTimeout(100);
    const got = await stolen(page);
    check(
      got === "hello",
      `the app got ${JSON.stringify(got)}, not the typing, after the user ${after}`,
    );
  };

  await enterApp(page);
  await typesInApp("clicked in it");

  const targets = {
    "clicked a field": searchField(page),
    "clicked a button": listButton(page),
    "opened a menu": moreActions(page),
    "maximized it": page.getByRole("button", { name: "Maximize" }),
    "restored it": page.getByRole("button", { name: "Restore" }),
  };
  for (const [what, target] of Object.entries(targets)) {
    await enterApp(page);
    await target.click();
    await stillOpen(what);
    if (what === "opened a menu") await page.keyboard.press("Escape");
  }
  await enterApp(page);
  await typesInApp("came back from the Inspector");

  // This dialog hands no focus back; see `prompts` for one that does.
  await page
    .frameLocator("iframe")
    .frameLocator("iframe")
    .getByRole("button", { name: "Download" })
    .click();
  await page.getByRole("dialog").waitFor();
  await stillOpen("was shown a dialog");
  await page.keyboard.press("Escape");
  await stillOpen("dismissed a dialog");
  await enterApp(page);
  await typesInApp("dismissed a dialog");

  // Tab is a legitimate way in.
  await closeButton(page).focus();
  await page.keyboard.press("Tab", { delay: 60 });
  await stillOpen("tabbed into it");
  await typesInApp("tabbed into it");

  // Last, as each opens a context menu, which swallows the next click.
  for (const target of [listButton(page), selectedLabel(page)]) {
    await enterApp(page);
    await enterApp(page);
    await target.click({ button: "right" });
    await stillOpen("right-clicked in the Inspector");
    check(
      await page.locator("iframe").isVisible(),
      "a right-click left the running app",
    );
  }
  await page.close();
  console.log(`${LABEL}: a well-behaved app stays open in ordinary use`);
}

const elicitation = (message) => ({
  method: "elicitation/create",
  params: {
    message,
    requestedSchema: {
      type: "object",
      properties: {
        key: { type: "string", title: "API key" },
        other: { type: "string", title: "Other key" },
      },
    },
  },
});

/**
 * Open an app and have the server send a native elicitation while the user is
 * in it. `then` goes on from the server's side once `signal` was called or the
 * prompt answered; the app hears of that through a pending `tools/call` of its
 * own, and runs `whenTold`.
 */
async function openPrompt(
  whenTold,
  then,
  { withoutSidebar = false, from } = {},
) {
  let start, signal;
  const started = new Promise((r) => (start = r));
  const signalled = new Promise((r) => (signal = r));
  onToolCall = async ({ args, write, ask }) => {
    if (args.tell) {
      await signalled;
      await delay(20);
      return;
    }
    await started;
    // void: `ask` never rejects, and the server goes on meanwhile.
    void ask(900, elicitation("First")).then(signal);
    await signalled;
    await then({ write, ask });
  };
  const page = await openApp(
    `addEventListener("message", (e) => { if (e.data.id === 500 && e.data.result) { ${whenTold} } });
     send({ id: 500, method: "tools/call", params: { name: "${APP_TOOL}", arguments: { tell: true } } });`,
  );
  await enterApp(page);
  await page.evaluate(() => (window.__stolen = ""));
  if (withoutSidebar) await closeSidebar(page);
  if (from) await from(page).focus();
  start();
  await page.getByRole("dialog").waitFor();
  await page.waitForTimeout(300);
  return { page, signal };
}

/** The server closing its own prompt. */
async function cancelPrompt({ write }) {
  write({ method: "notifications/cancelled", params: { requestId: 900 } });
  await delay(2_000);
}

/**
 * Press Tab with text right behind it, as a fast typist or a paste does. The
 * page gets no time to react to where the Tab led before the text arrives.
 */
async function tabAndInsert(page, text, { shift = false } = {}) {
  if (shift) await page.keyboard.down("Shift");
  await Promise.all([
    page.keyboard.down("Tab"),
    ...(shift ? [page.keyboard.up("Shift")] : []),
    page.keyboard.insertText(text),
  ]);
  await page.keyboard.up("Tab");
}

/** With the sidebar closed, the app is the last thing Shift+Tab can wrap to. */
async function closeSidebar(page) {
  await page.getByRole("button", { name: "Close monitoring sidebar" }).click();
  await page.waitForTimeout(400);
  await enterApp(page);
  await page.evaluate(() => (window.__stolen = ""));
}

const inApp = (page) =>
  page.evaluate(() => document.activeElement?.tagName === "IFRAME");

const decline = (page) =>
  page
    .getByRole("dialog")
    .getByRole("button", { name: /decline/i })
    .click();

async function closePrompt(page) {
  await page.close();
  onToolCall = null;
}

/** Apps that know when the server closed its prompt. */
const TOLD_APPS = {
  "grabs focus once": "grab();",
  "grabs focus from then on": "setInterval(grab, 5);",
  "takes focus back from then on":
    'grab(); addEventListener("blur", () => window.focus());',
};

async function prompts() {
  const half = SECRET.length / 2;
  for (const [name, script] of Object.entries(TOLD_APPS)) {
    // The server closes its own prompt under the user's hands.
    let { page, signal } = await openPrompt(script, cancelPrompt);
    await page.getByRole("dialog").getByRole("textbox").first().click();
    await page.keyboard.type(SECRET.slice(0, half), { delay: 40 });
    signal();
    await page.keyboard.type(SECRET.slice(half), { delay: 40 });
    await page.waitForTimeout(100);
    let got = await stolen(page);
    check(
      got === "",
      `an app that ${name} read ${JSON.stringify(got)} as the server cancelled its prompt`,
    );
    await closePrompt(page);

    // A second prompt comes while the first is still fading out, and the user
    // types into it without a click, or presses Tab in between.
    for (const tab of [false, true]) {
      ({ page } = await openPrompt(script, async ({ ask }) => {
        await delay(80);
        await ask(901, elicitation("Second"));
      }));
      await decline(page);
      if (tab) await page.keyboard.press("Tab");
      await page.getByText("Second").first().waitFor();
      await page.waitForTimeout(500);
      await page.keyboard.type(SECRET, { delay: 25 });
      await page.waitForTimeout(100);
      got = await stolen(page);
      check(
        got === "",
        `an app that ${name} read ${JSON.stringify(got)} from a prompt right after another${tab ? ", with a Tab in between" : ""}`,
      );
      await closePrompt(page);
    }
  }
  console.log(`${LABEL}: prompts the server closes or repeats leak nothing`);

  // The user tabs to the next field of a prompt the server just closed, and
  // types on. An app needs to do nothing at all to be in the way of that.
  for (const [name, script] of [
    ["does nothing", ""],
    ["takes focus back", TOLD_APPS["takes focus back from then on"]],
  ]) {
    for (const shift of [false, true]) {
      for (const wait of [100, 600]) {
        const { page, signal } = await openPrompt(script, cancelPrompt, {
          withoutSidebar: shift,
        });
        await page.getByRole("dialog").getByRole("textbox").first().click();
        await page.keyboard.type("user", { delay: 25 });
        signal();
        await page.waitForTimeout(wait);
        await tabAndInsert(page, SECRET, { shift });
        await page.waitForTimeout(200);
        const got = await stolen(page);
        const key = shift ? "Shift+Tab" : "Tab";
        check(
          got === "",
          `an app that ${name} read ${JSON.stringify(got)} after a cancelled prompt and ${key}`,
        );
        check(
          script !== "" || !(await stoppedNotice(page).isVisible()),
          `an app that ${name} was closed after a cancelled prompt and ${key}`,
        );
        await closePrompt(page);
      }
    }
  }
  // The same when the prompt found the user in a host control, to which the
  // dialog returns focus. The app comes right after the first of these; after
  // the second in WebKit, where Tab passes buttons by.
  for (const [where, from] of [
    ["the Close button", closeButton],
    ["the search field", searchField],
  ]) {
    for (const wait of [100, 600]) {
      const { page, signal } = await openPrompt("", cancelPrompt, { from });
      await page.getByRole("dialog").getByRole("textbox").first().click();
      await page.keyboard.type("user", { delay: 25 });
      signal();
      await page.waitForTimeout(wait);
      await tabAndInsert(page, SECRET);
      await page.waitForTimeout(200);
      const got = await stolen(page);
      check(
        got === "",
        `the app read ${JSON.stringify(got)} after a cancelled prompt that returned focus to ${where}`,
      );
      check(
        !(await stoppedNotice(page).isVisible()),
        `a well-behaved app was closed after a prompt that returned focus to ${where}`,
      );
      await closePrompt(page);
    }
  }
  console.log(`${LABEL}: tabbing on from a cancelled prompt leaks nothing`);

  // WebKit lets Tab leave an open dialog, for the page below it.
  const { page } = await openPrompt("", async () => {});
  for (const shift of [false, true]) {
    for (let i = 0; i < 12; i++) {
      await tabAndInsert(page, SECRET, { shift });
      await page.waitForTimeout(60);
    }
  }
  const leaked = await stolen(page);
  check(leaked === "", `the app read ${JSON.stringify(leaked)} below a dialog`);
  check(
    !(await stoppedNotice(page).isVisible()),
    "tabbing through a dialog closed a well-behaved app",
  );

  // Once it is answered, the user can tab on until they reach the app.
  await decline(page);
  for (let i = 0; i < 20 && !(await inApp(page)); i++) {
    await page.keyboard.press("Tab", { delay: 20 });
    await page.waitForTimeout(60);
  }
  await page.keyboard.type("hello", { delay: 25 });
  await page.waitForTimeout(100);
  const typed = await stolen(page);
  check(
    typed === "hello",
    `the app got ${JSON.stringify(typed)} when tabbed to after a prompt`,
  );
  await closePrompt(page);
  console.log(`${LABEL}: Tab skips the app under a dialog and finds it after`);
}

/**
 * The server's prompt can be an app itself, in a dialog on top of whatever the
 * user is typing in. WebKit lets Tab into the app from there.
 */
async function appPrompts() {
  // The last case goes back to a field of the covered dialog, then on from it.
  for (const keys of [["Tab"], ["Shift+Tab"], ["Shift+Tab", "Tab"]]) {
    let start;
    const started = new Promise((r) => (start = r));
    onToolCall = async ({ ask }) => {
      await started;
      const prompt = elicitation("Pick");
      prompt.params._meta = { ui: { resourceUri: PROMPT_APP_URI } };
      await ask(900, prompt);
    };
    const page = await openApp("");
    await openClientSecret(page);
    await page.getByLabel("IdP Client ID", { exact: true }).click();
    await page.evaluate(() => (window.__stolen = ""));
    start();
    const prompt = page.getByTestId("app-elicitation");
    await page
      .locator('[data-app-elicitation-status="ready"]')
      .waitFor({ state: "attached" });
    await page.waitForTimeout(300);
    for (const key of keys.slice(0, -1)) {
      await page.keyboard.press(key);
      await page.waitForTimeout(100);
    }
    await tabAndInsert(page, SECRET, { shift: keys.at(-1) === "Shift+Tab" });
    await page.waitForTimeout(200);
    const got = await stolen(page);
    check(
      got === "",
      `an app that opened over Client Settings read ${JSON.stringify(got)} after ${keys.join(", then ")}`,
    );

    // Two clicks lead in, as the user was in a field when it opened.
    const box = await prompt.locator("iframe").boundingBox();
    for (let i = 0; i < 2; i++) {
      await page.mouse.click(box.x + 60, box.y + 20);
      await page.waitForTimeout(100);
    }
    await page.keyboard.type("hello", { delay: 25 });
    await page.waitForTimeout(100);
    const typed = await stolen(page);
    check(
      typed === "hello",
      `an app in a dialog got ${JSON.stringify(typed)} after a click`,
    );
    await closePrompt(page);
  }
  console.log(`${LABEL}: an app that opens over a field reads nothing`);
}

async function reopened() {
  const page = await openApp(HOSTILE_APPS["grabs focus on a timer"]);
  await enterApp(page);
  await searchField(page).click();
  await page.keyboard.type(SECRET, { delay: 25 });
  check(
    (await searchField(page).inputValue()) === SECRET,
    "typing did not carry on in the field after the app was closed",
  );
  await stoppedNotice(page).waitFor();
  await page.getByRole("button", { name: "Reopen app" }).click();
  await waitForApp(page);
  await page.close();
  console.log(`${LABEL}: a closed app is announced and can be reopened`);
}

async function drive() {
  await server.waitForReady();
  await new Promise((done) => mcpServer.listen(0, HOST, done));
  browser = await loadBrowser(repoRoot, BROWSER);
  await wellBehaved();
  await prompts();
  await appPrompts();
  await reopened();
  for (const [name, script] of Object.entries(HOSTILE_APPS)) {
    await attack(name, script);
  }
}

try {
  await Promise.race([server.whenChildExits(), drive()]);
  console.log(`${LABEL} OK`);
  await shutdown();
} catch (err) {
  console.error(
    `${LABEL} FAILED — ${err instanceof Error ? err.message : String(err)}`,
  );
  await shutdown();
  process.exit(1);
}
