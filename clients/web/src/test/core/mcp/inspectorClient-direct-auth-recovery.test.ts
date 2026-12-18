import { describe, it, expect, vi, beforeEach } from "vitest";
import {
  AccessTokenRejectedError,
  AuthChallengeError,
} from "@inspector/core/auth/challenge.js";
import { InspectorClient } from "@inspector/core/mcp/inspectorClient.js";
import type { OAuthManager } from "@inspector/core/mcp/oauthManager.js";
import { partialMock } from "@inspector/core/__tests__/partialMock.js";

describe("InspectorClient direct auth recovery retry bound", () => {
  beforeEach(() => {
    vi.restoreAllMocks();
  });

  it("retries an operation once after satisfied recovery, then gives up", async () => {
    const client = Object.create(InspectorClient.prototype) as InspectorClient;
    // Readonly, and set by the constructor this prototype-built client skips.
    Object.assign(client, { directAuthRecovery: true });
    client["directAuthRecoveryActive"] = true;
    client["heldTokenRefusals"] = new Map();
    client["reconnectAfterAuthRecovery"] = vi.fn().mockResolvedValue(undefined);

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
      client["withDirectAuthRecovery"].call(client, operation, {
        method: "tools/call",
        toolName: "get_temp",
      }),
    ).rejects.toBeInstanceOf(AuthChallengeError);

    expect(operation).toHaveBeenCalledTimes(2);
    expect(client.handleAuthChallenge).toHaveBeenCalledTimes(1);
    expect(client["reconnectAfterAuthRecovery"]).toHaveBeenCalledTimes(1);
  });

  it("recovers an EMA request refused while another one is reconnecting (#3256)", async () => {
    const client = Object.create(InspectorClient.prototype) as InspectorClient;
    const rejected = new AccessTokenRejectedError({ reason: "invalid_token" });
    // Readonly, and set by the constructor this prototype-built client skips.
    Object.assign(client, { directAuthRecovery: true });
    client["directAuthRecoveryActive"] = true;
    client["heldTokenRefusals"] = new Map();
    // The other request's recovery is in progress.
    client["authRecoveryDepth"] = 1;
    client["oauthManager"] = partialMock<OAuthManager>({
      freshTokenRejection: () => rejected,
    });
    client["reconnectAfterAuthRecovery"] = vi.fn().mockResolvedValue(undefined);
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
      client["withDirectAuthRecovery"].call(client, operation, {
        method: "tools/list",
      }),
    ).resolves.toBe("ok");

    // Refused again on the recovered one, so it ends there.
    await expect(
      client["withDirectAuthRecovery"].call(
        client,
        vi.fn().mockRejectedValue(refused),
        { method: "tools/list" },
      ),
    ).rejects.toBe(rejected);
  });
});
