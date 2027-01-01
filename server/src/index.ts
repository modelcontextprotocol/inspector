#!/usr/bin/env node

import cors from "cors";
import { parseArgs } from "node:util";
import { parse as shellParseArgs } from "shell-quote";
import nodeFetch, { Headers as NodeHeaders } from "node-fetch";
import {
  assertSafeProxyTarget,
  createPinnedAgent,
  ProxyTargetError,
} from "./proxy-security.js";
import {
  createOriginValidationMiddleware,
  isAuthDisabledFlag,
} from "./request-guards.js";
import {
  createBodyCapTransform,
  createErrorBodyCapFetch,
  MAX_PROXY_RESPONSE_BYTES,
  MAX_TRANSPORT_RESPONSE_BYTES,
  readCappedBody,
  ProxyResponseTooLargeError,
} from "./proxy-response.js";
import { createSseLineCapTransform, shouldCapSseBody } from "./sse-line-cap.js";

// Type-compatible wrappers for node-fetch to work with browser-style types
const fetch = nodeFetch;
const Headers = NodeHeaders;

import {
  SSEClientTransport,
  SseError,
} from "@modelcontextprotocol/sdk/client/sse.js";
import {
  StdioClientTransport,
  getDefaultEnvironment,
} from "@modelcontextprotocol/sdk/client/stdio.js";
import {
  StreamableHTTPClientTransport,
  StreamableHTTPError,
} from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { SSEServerTransport } from "@modelcontextprotocol/sdk/server/sse.js";
import { Transport } from "@modelcontextprotocol/sdk/shared/transport.js";
import express from "express";
import rateLimit from "express-rate-limit";
import { findActualExecutable } from "spawn-rx";
import mcpProxy, { type ProxyHeaderHolder } from "./mcpProxy.js";
import {
  nextRedirectRequest,
  normalizeProxyHeaders,
  type ProxyHopRequest,
} from "./proxy-redirect.js";
import { formatHeaderNamesForLog, formatQueryForLog } from "./log-format.js";
import { isSameOriginApiAllowedFlag } from "./fetch-metadata.js";
import { randomUUID, randomBytes, timingSafeEqual } from "node:crypto";
import { fileURLToPath } from "url";
import { dirname, join } from "path";
import { readFileSync } from "fs";

const DEFAULT_MCP_PROXY_LISTEN_PORT = "6277";

const sandboxRateLimiter = rateLimit({
  windowMs: 15 * 60 * 1000, // 15 minutes
  max: 100, // limit each IP to 100 /sandbox requests per windowMs
});

const defaultEnvironment = {
  ...getDefaultEnvironment(),
  ...(process.env.MCP_ENV_VARS ? JSON.parse(process.env.MCP_ENV_VARS) : {}),
};

const { values } = parseArgs({
  args: process.argv.slice(2),
  options: {
    env: { type: "string", default: "" },
    args: { type: "string", default: "" },
    command: { type: "string", default: "" },
    transport: { type: "string", default: "" },
    "server-url": { type: "string", default: "" },
  },
});

/**
 * Helper function to detect 401 Unauthorized errors from various transport types.
 * StreamableHTTPClientTransport throws a generic Error with "HTTP 401" in the message
 * when there's no authProvider configured, while SSEClientTransport throws SseError.
 */
const is401Error = (error: unknown): boolean => {
  if (error instanceof SseError && error.code === 401) return true;
  if (error instanceof StreamableHTTPError && error.code === 401) return true;
  if (
    error instanceof Error &&
    (error.message.includes("HTTP 401") || error.message.includes("(401)"))
  )
    return true;
  return false;
};

/**
 * Sends a sanitized JSON error response to the client without exposing
 * stack traces or internal error details. The full error is expected to
 * have already been logged server-side via console.error.
 */
const sendErrorResponse = (
  res: express.Response,
  status: number,
  message: string,
) => {
  res.status(status).json({ error: message });
};

/**
 * Prefer forwarding the upstream MCP 401 (WWW-Authenticate + body) so the browser
 * matches direct-mode OAuth behavior. Falls back to a generic 401 JSON response
 * when no upstream details were captured, to avoid leaking stack traces.
 */
