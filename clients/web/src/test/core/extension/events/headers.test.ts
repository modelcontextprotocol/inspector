import { describe, it, expect } from "vitest";
import {
  mcpParamHeadersForEvent,
  partitionEventTypesByHeaderValidity,
} from "@inspector/core/extension/events/headers.js";
import type { EventType } from "@inspector/core/extension/events/schemas.js";

function eventType(
  name: string,
  properties: Record<string, unknown> = {},
): EventType {
  return {
    name,
    delivery: ["poll"],
    inputSchema: { type: "object", properties },
  };
}

const REGION = eventType("incident.created", {
  region: { type: "string", "x-mcp-header": "Region" },
  severity: { type: "string" },
});
const BAD = eventType("bad.number", {
  score: { type: "number", "x-mcp-header": "Score" },
});
const PLAIN = eventType("email.received", { from: { type: "string" } });

describe("partitionEventTypesByHeaderValidity (#3028)", () => {
  it("keeps valid types in order and excludes invalid ones with a reason", () => {
    const { kept, excluded } = partitionEventTypesByHeaderValidity([
      PLAIN,
      BAD,
      REGION,
    ]);
    expect(kept.map((e) => e.name)).toEqual([
      "email.received",
      "incident.created",
    ]);
    expect(excluded).toHaveLength(1);
    expect(excluded[0].eventType.name).toBe("bad.number");
    expect(excluded[0].reason).toMatch(/number/);
  });
});

describe("mcpParamHeadersForEvent (#3028)", () => {
  it("mirrors an annotated argument", () => {
    expect(
      mcpParamHeadersForEvent(REGION, { region: "us-west1", severity: "P1" }),
    ).toEqual({ "Mcp-Param-Region": "us-west1" });
  });

  it("is empty with no annotation, no value, or invalid annotations", () => {
    expect(mcpParamHeadersForEvent(PLAIN, { from: "a" })).toEqual({});
    expect(mcpParamHeadersForEvent(REGION, {})).toEqual({});
    expect(mcpParamHeadersForEvent(REGION, undefined)).toEqual({});
    expect(mcpParamHeadersForEvent(BAD, { score: 1 })).toEqual({});
  });
});
