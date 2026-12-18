import type {
  ConnectionState,
  MCPServerConfig,
} from "@inspector/core/mcp/types.js";
import type { Meta, StoryObj } from "@storybook/react-vite";
import { fn } from "storybook/test";
import { ServerCard } from "./ServerCard";

const stdioConfig: MCPServerConfig = {
  command: "npx -y @modelcontextprotocol/server-everything",
};

const httpConfig: MCPServerConfig = {
  type: "streamable-http",
  url: "https://api.example.com/mcp",
};

const connected: ConnectionState = {
  status: "connected",
  protocolVersion: "2025-06-18",
};
const disconnected: ConnectionState = { status: "disconnected" };
const connecting: ConnectionState = { status: "connecting" };
const failed: ConnectionState = {
  status: "error",
  retryCount: 3,
  error: {
    message: "Connection refused",
    details:
      "ECONNREFUSED 127.0.0.1:3000 - The server process exited unexpectedly.",
  },
};

const meta: Meta<typeof ServerCard> = {
  title: "Groups/ServerCard",
  component: ServerCard,
  args: {
    onToggleConnection: fn(),
    onConnectionInfo: fn(),
    onSettings: fn(),
    onEdit: fn(),
    onClone: fn(),
    onRemove: fn(),
  },
};

export default meta;
type Story = StoryObj<typeof ServerCard>;

export const Connected: Story = {
  args: {
    id: "7f3b2a8e-1c4d-4e5f-9a0b-3c2d1e4f5a6b",
    name: "My MCP Server",
    config: stdioConfig,
    info: { name: "My MCP Server", version: "1.2.0" },
    connection: connected,
  },
};

export const Disconnected: Story = {
  args: {
    id: "7f3b2a8e-1c4d-4e5f-9a0b-3c2d1e4f5a6b",
    name: "My MCP Server",
    config: stdioConfig,
    info: { name: "My MCP Server", version: "1.2.0" },
    connection: disconnected,
  },
};

export const Connecting: Story = {
  args: {
    id: "7f3b2a8e-1c4d-4e5f-9a0b-3c2d1e4f5a6b",
    name: "My MCP Server",
    config: stdioConfig,
    info: { name: "My MCP Server", version: "1.2.0" },
    connection: connecting,
  },
};

export const Failed: Story = {
  args: {
    id: "7f3b2a8e-1c4d-4e5f-9a0b-3c2d1e4f5a6b",
    name: "My MCP Server",
    config: stdioConfig,
    info: { name: "My MCP Server", version: "1.2.0" },
    connection: failed,
  },
};

// The red border flagging a server whose last connection attempt failed
// (#1621). The status settles back to "disconnected" (the failure clears the
// active session), but the border persists until another server is
// connected/attempted.
export const ErroredBorder: Story = {
  args: {
    id: "3d2c1b0a-9f8e-4d6c-8b7a-1a2b3c4d5e6f",
    name: "My MCP Server",
    config: stdioConfig,
    info: { name: "My MCP Server", version: "1.2.0" },
    connection: disconnected,
    errored: true,
  },
};

// The failure reason kept on the errored card (#2783), so it is still there
// after the toast that first reported it auto-closes. A long transport error
// with a URL in it wraps inside the card rather than running under the border.
export const ErroredWithReason: Story = {
  args: {
    id: "5e4d3c2b-1a0f-4e9d-8c7b-6a5f4e3d2c1b",
    name: "Legacy SSE Server",
    config: { type: "sse", url: "https://mcp.example.com/sse" },
    connection: disconnected,
    errored: true,
    errorMessage:
      'Remote connect failed (500): {"error":"Failed to start transport: Endpoint origin does not match connection origin: http://10.0.0.5:8000"}',
  },
};

// The server refused the connection's protocol version (#3274): the original
// error stays, followed by the era to switch to and a link to the setting.
export const ErroredEraMismatch: Story = {
  args: {
    id: "6f5e4d3c-2b1a-4f0e-9d8c-7b6a5f4e3d2c",
    name: "Modern-only Server",
    config: { type: "streamable-http", url: "http://127.0.0.1:8080/mcp" },
    connection: disconnected,
    errored: true,
    errorMessage:
      'Error POSTing to endpoint: {"jsonrpc":"2.0","id":0,"error":{"code":-32022,"message":"Unsupported protocol version 2025-11-25","data":{"supported":["2026-07-28"],"requested":"2025-11-25"}}}',
    eraMismatch: {
      configuredEra: "legacy",
      supported: ["2026-07-28"],
      suggestedEras: ["modern", "auto"],
    },
  },
};

// A read-only session has no Server Settings, so the advice names the config
// field and launch flag instead.
export const ErroredEraMismatchReadOnly: Story = {
  args: { ...ErroredEraMismatch.args, writable: false },
};

// The green border flagging the server that just connected (#1682) — the
// success mirror of ErroredBorder. It persists while connected and clears on
// disconnect or a new connection attempt.
export const JustConnected: Story = {
  args: {
    id: "3d2c1b0a-9f8e-4d6c-8b7a-1a2b3c4d5e6f",
    name: "My MCP Server",
    config: stdioConfig,
    info: { name: "My MCP Server", version: "1.2.0" },
    connection: connected,
    justConnected: true,
  },
};

export const LongServerName: Story = {
  args: {
    id: "a1b2c3d4-e5f6-4789-9abc-def012345678",
    name: "my-organization-super-long-experimental-mcp-server-with-many-features-v2",
    config: {
      command:
        "npx -y @my-organization/super-long-experimental-mcp-server-with-many-features-v2",
    },
    info: {
      name: "my-organization-super-long-experimental-mcp-server-with-many-features-v2",
      version: "1.0.0-beta.42",
    },
    connection: connected,
  },
};

export const HttpDirect: Story = {
  args: {
    id: "9e8d7c6b-5a4f-4321-bdc6-fedcba098765",
    name: "Remote API Server",
    config: httpConfig,
    info: { name: "Remote API Server", version: "2.0.0" },
    connection: connected,
  },
};

/** An idle HTTP server with stored OAuth credentials (#3099). */
export const DisconnectedWithStoredOAuth: Story = {
  args: {
    id: "9e8d7c6b-5a4f-4321-bdc6-fedcba098765",
    name: "Remote API Server",
    config: httpConfig,
    info: { name: "Remote API Server", version: "2.0.0" },
    connection: disconnected,
    onClearOAuth: fn(),
    selected: true,
  },
};

export const CompactConnected: Story = {
  args: {
    id: "7f3b2a8e-1c4d-4e5f-9a0b-3c2d1e4f5a6b",
    name: "My MCP Server",
    config: stdioConfig,
    info: { name: "My MCP Server", version: "1.2.0" },
    connection: connected,
    compact: true,
  },
};

export const CompactDisconnected: Story = {
  args: {
    id: "7f3b2a8e-1c4d-4e5f-9a0b-3c2d1e4f5a6b",
    name: "My MCP Server",
    config: stdioConfig,
    info: { name: "My MCP Server", version: "1.2.0" },
    connection: disconnected,
    compact: true,
  },
};