const sendProxiedUnauthorized = (
  res: express.Response,
  headerHolder?: ProxyHeaderHolder,
) => {
  const captured = headerHolder?.lastUpstream401;
  if (captured && headerHolder) {
    if (captured.wwwAuthenticate) {
      res.setHeader("WWW-Authenticate", captured.wwwAuthenticate);
    }
    res.status(401);
    res.setHeader("Content-Type", captured.contentType);
    res.send(captured.body);
    delete headerHolder.lastUpstream401;
    return;
  }
  sendErrorResponse(res, 401, "Unauthorized");
};

// Function to get HTTP headers.
const getHttpHeaders = (req: express.Request): Record<string, string> => {
  const headers: Record<string, string> = {};

  // Iterate over all headers in the request
  for (const key in req.headers) {
    const lowerKey = key.toLowerCase();

    // Check if the header is one we want to forward
    if (
      lowerKey.startsWith("mcp-") ||
      lowerKey === "authorization" ||
      lowerKey === "last-event-id"
    ) {
      // Exclude the proxy's own authentication header and the Client <-> Proxy session ID header
      if (lowerKey !== "x-mcp-proxy-auth" && lowerKey !== "mcp-session-id") {
        const value = req.headers[key];

        if (typeof value === "string") {
          // If the value is a string, use it directly
          headers[key] = value;
        } else if (Array.isArray(value)) {
          // If the value is an array, use the last element
          const lastValue = value.at(-1);
          if (lastValue !== undefined) {
            headers[key] = lastValue;
          }
        }
        // If value is undefined, it's skipped, which is correct.
      }
    }
  }

  // Handle the custom auth header separately. We expect `x-custom-auth-header`
  // to be a string containing the name of the actual authentication header.
  const customAuthHeaderName = req.headers["x-custom-auth-header"];
  if (typeof customAuthHeaderName === "string") {
    const lowerCaseHeaderName = customAuthHeaderName.toLowerCase();
    const value = req.headers[lowerCaseHeaderName];

    if (typeof value === "string") {
      headers[customAuthHeaderName] = value;
    } else if (Array.isArray(value)) {
      // If the actual auth header was sent multiple times, use the last value.
      const lastValue = value.at(-1);
      if (lastValue !== undefined) {
        headers[customAuthHeaderName] = lastValue;
      }
    }
  }

  // Handle multiple custom headers (new approach)
  if (req.headers["x-custom-auth-headers"] !== undefined) {
    try {
      const customHeaderNames = JSON.parse(
        req.headers["x-custom-auth-headers"] as string,
      ) as string[];
      if (Array.isArray(customHeaderNames)) {
        customHeaderNames.forEach((headerName) => {
          const lowerCaseHeaderName = headerName.toLowerCase();
          if (req.headers[lowerCaseHeaderName] !== undefined) {
            const value = req.headers[lowerCaseHeaderName];
            headers[headerName] = Array.isArray(value)
              ? value[value.length - 1]
              : value;
          }
        });
      }
    } catch (error) {
      console.warn("Failed to parse x-custom-auth-headers:", error);
    }
  }
  return headers;
};

/**
 * Updates a headers object in-place, preserving the original Accept header.
 * This is necessary to ensure that transports holding a reference to the headers
 * object see the updates.
 * @param currentHeaders The headers object to update.
 * @param newHeaders The new headers to apply.
 */
const updateHeadersInPlace = (
  currentHeaders: Record<string, string>,
  newHeaders: Record<string, string>,
) => {
  // Preserve the Accept header, which is set at transport creation and
  // is not present in subsequent client requests.
  const accept = currentHeaders["Accept"];

  // Clear the old headers and apply the new ones.
  Object.keys(currentHeaders).forEach((key) => delete currentHeaders[key]);
  Object.assign(currentHeaders, newHeaders);

  // Restore the Accept header.
  if (accept) {
    currentHeaders["Accept"] = accept;
  }
};

const app = express();
app.use(cors());
app.use((req, res, next) => {
  res.header(
    "Access-Control-Expose-Headers",
    "mcp-session-id, WWW-Authenticate",
  );
  next();
});

const webAppTransports: Map<string, Transport> = new Map<string, Transport>(); // Web app transports by web app sessionId
const serverTransports: Map<string, Transport> = new Map<string, Transport>(); // Server Transports by web app sessionId
const sessionHeaderHolders: Map<string, ProxyHeaderHolder> = new Map(); // For dynamic header updates

// Use provided token from environment or generate a new one
const sessionToken =
  process.env.MCP_PROXY_AUTH_TOKEN || randomBytes(32).toString("hex");
