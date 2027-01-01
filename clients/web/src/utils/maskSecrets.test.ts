import { describe, it, expect, vi } from "vitest";
import {
  maskSecretsInBody,
  maskSecretsInHeaders,
  MASK_PLACEHOLDER,
  UNMASKABLE_BODY_NOTICE,
} from "./maskSecrets";
import { OVERFLOW_DEPTH } from "../test/fixtures/nestedJson";
import { MAX_JSON_FORMAT_DEPTH } from "./jsonFormat";

describe("maskSecretsInBody", () => {
  it("masks token fields in a token-exchange response and flags secrets", () => {
    const body = JSON.stringify({
      access_token: "abc.def.ghi",
      token_type: "Bearer",
      expires_in: 3600,
      refresh_token: "r3fr3sh",
      scope: "mcp:tools",
    });
    const { masked, hasSecrets } = maskSecretsInBody(body);
    expect(hasSecrets).toBe(true);
    const parsed = JSON.parse(masked);
    expect(parsed.access_token).toBe(MASK_PLACEHOLDER);
    expect(parsed.refresh_token).toBe(MASK_PLACEHOLDER);
    // Non-secret fields pass through untouched.
    expect(parsed.token_type).toBe("Bearer");
    expect(parsed.expires_in).toBe(3600);
    expect(parsed.scope).toBe("mcp:tools");
    // The raw secret never appears in the masked output.
    expect(masked).not.toContain("abc.def.ghi");
    expect(masked).not.toContain("r3fr3sh");
  });

  it("masks id_token and client_secret (case-insensitive keys)", () => {
    const body = JSON.stringify({
      ID_Token: "jwt",
      Client_Secret: "shhh",
      client_id: "public-123",
    });
    const { masked, hasSecrets } = maskSecretsInBody(body);
    expect(hasSecrets).toBe(true);
    const parsed = JSON.parse(masked);
    expect(parsed.ID_Token).toBe(MASK_PLACEHOLDER);
    expect(parsed.Client_Secret).toBe(MASK_PLACEHOLDER);
    // client_id is not a secret.
    expect(parsed.client_id).toBe("public-123");
  });

  it("masks secrets nested in objects and arrays", () => {
    const body = JSON.stringify({
      data: { tokens: [{ access_token: "deep" }] },
    });
    const { masked, hasSecrets } = maskSecretsInBody(body);
    expect(hasSecrets).toBe(true);
    expect(JSON.parse(masked).data.tokens[0].access_token).toBe(
      MASK_PLACEHOLDER,
    );
  });

  it("masks a non-string value under a sensitive key wholesale (no leak via recursion)", () => {
    // A non-standard server wrapping the token in an object: the value must be
    // replaced wholesale rather than recursed into (where the inner `value`
    // key isn't sensitive and would otherwise leak).
    const body = JSON.stringify({
      access_token: { value: "leaky-secret", expires_in: 3600 },
    });
    const { masked, hasSecrets } = maskSecretsInBody(body);
    expect(hasSecrets).toBe(true);
    expect(masked).not.toContain("leaky-secret");
    expect(JSON.parse(masked).access_token).toBe(MASK_PLACEHOLDER);
  });

  it("masks a confidential-client DCR (/register) response", () => {
    // RFC 7591/7592 happy path: client_secret and the registration management
    // token are bearer-grade and masked; client_id and metadata stay visible.
    const body = JSON.stringify({
      client_id: "dyn-123",
      client_secret: "REG-SECRET",
      registration_access_token: "REG-RAT",
      registration_client_uri: "http://localhost:3001/register/dyn-123",
      client_id_issued_at: 1735689600,
    });
    const { masked, hasSecrets } = maskSecretsInBody(body);
    expect(hasSecrets).toBe(true);
    const parsed = JSON.parse(masked);
    expect(parsed.client_secret).toBe(MASK_PLACEHOLDER);
    expect(parsed.registration_access_token).toBe(MASK_PLACEHOLDER);
    expect(masked).not.toContain("REG-SECRET");
    expect(masked).not.toContain("REG-RAT");
    // Non-secret fields untouched.
    expect(parsed.client_id).toBe("dyn-123");
    expect(parsed.registration_client_uri).toBe(
      "http://localhost:3001/register/dyn-123",
    );
  });

  it("reports no secrets (and leaves content intact) for discovery metadata", () => {
    const body = JSON.stringify({
      issuer: "http://localhost:3001/",
      authorization_endpoint: "http://localhost:3001/authorize",
      scopes_supported: ["mcp:tools"],
    });
    const { masked, hasSecrets } = maskSecretsInBody(body);
    expect(hasSecrets).toBe(false);
    expect(JSON.parse(masked).authorization_endpoint).toBe(
      "http://localhost:3001/authorize",
    );
  });

  it("does not flag an empty-string secret value", () => {
    const { hasSecrets } = maskSecretsInBody(
      JSON.stringify({ access_token: "" }),
    );
    expect(hasSecrets).toBe(false);
  });

  it("returns a form body with no sensitive params unchanged", () => {
    const body = "grant_type=authorization_code&redirect_uri=http://x/cb";
    const { masked, hasSecrets } = maskSecretsInBody(body);
    expect(hasSecrets).toBe(false);
    expect(masked).toBe(body);
  });

  it("masks sensitive params in a form-encoded token request, preserving other params", () => {
    const body =
      "grant_type=authorization_code&code=AUTHCODE&code_verifier=VERIFIER&client_id=public-1&redirect_uri=http://x/cb";
    const { masked, hasSecrets } = maskSecretsInBody(body);
    expect(hasSecrets).toBe(true);
    expect(masked).toContain(`code=${MASK_PLACEHOLDER}`);
    expect(masked).toContain(`code_verifier=${MASK_PLACEHOLDER}`);
    expect(masked).not.toContain("AUTHCODE");
    expect(masked).not.toContain("VERIFIER");
    // Non-secret params are untouched (and formatting preserved).
    expect(masked).toContain("grant_type=authorization_code");
    expect(masked).toContain("client_id=public-1");
    expect(masked).toContain("redirect_uri=http://x/cb");
  });

  it("masks refresh_token and client_secret in a form-encoded refresh request", () => {
    const body =
      "grant_type=refresh_token&refresh_token=RTVAL&client_secret=CSVAL";
    const { masked, hasSecrets } = maskSecretsInBody(body);
    expect(hasSecrets).toBe(true);
    expect(masked).not.toContain("RTVAL");
    expect(masked).not.toContain("CSVAL");
  });

  it("does NOT mask a numeric JSON `code` field (a JSON-RPC error code)", () => {
    const { masked, hasSecrets } = maskSecretsInBody(
      JSON.stringify({ error: { code: -32602, message: "boom" } }),
    );
    expect(hasSecrets).toBe(false);
    expect(JSON.parse(masked).error.code).toBe(-32602);
  });

  it("masks a string JSON `code`, as the shared list and core's redaction do (#3023)", () => {
    const { masked, hasSecrets } = maskSecretsInBody(
      JSON.stringify({ code: "auth-code-123", message: "ok" }),
    );
    expect(hasSecrets).toBe(true);
    expect(JSON.parse(masked).code).toBe(MASK_PLACEHOLDER);
  });

  it("does not treat pure reformatting as masking", () => {
    // Minified JSON with no secret keys → reserialized but hasSecrets false.
    const { hasSecrets } = maskSecretsInBody('{"a":1,"b":[2,3]}');
    expect(hasSecrets).toBe(false);
  });

  it("passes through valid-but-non-object JSON (string / number / null) untouched", () => {
    for (const raw of ['"abc"', "42", "null", "true"]) {
      const { masked, hasSecrets } = maskSecretsInBody(raw);
      expect(hasSecrets).toBe(false);
      expect(JSON.parse(masked)).toEqual(JSON.parse(raw));
    }
  });

  it("masks every occurrence of a repeated sensitive form param", () => {
    const { masked, hasSecrets } = maskSecretsInBody("code=AAA&code=BBB");
    expect(hasSecrets).toBe(true);
    expect(masked).toBe(`code=${MASK_PLACEHOLDER}&code=${MASK_PLACEHOLDER}`);
  });

  it("folds the tail of a secret containing a raw & into the mask (#2422)", () => {
    // A non-conforming server left `&` un-encoded inside the token, so the
    // split yields `=`-less tail segments that are part of the secret.
    const { masked, hasSecrets } = maskSecretsInBody(
      "access_token=abc&def&ghi&token_type=bearer",
      "application/x-www-form-urlencoded",
    );
    expect(hasSecrets).toBe(true);
    expect(masked).toBe(`access_token=${MASK_PLACEHOLDER}&token_type=bearer`);
    expect(masked).not.toContain("def");
    expect(masked).not.toContain("ghi");
  });

  it("folds a tail at the end of the body and keeps empty segments", () => {
    const { masked } = maskSecretsInBody("scope=read&code=abc&&tail&");
    expect(masked).toBe(`scope=read&code=${MASK_PLACEHOLDER}&&`);
    expect(masked).not.toContain("tail");
  });

  it("leaves a flag-style param alone when it follows a non-secret pair", () => {
    const { masked, hasSecrets } = maskSecretsInBody(
      "scope=read&flag&code=abc",
    );
    expect(hasSecrets).toBe(true);
    expect(masked).toBe(`scope=read&flag&code=${MASK_PLACEHOLDER}`);
  });

  it("does not fold a segment after an empty sensitive value", () => {
    // An empty value was not masked, so what follows is not part of a secret.
    const { masked, hasSecrets } = maskSecretsInBody("code=&flag");
    expect(hasSecrets).toBe(false);
    expect(masked).toBe("code=&flag");
  });

  it("does not flag an empty form param value", () => {
    const { masked, hasSecrets } = maskSecretsInBody(
      "grant_type=refresh_token&client_secret=",
    );
    expect(hasSecrets).toBe(false);
    expect(masked).toBe("grant_type=refresh_token&client_secret=");
  });

  it("honors an explicit content-type: form params under a JSON type are not form-masked", () => {
    // `code` is form-only sensitive; with a JSON content-type the body goes
    // through the JSON parser (fails to parse → untouched), not form masking.
    const { hasSecrets } = maskSecretsInBody(
      "code=AAA&code_verifier=BBB",
      "application/json",
    );
    expect(hasSecrets).toBe(false);
  });

  it("skips masking for a known non-JSON, non-form content-type", () => {
    // A plaintext/HTML error body that happens to contain `access_token=…`
    // must not be guessed at as form-encoded when the content-type says text.
    const body = "Error: access_token=leaked has expired";
    const { masked, hasSecrets } = maskSecretsInBody(body, "text/plain");
    expect(hasSecrets).toBe(false);
    expect(masked).toBe(body);
  });

  it("uses the form parser for an explicit form content-type", () => {
    const { masked, hasSecrets } = maskSecretsInBody(
      "refresh_token=RT",
      "application/x-www-form-urlencoded",
    );
    expect(hasSecrets).toBe(true);
    expect(masked).toBe(`refresh_token=${MASK_PLACEHOLDER}`);
  });
});

