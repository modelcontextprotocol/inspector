import { afterEach, describe, expect, it, vi } from "vitest";
import {
  API_SERVER_ENV_VARS,
  INSPECTOR_API_TOKEN_GLOBAL,
} from "@inspector/core/mcp/remote/constants.js";
import {
  buildNewInspectorTabUrl,
  openNewInspectorTab,
} from "./newInspectorTab";

const KEY = API_SERVER_ENV_VARS.AUTH_TOKEN;

describe("buildNewInspectorTabUrl", () => {
  it("puts the auth token on the origin's root", () => {
    expect(buildNewInspectorTabUrl("http://localhost:6274", "abc 123")).toBe(
      `http://localhost:6274/?${KEY}=abc+123`,
    );
  });

  it("omits the query when auth is disabled", () => {
    expect(buildNewInspectorTabUrl("http://localhost:6274", undefined)).toBe(
      "http://localhost:6274/",
    );
  });
});

describe("openNewInspectorTab", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    Reflect.deleteProperty(window, INSPECTOR_API_TOKEN_GLOBAL);
  });

  it("opens the launch URL in a new tab with no opener", () => {
    Reflect.set(window, INSPECTOR_API_TOKEN_GLOBAL, "tok");
    const open = vi.spyOn(window, "open").mockReturnValue(null);
    openNewInspectorTab();
    expect(open).toHaveBeenCalledWith(
      `${window.location.origin}/?${KEY}=tok`,
      "_blank",
      "noopener,noreferrer",
    );
  });
});
