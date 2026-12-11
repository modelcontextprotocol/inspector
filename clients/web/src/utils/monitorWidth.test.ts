import { describe, it, expect } from "vitest";
import {
  MIN_PRIMARY_WIDTH,
  MONITOR_WIDTH_DEFAULT,
  MONITOR_WIDTH_MAX,
  MONITOR_WIDTH_MIN,
  clampMonitorWidth,
  monitorWidthMax,
} from "./monitorWidth";

describe("monitorWidthMax", () => {
  it("keeps the static maximum while the row is unmeasured", () => {
    expect(monitorWidthMax(0)).toBe(MONITOR_WIDTH_MAX);
  });

  it("leaves the primary area its minimum at the 1280px floor (#3233)", () => {
    expect(monitorWidthMax(1280)).toBe(1280 - MIN_PRIMARY_WIDTH);
    expect(monitorWidthMax(1280)).toBe(512);
  });

  it("reaches the absolute maximum only on a wide enough row", () => {
    expect(monitorWidthMax(MIN_PRIMARY_WIDTH + MONITOR_WIDTH_MAX)).toBe(
      MONITOR_WIDTH_MAX,
    );
    expect(monitorWidthMax(2560)).toBe(MONITOR_WIDTH_MAX);
  });

  it("never drops below the legible minimum on a narrow row", () => {
    expect(monitorWidthMax(900)).toBe(MONITOR_WIDTH_MIN);
  });
});

describe("clampMonitorWidth", () => {
  it("clamps into the static bounds by default", () => {
    expect(clampMonitorWidth(320)).toBe(MONITOR_WIDTH_MIN);
    expect(clampMonitorWidth(600)).toBe(600);
    expect(clampMonitorWidth(900)).toBe(MONITOR_WIDTH_MAX);
  });

  it("clamps to a dynamic maximum", () => {
    expect(clampMonitorWidth(720, 512)).toBe(512);
    expect(clampMonitorWidth(500, 512)).toBe(500);
  });
});

describe("MONITOR_WIDTH_DEFAULT", () => {
  it("is the legible minimum, so a fresh install gets the most content room", () => {
    expect(MONITOR_WIDTH_DEFAULT).toBe(MONITOR_WIDTH_MIN);
  });
});
