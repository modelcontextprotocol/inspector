/**
 * HTTP host for the composable test servers: serves a ServerConfig over
 * Streamable HTTP (legacy and 2026-07-28 eras) or the legacy SSE transport on a
 * free port, and (on the session-based paths) records the requests it
 * receives so a test can assert on what the Inspector actually sent. Its
 * injectors craft spec-error and deliberately non-conformant responses, so
 * tests can reach Inspector code paths a well-behaved server never triggers.
 */

import {
  McpServer,
  WebStandardStreamableHTTPServerTransport,
  createMcpHandler,
} from "@modelcontextprotocol/server";
import type {
  JSONRPCMessage,
  McpHttpHandler,
} from "@modelcontextprotocol/server";
import { createMcpServer } from "./test-server-fixtures.js";
import { getEventsRuntime } from "./composable-test-server.js";
import { createEventsInterceptor } from "./events.js";
import {
  ModernTaskRuntime,
  createModernTaskInterceptor,
} from "./modern-tasks.js";
import { SSEServerTransport } from "@modelcontextprotocol/server-legacy/sse";
import type { Request, Response } from "express";
import express from "express";
import { createServer as createHttpServer, Server as HttpServer } from "http";
import { createServer as createNetServer } from "net";
import { Readable } from "node:stream";
import * as crypto from "node:crypto";
import type { ServerConfig } from "./test-server-fixtures.js";
import {
  setupOAuthRoutes,
  createStallRegistry,
  type StallRegistry,
  createBearerTokenMiddleware,
  buildScopeRequirementRegistry,
  scopeRequirementRegistryHasEntries,
  createScopeCheckMiddleware,
} from "./test-server-oauth.js";
import {
  createServerCardHandler,
  normalizeServerCardConfig,
} from "./server-card.js";
import {
  setTestServerControl,
  type ServerControl,
} from "./test-server-control.js";

/**
 * Build a Web-standard {@link Request} from an Express request.
 *
 * SDK v2's {@link WebStandardStreamableHTTPServerTransport} speaks the Fetch API
 * (`Request`/`Response`) rather than Node `req`/`res`. The JSON body is passed
 * to `handleRequest` via `parsedBody` (Express already parsed it), so the Web
 * request carries only method, URL, headers — and a `signal`.
 *
 * The signal is load-bearing, not decoration (#2140). On the 2026-07-28 era a
 * client cancels a request by closing that request's response stream, and the
 * SDK server surfaces the disconnect to a tool handler as `ctx.mcpReq.signal`
 * — reading it off this Request. Building one without a signal therefore makes
 * every fixture server deaf to cancellation, which is indistinguishable from a
 * client that never sent the signal: a test asserting that a cancel reaches the
 * server passes only if this is wired.
 *
 * `res`'s `close` is the disconnect, but only when the response had not already
 * finished — Express emits it on every completed response too, and aborting
 * then would cancel handlers that had already succeeded.
 */
function toWebRequest(req: Request, res: Response): globalThis.Request {
  const headers = new Headers();
  for (const [key, value] of Object.entries(req.headers)) {
    if (Array.isArray(value)) {
      for (const v of value) headers.append(key, v);
    } else if (value != null) {
      headers.set(key, String(value));
    }
  }
  const url = `http://localhost${req.originalUrl || req.url}`;
  const controller = new AbortController();
  res.on("close", () => {
    if (!res.writableEnded) {
      controller.abort();
    }
  });
  return new globalThis.Request(url, {
    method: req.method,
    headers,
    signal: controller.signal,
  });
}

/**
 * Stream a Web-standard {@link Response} (from `handleRequest`) back onto an
 * Express response, preserving status, headers, and any SSE body stream. The
 * body stream is destroyed if the client disconnects first.
 */
async function writeWebResponse(
  res: Response,
  webResponse: globalThis.Response,
): Promise<void> {
  res.status(webResponse.status);
  webResponse.headers.forEach((value, key) => {
    res.setHeader(key, value);
  });
  if (!webResponse.body) {
    res.end();
    return;
  }
  const nodeStream = Readable.fromWeb(
    webResponse.body as import("node:stream/web").ReadableStream,
  );
  res.on("close", () => {
    nodeStream.destroy();
  });
  // Node holds the headers back until the first body byte, which on the
  // standalone `GET` stream is the first notification. Real servers (the SDK's
  // own Node adapters included) send them when the stream opens, and that is
  // how a client knows it is open (#3302). A `POST` reply is left alone: its
  // headers travel with its answer, so stopping the server mid-call still fails
  // the call instead of leaving it on an open stream that will never answer.
  if (
    res.req.method === "GET" &&
    webResponse.headers.get("content-type") === "text/event-stream"
  ) {
    res.flushHeaders();
  }
  nodeStream.pipe(res);
}

