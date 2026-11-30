/**
 * Hono production server. Export startHonoServer(config) for in-process use by
 * the runner. The server is started programmatically via `runWeb` (in
 * `run-web.ts`), which is the bundled `build/index.js` entry the `mcp-inspector`
 * bin invokes — there is no separate standalone server entry.
 */

import { readFileSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { randomBytes } from "node:crypto";
import { createServer as createHttpsServer } from "node:https";
import { serve } from "@hono/node-server";
import { serveStatic } from "@hono/node-server/serve-static";
import { Hono } from "hono";
import type { Context } from "hono";
import { createRemoteApp } from "../../../core/mcp/remote/node/server.ts";
import { WEBHOOK_RECEIVER_PATH } from "../../../core/mcp/remote/constants.ts";
import { createSandboxController } from "./sandbox-controller.js";
import {
  createAppOriginController,
  appDocumentEmbedders,
} from "./app-origin-controller.js";
import { injectAuthToken } from "./inject-auth-token.js";
import { HEALTH_PATH, healthResponse } from "./health.js";
import { hostAllowListMiddleware } from "./host-allow-list.js";
import type { WebServerConfig } from "./web-server-config.js";
import { getSecretStorageInfo } from "../../../core/auth/node/secret-store-selection.ts";
import {
  webServerConfigToInitialPayload,
  printServerBanner,
  openBrowser,
  portInUseMessage,
} from "./web-server-config.js";
import type { WebServerHandle } from "./types.js";

export type { WebServerHandle };

/**
 * Whether a request path belongs to the API namespace the SPA fallback must
 * not answer: `/api` exactly, or anything under `/api/`. A bare
 * `startsWith("/api")` also swallowed `/apixyz` (#2827).
 */
export function isApiPath(path: string): boolean {
  return path === "/api" || path.startsWith("/api/");
}

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);

/**
 * Start the Hono production server in-process. Returns a handle that closes sandbox then HTTP server.
 * Caller owns SIGINT/SIGTERM; do not register signal handlers here.
 */
