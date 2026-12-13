import { describe, it, expect, vi, beforeEach } from "vitest";
import { AuthChallengeError } from "@inspector/core/auth/challenge.js";
import type { AuthChallenge } from "@inspector/core/auth/challenge.js";
import { InspectorClient } from "@inspector/core/mcp/inspectorClient.js";
import { RemoteClientTransport } from "@inspector/core/mcp/remote/remoteClientTransport.js";
import type { OAuthManager } from "@inspector/core/mcp/oauthManager.js";
import type { Transport } from "@modelcontextprotocol/client";
import { partialMock } from "@inspector/core/__tests__/partialMock.js";

/**
 * Additional branch coverage for the mid-session auth recovery paths
 * (`handleAmbientAuthChallenge` / `runAmbientAuthChallenge`, `withDirectAuthRecovery`,
 * `pushRemoteAuthState`, `resumeAfterOAuth`). Complements
 * inspectorClient-ambient-auth.test.ts and inspectorClient-direct-auth-recovery.test.ts,
 * which each cover a single "happy path" through these methods.
 *
 * Uses the same `Object.create(InspectorClient.prototype)` technique as the
 * sibling test files so each test can wire up only the private fields its
 * branch needs, without a live transport or a real OAuthManager.
 */

function makeClient(): InspectorClient {
  const client = Object.create(InspectorClient.prototype) as InspectorClient;
  client["ambientAuthChallengeInFlight"] = new Map();
  return client;
}

/**
 * The constructor sets this readonly flag, and `makeClient` skips the
 * constructor, so it is assigned rather than written through bracket access.
 */
function setDirectAuthRecovery(client: InspectorClient, value: boolean): void {
  Object.assign(client, { directAuthRecovery: value });
}

describe("InspectorClient pushRemoteAuthState", () => {
  beforeEach(() => {
    vi.restoreAllMocks();
  });

  it("is a no-op when the base transport is not a RemoteClientTransport", async () => {
    const client = makeClient();
    client["baseTransport"] = null;

    await expect(client.pushRemoteAuthState()).resolves.toBeUndefined();
  });
});

describe("InspectorClient runAmbientAuthChallenge branches", () => {
  beforeEach(() => {
    vi.restoreAllMocks();
  });

  const challenge: AuthChallenge = { reason: "token_expired" };

  it("returns without dispatching a recovery outcome when no oauthManager is configured", async () => {
    const client = makeClient();
    client["oauthManager"] = null;
    const dispatch = vi
      .spyOn(client, "dispatchTypedEvent")
      .mockImplementation(() => {});

    await client.handleAmbientAuthChallenge(challenge);

    // Only the initial "ambient" announcement fires; the early return means no
    // outcome-specific event (recovered/interactive/oauthError) is dispatched.
    expect(dispatch).toHaveBeenCalledTimes(1);
    expect(dispatch).toHaveBeenCalledWith("authChallengeAmbient", {
      challenge,
    });
  });

  it("reconnects (rather than pushing remote auth state) for a non-remote transport on a satisfied outcome", async () => {
    const client = makeClient();
    const handleAuthChallenge = vi
      .fn()
      .mockResolvedValue({ kind: "satisfied" });
    client["oauthManager"] = partialMock<OAuthManager>({
      handleAuthChallenge,
    });
    client["baseTransport"] = partialMock<Transport>({}); // not a RemoteClientTransport instance
    const reconnect = vi.fn().mockResolvedValue(undefined);
    client["reconnectAfterAuthRecovery"] = reconnect;
    const pushRemoteAuthState = vi
      .spyOn(client, "pushRemoteAuthState")
      .mockResolvedValue(undefined);
    const dispatch = vi
      .spyOn(client, "dispatchTypedEvent")
      .mockImplementation(() => {});

    await client.handleAmbientAuthChallenge(challenge);

    expect(reconnect).toHaveBeenCalledTimes(1);
    expect(pushRemoteAuthState).not.toHaveBeenCalled();
    expect(dispatch).toHaveBeenCalledWith("authChallengeRecovered", {
      challenge,
    });
  });

  it("dispatches an interactive event with the EMA pending URL for a step_up_confirm outcome", async () => {
    const client = makeClient();
    const outcomeChallenge: AuthChallenge = {
      reason: "insufficient_scope",
      requiredScopes: ["weather:read"],
    };
    const handleAuthChallenge = vi.fn().mockResolvedValue({
      kind: "step_up_confirm",
      challenge: outcomeChallenge,
    });
    client["oauthManager"] = partialMock<OAuthManager>({
      handleAuthChallenge,
    });
    const dispatch = vi
      .spyOn(client, "dispatchTypedEvent")
      .mockImplementation(() => {});

    await client.handleAmbientAuthChallenge(challenge);

    expect(dispatch).toHaveBeenCalledWith(
      "authChallengeInteractive",
      expect.objectContaining({ challenge: outcomeChallenge }),
    );
  });

  it("dispatches oauthError for a failed outcome", async () => {
    const client = makeClient();
    const error = new Error("recovery failed");
    const handleAuthChallenge = vi
      .fn()
      .mockResolvedValue({ kind: "failed", error });
    client["oauthManager"] = partialMock<OAuthManager>({
      handleAuthChallenge,
    });
    const dispatch = vi
      .spyOn(client, "dispatchTypedEvent")
      .mockImplementation(() => {});

    await client.handleAmbientAuthChallenge(challenge);

    expect(dispatch).toHaveBeenCalledWith("oauthError", { error });
  });

  it("wraps a non-Error thrown from handleAuthChallenge before dispatching oauthError", async () => {
    const client = makeClient();
    const handleAuthChallenge = vi.fn().mockRejectedValue("boom-string");
    client["oauthManager"] = partialMock<OAuthManager>({
      handleAuthChallenge,
    });
    const dispatch = vi
      .spyOn(client, "dispatchTypedEvent")
      .mockImplementation(() => {});

    await client.handleAmbientAuthChallenge(challenge);

    const call = dispatch.mock.calls.find(([name]) => name === "oauthError");
    expect(call).toBeDefined();
    const detail = call?.[1] as { error: Error };
    expect(detail.error).toBeInstanceOf(Error);
    expect(detail.error.message).toBe("boom-string");
  });

  it("passes through a real Error thrown from handleAuthChallenge unwrapped", async () => {
    const client = makeClient();
    const thrown = new Error("direct failure");
    const handleAuthChallenge = vi.fn().mockRejectedValue(thrown);
    client["oauthManager"] = partialMock<OAuthManager>({
      handleAuthChallenge,
    });
    const dispatch = vi
      .spyOn(client, "dispatchTypedEvent")
      .mockImplementation(() => {});

    await client.handleAmbientAuthChallenge(challenge);

    const call = dispatch.mock.calls.find(([name]) => name === "oauthError");
    expect(call?.[1]).toEqual({ error: thrown });
  });
});