/**
 * A session-terminating `DELETE /mcp` the legacy Streamable HTTP leg received
 * (#2924), with the headers it carried — so a test can assert the client both
 * sent it and sent it with the session's own auth and custom headers.
 */
export interface RecordedSessionTermination {
  sessionId: string;
  headers: Record<string, string>;
  /** HTTP status the server answered with. */
  status: number;
}

export interface RecordedRequest {
  method: string;
  params?: Record<string, unknown>;
  headers?: Record<string, string>;
  /**
   * The request's `_meta`, recorded verbatim. Values are arbitrary JSON —
   * objects, arrays, numbers, booleans, `null` — not just strings (#1910), so
   * a test asserting on a structured value gets a contract that matches what
   * the recorder actually holds.
   *
   * Typed as `unknown` values rather than `@inspector/core`'s
   * `RequestMetadata`: this package compiles standalone (`tsc -p test-servers`,
   * NodeNext, no `paths`), so it has no `@inspector/core` alias to import
   * through.
   */
  metadata?: Record<string, unknown>;
  response: unknown;
  timestamp: number;
}

/**
 * Find an available port starting from the given port
 */
async function findAvailablePort(startPort: number): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createNetServer();
    server.listen(startPort, "127.0.0.1", () => {
      const port = (server.address() as { port: number })?.port;
      server.close(() => resolve(port || startPort));
    });
    server.on("error", (err: NodeJS.ErrnoException) => {
      if (err.code === "EADDRINUSE") {
        // Try next port
        findAvailablePort(startPort + 1)
          .then(resolve)
          .catch(reject);
      } else {
        reject(err);
      }
    });
  });
}

/**
 * Extract headers from Express request
 */
function extractHeaders(req: Request): Record<string, string> {
  const headers: Record<string, string> = {};
  for (const [key, value] of Object.entries(req.headers)) {
    if (typeof value === "string") {
      headers[key] = value;
    } else if (Array.isArray(value) && value.length > 0) {
      const lastValue = value[value.length - 1];
      if (typeof lastValue === "string") {
        headers[key] = lastValue;
      }
    }
  }
  return headers;
}

/**
 * Maps a trigger `tools/call` name to the crafted spec-error response the
 * injector returns (see {@link ServerConfig.modern}.injectSpecErrors). Each is a
 * real HTTP status + JSON-RPC error body per the 2026-07-28 transport spec, so
 * the Inspector's Network tab renders the taxonomy exactly as it would from a
 * real modern server.
 */
const SPEC_ERROR_TRIGGERS: Record<
  string,
  { httpStatus: number; code: number; message: string; data?: unknown }
> = {
  trigger_header_mismatch: {
    httpStatus: 400,
    code: -32020,
    message: "Mcp-Method header does not match the JSON-RPC body",
  },
  trigger_missing_capability: {
    httpStatus: 400,
    code: -32021,
    message: "Client is missing a required capability",
  },
  trigger_unsupported_version: {
    httpStatus: 400,
    code: -32022,
    message: "Unsupported protocol version",
    data: { supported: ["2025-06-18", "2025-11-25", "2026-07-28"] },
  },
  trigger_method_not_found: {
    httpStatus: 404,
    code: -32601,
    message: "Method not found",
  },
  // A generic `-32602 Invalid params` delivered as an in-band JSON-RPC error
  // (HTTP 200) whose message does NOT name an unknown tool — so the client
  // throws it as a `ProtocolError(-32602)` and the Inspector renders the
  // "Invalid Parameters" branch of the tool-call error panel, distinct from the
  // unknown-tool `-32602` (#1632).
  trigger_invalid_params: {
    httpStatus: 200,
    code: -32602,
    message: "Invalid params: 'code' must be a positive integer",
  },
};

interface JsonRpcCallBody {
  id?: string | number | null;
  method?: string;
  params?: { name?: string };
}

/** The slice of a `subscriptions/listen` body the never-ack injector reads. */
interface JsonRpcListenBody {
  id?: string | number | null;
  method?: string;
  params?: { notifications?: { resourceSubscriptions?: unknown } };
}

