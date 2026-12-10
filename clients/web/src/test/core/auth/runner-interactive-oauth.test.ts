import { describe, it, expect, vi, afterEach } from "vitest";
import { AuthorizationServerMismatchError } from "@modelcontextprotocol/client";
import {
  OAuthCallbackError,
  OAuthCallbackTimeoutError,
  runRunnerInteractiveOAuth,
  type RunnerInteractiveOAuthClient,
} from "@inspector/core/auth/node/runner-interactive-oauth.js";
import {
  createOAuthCallbackServer,
  type OAuthCallbackServer,
  type OAuthCallbackServerStartOptions,
} from "@inspector/core/auth/node/oauth-callback-server.js";
import type { AuthChallenge } from "@inspector/core/auth/challenge.js";
import { partialMock } from "@inspector/core/__tests__/partialMock.js";

vi.mock(
  "@inspector/core/auth/node/oauth-callback-server.js",
  async (importOriginal) => {
    const actual =
      await importOriginal<
        typeof import("@inspector/core/auth/node/oauth-callback-server.js")
      >();
    return { ...actual, createOAuthCallbackServer: vi.fn() };
  },
);

function mockClient(
  overrides: Partial<RunnerInteractiveOAuthClient> = {},
): RunnerInteractiveOAuthClient {
  return {
    authenticate: vi.fn(async () => undefined),
    beginInteractiveAuthorization: vi.fn(async () => {}),
    completeOAuthFlow: vi.fn(async () => {}),
    checkAuthChallengeSatisfied: vi.fn(async () => true),
    ...overrides,
  };
}

interface MockCallbackHandlers {
  onCallback?: OAuthCallbackServerStartOptions["onCallback"];
  onError?: OAuthCallbackServerStartOptions["onError"];
  expectedState?: OAuthCallbackServerStartOptions["expectedState"];
}

function createMockCallbackServer(handlers: {
  current: MockCallbackHandlers;
}): OAuthCallbackServer {
  return partialMock<OAuthCallbackServer>({
    start: vi.fn(async (opts?: OAuthCallbackServerStartOptions) => {
      // The runner always passes options; the real signature makes them optional.
      if (!opts) throw new Error("start() called without options");
      handlers.current = {
        onCallback: opts.onCallback,
        onError: opts.onError,
        expectedState: opts.expectedState,
      };
      return {
        port: 6276,
        redirectUrl: "http://127.0.0.1:6276/oauth/callback",
      };
    }),
    stop: vi.fn(async () => {}),
  });
}

const CALLBACK_ISS = "https://as.example";
/** The OAuth `state` the redirect echoes; it selects the flow's verifier (#2726). */
const CALLBACK_STATE = "c".repeat(64);

/**
 * Drive the loopback callback the way a browser redirect would, including the
 * RFC 9207 `iss` that real authorization servers send.
 */
async function simulateCallback(
  handlers: MockCallbackHandlers,
  code = "auth-code-123",
  iss: string | undefined = CALLBACK_ISS,
): Promise<void> {
  if (!handlers.onCallback) {
    throw new Error("onCallback not registered");
  }
  await handlers.onCallback({ code, iss, state: CALLBACK_STATE });
}

