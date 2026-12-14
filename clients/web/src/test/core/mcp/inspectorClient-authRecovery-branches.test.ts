import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { AuthChallengeError } from "@inspector/core/auth/challenge.js";
import type {
  AuthChallenge,
  AuthChallengeOutcome,
} from "@inspector/core/auth/challenge.js";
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
  client["heldTokenRefusals"] = new Map();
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

// #3317: the same over a real server is in
// `src/test/integration/mcp/eventSubscriptions.auth.test.ts`.
describe("InspectorClient recovery on a running session", () => {
  const refusal = () =>
    new AuthChallengeError({ reason: "token_expired" }, 401, undefined, "POST");

  function runningClient() {
    const client = makeClient();
    setDirectAuthRecovery(client, true);
    client["directAuthRecoveryActive"] = true;
    client["authRecoveryDepth"] = 0;
    client["status"] = "connected";
    client["disconnecting"] = false;
    client["transportHasAuthProvider"] = true;
    const noteTokensPresented = vi.fn();
    const handleAuthChallenge = vi
      .fn<OAuthManager["handleAuthChallenge"]>()
      .mockResolvedValue({ kind: "satisfied" });
    client["oauthManager"] = partialMock<OAuthManager>({
      handleAuthChallenge,
      noteTokensPresented,
      freshTokenRejection: () => undefined,
    });
    const transport = partialMock<Transport>({});
    client["baseTransport"] = transport;
    client["attachTransportListeners"](transport);
    const reconnect = vi.fn().mockResolvedValue(undefined);
    client["reconnectAfterAuthRecovery"] = reconnect;
    const events: string[] = [];
    vi.spyOn(client, "dispatchTypedEvent").mockImplementation(
      (type: string) => {
        events.push(type);
      },
    );
    /** A request the server refuses once, reported as the SDK reports it. */
    const refusedOnce = (error = refusal()) =>
      vi
        .fn()
        .mockImplementationOnce(async () => {
          transport.onerror?.(error);
          throw error;
        })
        .mockResolvedValue("ok");
    return {
      client,
      transport,
      events,
      reconnect,
      noteTokensPresented,
      handleAuthChallenge,
      refusedOnce,
    };
  }

  beforeEach(() => {
    vi.restoreAllMocks();
    vi.useFakeTimers();
  });
  afterEach(() => vi.useRealTimers());

  it("retries on the same transport, keeping the tool call cancellable", async () => {
    const { client, events, reconnect, noteTokensPresented, refusedOnce } =
      runningClient();
    const controller = new AbortController();
    client["activeToolCallAbortController"] = controller;

    await expect(
      client["withDirectAuthRecovery"](refusedOnce(), { method: "tools/call" }),
    ).resolves.toBe("ok");
    await vi.runAllTimersAsync();

    expect(reconnect).not.toHaveBeenCalled();
    expect(noteTokensPresented).toHaveBeenCalledTimes(1);
    expect(client["activeToolCallAbortController"]).toBe(controller);
    expect(events).toEqual(["authChallengeCommand", "authChallengeRecovered"]);
    expect(client.getStatus()).toBe("connected");
  });

  it("does the same for an ambient challenge", async () => {
    const { client, reconnect } = runningClient();
    await client.handleAmbientAuthChallenge({ reason: "token_expired" });
    expect(reconnect).not.toHaveBeenCalled();
  });

  it("reconnects when the kept session refuses the new token too", async () => {
    const { client, transport, events, reconnect } = runningClient();
    const operation = vi.fn(async () => {
      if (reconnect.mock.calls.length > 0) return "ok";
      const error = refusal();
      transport.onerror?.(error);
      throw error;
    });
    await expect(client["withDirectAuthRecovery"](operation)).resolves.toBe(
      "ok",
    );
    await vi.runAllTimersAsync();
    expect(operation).toHaveBeenCalledTimes(3);
    expect(reconnect).toHaveBeenCalledTimes(1);
    expect(events).not.toContain("error");
  });

  // #3322: the lists reload together after a sign-in, so they are refused
  // together, and one may hear of it only once the others have reconnected.
  it("shares one reconnect between requests a kept session refuses", async () => {
    const { client, transport, reconnect, handleAuthChallenge } =
      runningClient();
    client["keptBySignIn"] = transport;
    reconnect.mockImplementation(async () => {
      await new Promise((resolve) => setTimeout(resolve, 10));
      client["baseTransport"] = partialMock<Transport>({});
    });
    const refusedAfter = (ms: number) =>
      vi
        .fn()
        .mockImplementationOnce(async () => {
          await new Promise((resolve) => setTimeout(resolve, ms));
          throw refusal();
        })
        .mockResolvedValue("ok");
    const requests = [0, 5, 50].map((ms) =>
      client["withDirectAuthRecovery"](refusedAfter(ms)),
    );
    await vi.runAllTimersAsync();

    await expect(Promise.all(requests)).resolves.toEqual(["ok", "ok", "ok"]);
    expect(reconnect).toHaveBeenCalledTimes(1);
    expect(handleAuthChallenge).not.toHaveBeenCalled();
  });

  it("gives up when the new session refuses it as well", async () => {
    const { client, transport, events, reconnect } = runningClient();
    const operation = vi.fn(async () => {
      const error = refusal();
      transport.onerror?.(error);
      throw error;
    });
    await expect(
      client["withDirectAuthRecovery"](operation),
    ).rejects.toBeInstanceOf(AuthChallengeError);
    expect(operation).toHaveBeenCalledTimes(3);
    expect(reconnect).toHaveBeenCalledTimes(1);
    expect(events.filter((type) => type === "error")).toHaveLength(1);
    expect(client.getStatus()).toBe("error");
  });

  it("reconnects when the transport has no auth provider to ask", async () => {
    const { client, reconnect, refusedOnce } = runningClient();
    client["transportHasAuthProvider"] = false;
    await client["withDirectAuthRecovery"](refusedOnce());
    expect(reconnect).toHaveBeenCalledTimes(1);
  });

  it("fails the connection once the recovery has failed, before the request does", async () => {
    const { client, events, handleAuthChallenge, refusedOnce } =
      runningClient();
    let settle!: (outcome: AuthChallengeOutcome) => void;
    handleAuthChallenge.mockReturnValue(
      new Promise((resolve) => (settle = resolve)),
    );
    const request = client["withDirectAuthRecovery"](refusedOnce()).catch(
      () => {
        events.push("rejected");
      },
    );
    // However long the refresh takes, the connection is not failed yet.
    await vi.advanceTimersByTimeAsync(5000);
    expect(client.getStatus()).toBe("connected");

    settle({ kind: "failed", error: new Error("refresh refused") });
    await request;
    expect(client.getStatus()).toBe("error");
    expect(events).toEqual([
      "authChallengeAmbient",
      "oauthError",
      "statusChange",
      "error",
      "rejected",
    ]);
  });

  it("does not fail a connection that ended while the recovery ran", async () => {
    const { client, events, handleAuthChallenge, refusedOnce } =
      runningClient();
    handleAuthChallenge.mockImplementation(async () => {
      client["status"] = "disconnected";
      return { kind: "failed", error: new Error("refresh refused") };
    });
    await expect(
      client["withDirectAuthRecovery"](refusedOnce()),
    ).rejects.toThrow("refresh refused");
    expect(client.getStatus()).toBe("disconnected");
    expect(events).not.toContain("error");
  });

  it("fails the connection when no request recovers from the 401", async () => {
    const { client, transport, events } = runningClient();
    transport.onerror?.(refusal());
    expect(events).toEqual([]);
    await vi.runAllTimersAsync();
    expect(events).toEqual(["statusChange", "error"]);
    expect(client.getStatus()).toBe("error");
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
