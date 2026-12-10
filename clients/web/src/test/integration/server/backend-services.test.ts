/**
 * `startBackendServices` (#3203): the sequence the production server and the
 * dev Vite plugin share. The real controllers and API app are exercised
 * end to end by the server integration tests; this file pins the wiring itself
 * — start order, what reaches `createRemoteApp`, and close order — against
 * stand-ins, including the branches a real start never takes (no sandbox URL,
 * no initial servers).
 */
import { describe, it, expect, vi, beforeEach } from "vitest";
import type { WebServerConfig } from "../../../../server/web-server-config.js";

const calls: string[] = [];
let sandboxUrl: string | null = "http://127.0.0.1:7001/sandbox";
const publish = vi.fn<(doc: unknown) => string>(
  () => "http://127.0.0.1:7002/app-document/x",
);
let remoteOptions: Record<string, unknown> | undefined;

vi.mock("../../../../server/sandbox-controller.js", () => ({
  createSandboxController: () => ({
    start: async () => {
      calls.push("sandbox.start");
    },
    close: async () => {
      calls.push("sandbox.close");
    },
    getUrl: () => sandboxUrl,
  }),
}));

vi.mock("../../../../server/app-origin-controller.js", () => ({
  appDocumentEmbedders: () => [],
  createAppOriginController: () => ({
    start: async () => {
      calls.push("appOrigin.start");
    },
    close: async () => {
      calls.push("appOrigin.close");
    },
    publish: (doc: unknown) => publish(doc),
  }),
}));

vi.mock("../../../../../../core/auth/node/secret-store-selection.ts", () => ({
  getSecretStorageInfo: async () => {
    calls.push("secretStorage");
    return { kind: "memory" };
  },
}));

vi.mock("../../../../../../core/mcp/remote/node/server.ts", () => ({
  createRemoteApp: (options: Record<string, unknown>) => {
    calls.push("createRemoteApp");
    remoteOptions = options;
    return {
      app: {},
      authToken: "generated",
      webhookReceiverApp: undefined,
      close: async () => {
        calls.push("api.close");
      },
    };
  },
}));

const { startBackendServices } =
  await import("../../../../server/backend-services.js");

function config(overrides: Partial<WebServerConfig> = {}): WebServerConfig {
  return {
    port: 6274,
    hostname: "127.0.0.1",
    authToken: "",
    dangerouslyOmitAuth: false,
    initialMcpConfig: null,
    mcpConfigPath: undefined,
    writable: false,
    initialServers: null,
    storageDir: undefined,
    allowedOrigins: ["http://127.0.0.1:6274"],
    sandboxPort: 0,
    sandboxHost: "127.0.0.1",
    autoOpen: false,
    ...overrides,
  } as WebServerConfig;
}

describe("startBackendServices (#3203)", () => {
  beforeEach(() => {
    calls.length = 0;
    sandboxUrl = "http://127.0.0.1:7001/sandbox";
    remoteOptions = undefined;
    publish.mockClear();
  });

  it("starts the sandbox, then the app origin, then builds the API", async () => {
    const backend = await startBackendServices(config(), "tok");
    expect(calls).toEqual([
      "sandbox.start",
      "appOrigin.start",
      "secretStorage",
      "createRemoteApp",
    ]);
    expect(backend.sandboxUrl).toBe("http://127.0.0.1:7001/sandbox");
    expect(backend.secretStorage).toEqual({ kind: "memory" });
    expect(backend.remote.authToken).toBe("generated");
    expect(remoteOptions).toMatchObject({
      authToken: "tok",
      sandboxUrl: "http://127.0.0.1:7001/sandbox",
      initialServers: undefined,
    });
  });

  it("passes no sandbox URL when the sandbox is not listening", async () => {
    sandboxUrl = null;
    const servers = { mcpServers: {} };
    const backend = await startBackendServices(
      config({ initialServers: servers }),
      undefined,
    );
    expect(backend.sandboxUrl).toBeNull();
    expect(remoteOptions).toMatchObject({
      authToken: undefined,
      sandboxUrl: undefined,
      initialServers: servers,
    });
  });

  it("publishes app documents through the app origin", async () => {
    await startBackendServices(config(), "tok");
    const publishAppDocument = remoteOptions?.publishAppDocument as (
      doc: unknown,
    ) => unknown;
    const doc = { html: "<p>app</p>" };
    expect(publishAppDocument(doc)).toBe(
      "http://127.0.0.1:7002/app-document/x",
    );
    expect(publish).toHaveBeenCalledWith(doc);
  });

  it("closes the API, then the sandbox, then the app origin", async () => {
    const backend = await startBackendServices(config(), "tok");
    calls.length = 0;
    await backend.close();
    expect(calls).toEqual(["api.close", "sandbox.close", "appOrigin.close"]);
  });
});