describe("runRunnerInteractiveOAuth", () => {
  const handlers: { current: MockCallbackHandlers } = { current: {} };

  afterEach(() => {
    handlers.current = {};
    vi.restoreAllMocks();
  });

  it("returns already_authorized when authenticate yields no URL", async () => {
    const client = mockClient({
      authenticate: vi.fn(async () => undefined),
    });
    const redirectUrlProvider = { redirectUrl: "" };

    const result = await runRunnerInteractiveOAuth({
      client,
      redirectUrlProvider,
      callbackListen: {
        hostname: "127.0.0.1",
        port: 6276,
        pathname: "/oauth/callback",
      },
      createCallbackServer: () => createMockCallbackServer(handlers),
    });

    expect(result).toEqual({ kind: "already_authorized" });
    expect(client.completeOAuthFlow).not.toHaveBeenCalled();
  });

  it("clears the callback timeout on already_authorized", async () => {
    vi.useFakeTimers();
    try {
      const client = mockClient({
        authenticate: vi.fn(async () => undefined),
      });
      const redirectUrlProvider = { redirectUrl: "" };

      const result = await runRunnerInteractiveOAuth({
        client,
        redirectUrlProvider,
        callbackListen: {
          hostname: "127.0.0.1",
          port: 6276,
          pathname: "/oauth/callback",
        },
        callbackTimeoutMs: 60_000,
        createCallbackServer: () => createMockCallbackServer(handlers),
      });

      expect(result).toEqual({ kind: "already_authorized" });
      expect(vi.getTimerCount()).toBe(0);
      await vi.advanceTimersByTimeAsync(60_000);
    } finally {
      vi.useRealTimers();
    }
  });

  it("completes connect-time OAuth via authenticate and callback", async () => {
    const redirectUrlProvider = { redirectUrl: "" };
    const client = mockClient({
      authenticate: vi.fn(async () => {
        await simulateCallback(handlers.current);
        return new URL("https://as.example/authorize");
      }),
    });

    const result = await runRunnerInteractiveOAuth({
      client,
      redirectUrlProvider,
      callbackListen: {
        hostname: "127.0.0.1",
        port: 6276,
        pathname: "/oauth/callback",
      },
      createCallbackServer: () => createMockCallbackServer(handlers),
    });

    expect(result).toEqual({ kind: "success" });
    expect(client.completeOAuthFlow).toHaveBeenCalledWith(
      "auth-code-123",
      CALLBACK_ISS,
      CALLBACK_STATE,
    );
    expect(redirectUrlProvider.redirectUrl).toBe(
      "http://127.0.0.1:6276/oauth/callback",
    );
  });

  it("uses beginInteractiveAuthorization when authorizationUrl is provided", async () => {
    const redirectUrlProvider = { redirectUrl: "" };
    const authorizationUrl = new URL(
      "https://as.example/authorize?state=step-up",
    );
    const client = mockClient({
      beginInteractiveAuthorization: vi.fn(async () => {
        await simulateCallback(handlers.current, "step-up-code");
      }),
    });

    const result = await runRunnerInteractiveOAuth({
      client,
      redirectUrlProvider,
      callbackListen: {
        hostname: "127.0.0.1",
        port: 6276,
        pathname: "/oauth/callback",
      },
      authorizationUrl,
      createCallbackServer: () => createMockCallbackServer(handlers),
    });

    expect(result).toEqual({ kind: "success" });
    expect(client.beginInteractiveAuthorization).toHaveBeenCalledWith(
      authorizationUrl,
    );
    expect(client.authenticate).not.toHaveBeenCalled();
    expect(client.completeOAuthFlow).toHaveBeenCalledWith(
      "step-up-code",
      CALLBACK_ISS,
      CALLBACK_STATE,
    );
  });

  it("returns insufficient_scope when post-step-up check fails", async () => {
    const redirectUrlProvider = { redirectUrl: "" };
    const challenge: AuthChallenge = {
      reason: "insufficient_scope",
      requiredScopes: ["weather:read"],
    };
    const client = mockClient({
      beginInteractiveAuthorization: vi.fn(async () => {
        await simulateCallback(handlers.current);
      }),
      checkAuthChallengeSatisfied: vi.fn(async () => false),
    });

    const result = await runRunnerInteractiveOAuth({
      client,
      redirectUrlProvider,
      callbackListen: {
        hostname: "127.0.0.1",
        port: 6276,
        pathname: "/oauth/callback",
      },
      authorizationUrl: new URL("https://as.example/authorize"),
      authChallenge: challenge,
      createCallbackServer: () => createMockCallbackServer(handlers),
    });

    expect(result).toEqual({ kind: "insufficient_scope", challenge });
    // #2724: the exchange just minted the token, so only scope is checked — a
    // liveness test would reject a fresh opaque token.
    expect(client.checkAuthChallengeSatisfied).toHaveBeenCalledWith(challenge, {
      scopeOnly: true,
    });
  });

  it("propagates completeOAuthFlow failures", async () => {
    const redirectUrlProvider = { redirectUrl: "" };
    const client = mockClient({
      authenticate: vi.fn(async () => {
        await simulateCallback(handlers.current);
        return new URL("https://as.example/authorize");
      }),
      completeOAuthFlow: vi.fn(async () => {
        throw new Error("token exchange failed");
      }),
    });

    await expect(
      runRunnerInteractiveOAuth({
        client,
        redirectUrlProvider,
        callbackListen: {
          hostname: "127.0.0.1",
          port: 6276,
          pathname: "/oauth/callback",
        },
        createCallbackServer: () => createMockCallbackServer(handlers),
      }),
    ).rejects.toThrow("token exchange failed");
  });

  it("rewrites a lost-authorization-state callback failure into actionable copy (#1808)", async () => {
    const redirectUrlProvider = { redirectUrl: "" };
    // Real SDK error — its `mcpBrand` is static, so a fabricated
    // instance-branded look-alike would not exercise the real shape.
    const sdkError = new AuthorizationServerMismatchError(
      "discoveryState was not available on the callback leg; ensure your provider persists discoveryState alongside codeVerifier",
      "https://as.example",
    );
    const client = mockClient({
      authenticate: vi.fn(async () => {
        await simulateCallback(handlers.current);
        return new URL("https://as.example/authorize");
      }),
      completeOAuthFlow: vi.fn(async () => {
        throw sdkError;
      }),
    });

    const failure = await runRunnerInteractiveOAuth({
      client,
      redirectUrlProvider,
      callbackListen: {
        hostname: "127.0.0.1",
        port: 6276,
        pathname: "/oauth/callback",
      },
      createCallbackServer: () => createMockCallbackServer(handlers),
    }).catch((err: unknown) => err);

    expect(failure).toBeInstanceOf(Error);
    const message = (failure as Error).message;
    expect(message).toContain("Authorization state was lost");
    expect(message).toContain("Authorize again");
    expect(message).not.toContain("discoveryState");
    expect((failure as Error).cause).toBe(sdkError);
  });

  it("keeps the security wording for a genuine issuer mismatch (#1808)", async () => {
    const redirectUrlProvider = { redirectUrl: "" };
    const sdkError = new AuthorizationServerMismatchError(
      "https://old.example",
      "https://evil.example",
    );
    const client = mockClient({
      authenticate: vi.fn(async () => {
        await simulateCallback(handlers.current);
        return new URL("https://as.example/authorize");
      }),
      completeOAuthFlow: vi.fn(async () => {
        throw sdkError;
      }),
    });

    const failure = await runRunnerInteractiveOAuth({
      client,
      redirectUrlProvider,
      callbackListen: {
        hostname: "127.0.0.1",
        port: 6276,
        pathname: "/oauth/callback",
      },
      createCallbackServer: () => createMockCallbackServer(handlers),
    }).catch((err: unknown) => err);

    const message = (failure as Error).message;
    expect(message).toContain("Authorization server mismatch");
    expect(message).toContain("https://evil.example");
    expect(message).not.toContain("Authorize again");
  });

  it("propagates OAuth callback errors from the authorization server", async () => {
    const redirectUrlProvider = { redirectUrl: "" };
    const client = mockClient({
      authenticate: vi.fn(async () => {
        handlers.current.onError?.({
          error: "access_denied",
          error_description: "user cancelled",
          source: "redirect",
        });
        return new URL("https://as.example/authorize");
      }),
    });

    await expect(
      runRunnerInteractiveOAuth({
        client,
        redirectUrlProvider,
        callbackListen: {
          hostname: "127.0.0.1",
          port: 6276,
          pathname: "/oauth/callback",
        },
        createCallbackServer: () => createMockCallbackServer(handlers),
      }),
    ).rejects.toThrow(
      "OAuth authorization failed. The authorization server said: user cancelled (access_denied)",
    );
  });

  it("hands the listener the state of the authorize URL authenticate() returns (#2847)", async () => {
    const client = mockClient({
      authenticate: vi.fn(async () => {
        await simulateCallback(handlers.current);
        return new URL("https://as.example/authorize?state=connect-state");
      }),
    });

    await runRunnerInteractiveOAuth({
      client,
      redirectUrlProvider: { redirectUrl: "" },
      callbackListen: {
        hostname: "127.0.0.1",
        port: 6276,
        pathname: "/oauth/callback",
      },
      createCallbackServer: () => createMockCallbackServer(handlers),
    });

    await expect(handlers.current.expectedState).resolves.toBe("connect-state");
  });

  it("hands the listener the step-up authorize URL's state before navigating (#2847)", async () => {
    let stateAtNavigation: string | undefined;
    const client = mockClient({
      beginInteractiveAuthorization: vi.fn(async () => {
        stateAtNavigation = await handlers.current.expectedState;
        await simulateCallback(handlers.current, "step-up-code");
      }),
    });

    await runRunnerInteractiveOAuth({
      client,
      redirectUrlProvider: { redirectUrl: "" },
      callbackListen: {
        hostname: "127.0.0.1",
        port: 6276,
        pathname: "/oauth/callback",
      },
      authorizationUrl: new URL("https://as.example/authorize?state=step-up"),
      createCallbackServer: () => createMockCallbackServer(handlers),
    });

    expect(stateAtNavigation).toBe("step-up");
  });

  it("resolves an undefined expected state for an authorize URL without one", async () => {
    const client = mockClient({
      authenticate: vi.fn(async () => {
        await simulateCallback(handlers.current);
        return new URL("https://as.example/authorize");
      }),
    });

    await runRunnerInteractiveOAuth({
      client,
      redirectUrlProvider: { redirectUrl: "" },
      callbackListen: {
        hostname: "127.0.0.1",
        port: 6276,
        pathname: "/oauth/callback",
      },
      createCallbackServer: () => createMockCallbackServer(handlers),
    });

    await expect(handlers.current.expectedState).resolves.toBeUndefined();
  });

  it("leaves a listener-reported callback_error unlabeled — it is our failure, not the server's", async () => {
    const client = mockClient({
      authenticate: vi.fn(async () => {
        handlers.current.onError?.({
          error: "callback_error",
          error_description: "exchange blew up",
          source: "callback",
        });
        return new URL("https://as.example/authorize");
      }),
    });

    const run = runRunnerInteractiveOAuth({
      client,
      redirectUrlProvider: { redirectUrl: "" },
      callbackListen: {
        hostname: "127.0.0.1",
        port: 6276,
        pathname: "/oauth/callback",
      },
      createCallbackServer: () => createMockCallbackServer(handlers),
    });
    await expect(run).rejects.toThrow("exchange blew up");
    await expect(run).rejects.not.toThrow("authorization server said");
  });

  it("labels a redirect error even when it spells its code callback_error", async () => {
    const client = mockClient({
      authenticate: vi.fn(async () => {
        handlers.current.onError?.({
          error: "callback_error",
          error_description: "Server-supplied diagnosis",
          source: "redirect",
        });
        return new URL("https://as.example/authorize");
      }),
    });

    await expect(
      runRunnerInteractiveOAuth({
        client,
        redirectUrlProvider: { redirectUrl: "" },
        callbackListen: {
          hostname: "127.0.0.1",
          port: 6276,
          pathname: "/oauth/callback",
        },
        createCallbackServer: () => createMockCallbackServer(handlers),
      }),
    ).rejects.toThrow(
      "The authorization server said: Server-supplied diagnosis (callback_error)",
    );
  });

  it("reports a bare 'OAuth error' when the listener reports no error text at all", async () => {
    const client = mockClient({
      authenticate: vi.fn(async () => {
        handlers.current.onError?.({ error: "", source: "redirect" });
        return new URL("https://as.example/authorize");
      }),
    });

    const run = runRunnerInteractiveOAuth({
      client,
      redirectUrlProvider: { redirectUrl: "" },
      callbackListen: {
        hostname: "127.0.0.1",
        port: 6276,
        pathname: "/oauth/callback",
      },
      createCallbackServer: () => createMockCallbackServer(handlers),
    });
    await expect(run).rejects.toThrow(/^OAuth error$/);
  });

  it("rejects with a typed OAuthCallbackError carrying the server's fields (#2842)", async () => {
    const client = mockClient({
      authenticate: vi.fn(async () => {
        handlers.current.onError?.({
          error: "access_denied",
          error_description: "user cancelled",
          source: "redirect",
        });
        return new URL("https://as.example/authorize");
      }),
    });

    const failure = await runRunnerInteractiveOAuth({
      client,
      redirectUrlProvider: { redirectUrl: "" },
      callbackListen: {
        hostname: "127.0.0.1",
        port: 6276,
        pathname: "/oauth/callback",
      },
      createCallbackServer: () => createMockCallbackServer(handlers),
    }).catch((e: unknown) => e);
    expect(failure).toBeInstanceOf(OAuthCallbackError);
    expect(failure).toMatchObject({
      name: "OAuthCallbackError",
      source: "redirect",
      oauthError: "access_denied",
      oauthErrorDescription: "user cancelled",
    });
  });

  it("carries no server fields on a callback-source OAuthCallbackError (#2842)", () => {
    const err = new OAuthCallbackError({
      error: "callback_error",
      error_description: "exchange failed",
      source: "callback",
    });
    expect(err.message).toBe("exchange failed");
    expect(err.oauthError).toBeUndefined();
    expect(err.oauthErrorDescription).toBeUndefined();
  });

  it("falls back to a generic message for a callback_error without a description", async () => {
    const client = mockClient({
      authenticate: vi.fn(async () => {
        handlers.current.onError?.({
          error: "callback_error",
          source: "callback",
        });
        return new URL("https://as.example/authorize");
      }),
    });

    await expect(
      runRunnerInteractiveOAuth({
        client,
        redirectUrlProvider: { redirectUrl: "" },
        callbackListen: {
          hostname: "127.0.0.1",
          port: 6276,
          pathname: "/oauth/callback",
        },
        createCallbackServer: () => createMockCallbackServer(handlers),
      }),
    ).rejects.toThrow("OAuth callback failed");
  });

  it("times out when the browser callback never arrives", async () => {
    vi.useFakeTimers();
    try {
      const redirectUrlProvider = { redirectUrl: "" };
      const client = mockClient({
        authenticate: vi.fn(
          async () => new URL("https://as.example/authorize"),
        ),
      });

      const promise = runRunnerInteractiveOAuth({
        client,
        redirectUrlProvider,
        callbackListen: {
          hostname: "127.0.0.1",
          port: 6276,
          pathname: "/oauth/callback",
        },
        callbackTimeoutMs: 1000,
        createCallbackServer: () => createMockCallbackServer(handlers),
      });

      const assertRejects =
        expect(promise).rejects.toThrow(/timed out after 1s/);
      const assertTyped = expect(promise).rejects.toBeInstanceOf(
        OAuthCallbackTimeoutError,
      );
      await vi.advanceTimersByTimeAsync(1000);
      await assertRejects;
      await assertTyped;
    } finally {
      vi.useRealTimers();
    }
  });

  it("invokes onCallbackServer with the live listener", async () => {
    const redirectUrlProvider = { redirectUrl: "" };
    const onCallbackServer = vi.fn();
    const mockServer = createMockCallbackServer(handlers);
    const client = mockClient({
      authenticate: vi.fn(async () => {
        await simulateCallback(handlers.current);
        return new URL("https://as.example/authorize");
      }),
    });

    await runRunnerInteractiveOAuth({
      client,
      redirectUrlProvider,
      callbackListen: {
        hostname: "127.0.0.1",
        port: 6276,
        pathname: "/oauth/callback",
      },
      onCallbackServer,
      createCallbackServer: () => mockServer,
    });

    expect(onCallbackServer).toHaveBeenCalledTimes(1);
    expect(onCallbackServer).toHaveBeenCalledWith(mockServer);
  });

  it("wraps a non-Error completeOAuthFlow rejection", async () => {
    const redirectUrlProvider = { redirectUrl: "" };
    const client = mockClient({
      authenticate: vi.fn(async () => {
        await simulateCallback(handlers.current).catch(() => {});
        return new URL("https://as.example/authorize");
      }),
      completeOAuthFlow: vi.fn(async () => {
        throw "string failure";
      }),
    });

    await expect(
      runRunnerInteractiveOAuth({
        client,
        redirectUrlProvider,
        callbackListen: {
          hostname: "127.0.0.1",
          port: 6276,
          pathname: "/oauth/callback",
        },
        createCallbackServer: () => createMockCallbackServer(handlers),
      }),
    ).rejects.toThrow("string failure");
  });

  it("falls back to params.error when no error_description is present", async () => {
    const redirectUrlProvider = { redirectUrl: "" };
    const client = mockClient({
      authenticate: vi.fn(async () => {
        handlers.current.onError?.({
          error: "access_denied",
          source: "redirect",
        });
        return new URL("https://as.example/authorize");
      }),
    });

    await expect(
      runRunnerInteractiveOAuth({
        client,
        redirectUrlProvider,
        callbackListen: {
          hostname: "127.0.0.1",
          port: 6276,
          pathname: "/oauth/callback",
        },
        createCallbackServer: () => createMockCallbackServer(handlers),
      }),
    ).rejects.toThrow(
      "OAuth authorization failed. The authorization server said: access_denied",
    );
  });

  it("defaults to createOAuthCallbackServer when none is provided", async () => {
    const redirectUrlProvider = { redirectUrl: "" };
    vi.mocked(createOAuthCallbackServer).mockReturnValue(
      createMockCallbackServer(handlers),
    );
    const client = mockClient({
      authenticate: vi.fn(async () => undefined),
    });

    const result = await runRunnerInteractiveOAuth({
      client,
      redirectUrlProvider,
      callbackListen: {
        hostname: "127.0.0.1",
        port: 6276,
        pathname: "/oauth/callback",
      },
    });

    expect(result).toEqual({ kind: "already_authorized" });
    expect(createOAuthCallbackServer).toHaveBeenCalled();
  });

  it("swallows a server.stop() rejection during cleanup", async () => {
    const redirectUrlProvider = { redirectUrl: "" };
    const mockServer = createMockCallbackServer(handlers);
    vi.mocked(mockServer.stop).mockRejectedValue(new Error("stop failed"));
    const client = mockClient({
      authenticate: vi.fn(async () => {
        await simulateCallback(handlers.current);
        return new URL("https://as.example/authorize");
      }),
    });

    const result = await runRunnerInteractiveOAuth({
      client,
      redirectUrlProvider,
      callbackListen: {
        hostname: "127.0.0.1",
        port: 6276,
        pathname: "/oauth/callback",
      },
      createCallbackServer: () => mockServer,
    });

    expect(result).toEqual({ kind: "success" });
    expect(mockServer.stop).toHaveBeenCalled();
  });

  it("cleans up when the callback server fails to start", async () => {
    const redirectUrlProvider = { redirectUrl: "" };
    const mockServer = createMockCallbackServer(handlers);
    vi.mocked(mockServer.start).mockRejectedValue(new Error("bind failed"));
    const client = mockClient();

    await expect(
      runRunnerInteractiveOAuth({
        client,
        redirectUrlProvider,
        callbackListen: {
          hostname: "127.0.0.1",
          port: 6276,
          pathname: "/oauth/callback",
        },
        createCallbackServer: () => mockServer,
      }),
    ).rejects.toThrow("bind failed");
    expect(mockServer.stop).toHaveBeenCalled();
  });

  it("rejects cleanly on SIGINT while waiting on the callback, instead of hanging or killing the process", async () => {
    const redirectUrlProvider = { redirectUrl: "" };
    const mockServer = createMockCallbackServer(handlers);
    const client = mockClient({
      authenticate: vi.fn(async () => new URL("https://as.example/authorize")),
    });

    const promise = runRunnerInteractiveOAuth({
      client,
      redirectUrlProvider,
      callbackListen: {
        hostname: "127.0.0.1",
        port: 6276,
        pathname: "/oauth/callback",
      },
      createCallbackServer: () => mockServer,
      handleSignals: true,
    });

    // Give beginInteractiveAuthorization/authenticate a tick to register the
    // listener before the signal fires.
    await Promise.resolve();
    await Promise.resolve();
    process.emit("SIGINT", "SIGINT");

    await expect(promise).rejects.toThrow(
      "OAuth authorization cancelled (SIGINT).",
    );
    expect(mockServer.stop).toHaveBeenCalled();
    // The handler must be removed once the wait settles, so a later SIGINT
    // elsewhere in the process isn't accidentally swallowed by a stale
    // listener from this call.
    expect(process.listenerCount("SIGINT")).toBe(0);
  });

  it("rejects cleanly on SIGTERM the same way", async () => {
    const redirectUrlProvider = { redirectUrl: "" };
    const mockServer = createMockCallbackServer(handlers);
    const client = mockClient({
      authenticate: vi.fn(async () => new URL("https://as.example/authorize")),
    });

    const promise = runRunnerInteractiveOAuth({
      client,
      redirectUrlProvider,
      callbackListen: {
        hostname: "127.0.0.1",
        port: 6276,
        pathname: "/oauth/callback",
      },
      createCallbackServer: () => mockServer,
      handleSignals: true,
    });

    await Promise.resolve();
    await Promise.resolve();
    process.emit("SIGTERM", "SIGTERM");

    await expect(promise).rejects.toThrow(
      "OAuth authorization cancelled (SIGTERM).",
    );
    expect(process.listenerCount("SIGTERM")).toBe(0);
  });

  it("handles a signal during server startup without an unhandled rejection", async () => {
    const redirectUrlProvider = { redirectUrl: "" };
    let releaseStart!: () => void;
    const startGate = new Promise<void>((resolve) => (releaseStart = resolve));
    const mockServer = partialMock<OAuthCallbackServer>({
      start: vi.fn(async (opts?: OAuthCallbackServerStartOptions) => {
        // The runner always passes options; the real signature makes them optional.
        if (!opts) throw new Error("start() called without options");
        handlers.current = {
          onCallback: opts.onCallback,
          onError: opts.onError,
        };
        await startGate;
        return {
          port: 6276,
          redirectUrl: "http://127.0.0.1:6276/oauth/callback",
        };
      }),
      stop: vi.fn(async () => {}),
    });
    const client = mockClient({
      authenticate: vi.fn(async () => new URL("https://as.example/authorize")),
    });

    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => unhandled.push(reason);
    process.on("unhandledRejection", onUnhandled);
    try {
      const promise = runRunnerInteractiveOAuth({
        client,
        redirectUrlProvider,
        callbackListen: {
          hostname: "127.0.0.1",
          port: 6276,
          pathname: "/oauth/callback",
        },
        createCallbackServer: () => mockServer,
        handleSignals: true,
      });

      // The signal listeners are installed before `server.start()` is
      // awaited, so a signal in that window rejects flowDone before the
      // Promise.race ever subscribes to it. Cancellation now also aborts the
      // stalled start() itself, so the runner promise rejects immediately —
      // subscribe before emitting the signal.
      const expectation = expect(promise).rejects.toThrow(
        "OAuth authorization cancelled (SIGINT).",
      );
      await Promise.resolve();
      process.emit("SIGINT", "SIGINT");
      // A full macrotask turn: Node reports any unhandled rejection here.
      await new Promise((resolve) => setImmediate(resolve));
      expect(unhandled).toEqual([]);

      releaseStart();
      await expectation;
      expect(mockServer.stop).toHaveBeenCalled();
      expect(process.listenerCount("SIGINT")).toBe(0);
    } finally {
      process.off("unhandledRejection", onUnhandled);
    }
  });

  it("cancels a stalled server.start() on SIGINT instead of blocking", async () => {
    const redirectUrlProvider = { redirectUrl: "" };
    const mockServer = partialMock<OAuthCallbackServer>({
      // Never resolves: a callback server stalled on listen().
      start: vi.fn(() => new Promise<never>(() => {})),
      stop: vi.fn(async () => {}),
    });
    const client = mockClient();

    const promise = runRunnerInteractiveOAuth({
      client,
      redirectUrlProvider,
      callbackListen: {
        hostname: "127.0.0.1",
        port: 6276,
        pathname: "/oauth/callback",
      },
      createCallbackServer: () => mockServer,
      handleSignals: true,
    });
    await Promise.resolve();
    process.emit("SIGINT", "SIGINT");
    await expect(promise).rejects.toThrow(
      "OAuth authorization cancelled (SIGINT).",
    );
    expect(mockServer.stop).toHaveBeenCalled();
    expect(process.listenerCount("SIGINT")).toBe(0);
  });

  it("cancels a stalled authenticate() on SIGTERM, never reporting already_authorized", async () => {
    const redirectUrlProvider = { redirectUrl: "" };
    const mockServer = createMockCallbackServer(handlers);
    let releaseAuthenticate!: () => void;
    const authGate = new Promise<void>(
      (resolve) => (releaseAuthenticate = resolve),
    );
    const client = mockClient({
      // Resolves undefined — but only after the signal has already fired;
      // the cancellation must win, not be discarded as already_authorized.
      authenticate: vi.fn(async () => {
        await authGate;
        return undefined;
      }),
    });

    const promise = runRunnerInteractiveOAuth({
      client,
      redirectUrlProvider,
      callbackListen: {
        hostname: "127.0.0.1",
        port: 6276,
        pathname: "/oauth/callback",
      },
      createCallbackServer: () => mockServer,
      handleSignals: true,
    });
    await vi.waitFor(() => expect(client.authenticate).toHaveBeenCalled());
    process.emit("SIGTERM", "SIGTERM");
    releaseAuthenticate();
    await expect(promise).rejects.toThrow(
      "OAuth authorization cancelled (SIGTERM).",
    );
    expect(mockServer.stop).toHaveBeenCalled();
    expect(process.listenerCount("SIGTERM")).toBe(0);
  });

  it("installs no signal listeners unless handleSignals is set (TUI owns Ctrl-C via Ink)", async () => {
    const redirectUrlProvider = { redirectUrl: "" };
    const mockServer = createMockCallbackServer(handlers);
    const client = mockClient({
      authenticate: vi.fn(async () => new URL("https://as.example/authorize")),
    });
    const before = process.listenerCount("SIGINT");

    const promise = runRunnerInteractiveOAuth({
      client,
      redirectUrlProvider,
      callbackListen: {
        hostname: "127.0.0.1",
        port: 6276,
        pathname: "/oauth/callback",
      },
      createCallbackServer: () => mockServer,
    });

    await Promise.resolve();
    await Promise.resolve();
    expect(process.listenerCount("SIGINT")).toBe(before);

    await simulateCallback(handlers.current);
    await expect(promise).resolves.toEqual({ kind: "success" });
  });
});