describe("InspectorClient withDirectAuthRecovery branches", () => {
  beforeEach(() => {
    vi.restoreAllMocks();
  });

  it("rethrows immediately without consulting handleAuthChallenge for a non-auth-challenge error", async () => {
    const client = makeClient();
    setDirectAuthRecovery(client, true);
    client["directAuthRecoveryActive"] = true;
    const operation = vi.fn().mockRejectedValue(new Error("network down"));
    const handleAuthChallenge = vi.spyOn(client, "handleAuthChallenge");

    await expect(
      client["withDirectAuthRecovery"].call(client, operation),
    ).rejects.toThrow("network down");

    expect(operation).toHaveBeenCalledTimes(1);
    expect(handleAuthChallenge).not.toHaveBeenCalled();
  });

  it("clears an active tool-call abort controller and retries after a satisfied recovery", async () => {
    const client = makeClient();
    setDirectAuthRecovery(client, true);
    client["directAuthRecoveryActive"] = true;
    const abortController = new AbortController();
    client["activeToolCallAbortController"] = abortController;
    const reconnect = vi.fn().mockResolvedValue(undefined);
    client["reconnectAfterAuthRecovery"] = reconnect;

    const challenge = { reason: "token_expired" as const };
    const operation = vi
      .fn()
      .mockRejectedValueOnce(new AuthChallengeError(challenge, 401))
      .mockResolvedValueOnce("ok");
    vi.spyOn(client, "handleAuthChallenge").mockResolvedValue({
      kind: "satisfied",
    });
    vi.spyOn(client, "dispatchTypedEvent").mockImplementation(() => {});

    const result = await client["withDirectAuthRecovery"].call(
      client,
      operation,
    );

    expect(result).toBe("ok");
    expect(client["activeToolCallAbortController"]).toBeUndefined();
    expect(reconnect).toHaveBeenCalledTimes(1);
    expect(operation).toHaveBeenCalledTimes(2);
  });

  it("throws AuthRecoveryRequiredError with emaStepUpConfirm for a step_up_confirm outcome", async () => {
    const client = makeClient();
    setDirectAuthRecovery(client, true);
    client["directAuthRecoveryActive"] = true;
    const challenge = {
      reason: "insufficient_scope" as const,
      requiredScopes: ["weather:read"],
    };
    const operation = vi
      .fn()
      .mockRejectedValue(new AuthChallengeError(challenge, 403));
    vi.spyOn(client, "handleAuthChallenge").mockResolvedValue({
      kind: "step_up_confirm",
      challenge,
    });
    vi.spyOn(client, "dispatchTypedEvent").mockImplementation(() => {});

    await expect(
      client["withDirectAuthRecovery"].call(client, operation),
    ).rejects.toMatchObject({
      name: "AuthRecoveryRequiredError",
      emaStepUpConfirm: true,
    });
    expect(operation).toHaveBeenCalledTimes(1);
  });
});

describe("InspectorClient resumeAfterOAuth branches", () => {
  beforeEach(() => {
    vi.restoreAllMocks();
  });

  it("reattaches a remote session, pushes auth state, and reconnects when not connected", async () => {
    const client = makeClient();
    client["oauthManager"] = partialMock<OAuthManager>({
      handleAuthChallenge: vi.fn(),
      completeOAuthFlow: vi.fn().mockResolvedValue(undefined),
    });
    setDirectAuthRecovery(client, false);
    client["directAuthRecoveryActive"] = null;
    client["status"] = "disconnected";

    const transport = Object.create(
      RemoteClientTransport.prototype,
    ) as RemoteClientTransport;
    const attachToSession = vi.fn().mockResolvedValue(undefined);
    const pushAuthState = vi.fn().mockResolvedValue(undefined);
    (transport as { attachToSession: unknown }).attachToSession =
      attachToSession;
    (transport as { pushAuthState: unknown }).pushAuthState = pushAuthState;
    client["baseTransport"] = transport;

    const connectSpy = vi.spyOn(client, "connect").mockResolvedValue(undefined);

    await client.resumeAfterOAuth("auth-code", {
      remoteSessionId: "session-1",
    });

    expect(attachToSession).toHaveBeenCalledWith("session-1");
    expect(pushAuthState).toHaveBeenCalledTimes(1);
    expect(connectSpy).toHaveBeenCalledTimes(1);
  });
});