describe("deeply nested JSON bodies", () => {
  const nestedText = (depth: number, inner: string) =>
    '{"a":'.repeat(depth) + inner + "}".repeat(depth);

  it("masks a body past the depth bound and shows it compact", () => {
    const depth = MAX_JSON_FORMAT_DEPTH;
    const { masked, hasSecrets } = maskSecretsInBody(
      nestedText(depth, '{ "access_token": "s3cret" }'),
      "application/json",
    );
    expect(hasSecrets).toBe(true);
    expect(masked).toBe(
      nestedText(depth, `{"access_token":"${MASK_PLACEHOLDER}"}`),
    );
  });

  it("returns a deep body with no secrets unchanged", () => {
    const body = nestedText(MAX_JSON_FORMAT_DEPTH + 1, "1");
    expect(maskSecretsInBody(body)).toEqual({
      masked: body,
      hasSecrets: false,
    });
  });

  it("withholds a body too deep to check, and offers to reveal it", () => {
    const body = nestedText(OVERFLOW_DEPTH, '{"access_token":"s3cret"}');
    expect(maskSecretsInBody(body, "application/json")).toEqual({
      masked: UNMASKABLE_BODY_NOTICE,
      hasSecrets: true,
    });
  });

  it("withholds a masked body that cannot be serialized", () => {
    // Masking succeeded, so only the serializer is made to fail.
    const stringify = vi.spyOn(JSON, "stringify").mockImplementation(() => {
      throw new RangeError("Maximum call stack size exceeded");
    });
    try {
      expect(maskSecretsInBody('{"access_token":"s3cret"}')).toEqual({
        masked: UNMASKABLE_BODY_NOTICE,
        hasSecrets: true,
      });
    } finally {
      stringify.mockRestore();
    }
  });
});

