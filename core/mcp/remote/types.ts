/**
 * Types for the remote transport protocol.
 */

import type {
  MCPServerConfig,
  FetchRequestEntryBase,
  InspectorServerSettings,
  ServerType,
} from "../types.js";
import type { JSONRPCMessage } from "@modelcontextprotocol/client";
import type { AuthChallenge } from "../../auth/challenge.js";
import type { OAuthTokens } from "@modelcontextprotocol/client";
import type { CompleteDpopKey } from "../../auth/dpop.js";

/** OAuth token set pushed to the remote backend for upstream MCP Bearer auth. */
export interface RemoteMcpOAuthTokens {
  access_token: string;
  token_type: string;
  expires_in?: number;
  refresh_token?: string;
  scope?: string;
  id_token?: string;
}

/**
 * Auth credentials for the upstream MCP transport on the remote backend.
 * Extensible so server-side token refresh can be added without a new API shape.
 */
export interface RemoteAuthState {
  /** Bearer tokens for HTTP MCP transports (streamable-http / SSE). */
  oauthTokens?: RemoteMcpOAuthTokens;
  /**
   * OAuth client credentials for server-side refresh at the token endpoint.
   * Optional today while the browser owns interactive OAuth and refresh.
   */
  oauthClient?: {
    client_id: string;
    client_secret?: string;
  };
  /**
   * The DPoP proof key the tokens are bound to (#2981), when the server has
   * DPoP on. The browser runs the token exchange, but the backend presents the
   * tokens, so the key travels with them — the same key, never a second one.
   * Key material: never log it.
   */
  dpopKey?: CompleteDpopKey;
}

export function oauthTokensToRemoteAuthState(
  tokens: OAuthTokens | RemoteMcpOAuthTokens,
): RemoteAuthState {
  return {
    oauthTokens: {
      access_token: tokens.access_token,
      token_type: tokens.token_type,
      expires_in: tokens.expires_in,
      refresh_token: tokens.refresh_token,
      scope: tokens.scope,
      id_token: tokens.id_token,
    },
  };
}

export interface RemoteConnectRequest {
  /** MCP server config (stdio, sse, or streamable-http) */
  config: MCPServerConfig;
  /**
   * Optional per-server runtime settings (headers, etc.). When supplied the
   * backend sources transport-level headers from settings.headers rather than
   * from the legacy `config.headers` field (which has been removed).
   */
  settings?: InspectorServerSettings;
  /**
   * Initial auth for upstream MCP HTTP transports.
   * Prefer {@link authState}; {@link oauthTokens} is accepted for compatibility.
   */
  authState?: RemoteAuthState;
  /** @deprecated Prefer {@link authState}. */
  oauthTokens?: RemoteMcpOAuthTokens;
  /**
   * The display name of the server this session connects to (#2831). Only a
   * label for `GET /api/mcp/sessions` — the config carries no name of its own,
   * and the backend never acts on it.
   */
  serverName?: string;
}

/**
 * One live backend MCP session, as listed by `GET /api/mcp/sessions` (#2831).
 * Lets an operator find a session whose tab went away and terminate it with
 * `DELETE /api/mcp/sessions/:sessionId` without restarting the Inspector.
 */
export interface RemoteSessionSummary {
  sessionId: string;
  /** The name the browser connected under; absent from an older client. */
  serverName?: string;
  transport: ServerType;
  /** ISO timestamp of the connect. */
  createdAt: string;
  /** Whether a browser is attached to the session's event stream right now. */
  consumerAttached: boolean;
  /**
   * ISO timestamp a consumer was last attached — the current time while one
   * is — or `null` when none has ever attached.
   */
  lastConsumerSeenAt: string | null;
  /** Events held for a consumer that is not attached. */
  queuedEvents: number;
  /** Whether the upstream transport has already closed. */
  transportDead: boolean;
}

export interface RemoteSessionListResponse {
  sessions: RemoteSessionSummary[];
}

export interface RemoteSetAuthStateRequest {
  sessionId: string;
  authState: RemoteAuthState;
}

export interface RemoteSetAuthStateResponse {
  ok: true;
}