/**
 * Answer every opening `subscriptions/listen` with a bare JSON-RPC `result`
 * instead of a `notifications/subscriptions/acknowledged` (#2097).
 *
 * On the 2026-07-28 era a listen request is long-lived: the acknowledgement is
 * the first message on its stream, and the `result` for the listen id is
 * reserved as the *graceful-closure* marker. Answering with the result up front
 * is therefore the "acknowledged and closed in the same breath" shape the
 * Inspector used to re-list against eight times in silence. The result is
 * deliberately bare — no `resultType` discriminator — matching the payload in
 * the original report rather than the spec's example.
 *
 * A conformant server never does this, which is the point: there is no way to
 * reach the Inspector's never-acknowledged path from one.
 *
 * `"after-first"` acknowledges the first listen that actually **subscribes to a
 * resource** and refuses every one after it. That is the *reconnect* shape — a
 * stream that was acknowledged, then re-listed against a server that has since
 * started refusing — and it is the only way to reach the never-acknowledged
 * badge by hand: the badge is gated on a live subscription, which a server
 * refusing from the outset never lets you hold.
 *
 * Counting *resource-subscription* listens rather than listens is what makes
 * that reproducible. The Inspector already opens a listen at connect time when a
 * list-change opt-in is live (#1920), so a plain "let the first one through"
 * rule spends its allowance before the user has clicked anything, and the very
 * first Subscribe is refused. Such list-change-only listens are always
 * acknowledged here, so they neither consume the allowance nor break the
 * unrelated notifications riding that stream.
 */
function createNeverAcknowledgeSubscriptionsInjector(
  mode: true | "after-first",
): express.RequestHandler {
  let subscribingListens = 0;
  return (req, res, next) => {
    const body = req.body as JsonRpcListenBody | undefined;
    if (body?.method !== "subscriptions/listen") {
      next();
      return;
    }
    if (mode === "after-first") {
      const uris = body.params?.notifications?.resourceSubscriptions;
      if (!Array.isArray(uris) || uris.length === 0) {
        next();
        return;
      }
      subscribingListens += 1;
      if (subscribingListens === 1) {
        next();
        return;
      }
    }
    res.status(200).json({
      jsonrpc: "2.0",
      id: body.id ?? null,
      result: {},
    });
  };
}

/**
 * Refuse every `subscriptions/listen` with a bare HTTP status (#2722) — no
 * JSON-RPC body and no `WWW-Authenticate`, the shape a gateway or proxy in front
 * of a server produces. Observed in the v2.11.0 smoke as a bare 403 from a
 * logging proxy, which the Inspector re-sent until its eight-attempt cap and
 * never reported.
 *
 * The status is the config value, so the same fixture serves both halves of
 * the classification: a deterministic refusal (403, 400, 404, 405) the
 * Inspector must not retry, and a transient one (503, 429) it must.
 */
function createRefuseSubscriptionsListenInjector(
  status: number,
): express.RequestHandler {
  return (req, res, next) => {
    const body = req.body as JsonRpcListenBody | undefined;
    if (body?.method !== "subscriptions/listen") {
      next();
      return;
    }
    res.sendStatus(status);
  };
}

const specErrorInjector: express.RequestHandler = (req, res, next) => {
  const body = req.body as JsonRpcCallBody | undefined;
  const trigger =
    body?.method === "tools/call" && typeof body.params?.name === "string"
      ? SPEC_ERROR_TRIGGERS[body.params.name]
      : undefined;
  if (!trigger) {
    next();
    return;
  }
  res.status(trigger.httpStatus).json({
    jsonrpc: "2.0",
    id: body?.id ?? null,
    error: {
      code: trigger.code,
      message: trigger.message,
      ...(trigger.data !== undefined ? { data: trigger.data } : {}),
    },
  });
};

// With this test server, your test can hold an instance and you can get the server's recorded message history at any time.
//
export class TestServerHttp {
  private config: ServerConfig;
  private readonly configWithCallback: ServerConfig;
  private readonly serverControl: ServerControl;
  private _closing = false;
  /**
   * Requests currently parked by the OAuth stall middleware (#2382).
   *
   * Read through `stalledRequestCount()` so a test can wait for a request to be
   * accepted and parked rather than sleeping — see `StallRegistry`.
   */
  private readonly stallRegistry: StallRegistry = createStallRegistry();
  private recordedRequests: RecordedRequest[] = [];
  private sessionTerminations: RecordedSessionTermination[] = [];
  /** Live legacy Streamable HTTP sessions, keyed by `Mcp-Session-Id`. */
  private httpSessions?: Map<string, WebStandardStreamableHTTPServerTransport>;
  private httpServer?: HttpServer;
  private transport?:
    | WebStandardStreamableHTTPServerTransport
    | SSEServerTransport;
  private baseUrl?: string;
  private currentRequestHeaders?: Record<string, string>;
  private currentLogLevel: string | null = null;
  /** One McpServer per connection (SSE and streamable-http both use this; SDK allows only one transport per server) */
  private mcpServersBySession?: Map<string, McpServer>;
  /** Modern (2026-07-28) fetch handler, present only when `config.modern` is set. */
  private modernHandler?: McpHttpHandler;

