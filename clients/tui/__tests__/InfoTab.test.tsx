import { describe, it, expect, vi } from "vitest";
import { render } from "./helpers/renderTui";

// MUST mock ink-scroll-view: the real ScrollView renders a placeholder minimap
// in the non-TTY test env and never mounts its children. This passthrough
// renders children directly and stubs scrollBy/scrollTo/getViewportHeight.
vi.mock("ink-scroll-view", () => import("./helpers/inkScrollViewMock.js"));

import type {
  MCPServerConfig,
  ServerState,
} from "@inspector/core/mcp/index.js";
import { headersToServerSettings } from "@inspector/core/mcp/node/servers.js";
import { InfoTab } from "../src/components/InfoTab.js";

// Ink processes stdin keypresses asynchronously — await this after stdin.write
// and after rerender() before asserting.
const tick = async () => {
  // Flush several macrotask cycles so an effect -> setState -> re-render chain
  // settles before assertions, even on slow/loaded CI (a single tick can race).
  for (let i = 0; i < 8; i++)
    await new Promise((resolve) => setTimeout(resolve, 4));
};

// Real terminal escape sequences (with the leading ESC) so ink reliably parses
// them as arrow / page keys.
const ESC = String.fromCharCode(27);
const UP = `${ESC}[A`;
const DOWN = `${ESC}[B`;
const PAGE_UP = `${ESC}[5~`;
const PAGE_DOWN = `${ESC}[6~`;

const stdioConfig: MCPServerConfig = {
  type: "stdio",
  command: "node",
  args: ["server.js", "--flag"],
  env: { FOO: "bar", BAZ: "qux" },
  cwd: "/tmp/work",
};

const baseState: ServerState = {
  status: "disconnected",
  error: null,
  resources: [],
  prompts: [],
  tools: [],
  stderrLogs: [],
};

