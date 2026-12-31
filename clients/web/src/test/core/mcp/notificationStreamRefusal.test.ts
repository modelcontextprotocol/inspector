import { describe, it, expect } from "vitest";
import { SdkErrorCode, SdkHttpError } from "@modelcontextprotocol/client";
import { isNotificationStreamRefusal } from "@inspector/core/mcp/notificationStreamRefusal.js";

const httpError = (code: SdkErrorCode, status: number) =>
  new SdkHttpError(code, "Failed", { status });

describe("isNotificationStreamRefusal (#3422)", () => {
  it.each([400, 404, 500, 503])(
    "matches a stream GET answered with HTTP %i",
    (status) => {
      expect(
        isNotificationStreamRefusal(
          httpError(SdkErrorCode.ClientHttpFailedToOpenStream, status),
        ),
      ).toBe(true);
    },
  );

  it.each([
    [
      "a 401 with no auth provider configured",
      httpError(SdkErrorCode.ClientHttpFailedToOpenStream, 401),
    ],
    ["a refused POST", httpError(SdkErrorCode.ClientHttpNotImplemented, 400)],
    ["an auth failure", httpError(SdkErrorCode.ClientHttpAuthentication, 401)],
    [
      "a lost stream that could not be reopened",
      new Error("Failed to reconnect SSE stream: Failed to open SSE stream"),
    ],
    ["no error", undefined],
  ])("does not match %s", (_label, error) => {
    expect(isNotificationStreamRefusal(error)).toBe(false);
  });
});