  constructor(config: ServerConfig) {
    this.config = config;
    this.serverControl = {
      isClosing: () => this._closing,
    };
    this.configWithCallback = {
      ...config,
      onLogLevelSet: (level: string) => {
        this.currentLogLevel = level;
      },
      serverControl: this.serverControl,
    };
  }

  /**
   * Set up message interception for a transport to record incoming messages
   * This wraps the transport's onmessage handler to record requests/notifications
   */
  private setupMessageInterception(
    transport: WebStandardStreamableHTTPServerTransport | SSEServerTransport,
  ): void {
    const originalOnMessage = transport.onmessage;
    transport.onmessage = async (message: JSONRPCMessage) => {
      const timestamp = Date.now();
      const method =
        "method" in message && typeof message.method === "string"
          ? message.method
          : "unknown";
      const params = "params" in message ? message.params : undefined;

      // Extract metadata from params if present - it's probably not worth the effort
      // to type it properly here - so we'll just pry the metadata out if exists.
      const metadata =
        params && typeof params === "object" && "_meta" in params
          ? ((params as Record<string, unknown>)._meta as Record<
              string,
              string
            >)
          : undefined;

      try {
        // Let the server handle the message
        if (originalOnMessage) {
          await originalOnMessage.call(transport, message);
        }

        // Record successful request/notification
        this.recordedRequests.push({
          method,
          params,
          headers: { ...this.currentRequestHeaders },
          metadata: metadata ? { ...metadata } : undefined,
          response: { processed: true },
          timestamp,
        });
      } catch (error) {
        // Record error
        this.recordedRequests.push({
          method,
          params,
          headers: { ...this.currentRequestHeaders },
          metadata: metadata ? { ...metadata } : undefined,
          response: {
            error: error instanceof Error ? error.message : String(error),
          },
          timestamp,
        });
        throw error;
      }
    };
  }

  /**
   * Start the server using the configuration from ServerConfig
   */
  async start(): Promise<number> {
    setTestServerControl(this.serverControl);
    const serverType = this.config.serverType ?? "streamable-http";
    const requestedPort = this.config.port;

    // If a port is explicitly requested, find an available port starting from that value
    // Otherwise, use 0 to let the OS assign an available port
    const port = requestedPort ? await findAvailablePort(requestedPort) : 0;

    if (serverType === "streamable-http") {
      return this.startHttp(port);
    } else {
      return this.startSse(port);
    }
  }

  /**
   * Start the underlying HTTP server listening on localhost, resolving with the
   * assigned port. Localhost-only to avoid macOS firewall prompts; port 0 lets
   * the OS assign an available port.
   */
  private listen(port: number): Promise<number> {
    return new Promise((resolve, reject) => {
      this.httpServer!.listen(port, "127.0.0.1", () => {
        const address = this.httpServer!.address();
        const assignedPort =
          typeof address === "object" && address !== null ? address.port : port;
        this.baseUrl = `http://localhost:${assignedPort}`;
        resolve(assignedPort);
      });
      this.httpServer!.on("error", reject);
    });
  }

