import { describe, it, expect } from "vitest";
import {
  REDACTED_CONFIG_VALUE,
  redactEnv,
} from "@inspector/core/mcp/redactEnv.js";

describe("redactEnv", () => {
  it("masks every value, whatever the name suggests, and keeps the input intact", () => {
    const env = { API_KEY: "sk-test-123", LOG_LEVEL: "debug", EMPTY: "" };
    expect(redactEnv(env)).toEqual({
      API_KEY: REDACTED_CONFIG_VALUE,
      LOG_LEVEL: REDACTED_CONFIG_VALUE,
      EMPTY: REDACTED_CONFIG_VALUE,
    });
    expect(env.API_KEY).toBe("sk-test-123");
  });
});
