import { describe, it, expect } from "vitest";
import { nextFreeServerId } from "./serverIds";

describe("nextFreeServerId", () => {
  it("keeps a free id", () => {
    expect(nextFreeServerId("weather", ["other"])).toBe("weather");
  });

  it("proposes the next free suffix for a taken id", () => {
    expect(nextFreeServerId("weather", ["weather"])).toBe("weather-2");
    expect(nextFreeServerId("weather", ["weather", "weather-2"])).toBe(
      "weather-3",
    );
  });

  it("leaves an empty id alone", () => {
    expect(nextFreeServerId("", [""])).toBe("");
  });
});