describe("InfoTab", () => {
  it("renders nothing beyond the header when serverName is null", () => {
    const { lastFrame } = render(
      <InfoTab
        serverName={null}
        serverConfig={null}
        serverState={null}
        width={80}
        height={20}
      />,
    );
    const frame = lastFrame() ?? "";
    expect(frame).toContain("Info");
    expect(frame).not.toContain("Server Configuration");
  });

  it("renders 'No configuration available' when config is null", () => {
    const { lastFrame } = render(
      <InfoTab
        serverName="my-server"
        serverConfig={null}
        serverState={baseState}
        width={80}
        height={20}
      />,
    );
    const frame = lastFrame() ?? "";
    expect(frame).toContain("Server Configuration");
    expect(frame).toContain("No configuration available");
    expect(frame).toContain("Server not connected");
  });

  it("renders a full stdio config (command, args, env, cwd)", () => {
    const { lastFrame } = render(
      <InfoTab
        serverName="my-server"
        serverConfig={stdioConfig}
        serverState={baseState}
        width={80}
        height={20}
      />,
    );
    const frame = lastFrame() ?? "";
    expect(frame).toContain("Type: stdio");
    expect(frame).toContain("Command: node");
    expect(frame).toContain("Args:");
    expect(frame).toContain("server.js");
    expect(frame).toContain("--flag");
    expect(frame).toContain("Env:");
    expect(frame).toContain("FOO=[redacted], BAZ=[redacted]");
    expect(frame).toContain("CWD: /tmp/work");
  });

  // #3229: every env value is masked, as `servers/show` masks it — including
  // one whose name does not look like a credential's.
  it("never renders an env value", () => {
    const { lastFrame } = render(
      <InfoTab
        serverName="my-server"
        serverConfig={{
          type: "stdio",
          command: "node",
          env: { API_KEY: "sk-test-123", DB: "postgres://u:hunter2@db" },
        }}
        serverState={baseState}
        width={80}
        height={20}
      />,
    );
    const frame = lastFrame() ?? "";
    expect(frame).toContain("Env: API_KEY=[redacted], DB=[redacted]");
    expect(frame).not.toContain("sk-test-123");
    expect(frame).not.toContain("hunter2");
  });

  it("renders a stdio config with type omitted (undefined defaults to stdio)", () => {
    const config: MCPServerConfig = {
      command: "python",
    };
    const { lastFrame } = render(
      <InfoTab
        serverName="my-server"
        serverConfig={config}
        serverState={baseState}
        width={80}
        height={20}
      />,
    );
    const frame = lastFrame() ?? "";
    expect(frame).toContain("Type: stdio");
    expect(frame).toContain("Command: python");
    // No args/env/cwd → those optional blocks are skipped
    expect(frame).not.toContain("Args:");
    expect(frame).not.toContain("Env:");
    expect(frame).not.toContain("CWD:");
  });

  it("renders an sse config with headers", () => {
    const config: MCPServerConfig = {
      type: "sse",
      url: "https://example.com/sse",
    };
    const { lastFrame } = render(
      <InfoTab
        serverName="my-server"
        serverConfig={config}
        serverSettings={headersToServerSettings({ Authorization: "Bearer x" })}
        serverState={baseState}
        width={80}
        height={20}
      />,
    );
    const frame = lastFrame() ?? "";
    expect(frame).toContain("Type: sse");
    expect(frame).toContain("URL: https://example.com/sse");
    expect(frame).toContain("Headers:");
    // A credential header's value is masked (#3131).
    expect(frame).toContain("Authorization=[REDACTED]");
    expect(frame).not.toContain("Bearer x");
  });

  it("renders an sse config without headers", () => {
    const config: MCPServerConfig = {
      type: "sse",
      url: "https://example.com/sse",
    };
    const { lastFrame } = render(
      <InfoTab
        serverName="my-server"
        serverConfig={config}
        serverState={baseState}
        width={80}
        height={20}
      />,
    );
    const frame = lastFrame() ?? "";
    expect(frame).toContain("Type: sse");
    expect(frame).not.toContain("Headers:");
  });

  it("renders a streamable-http config with headers", () => {
    const config: MCPServerConfig = {
      type: "streamable-http",
      url: "https://example.com/mcp",
    };
    const { lastFrame } = render(
      <InfoTab
        serverName="my-server"
        serverConfig={config}
        serverSettings={headersToServerSettings({ "X-Key": "abc" })}
        serverState={baseState}
        width={80}
        height={20}
      />,
    );
    const frame = lastFrame() ?? "";
    expect(frame).toContain("Type: streamable-http");
    expect(frame).toContain("URL: https://example.com/mcp");
    expect(frame).toContain("Headers:");
    expect(frame).toContain("X-Key=abc");
  });

  it("masks credential headers and URL query tokens, keeping the rest readable (#3131)", () => {
    const config: MCPServerConfig = {
      type: "streamable-http",
      url: "https://example.com/mcp?access_token=SECRETQ999&tenant=acme",
    };
    const { lastFrame } = render(
      <InfoTab
        serverName="my-server"
        serverConfig={config}
        serverSettings={headersToServerSettings({
          Authorization: "Bearer SECRETAUTH123",
          "X-Auth-Token": "SECRETXAT456",
          "Ocp-Apim-Subscription-Key": "SECRETOCP789",
          DPoP: "SECRETDPOP000",
          "X-Tenant": "acme-visible",
        })}
        serverState={baseState}
        width={400}
        height={20}
      />,
    );
    const frame = lastFrame() ?? "";
    for (const secret of [
      "SECRETQ999",
      "SECRETAUTH123",
      "SECRETXAT456",
      "SECRETOCP789",
      "SECRETDPOP000",
    ]) {
      expect(frame).not.toContain(secret);
    }
    expect(frame).toContain(
      "URL: https://example.com/mcp?access_token=%5BREDACTED%5D&tenant=acme",
    );
    expect(frame).toContain("Authorization=[REDACTED]");
    expect(frame).toContain("X-Auth-Token=[REDACTED]");
    expect(frame).toContain("Ocp-Apim-Subscription-Key=[REDACTED]");
    expect(frame).toContain("DPoP=[REDACTED]");
    // Non-credential headers and query params stay readable.
    expect(frame).toContain("X-Tenant=acme-visible");
  });

  it("masks a credential query token in an sse URL (#3131)", () => {
    const config: MCPServerConfig = {
      type: "sse",
      url: "https://example.com/sse?token=SECRETSSE1",
    };
    const { lastFrame } = render(
      <InfoTab
        serverName="my-server"
        serverConfig={config}
        serverState={baseState}
        width={200}
        height={20}
      />,
    );
    const frame = lastFrame() ?? "";
    expect(frame).not.toContain("SECRETSSE1");
    expect(frame).toContain(
      "URL: https://example.com/sse?token=%5BREDACTED%5D",
    );
  });

  it("renders a streamable-http config without headers", () => {
    const config: MCPServerConfig = {
      type: "streamable-http",
      url: "https://example.com/mcp",
    };
    const { lastFrame } = render(
      <InfoTab
        serverName="my-server"
        serverConfig={config}
        serverState={baseState}
        width={80}
        height={20}
      />,
    );
    const frame = lastFrame() ?? "";
    expect(frame).toContain("Type: streamable-http");
    expect(frame).not.toContain("Headers:");
  });

  it("renders connected server information (name, version, instructions)", () => {
    const state: ServerState = {
      ...baseState,
      status: "connected",
      serverInfo: { name: "Test Server", version: "1.2.3" },
      instructions: "Use me wisely",
    };
    const { lastFrame } = render(
      <InfoTab
        serverName="my-server"
        serverConfig={stdioConfig}
        serverState={state}
        width={80}
        height={30}
      />,
    );
    const frame = lastFrame() ?? "";
    expect(frame).toContain("Server Information");
    expect(frame).toContain("Name: Test Server");
    expect(frame).toContain("Version: 1.2.3");
    expect(frame).toContain("Instructions:");
    expect(frame).toContain("Use me wisely");
  });

  it("renders connected server info without optional fields", () => {
    const state: ServerState = {
      ...baseState,
      status: "connected",
      serverInfo: { name: "", version: "" },
    };
    const { lastFrame } = render(
      <InfoTab
        serverName="my-server"
        serverConfig={stdioConfig}
        serverState={state}
        width={80}
        height={30}
      />,
    );
    const frame = lastFrame() ?? "";
    expect(frame).toContain("Server Information");
    expect(frame).not.toContain("Name:");
    expect(frame).not.toContain("Version:");
    expect(frame).not.toContain("Instructions:");
  });

  it("does not render Server Information when connected but no serverInfo", () => {
    const state: ServerState = {
      ...baseState,
      status: "connected",
    };
    const { lastFrame } = render(
      <InfoTab
        serverName="my-server"
        serverConfig={stdioConfig}
        serverState={state}
        width={80}
        height={30}
      />,
    );
    expect(lastFrame() ?? "").not.toContain("Server Information");
  });

  it("renders an error status with error message", () => {
    const state: ServerState = {
      ...baseState,
      status: "error",
      error: "boom failed to connect",
    };
    const { lastFrame } = render(
      <InfoTab
        serverName="my-server"
        serverConfig={null}
        serverState={state}
        width={80}
        height={40}
      />,
    );
    const frame = lastFrame() ?? "";
    expect(frame).toContain("Error");
    expect(frame).toContain("boom failed to connect");
  });

  it("renders an error status without an error message", () => {
    const state: ServerState = {
      ...baseState,
      status: "error",
      error: null,
    };
    const { lastFrame } = render(
      <InfoTab
        serverName="my-server"
        serverConfig={null}
        serverState={state}
        width={80}
        height={40}
      />,
    );
    expect(lastFrame() ?? "").toContain("Error");
  });

  it("shows the footer and handles scroll keys when focused", async () => {
    const { lastFrame, stdin } = render(
      <InfoTab
        serverName="my-server"
        serverConfig={stdioConfig}
        serverState={baseState}
        width={80}
        height={20}
        focused
      />,
    );
    const frame = lastFrame() ?? "";
    expect(frame).toContain("to scroll");

    // Drive every useInput branch
    stdin.write("[A"); // up arrow
    await tick();
    stdin.write("[B"); // down arrow
    await tick();
    stdin.write("[5~"); // pageUp
    await tick();
    stdin.write("[6~"); // pageDown
    await tick();
    // A non-handled key (no branch) to exercise the else fall-through
    stdin.write("x");
    await tick();

    expect(lastFrame() ?? "").toContain("Info");
  });

  it("renders no config details for an unrecognized server type", () => {
    // type is none of stdio / sse / streamable-http → the final `: null`
    // ternary branch in the config block. Double cast, not a partial mock:
    // the value is deliberately outside `MCPServerConfig`'s `type` union, so
    // no single cast relates it.
    const config = {
      type: "websocket",
      url: "ws://example.com",
    } as unknown as MCPServerConfig;
    const { lastFrame } = render(
      <InfoTab
        serverName="my-server"
        serverConfig={config}
        serverState={baseState}
        width={80}
        height={20}
      />,
    );
    const frame = lastFrame() ?? "";
    expect(frame).toContain("Server Configuration");
    expect(frame).not.toContain("Type: stdio");
    expect(frame).not.toContain("Type: sse");
    expect(frame).not.toContain("Type: streamable-http");
  });

  it("handles scroll keys when focused but the scroll ref is null", async () => {
    // serverName is null → no ScrollView mounts, so scrollViewRef.current is
    // null. The handler is still active (isActive: focused), so the keys
    // exercise the optional-chaining + `getViewportHeight() || 1` fallbacks.
    const { stdin } = render(
      <InfoTab
        serverName={null}
        serverConfig={null}
        serverState={null}
        width={80}
        height={20}
        focused
      />,
    );
    stdin.write(UP);
    await tick();
    stdin.write(DOWN);
    await tick();
    stdin.write(PAGE_UP); // null ref → `|| 1`
    await tick();
    stdin.write(PAGE_DOWN); // null ref → `|| 1`
    await tick();
    expect(true).toBe(true);
  });

  it("does not show the footer when not focused", () => {
    const { lastFrame } = render(
      <InfoTab
        serverName="my-server"
        serverConfig={stdioConfig}
        serverState={baseState}
        width={80}
        height={20}
      />,
    );
    expect(lastFrame() ?? "").not.toContain("to scroll");
  });

  describe("roots (#2432)", () => {
    it("lists the advertised roots, with and without a name", () => {
      const { lastFrame } = render(
        <InfoTab
          serverName="my-server"
          serverConfig={stdioConfig}
          serverState={baseState}
          width={80}
          height={60}
          roots={[{ uri: "file:///a", name: "alpha" }, { uri: "file:///b" }]}
        />,
      );
      const frame = lastFrame() ?? "";
      expect(frame).toContain("Roots (2)");
      expect(frame).toContain("file:///a (alpha)");
      expect(frame).toContain("file:///b");
    });

    it("says None when no roots are advertised", () => {
      const { lastFrame } = render(
        <InfoTab
          serverName="my-server"
          serverConfig={stdioConfig}
          serverState={baseState}
          width={80}
          height={60}
        />,
      );
      expect(lastFrame() ?? "").toContain("Roots (0)");
      expect(lastFrame() ?? "").toContain("None");
    });

    it("opens the roots editor on 'e' when focused", async () => {
      const onEditRoots = vi.fn();
      const { stdin, lastFrame } = render(
        <InfoTab
          serverName="my-server"
          serverConfig={stdioConfig}
          serverState={baseState}
          width={80}
          height={60}
          focused
          onEditRoots={onEditRoots}
        />,
      );
      expect(lastFrame() ?? "").toContain("e to edit roots");
      stdin.write("e");
      await tick();
      expect(onEditRoots).toHaveBeenCalledTimes(1);
    });

    it("ignores 'e' when no editor is wired", async () => {
      const { stdin, lastFrame } = render(
        <InfoTab
          serverName="my-server"
          serverConfig={stdioConfig}
          serverState={baseState}
          width={80}
          height={60}
          focused
        />,
      );
      stdin.write("e");
      await tick();
      expect(lastFrame() ?? "").not.toContain("e to edit roots");
    });
  });
});