const authDisabled = isAuthDisabledFlag(process.env.DANGEROUSLY_OMIT_AUTH);
const allowSameOriginApi = isSameOriginApiAllowedFlag(
  process.env.DANGEROUSLY_ALLOW_SAME_ORIGIN_API,
);

// Origin validation middleware to prevent DNS rebinding attacks. When auth is
// disabled it also rejects requests that carry no Origin header, and unless
// DANGEROUSLY_ALLOW_SAME_ORIGIN_API is set it rejects same-origin browser
// requests (see fetch-metadata.ts).
const originValidationMiddleware = createOriginValidationMiddleware(
  authDisabled,
  allowSameOriginApi,
);

const authMiddleware = (
  req: express.Request,
  res: express.Response,
  next: express.NextFunction,
) => {
  if (authDisabled) {
    return next();
  }

  const sendUnauthorized = () => {
    res.status(401).json({
      error: "Unauthorized",
      message:
        "Authentication required. Use the session token shown in the console when starting the server.",
    });
  };

  const authHeader = req.headers["x-mcp-proxy-auth"];
  const authHeaderValue = Array.isArray(authHeader)
    ? authHeader[0]
    : authHeader;

  if (!authHeaderValue || !authHeaderValue.startsWith("Bearer ")) {
    sendUnauthorized();
    return;
  }

  const providedToken = authHeaderValue.substring(7); // Remove 'Bearer ' prefix
  const expectedToken = sessionToken;

  // Convert to buffers for timing-safe comparison
  const providedBuffer = Buffer.from(providedToken);
  const expectedBuffer = Buffer.from(expectedToken);

  // Check length first to prevent timing attacks
  if (providedBuffer.length !== expectedBuffer.length) {
    sendUnauthorized();
    return;
  }

  // Perform timing-safe comparison
  if (!timingSafeEqual(providedBuffer, expectedBuffer)) {
    sendUnauthorized();
    return;
  }

  next();
};

/**
 * Converts a Node.js ReadableStream to a web-compatible ReadableStream
 * This is necessary for the EventSource polyfill which expects web streams
 */
const createWebReadableStream = (nodeStream: any): ReadableStream => {
  let closed = false;
  return new ReadableStream({
    start(controller) {
      nodeStream.on("data", (chunk: any) => {
        if (!closed) {
          controller.enqueue(chunk);
        }
      });
      nodeStream.on("end", () => {
        if (!closed) {
          closed = true;
          controller.close();
        }
      });
      nodeStream.on("error", (err: any) => {
        if (!closed) {
          closed = true;
          controller.error(err);
        }
      });
    },
    cancel() {
      closed = true;
      nodeStream.destroy();
    },
  });
};

/**
 * Creates a `fetch` function that merges dynamic session headers with the
 * headers from the actual request, ensuring that request-specific headers like
 * `Content-Type` are preserved. For SSE requests, it also converts Node.js
 * streams to web-compatible streams.
 */
