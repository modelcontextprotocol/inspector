import { describe, it, expect } from "vitest";
import {
  CIMD_METADATA_URL_HTTPS_ERROR,
  CIMD_METADATA_URL_INVALID_ERROR,
  CIMD_METADATA_URL_PATH_ERROR,
  OAUTH_CALLBACK_PATH_ABSOLUTE_ERROR,
} from "@inspector/core/client/config-parse.js";
import {
  canPersistClientSettingsDraft,
  clientConfigToFormValues,
  EMPTY_CLIENT_SETTINGS,
  formValuesToClientConfig,
  ISSUER_URL_ERROR,
  ISSUER_REQUIRED_ERROR,
  CLIENT_ID_REQUIRED_ERROR,
  CLIENT_METADATA_URL_REQUIRED_ERROR,
  validateClientSettings,
} from "./clientSettingsValues";

const emptyCimd = {
  cimdEnabled: false,
  clientMetadataUrl: "",
  oauthCallbackPath: "",
};

describe("clientSettingsValues", () => {
  it("clientConfigToFormValues returns empty settings when there is no enterpriseManagedAuth", () => {
    // Exercises the `!idp` early return (line 24) via an absent EMA block.
    expect(clientConfigToFormValues({})).toEqual(EMPTY_CLIENT_SETTINGS);
  });

  it("clientConfigToFormValues maps enterpriseManagedAuth.idp", () => {
    expect(
      clientConfigToFormValues({
        enterpriseManagedAuth: {
          idp: {
            issuer: "https://idp.test",
            clientId: "cid",
            clientSecret: "sec",
          },
        },
      }),
    ).toEqual({
      emaEnabled: true,
      issuer: "https://idp.test",
      clientId: "cid",
      clientSecret: "sec",
      ...emptyCimd,
    });
  });

  it("clientConfigToFormValues preserves IdP fields when EMA is disabled", () => {
    expect(
      clientConfigToFormValues({
        enterpriseManagedAuth: {
          enabled: false,
          idp: {
            issuer: "https://idp.test",
            clientId: "cid",
            clientSecret: "sec",
          },
        },
      }),
    ).toEqual({
      emaEnabled: false,
      issuer: "https://idp.test",
      clientId: "cid",
      clientSecret: "sec",
      ...emptyCimd,
    });
  });

  it("clientConfigToFormValues maps cimd when EMA is absent", () => {
    expect(
      clientConfigToFormValues({
        cimd: {
          enabled: true,
          clientMetadataUrl: "https://example.com/cimd.json",
        },
      }),
    ).toEqual({
      emaEnabled: false,
      issuer: "",
      clientId: "",
      clientSecret: "",
      cimdEnabled: true,
      clientMetadataUrl: "https://example.com/cimd.json",
      oauthCallbackPath: "",
    });
  });

  it("clientConfigToFormValues preserves CIMD URL when disabled", () => {
    expect(
      clientConfigToFormValues({
        cimd: {
          enabled: false,
          clientMetadataUrl: "https://example.com/cimd.json",
        },
      }),
    ).toEqual({
      emaEnabled: false,
      issuer: "",
      clientId: "",
      clientSecret: "",
      cimdEnabled: false,
      clientMetadataUrl: "https://example.com/cimd.json",
      oauthCallbackPath: "",
    });
  });

  it("formValuesToClientConfig always writes the cimd block from the dialog", () => {
    expect(
      formValuesToClientConfig({
        emaEnabled: false,
        issuer: "",
        clientId: "",
        clientSecret: "",
        ...emptyCimd,
      }),
    ).toEqual({
      cimd: {
        enabled: false,
        clientMetadataUrl: "",
      },
    });
  });

  it("formValuesToClientConfig keeps IdP credentials when disabled", () => {
    expect(
      formValuesToClientConfig({
        emaEnabled: false,
        issuer: "https://idp.test",
        clientId: "cid",
        clientSecret: "sec",
        ...emptyCimd,
      }),
    ).toEqual({
      enterpriseManagedAuth: {
        enabled: false,
        idp: {
          issuer: "https://idp.test",
          clientId: "cid",
          clientSecret: "sec",
        },
      },
      cimd: {
        enabled: false,
        clientMetadataUrl: "",
      },
    });
  });

  it("formValuesToClientConfig keeps CIMD URL when disabled", () => {
    expect(
      formValuesToClientConfig({
        emaEnabled: false,
        issuer: "",
        clientId: "",
        clientSecret: "",
        cimdEnabled: false,
        clientMetadataUrl: "https://example.com/cimd.json",
        oauthCallbackPath: "",
      }),
    ).toEqual({
      cimd: {
        enabled: false,
        clientMetadataUrl: "https://example.com/cimd.json",
      },
    });
  });

  it("formValuesToClientConfig serializes EMA and CIMD together", () => {
    expect(
      formValuesToClientConfig({
        emaEnabled: true,
        issuer: "https://idp.test",
        clientId: "cid",
        clientSecret: "",
        cimdEnabled: true,
        clientMetadataUrl: "https://example.com/cimd.json",
        oauthCallbackPath: "",
      }),
    ).toEqual({
      enterpriseManagedAuth: {
        enabled: true,
        idp: {
          issuer: "https://idp.test",
          clientId: "cid",
          clientSecret: "",
        },
      },
      cimd: {
        enabled: true,
        clientMetadataUrl: "https://example.com/cimd.json",
      },
    });
  });

  it("formValuesToClientConfig trims issuer and clientId when enabled", () => {
    expect(
      formValuesToClientConfig({
        emaEnabled: true,
        issuer: "  https://idp.test  ",
        clientId: "  cid  ",
        clientSecret: "sec",
        ...emptyCimd,
      }),
    ).toEqual({
      enterpriseManagedAuth: {
        enabled: true,
        idp: {
          issuer: "https://idp.test",
          clientId: "cid",
          clientSecret: "sec",
        },
      },
      cimd: {
        enabled: false,
        clientMetadataUrl: "",
      },
    });
  });

  it("formValuesToClientConfig trims CIMD URL", () => {
    expect(
      formValuesToClientConfig({
        emaEnabled: false,
        issuer: "",
        clientId: "",
        clientSecret: "",
        cimdEnabled: true,
        clientMetadataUrl: "  https://example.com/cimd.json  ",
        oauthCallbackPath: "",
      }),
    ).toEqual({
      cimd: {
        enabled: true,
        clientMetadataUrl: "https://example.com/cimd.json",
      },
    });
  });

  it("canPersistClientSettingsDraft allows disabled or complete IdP fields", () => {
    expect(
      canPersistClientSettingsDraft({
        emaEnabled: false,
        issuer: "",
        clientId: "",
        clientSecret: "",
        ...emptyCimd,
      }),
    ).toBe(true);
    expect(
      canPersistClientSettingsDraft({
        emaEnabled: true,
        issuer: "https://idp.test",
        clientId: "cid",
        clientSecret: "",
        ...emptyCimd,
      }),
    ).toBe(true);
    expect(
      canPersistClientSettingsDraft({
        emaEnabled: true,
        issuer: "",
        clientId: "cid",
        clientSecret: "",
        ...emptyCimd,
      }),
    ).toBe(false);
  });

  it("canPersistClientSettingsDraft requires CIMD URL when enabled", () => {
    expect(
      canPersistClientSettingsDraft({
        emaEnabled: false,
        issuer: "",
        clientId: "",
        clientSecret: "",
        cimdEnabled: true,
        clientMetadataUrl: "",
        oauthCallbackPath: "",
      }),
    ).toBe(false);
    expect(
      canPersistClientSettingsDraft({
        emaEnabled: false,
        issuer: "",
        clientId: "",
        clientSecret: "",
        cimdEnabled: true,
        clientMetadataUrl: "https://example.com/cimd.json",
        oauthCallbackPath: "",
      }),
    ).toBe(true);
  });

  it("canPersistClientSettingsDraft allows disabling CIMD while keeping the URL", () => {
    expect(
      canPersistClientSettingsDraft({
        emaEnabled: false,
        issuer: "",
        clientId: "",
        clientSecret: "",
        cimdEnabled: false,
        clientMetadataUrl: "https://example.com/cimd.json",
        oauthCallbackPath: "",
      }),
    ).toBe(true);
  });

  it("canPersistClientSettingsDraft blocks an invalid issuer URL", () => {
    expect(
      canPersistClientSettingsDraft({
        emaEnabled: true,
        issuer: "not-a-url",
        clientId: "cid",
        clientSecret: "",
        ...emptyCimd,
      }),
    ).toBe(false);
  });

  it("validateClientSettings flags an invalid issuer URL", () => {
    expect(
      validateClientSettings({
        emaEnabled: true,
        issuer: "not-a-url",
        clientId: "cid",
        clientSecret: "",
        ...emptyCimd,
      }),
    ).toEqual({ issuer: ISSUER_URL_ERROR });
  });

  it("validateClientSettings passes a valid issuer URL", () => {
    expect(
      validateClientSettings({
        emaEnabled: true,
        issuer: "https://idp.test",
        clientId: "cid",
        clientSecret: "",
        ...emptyCimd,
      }),
    ).toEqual({});
  });

  it("validateClientSettings ignores an empty issuer", () => {
    expect(
      validateClientSettings({
        emaEnabled: true,
        issuer: "",
        clientId: "cid",
        clientSecret: "",
        ...emptyCimd,
      }),
    ).toEqual({});
  });

  it("validateClientSettings ignores issuer when EMA disabled", () => {
    expect(
      validateClientSettings({
        emaEnabled: false,
        issuer: "not-a-url",
        clientId: "cid",
        clientSecret: "",
        ...emptyCimd,
      }),
    ).toEqual({});
  });

  it("canPersistClientSettingsDraft blocks an invalid CIMD URL", () => {
    expect(
      canPersistClientSettingsDraft({
        emaEnabled: false,
        issuer: "",
        clientId: "",
        clientSecret: "",
        cimdEnabled: true,
        clientMetadataUrl: "not-a-url",
        oauthCallbackPath: "",
      }),
    ).toBe(false);
    expect(
      canPersistClientSettingsDraft({
        emaEnabled: false,
        issuer: "",
        clientId: "",
        clientSecret: "",
        cimdEnabled: true,
        clientMetadataUrl: "http://example.com/cimd.json",
        oauthCallbackPath: "",
      }),
    ).toBe(false);
    expect(
      canPersistClientSettingsDraft({
        emaEnabled: false,
        issuer: "",
        clientId: "",
        clientSecret: "",
        cimdEnabled: true,
        clientMetadataUrl: "https://example.com/",
        oauthCallbackPath: "",
      }),
    ).toBe(false);
  });

  it("validateClientSettings flags an invalid CIMD URL", () => {
    expect(
      validateClientSettings({
        emaEnabled: false,
        issuer: "",
        clientId: "",
        clientSecret: "",
        cimdEnabled: true,
        clientMetadataUrl: "not-a-url",
        oauthCallbackPath: "",
      }),
    ).toEqual({ clientMetadataUrl: CIMD_METADATA_URL_INVALID_ERROR });
    expect(
      validateClientSettings({
        emaEnabled: false,
        issuer: "",
        clientId: "",
        clientSecret: "",
        cimdEnabled: true,
        clientMetadataUrl: "http://example.com/cimd.json",
        oauthCallbackPath: "",
      }),
    ).toEqual({ clientMetadataUrl: CIMD_METADATA_URL_HTTPS_ERROR });
    expect(
      validateClientSettings({
        emaEnabled: false,
        issuer: "",
        clientId: "",
        clientSecret: "",
        cimdEnabled: true,
        clientMetadataUrl: "https://example.com/",
        oauthCallbackPath: "",
      }),
    ).toEqual({ clientMetadataUrl: CIMD_METADATA_URL_PATH_ERROR });
  });

  it("validateClientSettings passes a valid CIMD URL", () => {
    expect(
      validateClientSettings({
        emaEnabled: false,
        issuer: "",
        clientId: "",
        clientSecret: "",
        cimdEnabled: true,
        clientMetadataUrl: "https://example.com/cimd.json",
        oauthCallbackPath: "",
      }),
    ).toEqual({});
  });

  it("validateClientSettings ignores an empty CIMD URL", () => {
    expect(
      validateClientSettings({
        emaEnabled: false,
        issuer: "",
        clientId: "",
        clientSecret: "",
        cimdEnabled: true,
        clientMetadataUrl: "",
        oauthCallbackPath: "",
      }),
    ).toEqual({});
  });

  it("validateClientSettings ignores CIMD URL when CIMD disabled", () => {
    expect(
      validateClientSettings({
        emaEnabled: false,
        issuer: "",
        clientId: "",
        clientSecret: "",
        cimdEnabled: false,
        clientMetadataUrl: "not-a-url",
        oauthCallbackPath: "",
      }),
    ).toEqual({});
  });

  it("validateClientSettings does not flag blank required fields by default", () => {
    expect(
      validateClientSettings({
        emaEnabled: true,
        issuer: "",
        clientId: "",
        clientSecret: "",
        ...emptyCimd,
      }),
    ).toEqual({});
  });

  it("validateClientSettings with requireComplete flags blank issuer and clientId", () => {
    expect(
      validateClientSettings(
        {
          emaEnabled: true,
          issuer: "",
          clientId: "",
          clientSecret: "",
          ...emptyCimd,
        },
        { requireComplete: true },
      ),
    ).toEqual({
      issuer: ISSUER_REQUIRED_ERROR,
      clientId: CLIENT_ID_REQUIRED_ERROR,
    });
  });

  it("validateClientSettings with requireComplete keeps the URL error over the required error", () => {
    expect(
      validateClientSettings(
        {
          emaEnabled: true,
          issuer: "not-a-url",
          clientId: "cid",
          clientSecret: "",
          ...emptyCimd,
        },
        { requireComplete: true },
      ),
    ).toEqual({ issuer: ISSUER_URL_ERROR });
  });

  it("validateClientSettings with requireComplete flags only the blank clientId when the issuer is valid", () => {
    expect(
      validateClientSettings(
        {
          emaEnabled: true,
          issuer: "https://idp.test",
          clientId: "",
          clientSecret: "",
          ...emptyCimd,
        },
        { requireComplete: true },
      ),
    ).toEqual({ clientId: CLIENT_ID_REQUIRED_ERROR });
  });

  it("validateClientSettings with requireComplete flags a blank CIMD URL", () => {
    expect(
      validateClientSettings(
        {
          emaEnabled: false,
          issuer: "",
          clientId: "",
          clientSecret: "",
          cimdEnabled: true,
          clientMetadataUrl: "",
          oauthCallbackPath: "",
        },
        { requireComplete: true },
      ),
    ).toEqual({ clientMetadataUrl: CLIENT_METADATA_URL_REQUIRED_ERROR });
  });

  it("canPersistClientSettingsDraft blocks a blank clientId with a valid issuer", () => {
    expect(
      canPersistClientSettingsDraft({
        emaEnabled: true,
        issuer: "https://idp.test",
        clientId: "",
        clientSecret: "",
        ...emptyCimd,
      }),
    ).toBe(false);
  });

  it("maps oauthCallbackPath both ways, omitting it when blank (#3024)", () => {
    expect(
      clientConfigToFormValues({ oauthCallbackPath: "/callback" })
        .oauthCallbackPath,
    ).toBe("/callback");
    expect(
      formValuesToClientConfig({
        ...EMPTY_CLIENT_SETTINGS,
        oauthCallbackPath: "  /callback ",
      }).oauthCallbackPath,
    ).toBe("/callback");
    expect(
      formValuesToClientConfig({
        ...EMPTY_CLIENT_SETTINGS,
        oauthCallbackPath: "   ",
      }),
    ).not.toHaveProperty("oauthCallbackPath");
  });

  it("validateClientSettings flags an invalid callback path and blocks the persist", () => {
    const values = { ...EMPTY_CLIENT_SETTINGS, oauthCallbackPath: "callback" };
    expect(validateClientSettings(values)).toEqual({
      oauthCallbackPath: OAUTH_CALLBACK_PATH_ABSOLUTE_ERROR,
    });
    expect(canPersistClientSettingsDraft(values)).toBe(false);
    expect(
      canPersistClientSettingsDraft({
        ...EMPTY_CLIENT_SETTINGS,
        oauthCallbackPath: "/callback",
      }),
    ).toBe(true);
  });
});
