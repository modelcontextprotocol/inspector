import { describe, it, expect } from "vitest";
import { ProtocolError } from "@modelcontextprotocol/client";
import {
  classifyTermination,
  eventsErrorOf,
  isTerminalRequestError,
  terminalFailureOf,
  transportErrorInfo,
  HEADER_MISMATCH_CODE,
} from "@inspector/core/extension/events/termination.js";
import {
  AccessTokenRejectedError,
  AuthChallengeError,
  AuthRecoveryRequiredError,
} from "@inspector/core/auth/challenge.js";
import { EVENTS_ERROR_CODES } from "@inspector/core/extension/events/constants.js";

describe("eventsErrorOf (#3029)", () => {
  it("reads a ProtocolError's code, message and data", () => {
    const err = new ProtocolError(EVENTS_ERROR_CODES.NotFound, "NotFound", {
      kind: "event",
    });
    expect(eventsErrorOf(err)).toEqual({
      code: EVENTS_ERROR_CODES.NotFound,
      message: err.message,
      data: { kind: "event" },
    });
  });

  it("is undefined for anything without a numeric code", () => {
    expect(eventsErrorOf(new Error("x"))).toBeUndefined();
    expect(eventsErrorOf({ code: "REQUEST_TIMEOUT", message: "t" })).toBe(
      undefined,
    );
    expect(eventsErrorOf({ code: 1 })).toBeUndefined();
    expect(eventsErrorOf(null)).toBeUndefined();
    expect(eventsErrorOf("x")).toBeUndefined();
    expect(eventsErrorOf({ code: -1, message: "m" })).toEqual({
      code: -1,
      message: "m",
    });
  });
});

describe("isTerminalRequestError (#3029)", () => {
  it("is true for the codes that mean the subscription is invalid", () => {
    for (const code of [
      -32602,
      -32601,
      HEADER_MISMATCH_CODE,
      ...Object.values(EVENTS_ERROR_CODES),
    ]) {
      expect(isTerminalRequestError(code)).toBe(true);
    }
    expect(isTerminalRequestError(-32603)).toBe(false);
    expect(isTerminalRequestError(-32000)).toBe(false);
  });
});

describe("classifyTermination (#3029)", () => {
  const err = (code: number, data?: unknown) => ({ code, message: "m", data });

  it("re-lists for a removed type, an in-place schema change and a header mismatch", () => {
    expect(classifyTermination(err(EVENTS_ERROR_CODES.NotFound))).toEqual({
      reason: "removed",
      relist: true,
    });
    expect(
      classifyTermination(
        err(EVENTS_ERROR_CODES.Unsupported, {
          feature: "payloadSchema",
          reason: "schema_changed",
        }),
      ),
    ).toEqual({ reason: "schema_changed", relist: true });
    expect(classifyTermination(err(HEADER_MISMATCH_CODE))).toEqual({
      reason: "header_mismatch",
      relist: true,
    });
  });

  it("ends without an offer for Forbidden and anything else", () => {
    expect(classifyTermination(err(EVENTS_ERROR_CODES.Forbidden))).toEqual({
      reason: "forbidden",
      relist: false,
    });
    expect(
      classifyTermination(
        err(EVENTS_ERROR_CODES.Unsupported, { feature: "deliveryMode" }),
      ),
    ).toEqual({ reason: "rejected", relist: false });
    expect(classifyTermination(err(EVENTS_ERROR_CODES.Unsupported))).toEqual({
      reason: "rejected",
      relist: false,
    });
    expect(classifyTermination(err(-32602))).toEqual({
      reason: "rejected",
      relist: false,
    });
  });
});

describe("transportErrorInfo (#3029)", () => {
  it("wraps an Error or any other value", () => {
    expect(transportErrorInfo(new Error("down"))).toEqual({
      code: -32603,
      message: "down",
      data: { transport: true },
    });
    expect(transportErrorInfo(42).message).toBe("42");
  });
});

describe("terminalFailureOf (#3293)", () => {
  it("ends on a JSON-RPC verdict, and leaves a transport failure to retry", () => {
    const refused = new ProtocolError(EVENTS_ERROR_CODES.Forbidden, "no");
    expect(terminalFailureOf(refused)).toEqual({
      error: { code: EVENTS_ERROR_CODES.Forbidden, message: refused.message },
    });
    expect(terminalFailureOf(new Error("socket hang up"))).toBeUndefined();
    expect(terminalFailureOf(new ProtocolError(-32603, "x"))).toBeUndefined();
    // A stream the server closed cleanly has no error at all.
    expect(terminalFailureOf(undefined)).toBeUndefined();
  });

  it("names the missing scope, through a wrapped challenge", () => {
    const challenge = new AuthRecoveryRequiredError(
      new URL("https://as.example/authorize"),
      {
        reason: "insufficient_scope",
        requiredScopes: ["events:read"],
        raw: { httpStatus: 403 },
      },
    );
    expect(
      terminalFailureOf(new Error("wrapped", { cause: challenge })),
    ).toEqual({
      error: {
        code: 403,
        message: "This operation needs additional scope: events:read.",
        data: { reason: "insufficient_scope", requiredScopes: ["events:read"] },
      },
      authError: challenge,
    });
  });

  it("reports a missing scope as a 403 when the challenge kept no status", () => {
    expect(
      terminalFailureOf(
        new AuthChallengeError(
          { reason: "insufficient_scope", requiredScopes: ["events:read"] },
          403,
        ),
      )?.error.code,
    ).toBe(403);
  });

  it("says why a token was refused", () => {
    const challenge = new AuthChallengeError(
      { reason: "invalid_token", message: "The token expired" },
      401,
    );
    expect(terminalFailureOf(challenge)).toEqual({
      error: {
        code: 401,
        message:
          "The server refused this connection's credentials (The token expired).",
        data: { reason: "invalid_token" },
      },
      authError: challenge,
    });
  });

  it("ends on a 401 that carries no challenge", () => {
    const err = Object.assign(new Error("Unauthorized"), { status: 401 });
    expect(terminalFailureOf(err)).toEqual({
      error: {
        code: 401,
        message: "The server refused this connection's credentials.",
      },
      authError: err,
    });
  });

  it("offers no sign-in when the server refuses a token it was just issued", () => {
    const rejected = new AccessTokenRejectedError({ reason: "invalid_token" });
    expect(terminalFailureOf(rejected)).toEqual({
      error: { code: 401, message: rejected.message },
    });
  });
});