const createCustomFetch = (headerHolder: ProxyHeaderHolder) => {
  return async (
    input: RequestInfo | URL,
    init?: RequestInit,
  ): Promise<Response> => {
    // Determine the headers from the original request/init.
    // The SDK may pass a Request object or a URL and an init object.
    const originalHeaders =
      input instanceof Request ? input.headers : init?.headers;

    // Start with our dynamic session headers.
    const finalHeaders = new Headers(headerHolder.headers);

    // Merge the SDK's request-specific headers, letting them overwrite.
    // This is crucial for preserving Content-Type on POST requests.
    new Headers(originalHeaders).forEach((value, key) => {
      finalHeaders.set(key, value);
    });

    // Convert Headers to a plain object for node-fetch compatibility
    const headersObject: Record<string, string> = {};
    finalHeaders.forEach((value, key) => {
      headersObject[key] = value;
    });

    // Get the response from node-fetch (cast input and init to handle type differences)
    const response = await fetch(
      input as any,
      { ...init, headers: headersObject } as any,
    );

    if (response.status === 401) {
      const wwwAuthenticate =
        response.headers.get("www-authenticate") ?? undefined;
      const contentType =
        response.headers.get("content-type") ?? "application/json";
      // Bounded, like every body here. An oversize one is replaced by the error
      // text, so the status and the challenge still reach the client.
      let body: string;
      try {
        body = await readCappedBody(response);
      } catch (error) {
        if (!(error instanceof ProxyResponseTooLargeError)) {
          throw error;
        }
        body = error.message;
      }
      headerHolder.lastUpstream401 = {
        wwwAuthenticate,
        body,
        contentType,
      };
      const responseHeaders: Record<string, string> = {};
      response.headers.forEach((value: string, key: string) => {
        responseHeaders[key] = value;
      });
      return new Response(body, {
        status: 401,
        statusText: response.statusText,
        headers: responseHeaders,
      }) as Response;
    }

    // Check if this is an SSE request by looking at the Accept header
    const acceptHeader = finalHeaders.get("Accept");
    const isSSE = acceptHeader?.includes("text/event-stream");

    if (isSSE && response.body) {
      // For SSE requests, we need to convert the Node.js stream to a web ReadableStream
      // because the EventSource polyfill expects web-compatible streams
      let webStream = createWebReadableStream(response.body);

      // The SDK's SSE parser buffers a line until it sees a terminator and has
      // no limit of its own, so bound the line length here; an upstream that
      // never ends a line fails its connection instead of exhausting memory.
      // A GET that asked for SSE is capped whatever its Content-Type, since
      // the SDK's Streamable HTTP GET parses any 2xx body as SSE.
      const method =
        init?.method ?? (input instanceof Request ? input.method : undefined);
      if (
        shouldCapSseBody({
          status: response.status,
          contentType: response.headers.get("content-type"),
          method,
          accept: acceptHeader,
        })
      ) {
        webStream = webStream.pipeThrough(createSseLineCapTransform());
      } else {
        // The SDK reads any other body whole, so bound its total size.
        webStream = webStream.pipeThrough(
          response.ok
            ? createBodyCapTransform(MAX_TRANSPORT_RESPONSE_BYTES, "error")
            : createBodyCapTransform(MAX_PROXY_RESPONSE_BYTES, "truncate"),
        );
      }

      // Create a new response with the web-compatible stream
      // Convert node-fetch headers to plain object for web Response compatibility
      const responseHeaders: Record<string, string> = {};
      response.headers.forEach((value: string, key: string) => {
        responseHeaders[key] = value;
      });

      return new Response(webStream, {
        status: response.status,
        statusText: response.statusText,
        headers: responseHeaders,
      }) as Response;
    }

    // For non-SSE requests, return the response as-is (cast to handle type differences)
    return response as unknown as Response;
  };
};

const createTransport = async (
  req: express.Request,
): Promise<{
  transport: Transport;
  headerHolder?: ProxyHeaderHolder;
}> => {
  const query = req.query;
  console.log("Query parameters:", formatQueryForLog(query));

  const transportType = query.transportType as string;

  if (transportType === "stdio") {
    const command = (query.command as string).trim();
    const origArgs = shellParseArgs(query.args as string) as string[];
    const queryEnv = query.env ? JSON.parse(query.env as string) : {};
    const env = { ...defaultEnvironment, ...process.env, ...queryEnv };

    const { cmd, args } = findActualExecutable(command, origArgs);

    console.log(`STDIO transport: command=${cmd}, args=${args}`);

    const transport = new StdioClientTransport({
      command: cmd,
      args,
      env,
      stderr: "pipe",
    });

    await transport.start();
    return { transport };
  } else if (transportType === "sse") {
    const url = query.url as string;

    const headers = getHttpHeaders(req);
    headers["Accept"] = "text/event-stream";
    const headerHolder: ProxyHeaderHolder = { headers };

    console.log(
      `SSE transport: url=${url}, headers=${formatHeaderNamesForLog(headers)}`,
    );

    const transport = new SSEClientTransport(new URL(url), {
      eventSourceInit: {
        fetch: createCustomFetch(headerHolder),
      },
      // Used for the POSTs only; the event stream uses the fetch above.
      fetch: createErrorBodyCapFetch(globalThis.fetch),
      requestInit: {
        headers: headerHolder.headers,
      },
    });
    await transport.start();
    return { transport, headerHolder };
  } else if (transportType === "streamable-http") {
    const headers = getHttpHeaders(req);
    headers["Accept"] = "text/event-stream, application/json";
    const headerHolder: ProxyHeaderHolder = { headers };

    const transport = new StreamableHTTPClientTransport(
      new URL(query.url as string),
      {
        // Pass a custom fetch to inject the latest headers on each request
        fetch: createCustomFetch(headerHolder),
      },
    );
    await transport.start();
    return { transport, headerHolder };
  } else {
    console.error(`Invalid transport type: ${transportType}`);
    throw new Error("Invalid transport type specified");
  }
};

