import { describe, it, expect, afterEach } from "vitest";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { readFileSync } from "node:fs";
import {
  InMemorySecretStore,
  SECRET_FIELD_IDP_CLIENT_SECRET,
} from "@inspector/core/auth/node/secret-store.js";
import {
  CLIENT_KEYCHAIN_ID,
  extractSecretsFromClientConfig,
  hasClientPlaintextSecret,
  mergeSecretsIntoClientConfig,
} from "@inspector/core/client/secrets.js";
import {
  getClientConfigFilePath,
  loadClientConfig,
  parseClientConfig,
  saveClientConfig,
} from "@inspector/core/client/config.js";
import {
  CIMD_METADATA_URL_HTTPS_ERROR,
  CIMD_METADATA_URL_INVALID_ERROR,
  CIMD_METADATA_URL_PATH_ERROR,
  DEFAULT_OAUTH_CALLBACK_PATH,
  OAUTH_CALLBACK_PATH_ABSOLUTE_ERROR,
  OAUTH_CALLBACK_PATH_FILE_ERROR,
  OAUTH_CALLBACK_PATH_RESERVED_ERROR,
  OAUTH_CALLBACK_PATH_CANONICAL_ERROR,
  OAUTH_CALLBACK_PATH_ROOT_ERROR,
  formatClientConfigLoadError,
  getCimdClientMetadataUrlError,
  getOAuthCallbackPathError,
  resolveOAuthCallbackPath,
  isAbsoluteHttpUrl,
  serializeClientConfig,
} from "@inspector/core/client/config-parse.js";
import {
  getActiveCimdClientMetadataUrl,
  getActiveEnterpriseManagedAuthIdp,
  isCimdEnabled,
  isEnterpriseManagedAuthEnabled,
} from "@inspector/core/client/types.js";