  /**
   * Mount the modern (2026-07-28) leg via the SDK's `createMcpHandler`. Unlike
   * the 2025 session model, serving is per-request and stateless: every method
   * routes through one web-standard `fetch` handler, which classifies each
   * request (modern envelope vs. legacy) and serves it — no `Mcp-Session-Id`
   * bookkeeping. The same factory backs both eras, so `legacy: "stateless"`
   * still answers a plain `initialize` handshake.
   *
   * Message recording (`setupMessageInterception`) is not wired here: the
   * modern handler owns per-request transports internally and exposes no
   * `onmessage` seam. Tests that need recorded traffic use the 2025 path.
   */
  private async startModernHttp(
    app: express.Express,
    mcpMiddleware: express.RequestHandler[],
    port: number,
  ): Promise<number> {
    // The Events runtime owns the listen-router bus when the extension is on,
    // so a listen it serves itself (`eventsListChanged`) still carries the
    // core change notifications the SDK publishes.
    const eventsRuntime = getEventsRuntime(this.configWithCallback);
    const handler = createMcpHandler(
      (ctx) => createMcpServer(this.configWithCallback, ctx.era),
      {
        legacy: this.config.modern?.legacy ?? "stateless",
        ...(eventsRuntime && { bus: eventsRuntime.bus }),
      },
    );
    this.modernHandler = handler;

    const route = async (req: Request, res: Response): Promise<void> => {
      if (res.headersSent) {
        return;
      }
      this.currentRequestHeaders = extractHeaders(req);
      try {
        const webResponse = await handler.fetch(toWebRequest(req, res), {
          parsedBody: req.body,
        });
        await writeWebResponse(res, webResponse);
      } catch (error) {
        if (!res.headersSent) {
          res.status(500).json({
            error: error instanceof Error ? error.message : String(error),
          });
        }
      }
    };

    // Optional spec-error injector: returns the SEP-2243 / SEP-2575 error codes
    // for the trigger tool calls so the Inspector's Network tab can be exercised
    // against them (a conformant server never emits these on demand).
    const extraMiddleware: express.RequestHandler[] = this.config.modern
      ?.injectSpecErrors
      ? [specErrorInjector]
      : [];

    // Optional never-acknowledge injector (#2097): answers `subscriptions/listen`
    // with the graceful-closure result up front, so the Inspector's
    // never-acknowledged path has a server to reproduce it against.
    const neverAck = this.config.modern?.neverAcknowledgeSubscriptions;
    if (neverAck) {
      extraMiddleware.push(
        createNeverAcknowledgeSubscriptionsInjector(neverAck),
      );
    }

    // Optional HTTP-refusal injector (#2722): answers `subscriptions/listen`
    // with a bare HTTP status, so the Inspector's refusal classification has a
    // server to reproduce it against.
    const refuseListen = this.config.modern?.refuseSubscriptionsListen;
    if (refuseListen !== undefined) {
      extraMiddleware.push(
        createRefuseSubscriptionsListenInjector(refuseListen),
      );
    }

    // Modern tasks extension (SEP-2663): the SDK's modern leg era-gates inbound
    // `tasks/*` spec methods, so serve them from a middleware ahead of the SDK
    // handler, backed by the shared runtime (also used by the tools/call task
    // seam inside `createMcpServer`).
    if (this.config.tasksExtension) {
      this.configWithCallback.modernTaskRuntime ??= new ModernTaskRuntime();
      extraMiddleware.push(
        createModernTaskInterceptor(
          () => this.configWithCallback.modernTaskRuntime!,
        ),
      );
    }

    // Events extension (SEP-3415): `events/*`, plus a listen that opts into
    // `eventsListChanged`, are served ahead of the SDK handler — see events.ts.
    const eventsInterceptor = this.createEventsInterceptor("modern");
    if (eventsInterceptor) extraMiddleware.push(eventsInterceptor);

    app.post("/mcp", ...mcpMiddleware, ...extraMiddleware, route);
    app.get("/mcp", ...mcpMiddleware, route);
    app.delete("/mcp", ...mcpMiddleware, route);

    return this.listen(port);
  }

  /**
   * The Events interceptor for this server's config, or `undefined` when the
   * extension is off. One per HTTP leg, sharing the config's runtime.
   */
  private createEventsInterceptor(
    era: "legacy" | "modern",
  ): express.RequestHandler | undefined {
    const runtime = getEventsRuntime(this.configWithCallback);
    if (!runtime) return undefined;
    return createEventsInterceptor(() => runtime, {
      era,
      describeServer: () => {
        const probe = createMcpServer(this.configWithCallback, "modern");
        const described = {
          capabilities: probe.server.getCapabilities(),
          serverInfo: { ...this.config.serverInfo },
        };
        void probe.close().catch(() => {});
        return described;
      },
    });
  }

  /**
   * Mount the `serverCard` fixture (see `server-card.ts`) when the config asks
   * for it. The handler is web-standard, like the SDK responders it stands in
   * for, so it is adapted to Express here and falls through to `next()` for
   * every path it does not own.
   */
  private mountServerCard(app: express.Express): void {
    const cardConfig = normalizeServerCardConfig(this.config.serverCard);
    if (!cardConfig) return;
    const handler = createServerCardHandler(cardConfig, () => ({
      serverInfo: this.config.serverInfo,
      modern: this.config.modern,
      baseUrl: this.baseUrl!,
    }));
    const fail = (res: Response, error: unknown): void => {
      res.status(500).json({
        error: error instanceof Error ? error.message : String(error),
      });
    };
    app.use((req: Request, res: Response, next: express.NextFunction) => {
      let served: Promise<globalThis.Response> | undefined;
      try {
        // Building the card can throw (a `serverInfo.name` that is not a
        // valid card name), and does so before any promise exists.
        served = handler(toWebRequest(req, res));
      } catch (error) {
        fail(res, error);
        return;
      }
      if (!served) {
        next();
        return;
      }
      served
        .then((webResponse) => writeWebResponse(res, webResponse))
        .catch((error: unknown) => fail(res, error));
    });
  }