app.get(
  "/mcp",
  originValidationMiddleware,
  authMiddleware,
  async (req, res) => {
    const sessionId = req.headers["mcp-session-id"] as string;
    console.log(`Received GET message for sessionId ${sessionId}`);

    const headerHolder = sessionHeaderHolders.get(sessionId);
    if (headerHolder) {
      updateHeadersInPlace(
        headerHolder.headers as Record<string, string>,
        getHttpHeaders(req),
      );
    }

    try {
      const transport = webAppTransports.get(
        sessionId,
      ) as StreamableHTTPServerTransport;
      if (!transport) {
        res.status(404).end("Session not found");
        return;
      } else {
        await transport.handleRequest(req, res);
      }
    } catch (error) {
      console.error("Error in /mcp route:", error);
      sendErrorResponse(res, 500, "Internal server error");
    }
  },
);

app.post(
  "/mcp",
  originValidationMiddleware,
  authMiddleware,
  async (req, res) => {
    const sessionId = req.headers["mcp-session-id"] as string | undefined;

    if (sessionId) {
      console.log(`Received POST message for sessionId ${sessionId}`);
      const headerHolder = sessionHeaderHolders.get(sessionId);
      if (headerHolder) {
        updateHeadersInPlace(
          headerHolder.headers as Record<string, string>,
          getHttpHeaders(req),
        );
      }

      try {
        const transport = webAppTransports.get(
          sessionId,
        ) as StreamableHTTPServerTransport;
        if (!transport) {
          res.status(404).end("Transport not found for sessionId " + sessionId);
        } else {
          await (transport as StreamableHTTPServerTransport).handleRequest(
            req,
            res,
          );
        }
      } catch (error) {
        console.error("Error in /mcp route:", error);
        sendErrorResponse(res, 500, "Internal server error");
      }
    } else {
      console.log("New StreamableHttp connection request");
      let streamableHeaderHolder: ProxyHeaderHolder | undefined;
      try {
        const { transport: serverTransport, headerHolder } =
          await createTransport(req);
        streamableHeaderHolder = headerHolder;

        const webAppTransport = new StreamableHTTPServerTransport({
          sessionIdGenerator: randomUUID,
          onsessioninitialized: (sessionId) => {
            webAppTransports.set(sessionId, webAppTransport);
            serverTransports.set(sessionId, serverTransport!); // eslint-disable-line @typescript-eslint/no-non-null-assertion
            if (headerHolder) {
              sessionHeaderHolders.set(sessionId, headerHolder);
            }
            console.log("Client <-> Proxy  sessionId: " + sessionId);
          },
          onsessionclosed: (sessionId) => {
            webAppTransports.delete(sessionId);
            serverTransports.delete(sessionId);
            sessionHeaderHolders.delete(sessionId);
          },
        });
        console.log("Created StreamableHttp client transport");

        await webAppTransport.start();

        mcpProxy({
          transportToClient: webAppTransport,
          transportToServer: serverTransport,
          headerHolder,
        });

        await (webAppTransport as StreamableHTTPServerTransport).handleRequest(
          req,
          res,
          req.body,
        );
      } catch (error) {
        if (is401Error(error)) {
          console.error(
            "Received 401 Unauthorized from MCP server:",
            error instanceof Error ? error.message : error,
          );
          sendProxiedUnauthorized(res, streamableHeaderHolder);
          return;
        }
        console.error("Error in /mcp POST route:", error);
        sendErrorResponse(res, 500, "Internal server error");
      }
    }
  },
);

app.delete(
  "/mcp",
  originValidationMiddleware,
  authMiddleware,
  async (req, res) => {
    const sessionId = req.headers["mcp-session-id"] as string | undefined;
    console.log(`Received DELETE message for sessionId ${sessionId}`);
    if (sessionId) {
      try {
        const serverTransport = serverTransports.get(
          sessionId,
        ) as StreamableHTTPClientTransport;
        if (!serverTransport) {
          res.status(404).end("Transport not found for sessionId " + sessionId);
        } else {
          await serverTransport.terminateSession();
          await serverTransport.close();
          webAppTransports.delete(sessionId);
          serverTransports.delete(sessionId);
          sessionHeaderHolders.delete(sessionId);
          console.log(`Transports removed for sessionId ${sessionId}`);
        }
        res.status(200).end();
      } catch (error) {
        console.error("Error in /mcp route:", error);
        sendErrorResponse(res, 500, "Internal server error");
      }
    }
  },
);