describe("values already redacted are not offered for reveal (#3023)", () => {
  it("does not count a JSON `[REDACTED]` as a secret", () => {
    const { hasSecrets } = maskSecretsInBody(
      JSON.stringify({ access_token: "[REDACTED]" }),
      "application/json",
    );
    expect(hasSecrets).toBe(false);
  });

  it("does not count a form `%5BREDACTED%5D` as a secret", () => {
    const { hasSecrets } = maskSecretsInBody(
      "code=%5BREDACTED%5D&state=x",
      "application/x-www-form-urlencoded",
    );
    expect(hasSecrets).toBe(false);
  });
});

describe("maskSecretsInBody — declared non-JSON types", () => {
  it("masks a JSON body mislabeled text/plain, as core's redaction does", () => {
    const { masked, hasSecrets } = maskSecretsInBody(
      JSON.stringify({ access_token: "live" }),
      "text/plain",
    );
    expect(hasSecrets).toBe(true);
    expect(JSON.parse(masked).access_token).toBe(MASK_PLACEHOLDER);
  });

  it("leaves a non-JSON text body alone", () => {
    const { hasSecrets } = maskSecretsInBody("code=abc", "text/html");
    expect(hasSecrets).toBe(false);
  });
});

describe("maskSecretsInHeaders (#3023, #3076)", () => {
  it("masks credential headers by the shared rule and keeps the rest", () => {
    const { masked, hasSecrets } = maskSecretsInHeaders({
      Authorization: "Bearer live",
      "X-Auth-Token": "gateway",
      "WWW-Authenticate": "Bearer",
      "Content-Type": "application/json",
    });
    expect(hasSecrets).toBe(true);
    expect(masked).toEqual({
      Authorization: MASK_PLACEHOLDER,
      "X-Auth-Token": MASK_PLACEHOLDER,
      "WWW-Authenticate": "Bearer",
      "Content-Type": "application/json",
    });
  });

  it("reports no secrets when there are none, or only redacted/empty values", () => {
    expect(maskSecretsInHeaders({ Accept: "*/*" }).hasSecrets).toBe(false);
    expect(
      maskSecretsInHeaders({ Authorization: "[REDACTED]", Cookie: "" })
        .hasSecrets,
    ).toBe(false);
  });
});

describe("duplicate JSON keys (#3077)", () => {
  it("never shows the raw text of a body whose sensitive key resolved to nothing", () => {
    const body = '{"access_token":"hidden-first","access_token":""}';
    const { masked, hasSecrets } = maskSecretsInBody(body, "application/json");
    expect(hasSecrets).toBe(false);
    expect(masked).not.toContain("hidden-first");
  });

  it("shows an ordinary JSON body exactly as received", () => {
    const body = '{"a":1,"nested":{"b":[2,3]}}';
    expect(maskSecretsInBody(body, "application/json").masked).toBe(body);
  });
});