  private async startHttp(port: number): Promise<number> {
    const app = express();
    app.use(express.json());

    // Create HTTP server
    this.httpServer = createHttpServer(app);

    // Server Card fixture (#3371): ahead of OAuth and the MCP routes, because a
    // card is public metadata — a client reads it before it has any token.
    this.mountServerCard(app);

    // Set up OAuth if enabled (BEFORE MCP routes)
    if (this.config.oauth?.enabled) {
      // We need baseUrl, but it's not set yet - we'll set it after server starts
      setupOAuthRoutes(app, this.config.oauth, this.stallRegistry);
    }

    // Bearer token middleware for MCP routes if requireAuth
    const mcpMiddleware: express.RequestHandler[] = [];
    if (this.config.oauth?.enabled && this.config.oauth.requireAuth) {
      mcpMiddleware.push(createBearerTokenMiddleware(this.config.oauth));
      const scopeRegistry = buildScopeRequirementRegistry(this.config);
      if (scopeRequirementRegistryHasEntries(scopeRegistry)) {
        mcpMiddleware.push(createScopeCheckMiddleware(scopeRegistry));
      }
    }

    // Modern (2026-07-28) serving replaces the 2025 session model entirely.
    if (this.config.modern) {
      return this.startModernHttp(app, mcpMiddleware, port);
    }

    // Store transports and one McpServer per session (SDK allows only one transport per server)
    const transports: Map<string, WebStandardStreamableHTTPServerTransport> =
      new Map();
    this.httpSessions = transports;
    this.mcpServersBySession = new Map();

    // Events extension: on this 2025 leg the interceptor only refuses (and
    // counts) `events/*`, which is what the legacy showcase config asserts.
    const eventsInterceptor = this.createEventsInterceptor("legacy");
    const legacyMiddleware = eventsInterceptor
      ? [...mcpMiddleware, eventsInterceptor]
      : mcpMiddleware;

    // Set up Express route to handle MCP requests
    app.post(
      "/mcp",
      ...legacyMiddleware,
      async (req: Request, res: Response) => {
        // If middleware already sent a response (401), don't continue
        if (res.headersSent) {
          return;
        }
        // Capture headers for this request
        this.currentRequestHeaders = extractHeaders(req);

        const sessionId = req.headers["mcp-session-id"] as string | undefined;

        if (sessionId) {
          // Existing session - use the transport for this session
          const transport = transports.get(sessionId);
          if (!transport) {
            res.status(404).json({ error: "Session not found" });
            return;
          }

          try {
            const webResponse = await transport.handleRequest(
              toWebRequest(req, res),
              {
                parsedBody: req.body,
              },
            );
            await writeWebResponse(res, webResponse);
          } catch (error) {
            // If response already sent (e.g., by OAuth middleware), don't send another
            if (!res.headersSent) {
              res.status(500).json({
                error: error instanceof Error ? error.message : String(error),
              });
            }
          }
        } else {
          // New session - create a new transport and a new McpServer (one server per connection)
          const sessionMcpServer = createMcpServer(
            this.configWithCallback,
            "legacy",
          );
          const newTransport = new WebStandardStreamableHTTPServerTransport({
            sessionIdGenerator: () => crypto.randomUUID(),
            onsessioninitialized: (sessionId: string) => {
              transports.set(sessionId, newTransport);
              this.mcpServersBySession!.set(sessionId, sessionMcpServer);
            },
            onsessionclosed: async (sessionId: string) => {
              const mcp = this.mcpServersBySession?.get(sessionId);
              transports.delete(sessionId);
              this.mcpServersBySession?.delete(sessionId);
              if (mcp) await mcp.close();
            },
          });

          // Set up message interception for this transport
          this.setupMessageInterception(newTransport);

          // Connect this session's MCP server to this transport
          await sessionMcpServer.connect(newTransport);

          try {
            const webResponse = await newTransport.handleRequest(
              toWebRequest(req, res),
              { parsedBody: req.body },
            );
            await writeWebResponse(res, webResponse);
          } catch (error) {
            // If response already sent (e.g., by OAuth middleware), don't send another
            if (!res.headersSent) {
              res.status(500).json({
                error: error instanceof Error ? error.message : String(error),
              });
            }
          }
        }
      },
    );

    // Handle GET requests for SSE stream - this enables server-initiated messages
    app.get("/mcp", ...mcpMiddleware, async (req: Request, res: Response) => {
      // Get session ID from header - required for streamable-http
      const sessionId = req.headers["mcp-session-id"] as string | undefined;
      if (!sessionId) {
        res.status(400).json({
          error: "Bad Request: Mcp-Session-Id header is required",
        });
        return;
      }

      // Look up the transport for this session
      const transport = transports.get(sessionId);
      if (!transport) {
        res.status(404).json({
          error: "Session not found",
        });
        return;
      }

      // Let the transport handle the GET request
      this.currentRequestHeaders = extractHeaders(req);
      try {
        const webResponse = await transport.handleRequest(
          toWebRequest(req, res),
        );
        await writeWebResponse(res, webResponse);
      } catch (error) {
        if (!res.headersSent) {
          res.status(500).json({
            error: error instanceof Error ? error.message : String(error),
          });
        }
      }
    });

    // Session termination (#2924): the spec's `DELETE` with `Mcp-Session-Id`.
    // The SDK transport ends the session (firing `onsessionclosed`, which drops
    // it from `transports`); every termination is recorded with its headers.
    app.delete(
      "/mcp",
      ...mcpMiddleware,
      async (req: Request, res: Response) => {
        if (res.headersSent) return;
        const headers = extractHeaders(req);
        const sessionId = req.headers["mcp-session-id"] as string | undefined;
        const transport = sessionId ? transports.get(sessionId) : undefined;
        if (!sessionId || !transport) {
          const status = sessionId ? 404 : 400;
          this.sessionTerminations.push({
            sessionId: sessionId ?? "",
            headers,
            status,
          });
          res.status(status).json({ error: "Session not found" });
          return;
        }
        const webResponse = await transport.handleRequest(
          toWebRequest(req, res),
        );
        this.sessionTerminations.push({
          sessionId,
          headers,
          status: webResponse.status,
        });
        await writeWebResponse(res, webResponse);
      },
    );

    return this.listen(port);
  }