app.get(
  "/stdio",
  originValidationMiddleware,
  authMiddleware,
  async (req, res) => {
    try {
      console.log("New STDIO connection request");
      const { transport: serverTransport } = await createTransport(req);

      const proxyFullAddress = (req.query.proxyFullAddress as string) || "";
      const prefix = proxyFullAddress || "";
      const endpoint = `${prefix}/message`;

      const webAppTransport = new SSEServerTransport(endpoint, res);
      webAppTransports.set(webAppTransport.sessionId, webAppTransport);
      console.log("Created client transport");

      serverTransports.set(webAppTransport.sessionId, serverTransport);
      console.log("Created server transport");

      await webAppTransport.start();

      (serverTransport as StdioClientTransport).stderr!.on("data", (chunk) => {
        if (chunk.toString().includes("MODULE_NOT_FOUND")) {
          // Server command not found, remove transports
          const message = "Command not found, transports removed";
          webAppTransport.send({
            jsonrpc: "2.0",
            method: "notifications/message",
            params: {
              level: "emergency",
              logger: "proxy",
              data: {
                message,
              },
            },
          });
          webAppTransport.close();
          serverTransport.close();
          webAppTransports.delete(webAppTransport.sessionId);
          serverTransports.delete(webAppTransport.sessionId);
          sessionHeaderHolders.delete(webAppTransport.sessionId);
          console.error(message);
        } else {
          // Inspect message and attempt to assign a RFC 5424 Syslog Protocol level
          let level;
          let message = chunk.toString().trim();
          let ucMsg = chunk.toString().toUpperCase();
          if (ucMsg.includes("DEBUG")) {
            level = "debug";
          } else if (ucMsg.includes("INFO")) {
            level = "info";
          } else if (ucMsg.includes("NOTICE")) {
            level = "notice";
          } else if (ucMsg.includes("WARN")) {
            level = "warning";
          } else if (ucMsg.includes("ERROR")) {
            level = "error";
          } else if (ucMsg.includes("CRITICAL")) {
            level = "critical";
          } else if (ucMsg.includes("ALERT")) {
            level = "alert";
          } else if (ucMsg.includes("EMERGENCY")) {
            level = "emergency";
          } else if (ucMsg.includes("SIGINT")) {
            message = "SIGINT received. Server shutdown.";
            level = "emergency";
          } else if (ucMsg.includes("SIGHUP")) {
            message = "SIGHUP received. Server shutdown.";
            level = "emergency";
          } else if (ucMsg.includes("SIGTERM")) {
            message = "SIGTERM received. Server shutdown.";
            level = "emergency";
          } else {
            level = "info";
          }
          webAppTransport.send({
            jsonrpc: "2.0",
            method: "notifications/message",
            params: {
              level,
              logger: "stdio",
              data: {
                message,
              },
            },
          });
        }
      });

      mcpProxy({
        transportToClient: webAppTransport,
        transportToServer: serverTransport,
      });
    } catch (error) {
      if (is401Error(error)) {
        console.error(
          "Received 401 Unauthorized from MCP server. Authentication failure.",
        );
        sendProxiedUnauthorized(res, undefined);
        return;
      }
      console.error("Error in /stdio route:", error);
      sendErrorResponse(res, 500, "Internal server error");
    }
  },
);