describe("client config", () => {
  let tmpDir: string;

  afterEach(async () => {
    if (tmpDir) {
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });

  it("parseClientConfig accepts enterpriseManagedAuth.idp", () => {
    const config = parseClientConfig({
      enterpriseManagedAuth: {
        idp: {
          issuer: "https://idp.example.com",
          clientId: "cid",
          clientSecret: "secret",
        },
      },
    });
    expect(config.enterpriseManagedAuth?.idp.issuer).toBe(
      "https://idp.example.com",
    );
  });

  it("parseClientConfig rejects invalid issuer URL", () => {
    expect(() =>
      parseClientConfig({
        enterpriseManagedAuth: {
          idp: {
            issuer: "https;//idp.xaa.dev",
            clientId: "cid",
            clientSecret: "secret",
          },
        },
      }),
    ).toThrow(/Invalid URL.*https;\/\//);
  });

  it("parseClientConfig accepts enabled: false with stored IdP", () => {
    const config = parseClientConfig({
      enterpriseManagedAuth: {
        enabled: false,
        idp: {
          issuer: "https://idp.example.com",
          clientId: "cid",
          clientSecret: "secret",
        },
      },
    });
    expect(config.enterpriseManagedAuth?.enabled).toBe(false);
    expect(isEnterpriseManagedAuthEnabled(config)).toBe(false);
    expect(getActiveEnterpriseManagedAuthIdp(config)).toBeUndefined();
  });

  it("parseClientConfig rejects missing issuer", () => {
    expect(() =>
      parseClientConfig({
        enterpriseManagedAuth: {
          idp: { clientId: "c", clientSecret: "s" },
        },
      }),
    ).toThrow();
  });

  it("isAbsoluteHttpUrl accepts http(s) URLs and trims, rejects others", () => {
    expect(isAbsoluteHttpUrl("https://idp.example.com")).toBe(true);
    expect(isAbsoluteHttpUrl("http://localhost:6274")).toBe(true);
    expect(isAbsoluteHttpUrl("  https://idp.example.com  ")).toBe(true);
    expect(isAbsoluteHttpUrl("not-a-url")).toBe(false);
    expect(isAbsoluteHttpUrl("")).toBe(false);
  });

  it("isAbsoluteHttpUrl accepts dotted domains, IPv4, IPv6 and localhost", () => {
    expect(isAbsoluteHttpUrl("https://idp.example.com/realms/main")).toBe(true);
    expect(isAbsoluteHttpUrl("https://127.0.0.1:8443")).toBe(true);
    expect(isAbsoluteHttpUrl("http://[::1]:3000")).toBe(true);
    expect(isAbsoluteHttpUrl("https://你好.com")).toBe(true);
  });

  it("isAbsoluteHttpUrl rejects bare/degenerate hosts the URL parser allows", () => {
    // "Looks like a URL" but is not actually one — these all parse and start
    // with https:// yet have no real host.
    expect(isAbsoluteHttpUrl("https://")).toBe(false);
    expect(isAbsoluteHttpUrl("https://foo")).toBe(false); // single-label
    expect(isAbsoluteHttpUrl("https://example")).toBe(false); // no TLD
    expect(isAbsoluteHttpUrl("https://.")).toBe(false);
    expect(isAbsoluteHttpUrl("https://..")).toBe(false);
    expect(isAbsoluteHttpUrl("https://idp..example.com")).toBe(false); // empty label
    expect(isAbsoluteHttpUrl("https:///path")).toBe(false); // empty host
  });

  it("isAbsoluteHttpUrl rejects non-http(s) schemes", () => {
    expect(isAbsoluteHttpUrl("foo:bar")).toBe(false);
    expect(isAbsoluteHttpUrl("mailto:a@b.com")).toBe(false);
    expect(isAbsoluteHttpUrl("ftp://idp.example.com")).toBe(false);
    expect(isAbsoluteHttpUrl("javascript:void(0)")).toBe(false);
  });

  it("parseClientConfig rejects a non-http(s) issuer scheme", () => {
    expect(() =>
      parseClientConfig({
        enterpriseManagedAuth: {
          idp: { issuer: "mailto:idp@example.com", clientId: "c" },
        },
      }),
    ).toThrow(/Invalid URL/);
  });

  it("parseClientConfig accepts cimd clientMetadataUrl", () => {
    const config = parseClientConfig({
      cimd: {
        enabled: true,
        clientMetadataUrl: "https://example.com/oauth/client.json",
      },
    });
    expect(config.cimd?.clientMetadataUrl).toBe(
      "https://example.com/oauth/client.json",
    );
    expect(isCimdEnabled(config)).toBe(true);
    expect(getActiveCimdClientMetadataUrl(config)).toBe(
      "https://example.com/oauth/client.json",
    );
  });

  it("parseClientConfig accepts enabled: false with stored CIMD URL", () => {
    const config = parseClientConfig({
      cimd: {
        enabled: false,
        clientMetadataUrl: "https://example.com/oauth/client.json",
      },
    });
    expect(config.cimd?.enabled).toBe(false);
    expect(isCimdEnabled(config)).toBe(false);
    expect(getActiveCimdClientMetadataUrl(config)).toBeUndefined();
  });

  it("parseClientConfig accepts disabled CIMD with empty URL", () => {
    const config = parseClientConfig({
      cimd: {
        enabled: false,
        clientMetadataUrl: "",
      },
    });
    expect(config.cimd).toEqual({
      enabled: false,
      clientMetadataUrl: "",
    });
  });

  it("parseClientConfig rejects enabled CIMD with empty URL", () => {
    expect(() =>
      parseClientConfig({
        cimd: {
          enabled: true,
          clientMetadataUrl: "",
        },
      }),
    ).toThrow(/required when CIMD is enabled/);
  });

  it("parseClientConfig rejects non-HTTPS CIMD URL", () => {
    expect(() =>
      parseClientConfig({
        cimd: {
          enabled: true,
          clientMetadataUrl: "http://example.com/oauth/client.json",
        },
      }),
    ).toThrow(/HTTPS/);
  });

  it("parseClientConfig accepts a loopback http CIMD URL", () => {
    for (const clientMetadataUrl of [
      "http://localhost:8090/client-metadata.json",
      "http://127.0.0.1:8090/client-metadata.json",
      "http://[::1]:8090/client-metadata.json",
    ]) {
      const config = parseClientConfig({
        cimd: { enabled: true, clientMetadataUrl },
      });
      expect(config.cimd?.clientMetadataUrl).toBe(clientMetadataUrl);
    }
  });

  it("parseClientConfig rejects CIMD URL without path", () => {
    expect(() =>
      parseClientConfig({
        cimd: {
          enabled: true,
          clientMetadataUrl: "https://example.com/",
        },
      }),
    ).toThrow(/path/);
  });

  it("getClientConfigFilePath honors a custom path and defaults to the storage dir", () => {
    expect(getClientConfigFilePath("/custom/client.json")).toBe(
      "/custom/client.json",
    );
    expect(getClientConfigFilePath()).toMatch(/client\.json$/);
  });

  it("loadClientConfig returns {} when file is absent", async () => {
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "client-config-"));
    const filePath = path.join(tmpDir, "client.json");
    const config = await loadClientConfig({ filePath });
    expect(config).toEqual({});
  });

  it("saveClientConfig/loadClientConfig round-trip without a secretStore", async () => {
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "client-config-"));
    const filePath = path.join(tmpDir, "client.json");
    const input = {
      cimd: {
        enabled: true,
        clientMetadataUrl: "https://example.com/oauth/client.json",
      },
    };
    await saveClientConfig(input, { filePath });
    expect(await loadClientConfig({ filePath })).toEqual(input);
  });

  it("hasClientPlaintextSecret reflects the presence of an IdP clientSecret", () => {
    expect(
      hasClientPlaintextSecret({
        enterpriseManagedAuth: {
          idp: { issuer: "https://idp.example.com", clientId: "c" },
        },
      }),
    ).toBe(false);
    expect(
      hasClientPlaintextSecret({
        enterpriseManagedAuth: {
          idp: {
            issuer: "https://idp.example.com",
            clientId: "c",
            clientSecret: "s",
          },
        },
      }),
    ).toBe(true);
  });

  it("getActiveCimdClientMetadataUrl returns undefined for a whitespace-only URL", () => {
    expect(
      getActiveCimdClientMetadataUrl({
        cimd: { enabled: true, clientMetadataUrl: "   " },
      }),
    ).toBeUndefined();
  });

  it("serializeClientConfig emits pretty-printed JSON", () => {
    expect(serializeClientConfig({ cimd: { clientMetadataUrl: "x" } })).toBe(
      JSON.stringify({ cimd: { clientMetadataUrl: "x" } }, null, 2),
    );
  });

  describe("getCimdClientMetadataUrlError", () => {
    it("returns undefined for an empty value or a valid https URL with a path", () => {
      expect(getCimdClientMetadataUrlError("")).toBeUndefined();
      expect(getCimdClientMetadataUrlError("   ")).toBeUndefined();
      expect(
        getCimdClientMetadataUrlError("https://example.com/oauth/client.json"),
      ).toBeUndefined();
    });

    it("flags unparseable, non-https, and pathless URLs distinctly", () => {
      expect(getCimdClientMetadataUrlError("not-a-url")).toBe(
        CIMD_METADATA_URL_INVALID_ERROR,
      );
      expect(
        getCimdClientMetadataUrlError("http://example.com/oauth/client.json"),
      ).toBe(CIMD_METADATA_URL_HTTPS_ERROR);
      expect(getCimdClientMetadataUrlError("https://example.com")).toBe(
        CIMD_METADATA_URL_PATH_ERROR,
      );
    });

    it("accepts plain http on the three exempt loopback literals", () => {
      expect(
        getCimdClientMetadataUrlError(
          "http://localhost:8090/client-metadata.json",
        ),
      ).toBeUndefined();
      expect(
        getCimdClientMetadataUrlError(
          "http://127.0.0.1:8090/client-metadata.json",
        ),
      ).toBeUndefined();
      expect(
        getCimdClientMetadataUrlError("http://[::1]:8090/client-metadata.json"),
      ).toBeUndefined();
    });

    it("still requires a path on an exempt loopback host", () => {
      expect(getCimdClientMetadataUrlError("http://localhost:8090")).toBe(
        CIMD_METADATA_URL_PATH_ERROR,
      );
    });

    it("accepts alternate spellings that canonicalize to the same addresses", () => {
      // The check runs against the WHATWG-canonicalized `URL.hostname`, so the
      // exemption covers these three *addresses*, not three input strings. Each
      // of these reaches the loopback interface, which is what the security
      // argument is about — and the SDK canonicalizes identically, so an alias
      // accepted here is one it accepts for a token endpoint too.
      for (const value of [
        "http://127.1:8090/client-metadata.json",
        "http://2130706433:8090/client-metadata.json",
        "http://0x7f.0.0.1:8090/client-metadata.json",
        "http://[0:0:0:0:0:0:0:1]:8090/client-metadata.json",
        // WHATWG strips a root-anchored dot from an IP literal but not from a
        // name, which is why this passes where `localhost.` below does not.
        "http://127.0.0.1.:8090/client-metadata.json",
        "http://LOCALHOST:8090/client-metadata.json",
      ]) {
        expect(getCimdClientMetadataUrlError(value)).toBeUndefined();
      }
    });

    it("does not widen the exemption beyond those three addresses", () => {
      // `localhost.` and `*.localhost` resolve to loopback on every resolver,
      // but they are outside the SDK's allow-list — so they are outside ours
      // too, deliberately, rather than the two disagreeing about one URL.
      for (const value of [
        "http://tenant.app.localhost:3300/client-metadata.json",
        "http://127.0.0.2:8090/client-metadata.json",
        "http://localhost.example.com/client-metadata.json",
      ]) {
        expect(getCimdClientMetadataUrlError(value)).toBe(
          CIMD_METADATA_URL_HTTPS_ERROR,
        );
      }
      // The root-anchored spelling never reaches the protocol check at all:
      // `isAbsoluteHttpUrl` rejects its trailing empty label first, so it is
      // flagged as unparseable rather than as non-HTTPS. Pinned so a later
      // change to either check has to decide about this case on purpose.
      expect(
        getCimdClientMetadataUrlError("http://localhost./client-metadata.json"),
      ).toBe(CIMD_METADATA_URL_INVALID_ERROR);
    });
  });

  it("formatClientConfigLoadError summarizes Zod validation failures", () => {
    try {
      parseClientConfig({
        enterpriseManagedAuth: {
          idp: { issuer: "not-a-url", clientId: "c", clientSecret: "s" },
        },
      });
    } catch (err) {
      const message = formatClientConfigLoadError(err);
      expect(message).toContain("issuer");
      expect(message).toContain("Invalid URL");
      return;
    }
    throw new Error("expected parseClientConfig to throw");
  });

  it("formatClientConfigLoadError passes through Error message", () => {
    expect(formatClientConfigLoadError(new Error("network down"))).toBe(
      "network down",
    );
  });

  it("extractSecretsFromClientConfig strips IdP clientSecret", () => {
    const input = {
      enterpriseManagedAuth: {
        idp: {
          issuer: "https://idp.example.com",
          clientId: "cid",
          clientSecret: "secret",
        },
      },
    };
    const { stripped, secrets } = extractSecretsFromClientConfig(input);
    expect(stripped.enterpriseManagedAuth?.idp).toEqual({
      issuer: "https://idp.example.com",
      clientId: "cid",
    });
    expect(secrets[SECRET_FIELD_IDP_CLIENT_SECRET]).toBe("secret");
    expect(
      mergeSecretsIntoClientConfig(stripped, secrets).enterpriseManagedAuth?.idp
        .clientSecret,
    ).toBe("secret");
  });

  it("saveClientConfig round-trips via loadClientConfig with keychain", async () => {
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "client-config-"));
    const filePath = path.join(tmpDir, "client.json");
    const secretStore = new InMemorySecretStore();
    const input = {
      enterpriseManagedAuth: {
        idp: {
          issuer: "https://idp.example.com",
          clientId: "inspector",
          clientSecret: "shh",
        },
      },
    };
    await saveClientConfig(input, { filePath, secretStore });
    const loaded = await loadClientConfig({ filePath, secretStore });
    expect(loaded).toEqual(input);

    const onDisk = JSON.parse(readFileSync(filePath, "utf-8")) as {
      enterpriseManagedAuth?: { idp?: Record<string, string> };
    };
    expect(onDisk.enterpriseManagedAuth?.idp?.clientSecret).toBeUndefined();
    expect(readFileSync(filePath, "utf-8")).not.toContain("shh");
    expect(
      await secretStore.get(CLIENT_KEYCHAIN_ID, SECRET_FIELD_IDP_CLIENT_SECRET),
    ).toBe("shh");
  });
});