export async function startHonoServer(
  config: WebServerConfig,
): Promise<WebServerHandle> {
  const sandboxController = createSandboxController({
    port: config.sandboxPort,
    host: config.sandboxHost,
    allowedOrigins: config.allowedOrigins,
    publicUrl: config.sandboxPublicUrl,
    allowedHosts: config.allowedHosts,
  });
  await sandboxController.start();
  // The dedicated origin apps declaring `_meta.ui.domain` are served from
  // (#2056). Started after the sandbox because its `frame-ancestors` names the
  // sandbox proxy's origin — the proxy is what embeds the app frame.
  const appOriginController = createAppOriginController({
    port: config.appOriginPort,
    host: config.sandboxHost,
    publicOrigin: config.appOriginPublicOrigin,
    embedderOrigins: appDocumentEmbedders(
      sandboxController.getUrl(),
      config.allowedOrigins,
    ),
  });
  await appOriginController.start();

  const resolvedAuthToken =
    config.authToken ||
    (config.dangerouslyOmitAuth ? "" : randomBytes(32).toString("hex"));

  const rootPath = config.staticRoot ?? __dirname;
  // Resolve the secret store before the API is built so the descriptor the
  // browser reads (`/api/config`) and the one the banner prints come from the
  // same resolution — the selection is cached, so this is also the only place
  // the keychain probe actually runs.
  const secretStorage = await getSecretStorageInfo();

  const {
    app: apiApp,
    close: closeApi,
    webhookReceiverApp,
  } = createRemoteApp({
    authToken: config.dangerouslyOmitAuth ? undefined : resolvedAuthToken,
    dangerouslyOmitAuth: config.dangerouslyOmitAuth,
    storageDir: config.storageDir,
    mcpConfigPath: config.mcpConfigPath,
    writable: config.writable,
    initialServers: config.initialServers ?? undefined,
    allowedOrigins: config.allowedOrigins,
    sandboxUrl: sandboxController.getUrl() ?? undefined,
    publishAppDocument: (doc) => appOriginController.publish(doc),
    logger: config.logger,
    initialConfig: webServerConfigToInitialPayload(config, secretStorage),
    // The startup value above is what the banner printed; the route
    // re-resolves per request, because the first write under a newly-set
    // passphrase encrypts a pre-existing plaintext file and a captured
    // descriptor would keep reporting the old state until a restart.
    secretStorageResolver: getSecretStorageInfo,
    webhookReceiverUrl: config.webhookReceiverUrl,
  });

  const app = new Hono();
  // Unauthenticated liveness/readiness probe (#2438). Outside `/api/*`, so the
  // auth middleware never sees it, and registered ahead of the static and SPA
  // fallbacks below so it is not answered with index.html. See health.ts for
  // what it does and does not disclose. Hono serves HEAD from this GET route.
  app.get(HEALTH_PATH, (c) => healthResponse(c.req.method));

  // The Events webhook receiver (#3064). Ahead of the Host allow-list for the
  // reason `/healthz` is: its caller is an MCP server reaching it through the
  // user's tunnel, which forwards the tunnel's own public `Host`. The
  // Standard Webhooks signature is this route's trust boundary, and an
  // unsigned request is refused with no detail. See webhookReceiver.ts.
  if (webhookReceiverApp) {
    app.post(WEBHOOK_RECEIVER_PATH, (c) => webhookReceiverApp.fetch(c.req.raw));
  }

  // Refuse a request addressed to a `Host` that is not ours before anything
  // below can answer it — `/`, the SPA fallback (both carry the API token),
  // static assets and `/api/*` alike. Registered after the health route, which
  // returns without calling `next()` and so stays reachable to a probe under
  // any name; it discloses nothing. See host-allow-list.ts for the rules.
  app.use(
    "*",
    hostAllowListMiddleware({
      bindHost: config.hostname,
      allowedOrigins: config.allowedOrigins,
      extraHosts: config.allowedHosts,
    }),
  );

  app.use("/api/*", async (c) => {
    return apiApp.fetch(c.req.raw);
  });

  // Serve index.html with the API token injected so a reload at any bare URL
  // (no `?MCP_INSPECTOR_API_TOKEN=…`) still authenticates against /api/*.
  // No-op when auth is dangerously omitted (empty token). The dev Vite plugin
  // applies the same injection via `transformIndexHtml`. `Cache-Control:
  // no-store` keeps a browser/proxy from serving a page that carries a stale
  // token after a server restart regenerates it (randomBytes per start).
  const serveIndexHtml = (c: Context) => {
    const indexPath = join(rootPath, "index.html");
    const html = readFileSync(indexPath, "utf-8");
    c.header("Cache-Control", "no-store");
    return c.html(injectAuthToken(html, resolvedAuthToken));
  };

  app.get("/", async (c) => {
    try {
      return serveIndexHtml(c);
    } catch (error) {
      console.error("Error serving index.html:", error);
      return c.notFound();
    }
  });

  // Real static assets (paths with a file extension). Missing files fall
  // through to the SPA fallback below via `next()`.
  app.use("/*", serveStatic({ root: rootPath }));

  // SPA deep-link fallback: any non-/api route that didn't resolve to a static
  // asset (e.g. `/oauth/callback`, the OAuth landing URL) serves the *injected*
  // index.html — not the raw file — so bookmarks and hand-typed reloads at
  // those paths get the token global too, matching the `/` route.
  app.get("*", async (c) => {
    // `/api` itself or anything under `/api/` — never a sibling such as
    // `/apixyz`, which is an ordinary deep link and gets the SPA (#2827).
    if (isApiPath(c.req.path)) {
      return c.notFound();
    }
    try {
      return serveIndexHtml(c);
    } catch (error) {
      console.error("Error serving index.html:", error);
      return c.notFound();
    }
  });

  const httpServer = serve(
    {
      fetch: app.fetch,
      port: config.port,
      hostname: config.hostname,
      // https only when both TLS paths were set (#2446); otherwise
      // @hono/node-server's default plain `http.createServer`.
      ...(config.tls
        ? { createServer: createHttpsServer, serverOptions: config.tls }
        : {}),
    },
    (info) => {
      const sandboxUrl = sandboxController.getUrl();
      const url = printServerBanner(
        config,
        info.port,
        resolvedAuthToken,
        sandboxUrl ?? undefined,
        secretStorage,
      );
      if (config.autoOpen) {
        // Never a bare `open(url)`: this callback is synchronous, so a
        // rejection would escape it. See openBrowser.
        openBrowser(url);
      }
    },
  );

  httpServer.on("error", (err: Error) => {
    if (err.message.includes("EADDRINUSE")) {
      console.error(portInUseMessage(config));
      process.exit(1);
    } else {
      throw err;
    }
  });

  return {
    async close(): Promise<void> {
      await closeApi();
      await sandboxController.close();
      await appOriginController.close();
      if ("closeAllConnections" in httpServer) {
        httpServer.closeAllConnections();
      }
      await new Promise<void>((resolve, reject) => {
        httpServer.close((err) => (err ? reject(err) : resolve()));
      });
    },
  };
}