  private async startSse(port: number): Promise<number> {
    if (this.config.serverCard) {
      // The reserved location is defined for a streamable-HTTP endpoint only.
      throw new Error("serverCard needs a streamable-http transport, not sse");
    }
    const app = express();
    app.use(express.json());

    // Create HTTP server
    this.httpServer = createHttpServer(app);

    // Set up OAuth if enabled (BEFORE MCP routes)
    // Note: We use port 0 to let OS assign port, so we can't know the actual port yet
    // But the routes use relative paths, so they should work regardless
    if (this.config.oauth?.enabled) {
      // Use placeholder URL - actual baseUrl will be set after server starts
      setupOAuthRoutes(app, this.config.oauth, this.stallRegistry);
    }

    // Bearer token middleware for SSE routes if requireAuth
    const sseMiddleware: express.RequestHandler[] = [];
    if (this.config.oauth?.enabled && this.config.oauth.requireAuth) {
      sseMiddleware.push(createBearerTokenMiddleware(this.config.oauth));
      const scopeRegistry = buildScopeRequirementRegistry(this.config);
      if (scopeRequirementRegistryHasEntries(scopeRegistry)) {
        sseMiddleware.push(createScopeCheckMiddleware(scopeRegistry));
      }
    }

    // One McpServer per connection (same pattern as streamable-http)
    this.mcpServersBySession = new Map();
    const sseTransports: Map<string, SSEServerTransport> = new Map();

    // GET handler for SSE connection (establishes the SSE stream)
    app.get("/sse", ...sseMiddleware, async (req: Request, res: Response) => {
      this.currentRequestHeaders = extractHeaders(req);
      const sessionMcpServer = createMcpServer(
        this.configWithCallback,
        "legacy",
      );
      const sseTransport = new SSEServerTransport("/sse", res);

      const sessionId = sseTransport.sessionId;
      sseTransports.set(sessionId, sseTransport);
      this.mcpServersBySession!.set(sessionId, sessionMcpServer);

      // Clean up on connection close
      res.on("close", async () => {
        const mcp = this.mcpServersBySession?.get(sessionId);
        sseTransports.delete(sessionId);
        this.mcpServersBySession?.delete(sessionId);
        if (mcp) await mcp.close();
      });

      // Intercept messages
      this.setupMessageInterception(sseTransport);

      // Connect this connection's MCP server to this transport
      await sessionMcpServer.connect(sseTransport);
    });

    // POST handler for SSE message sending (SSE uses GET for stream, POST for sending messages)
    app.post("/sse", ...sseMiddleware, async (req: Request, res: Response) => {
      this.currentRequestHeaders = extractHeaders(req);
      const sessionId = req.query.sessionId as string | undefined;

      if (!sessionId) {
        res.status(400).json({ error: "Missing sessionId query parameter" });
        return;
      }

      const transport = sseTransports.get(sessionId);
      if (!transport) {
        res.status(404).json({ error: "No transport found for sessionId" });
        return;
      }

      try {
        await transport.handlePostMessage(req, res, req.body);
      } catch (error) {
        const errorMessage =
          error instanceof Error ? error.message : String(error);
        res.status(500).json({
          error: errorMessage,
        });
      }
    });

    return this.listen(port);
  }

