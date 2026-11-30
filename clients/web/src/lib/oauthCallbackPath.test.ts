import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { DEFAULT_OAUTH_CALLBACK_PATH } from "@inspector/core/client/config-parse.js";
import {
  OAUTH_CALLBACK_PATH_KEY,
  getOAuthCallbackPath,
  isOAuthCallbackPathname,
  resetOAuthCallbackPathForTests,
  setOAuthCallbackPath,
} from "./oauthCallbackPath";

// happy-dom hands back a fresh Storage wrapper per access, so replace the
// property itself to exercise the "storage is unavailable" branches.
const realSessionStorage = window.sessionStorage;
function breakSessionStorage(): void {
  const throwing = () => {
    throw new Error("storage unavailable");
  };
  Object.defineProperty(window, "sessionStorage", {
    configurable: true,
    value: { getItem: throwing, setItem: throwing },
  });
}
function restoreSessionStorage(): void {
  Object.defineProperty(window, "sessionStorage", {
    configurable: true,
    value: realSessionStorage,
  });
}

describe("oauthCallbackPath", () => {
  beforeEach(() => {
    window.sessionStorage.removeItem(OAUTH_CALLBACK_PATH_KEY);
    resetOAuthCallbackPathForTests();
  });
  afterEach(() => {
    restoreSessionStorage();
    window.sessionStorage.removeItem(OAUTH_CALLBACK_PATH_KEY);
    resetOAuthCallbackPathForTests();
  });

  it("defaults to /oauth/callback with nothing configured or cached", () => {
    expect(getOAuthCallbackPath()).toBe(DEFAULT_OAUTH_CALLBACK_PATH);
    expect(isOAuthCallbackPathname("/oauth/callback")).toBe(true);
    expect(isOAuthCallbackPathname("/")).toBe(false);
  });

  it("applies a configured path and caches it for the next load", () => {
    setOAuthCallbackPath(" /callback ");
    expect(getOAuthCallbackPath()).toBe("/callback");
    expect(isOAuthCallbackPathname("/callback")).toBe(true);
    expect(isOAuthCallbackPathname("/oauth/callback")).toBe(false);
    expect(window.sessionStorage.getItem(OAUTH_CALLBACK_PATH_KEY)).toBe(
      "/callback",
    );
  });

  it("reads the cached path on a fresh load, before client.json arrives", () => {
    window.sessionStorage.setItem(OAUTH_CALLBACK_PATH_KEY, "/callback");
    expect(getOAuthCallbackPath()).toBe("/callback");
    // Read once: a later cache write does not change this load's value.
    window.sessionStorage.setItem(OAUTH_CALLBACK_PATH_KEY, "/other");
    expect(getOAuthCallbackPath()).toBe("/callback");
  });

  it("ignores an invalid cached path", () => {
    window.sessionStorage.setItem(OAUTH_CALLBACK_PATH_KEY, "callback?x=1");
    expect(getOAuthCallbackPath()).toBe(DEFAULT_OAUTH_CALLBACK_PATH);
  });

  it("falls back to the default for an empty or invalid configured path", () => {
    setOAuthCallbackPath("/callback");
    setOAuthCallbackPath(undefined);
    expect(getOAuthCallbackPath()).toBe(DEFAULT_OAUTH_CALLBACK_PATH);
    setOAuthCallbackPath("/api/callback");
    expect(getOAuthCallbackPath()).toBe(DEFAULT_OAUTH_CALLBACK_PATH);
    setOAuthCallbackPath("");
    expect(getOAuthCallbackPath()).toBe(DEFAULT_OAUTH_CALLBACK_PATH);
  });

  it("still works for this load when sessionStorage is unavailable", () => {
    breakSessionStorage();
    expect(getOAuthCallbackPath()).toBe(DEFAULT_OAUTH_CALLBACK_PATH);
    setOAuthCallbackPath("/callback");
    expect(getOAuthCallbackPath()).toBe("/callback");
  });
});