app.get(
  "/sse",
  originValidationMiddleware,
  authMiddleware,
  async (req, res) => {
    let sseHeaderHolder: ProxyHeaderHolder | undefined;
    try {
      console.log(
        "New SSE connection request. NOTE: The SSE transport is deprecated and has been replaced by StreamableHttp",
      );
      const { transport: serverTransport, headerHolder } =
        await createTransport(req);
      sseHeaderHolder = headerHolder;

      const proxyFullAddress = (req.query.proxyFullAddress as string) || "";
      const prefix = proxyFullAddress || "";
      const endpoint = `${prefix}/message`;

      const webAppTransport = new SSEServerTransport(endpoint, res);
      webAppTransports.set(webAppTransport.sessionId, webAppTransport);
      console.log("Created client transport");

      serverTransports.set(webAppTransport.sessionId, serverTransport!); // eslint-disable-line @typescript-eslint/no-non-null-assertion
      if (headerHolder) {
        sessionHeaderHolders.set(webAppTransport.sessionId, headerHolder);
      }
      console.log("Created server transport");

      await webAppTransport.start();

      mcpProxy({
        transportToClient: webAppTransport,
        transportToServer: serverTransport,
        headerHolder,
      });
    } catch (error) {
      if (is401Error(error)) {
        console.error(
          "Received 401 Unauthorized from MCP server. Authentication failure.",
        );
        sendProxiedUnauthorized(res, sseHeaderHolder);
        return;
      } else if (error instanceof SseError && error.code === 404) {
        console.error(
          "Received 404 not found from MCP server. Does the MCP server support SSE?",
        );
        sendErrorResponse(
          res,
          404,
          "MCP server returned 404. Does it support SSE?",
        );
        return;
      } else if (
        error instanceof Error &&
        (error.message.includes("ECONNREFUSED") ||
          (error.cause && String(error.cause).includes("ECONNREFUSED")))
      ) {
        console.error("Connection refused. Is the MCP server running?");
        sendErrorResponse(
          res,
          500,
          "Connection refused. Is the MCP server running?",
        );
        return;
      }
      console.error("Error in /sse route:", error);
      sendErrorResponse(res, 500, "Internal server error");
    }
  },
);

app.post(
  "/message",
  originValidationMiddleware,
  authMiddleware,
  async (req, res) => {
    try {
      const sessionId = req.query.sessionId as string;
      console.log(`Received POST message for sessionId ${sessionId}`);

      const headerHolder = sessionHeaderHolders.get(sessionId);
      if (headerHolder) {
        updateHeadersInPlace(
          headerHolder.headers as Record<string, string>,
          getHttpHeaders(req),
        );
      }

      const transport = webAppTransports.get(sessionId) as SSEServerTransport;
      if (!transport) {
        res.status(404).end("Session not found");
        return;
      }
      await transport.handlePostMessage(req, res);
    } catch (error) {
      console.error("Error in /message route:", error);
      sendErrorResponse(res, 500, "Internal server error");
    }
  },
);

app.get("/health", (req, res) => {
  res.json({
    status: "ok",
  });
});

const MAX_PROXY_REDIRECTS = 5;

// Fetch that follows redirects manually so every hop's target is re-validated
// against assertSafeProxyTarget — otherwise an allowed host could redirect the
// proxy into a blocked internal/metadata address.
//
// On each hop we call assertSafeProxyTarget (which resolves DNS and validates
// every returned IP) and then pass a createPinnedAgent to node-fetch so it
// connects to the IP we just validated instead of re-resolving the hostname.
// This eliminates the TOCTOU window between the block-list check and the
// actual TCP connection that a DNS-rebinding attack would exploit.
//
// What each redirect does to the next hop's request — dropping credentials
// when the origin changes, and the 301/302/303 method and body rewrite — is
// nextRedirectRequest in proxy-redirect.ts.
async function safeProxyFetch(initialUrl: string, init?: RequestInit) {
  let request: ProxyHopRequest = {
    url: new URL(initialUrl),
    method: init?.method ?? "GET",
    body: init?.body as string | undefined,
    headers: normalizeProxyHeaders(init?.headers),
  };

  for (let hop = 0; hop <= MAX_PROXY_REDIRECTS; hop++) {
    const currentUrl = request.url;
    if (!["http:", "https:"].includes(currentUrl.protocol)) {
      throw new ProxyTargetError("Only http/https URLs are allowed");
    }

    // Resolve DNS once, validate every address, and pin the connection to that
    // validated set so node-fetch never does a second DNS lookup. All of them
    // are passed through, so Node's address-family fallback still works while
    // the reachable set stays limited to what was just validated.
    const validatedAddresses = await assertSafeProxyTarget(currentUrl);
    const agent = createPinnedAgent(currentUrl.protocol, validatedAddresses);

    const response = await fetch(currentUrl.toString(), {
      method: request.method,
      headers: request.headers,
      body: request.body,
      redirect: "manual",
      agent,
    });

    if (response.status >= 300 && response.status < 400) {
      const location = response.headers.get("location");
      if (!location) {
        return response;
      }
      request = nextRedirectRequest(request, response.status, location);
      continue;
    }

    return response;
  }

  throw new ProxyTargetError("Too many redirects");
}