describe("oauthCallbackPath (#3024)", () => {
  it("accepts plain same-origin paths and empty", () => {
    for (const ok of [
      "",
      "  ",
      "/callback",
      "/oauth/cb",
      "/callback/",
      "/healthz/cb",
      "/my/api",
      "/v1.2/callback",
    ]) {
      expect(getOAuthCallbackPathError(ok)).toBeUndefined();
    }
  });

  it("rejects values that are not an absolute path on this origin", () => {
    for (const bad of [
      "callback",
      "https://evil.example/cb",
      "//evil.example/cb",
    ]) {
      expect(getOAuthCallbackPathError(bad)).toBe(
        OAUTH_CALLBACK_PATH_ABSOLUTE_ERROR,
      );
    }
  });

  it("rejects the app root", () => {
    expect(getOAuthCallbackPathError("/")).toBe(OAUTH_CALLBACK_PATH_ROOT_ERROR);
  });

  it("rejects values the URL parser would rewrite", () => {
    for (const bad of [
      "/a/../cb",
      "/./cb",
      "/c b",
      "/cb?x=1",
      "/cb#y",
      "/a\\b",
      "/cb?",
      // `URL` throws on these rather than rewriting them; the validator runs
      // per keystroke, so it must report, not throw.
      "/\\",
      "/\\[",
    ]) {
      expect(getOAuthCallbackPathError(bad)).toBe(
        OAUTH_CALLBACK_PATH_CANONICAL_ERROR,
      );
    }
  });

  it("rejects paths that name a static file", () => {
    for (const bad of ["/icons.svg", "/index.html", "/cb.html", "/a/b.js"]) {
      expect(getOAuthCallbackPathError(bad)).toBe(
        OAUTH_CALLBACK_PATH_FILE_ERROR,
      );
    }
  });

  it("rejects paths the backend answers itself", () => {
    for (const bad of [
      "/api",
      "/api/",
      "/api/callback",
      "/api-cb",
      "/apixyz",
      "/healthz",
    ]) {
      expect(getOAuthCallbackPathError(bad)).toBe(
        OAUTH_CALLBACK_PATH_RESERVED_ERROR,
      );
    }
  });

  it("resolves a config to its path or the default", () => {
    expect(resolveOAuthCallbackPath({})).toBe(DEFAULT_OAUTH_CALLBACK_PATH);
    expect(resolveOAuthCallbackPath({ oauthCallbackPath: " " })).toBe(
      DEFAULT_OAUTH_CALLBACK_PATH,
    );
    expect(resolveOAuthCallbackPath({ oauthCallbackPath: "/api/x" })).toBe(
      DEFAULT_OAUTH_CALLBACK_PATH,
    );
    expect(resolveOAuthCallbackPath({ oauthCallbackPath: " /callback " })).toBe(
      "/callback",
    );
  });

  it("parseClientConfig keeps a valid path and rejects an invalid one", () => {
    expect(parseClientConfig({ oauthCallbackPath: "/callback" })).toEqual({
      oauthCallbackPath: "/callback",
    });
    expect(() => parseClientConfig({ oauthCallbackPath: "callback" })).toThrow(
      OAUTH_CALLBACK_PATH_ABSOLUTE_ERROR,
    );
  });
});
