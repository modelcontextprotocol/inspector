import { describe, it, expect, vi, beforeEach } from "vitest";
import {
  AccessTokenRejectedError,
  AuthChallengeError,
} from "@inspector/core/auth/challenge.js";
import { InspectorClient } from "@inspector/core/mcp/inspectorClient.js";

describe("InspectorClient direct auth recovery retry bound", () => {
  beforeEach(() => {
    vi.restoreAllMocks();
  });

  it("retries an operation once after satisfied recovery, then gives up", async () => {
    const client = Object.create(InspectorClient.prototype) as InspectorClient;
    const internals = client as unknown as {
      directAuthRecovery: boolean;
      directAuthRecoveryActive: boolean;
      reconnectAfterAuthRecovery: ReturnType<typeof vi.fn>;
      withDirectAuthRecovery: <T>(
        operation: () => Promise<T>,
        context?: { method?: string; toolName?: string },
        attempt?: number,
      ) => Promise<T>;
    };
    internals.directAuthRecovery = true;
    internals.directAuthRecoveryActive = true;
    internals.reconnectAfterAuthRecovery = vi.fn().mockResolvedValue(undefined);

    const challenge = {
      reason: "insufficient_scope" as const,
      requiredScopes: ["weather:read"],
    };
    const operation = vi
      .fn()
      .mockRejectedValue(new AuthChallengeError(challenge, 403));

    vi.spyOn(client, "handleAuthChallenge").mockResolvedValue({
      kind: "satisfied",
    });
    vi.spyOn(client, "dispatchTypedEvent").mockImplementation(() => {});

    await expect(
      internals.withDirectAuthRecovery.call(client, operation, {
        method: "tools/call",
        toolName: "get_temp",
      }),
    ).rejects.toBeInstanceOf(AuthChallengeError);

    expect(operation).toHaveBeenCalledTimes(2);
    expect(client.handleAuthChallenge).toHaveBeenCalledTimes(1);
    expect(internals.reconnectAfterAuthRecovery).toHaveBeenCalledTimes(1);
  });

  it("recovers an EMA request refused while another one is reconnecting (#3256)", async () => {
    const client = Object.create(InspectorClient.prototype) as InspectorClient;
    const rejected = new AccessTokenRejectedError({ reason: "invalid_token" });
    // Double cast: these members are private, so TS relates no public shape to
    // them and a single cast is an error. Safe because the client is a bare
    // prototype instance and the test assigns every field it reads.
    const internals = client as unknown as {
      directAuthRecovery: boolean;
      directAuthRecoveryActive: boolean;
      authRecoveryDepth: number;
      oauthManager: { freshTokenRejection: () => AccessTokenRejectedError };
      reconnectAfterAuthRecovery: ReturnType<typeof vi.fn>;
      withDirectAuthRecovery: <T>(
        operation: () => Promise<T>,
        context?: { method?: string; toolName?: string },
      ) => Promise<T>;
    };
    internals.directAuthRecovery = true;
    internals.directAuthRecoveryActive = true;
    // The other request's recovery is in progress.
    internals.authRecoveryDepth = 1;
    internals.oauthManager = { freshTokenRejection: () => rejected };
    internals.reconnectAfterAuthRecovery = vi.fn().mockResolvedValue(undefined);
    vi.spyOn(client, "handleAuthChallenge").mockResolvedValue({
      kind: "satisfied",
    });
    vi.spyOn(client, "dispatchTypedEvent").mockImplementation(() => {});

    // Refused on the old token, so it gets its recovery and succeeds.
    const refused = new AuthChallengeError({ reason: "invalid_token" }, 401);
    const operation = vi
      .fn()
      .mockRejectedValueOnce(refused)
      .mockResolvedValueOnce("ok");
    await expect(
      internals.withDirectAuthRecovery.call(client, operation, {
        method: "tools/list",
      }),
    ).resolves.toBe("ok");

    // Refused again on the recovered one, so it ends there.
    await expect(
      internals.withDirectAuthRecovery.call(
        client,
        vi.fn().mockRejectedValue(refused),
        { method: "tools/list" },
      ),
    ).rejects.toBe(rejected);
  });
});