app.post(
  "/fetch",
  express.json(),
  originValidationMiddleware,
  authMiddleware,
  async (req, res) => {
    try {
      const { url, init } = req.body as { url: string; init?: RequestInit };

      if (typeof url !== "string" || url.length === 0) {
        res.status(400).json({ error: "Missing or invalid url" });
        return;
      }

      let parsedUrl: URL;
      try {
        parsedUrl = new URL(url);
      } catch {
        res.status(400).json({ error: "Invalid URL" });
        return;
      }

      if (!["http:", "https:"].includes(parsedUrl.protocol)) {
        res.status(400).json({ error: "Only http/https URLs are allowed" });
        return;
      }

      let response: Awaited<ReturnType<typeof safeProxyFetch>>;
      try {
        response = await safeProxyFetch(url, init);
      } catch (error) {
        if (error instanceof ProxyTargetError) {
          res.status(403).json({ error: error.message });
          return;
        }
        throw error;
      }

      // Read the body through a byte cap rather than response.text(), which
      // would buffer whatever the upstream sends. An oversize body is an
      // upstream failure, reported to the client as 502 Bad Gateway.
      let responseBody: string;
      try {
        responseBody = await readCappedBody(response);
      } catch (error) {
        if (error instanceof ProxyResponseTooLargeError) {
          res.status(502).json({ error: error.message });
          return;
        }
        throw error;
      }
      const headers: Record<string, string> = {};
      response.headers.forEach((value, key) => {
        headers[key] = value;
      });

      res.status(response.status).json({
        ok: response.ok,
        status: response.status,
        statusText: response.statusText,
        headers,
        body: responseBody,
      });
    } catch (error) {
      console.error("Error in /fetch route:", error);
      sendErrorResponse(res, 500, "Internal server error");
    }
  },
);

app.get("/config", originValidationMiddleware, authMiddleware, (req, res) => {
  try {
    res.json({
      defaultEnvironment,
      defaultCommand: values.command,
      defaultArgs: values.args,
      defaultTransport: values.transport,
      defaultServerUrl: values["server-url"],
    });
  } catch (error) {
    console.error("Error in /config route:", error);
    sendErrorResponse(res, 500, "Internal server error");
  }
});

app.get(
  "/sandbox",
  sandboxRateLimiter as express.RequestHandler,
  (req, res) => {
    const __filename = fileURLToPath(import.meta.url);
    const __dirname = dirname(__filename);
    const filePath = join(__dirname, "..", "static", "sandbox_proxy.html");
    let sandboxHtml;

    try {
      sandboxHtml = readFileSync(filePath, "utf-8");
    } catch (e) {
      sandboxHtml = "MCP Apps sandbox not loaded: " + e;
    }

    res.set("Cache-Control", "no-cache, no-store, max-age=0");
    res.send(sandboxHtml);
  },
);

const PORT = parseInt(
  process.env.SERVER_PORT || DEFAULT_MCP_PROXY_LISTEN_PORT,
  10,
);
const HOST = process.env.HOST || "localhost";

const server = app.listen(PORT, HOST);
server.on("listening", () => {
  console.log(
    `\n⚠️  @modelcontextprotocol/inspector v1 is deprecated and reaches end of life on 2027-01-01.\n` +
      `    Upgrade:  npx @modelcontextprotocol/inspector@latest\n` +
      `    Until then v1 receives security fixes only; after that, no fixes of any kind.\n`,
  );
  console.log(`⚙️ Proxy server listening on ${HOST}:${PORT}`);
  if (!authDisabled) {
    console.log(
      `🔑 Session token: ${sessionToken}\n   ` +
        `Use this token to authenticate requests or set DANGEROUSLY_OMIT_AUTH=true to disable auth`,
    );
  } else {
    console.log(
      `⚠️  WARNING: Authentication is disabled. This is not recommended.`,
    );
  }
  if (allowSameOriginApi) {
    console.log(
      `⚠️  WARNING: DANGEROUSLY_ALLOW_SAME_ORIGIN_API is set. Same-origin browser ` +
        `requests to the proxy API are allowed, including from documents the ` +
        `proxy serves itself (the MCP Apps sandbox). Opening MCP App links with ` +
        `noopener in the client is the only remaining layer.`,
    );
  }
});
server.on("error", (err) => {
  if (err.message.includes(`EADDRINUSE`)) {
    console.error(`❌  Proxy Server PORT IS IN USE at port ${PORT} ❌ `);
  } else {
    console.error(err.message);
  }
  process.exit(1);
});