  /**
   * How many requests this server is currently holding in an OAuth stall.
   *
   * On the instance rather than a module export: Vitest can load the fixture
   * module more than once, and a module-level counter left the middleware
   * incrementing one copy while the test polled another (#2382).
   */
  stalledRequestCount(): number {
    return this.stallRegistry.parked;
  }

  /**
   * Stop the server. Set closing before closing transport so in-flight tools can skip sending.
   */
  async stop(): Promise<void> {
    this._closing = true;
    // Tear down the modern leg (aborts in-flight modern exchanges and closes
    // their per-request instances) when it was mounted.
    if (this.modernHandler) {
      await this.modernHandler.close();
      this.modernHandler = undefined;
    }
    // Close all per-connection McpServers (SSE and streamable-http both use the map)
    if (this.mcpServersBySession) {
      for (const mcp of this.mcpServersBySession.values()) {
        await mcp.close();
      }
      this.mcpServersBySession.clear();
      this.mcpServersBySession = undefined;
    }

    if (this.transport) {
      await this.transport.close();
      this.transport = undefined;
    }

    if (this.httpServer) {
      return new Promise((resolve) => {
        // Force close all connections
        this.httpServer!.closeAllConnections?.();
        this.httpServer!.close(() => {
          this.httpServer = undefined;
          setTestServerControl(null);
          resolve();
        });
      });
    } else {
      setTestServerControl(null);
    }
  }

  /**
   * Get all recorded requests
   */
  getRecordedRequests(): RecordedRequest[] {
    return [...this.recordedRequests];
  }

  /**
   * Every session-terminating `DELETE /mcp` received so far (#2924).
   */
  getSessionTerminations(): RecordedSessionTermination[] {
    return [...this.sessionTerminations];
  }

  /**
   * Ids of the legacy Streamable HTTP sessions the server still holds. A
   * terminated session is gone from this list.
   */
  getActiveSessionIds(): string[] {
    return [...(this.httpSessions?.keys() ?? [])];
  }

  /**
   * Clear recorded requests
   */
  clearRecordings(): void {
    this.recordedRequests = [];
  }

  /**
   * Wait until a recorded request matches the predicate, or reject after timeout.
   * Use instead of polling getRecordedRequests() with manual delays.
   */
  waitUntilRecorded(
    predicate: (req: RecordedRequest) => boolean,
    options?: { timeout?: number; interval?: number },
  ): Promise<RecordedRequest> {
    const { timeout = 5000, interval = 10 } = options ?? {};
    const start = Date.now();
    return new Promise<RecordedRequest>((resolve, reject) => {
      const check = () => {
        const req = this.getRecordedRequests().find(predicate);
        if (req) {
          resolve(req);
          return;
        }
        if (Date.now() - start >= timeout) {
          reject(
            new Error(
              `Timeout (${timeout}ms) waiting for recorded request matching predicate`,
            ),
          );
          return;
        }
        setTimeout(check, interval);
      };
      check();
    });
  }

  /**
   * Get the server URL with the appropriate endpoint path
   */
  get url(): string {
    if (!this.baseUrl) {
      throw new Error("Server not started");
    }
    const serverType = this.config.serverType ?? "streamable-http";
    const endpoint = serverType === "sse" ? "/sse" : "/mcp";
    return `${this.baseUrl}${endpoint}`;
  }

  /**
   * Get the most recent log level that was set
   */
  getCurrentLogLevel(): string | null {
    return this.currentLogLevel;
  }
}

/**
 * Create an HTTP/SSE MCP test server
 */
export function createTestServerHttp(config: ServerConfig): TestServerHttp {
  return new TestServerHttp(config);
}