export interface RemoteConnectResponseSuccess {
  ok: true;
  sessionId: string;
}

export interface RemoteConnectResponseAuthChallenge {
  ok: false;
  kind: "auth_challenge";
  authChallenge: AuthChallenge;
}

export interface RemoteConnectResponseTransportError {
  ok: false;
  kind: "transport_error";
  error: string;
}

export type RemoteConnectResponse =
  | RemoteConnectResponseSuccess
  | RemoteConnectResponseAuthChallenge
  | RemoteConnectResponseTransportError
  | { sessionId: string };

/**
 * The HTTP classification an upstream `SdkHttpError` carried, relayed so the
 * browser can rebuild the same error class (#2660). The SDK's era-negotiation
 * probe classifies a failed `server/discover` by HTTP status — 401/403 auth,
 * 5xx abort, any other 4xx falls back to the legacy handshake — and only an
 * `SdkHttpError` reaches that branch. Flattened to a message string, a 400
 * from a 2025-only server read as a network error and failed the connect.
 */
export interface RemoteHttpErrorData {
  /** The `SdkErrorCode` the upstream transport threw with. */
  code: string;
  status: number;
  statusText?: string;
  /** The upstream response body, which the probe parses for a JSON-RPC error. */
  text?: string;
  /**
   * The upstream `Retry-After` header on a `429`, which the SDK's error does
   * not carry; read off the backend's own tracked fetch (#2442).
   */
  retryAfter?: string;
}

export type RemoteSendResponse =
  | { ok: true }
  | {
      ok: false;
      kind: "auth_challenge";
      authChallenge: AuthChallenge;
    }
  | {
      ok: false;
      kind: "transport_error";
      error: string;
      /** Present only when the upstream failure was an `SdkHttpError`. */
      http?: RemoteHttpErrorData;
    };

export interface RemoteSendRequest {
  message: JSONRPCMessage;
  /** Optional, for associating response with request (e.g. streamable-http) */
  relatedRequestId?: string | number;
  /**
   * Per-send `Mcp-Param-*` headers (SEP-2243 mirroring). The backend applies
   * them to the upstream `transport.send`, filtered to the `Mcp-Param-` prefix.
   */
  headers?: Record<string, string>;
  /**
   * MCP protocol version negotiated by the client's `initialize`. The backend
   * applies it to the upstream transport before the send so HTTP transports
   * stamp `Mcp-Protocol-Version` on this and every later request (#1935).
   */
  protocolVersion?: string;
}

export type RemoteEventType =
  | "message"
  | "fetch_request"
  | "fetch_request_body_update"
  | "fetch_stream_update"
  | "stdio_log"
  | "transport_error"
  | "auth_challenge";

export interface RemoteEventMessage {
  type: "message";
  data: unknown;
}

export interface RemoteEventFetchRequest {
  type: "fetch_request";
  data: FetchRequestEntryBase;
}

export interface RemoteEventFetchRequestBodyUpdate {
  type: "fetch_request_body_update";
  data: { id: string; responseBody: string };
}

/**
 * A long-lived stream's lifecycle, forwarded from the backend's fetch tracker
 * (#2318). `closedAt` is an ISO string on the wire; the browser transport
 * rebuilds the `Date` the way it does for `fetch_request`'s timestamp.
 */
export interface RemoteEventFetchStreamUpdate {
  type: "fetch_stream_update";
  data: { id: string; eventCount: number; closedAt?: string };
}

export interface RemoteEventStdioLog {
  type: "stdio_log";
  data: { timestamp: string; message: string };
}

export interface RemoteEventTransportError {
  type: "transport_error";
  data: {
    error: string;
    code?: string | number;
  };
}

export interface RemoteEventAuthChallenge {
  type: "auth_challenge";
  data: AuthChallenge;
}

export type RemoteEvent =
  | RemoteEventMessage
  | RemoteEventFetchRequest
  | RemoteEventFetchRequestBodyUpdate
  | RemoteEventFetchStreamUpdate
  | RemoteEventStdioLog
  | RemoteEventTransportError
  | RemoteEventAuthChallenge;
