/**
 * Tests for `core/auth/ema/clientAssertion.ts` (#2989): parsing a configured
 * private key (PKCS#8 PEM or private JWK), inferring its JWS algorithm, and
 * the SDK `addClientAuthentication` hook that adds the RFC 7523 client
 * assertion to a token request. Keys are generated per run with Web
 * Crypto, and each assertion is verified against the matching public key, so
 * nothing here trusts the signing path it is testing.
 */
import { describe, expect, it } from "vitest";
import {
  parseClientPrivateKey,
  privateKeyJwtClientAuthentication,
} from "@inspector/core/auth/ema/clientAssertion.js";

const CLIENT_ID = "resource-client";
const TOKEN_ENDPOINT = new URL("https://as.example.test/oauth2/token");
const CLIENT_ASSERTION_TYPE_JWT_BEARER =
  "urn:ietf:params:oauth:client-assertion-type:jwt-bearer";

/** Run the hook the way the SDK's token path does, and read back the form. */
async function createClientAssertion(params: {
  privateKey: string;
  clientId: string;
  tokenEndpoint: URL;
}): Promise<{
  client_id: string | null;
  client_assertion_type: string | null;
  client_assertion: string;
  authorization: string | null;
}> {
  const addClientAuthentication = await privateKeyJwtClientAuthentication({
    privateKey: params.privateKey,
    clientId: params.clientId,
  });
  const headers = new Headers();
  const form = new URLSearchParams();
  await addClientAuthentication(headers, form, params.tokenEndpoint, {
    issuer: "https://as.example.test",
    authorization_endpoint: "https://as.example.test/authorize",
    token_endpoint: params.tokenEndpoint.href,
    response_types_supported: ["code"],
  });
  return {
    client_id: form.get("client_id"),
    client_assertion_type: form.get("client_assertion_type"),
    client_assertion: form.get("client_assertion") ?? "",
    authorization: headers.get("authorization"),
  };
}

type KeyKind = {
  name: string;
  alg: string;
  generate: RsaHashedKeyGenParams | EcKeyGenParams | Algorithm;
  verify: Algorithm | EcdsaParams;
};

const KINDS: KeyKind[] = [
  {
    name: "EC P-256",
    alg: "ES256",
    generate: { name: "ECDSA", namedCurve: "P-256" },
    verify: { name: "ECDSA", hash: "SHA-256" } as EcdsaParams,
  },
  {
    name: "EC P-384",
    alg: "ES384",
    generate: { name: "ECDSA", namedCurve: "P-384" },
    verify: { name: "ECDSA", hash: "SHA-384" } as EcdsaParams,
  },
  {
    name: "EC P-521",
    alg: "ES512",
    generate: { name: "ECDSA", namedCurve: "P-521" },
    verify: { name: "ECDSA", hash: "SHA-512" } as EcdsaParams,
  },
  {
    name: "RSA",
    alg: "RS256",
    generate: {
      name: "RSASSA-PKCS1-v1_5",
      modulusLength: 2048,
      publicExponent: new Uint8Array([1, 0, 1]),
      hash: "SHA-256",
    } as RsaHashedKeyGenParams,
    verify: { name: "RSASSA-PKCS1-v1_5" },
  },
  {
    name: "Ed25519",
    alg: "EdDSA",
    generate: { name: "Ed25519" },
    verify: { name: "Ed25519" },
  },
];

async function generate(kind: KeyKind): Promise<CryptoKeyPair> {
  return (await crypto.subtle.generateKey(kind.generate, true, [
    "sign",
    "verify",
  ])) as CryptoKeyPair;
}

function toBase64(bytes: ArrayBuffer): string {
  let binary = "";
  for (const b of new Uint8Array(bytes)) binary += String.fromCharCode(b);
  return btoa(binary);
}

async function toPem(
  key: CryptoKey,
  format: "pkcs8" | "spki",
  label: string,
): Promise<string> {
  const body = toBase64(await crypto.subtle.exportKey(format, key));
  const lines = body.match(/.{1,64}/g)!.join("\n");
  return `-----BEGIN ${label}-----\n${lines}\n-----END ${label}-----\n`;
}

function decodeSegment(segment: string): Uint8Array<ArrayBuffer> {
  const base64 = segment.replace(/-/g, "+").replace(/_/g, "/");
  const padded = base64.padEnd(
    base64.length + ((4 - (base64.length % 4)) % 4),
    "=",
  );
  return Uint8Array.from(atob(padded), (c) => c.charCodeAt(0));
}

function decodeJson(segment: string): Record<string, unknown> {
  return JSON.parse(new TextDecoder().decode(decodeSegment(segment))) as Record<
    string,
    unknown
  >;
}

async function verifyAssertion(
  assertion: string,
  publicKey: CryptoKey,
  kind: KeyKind,
): Promise<{
  header: Record<string, unknown>;
  payload: Record<string, unknown>;
}> {
  const [h, p, sig] = assertion.split(".");
  const ok = await crypto.subtle.verify(
    kind.verify,
    publicKey,
    decodeSegment(sig!),
    new TextEncoder().encode(`${h}.${p}`),
  );
  expect(ok).toBe(true);
  return { header: decodeJson(h!), payload: decodeJson(p!) };
}

function expectRfc7523Claims(payload: Record<string, unknown>): void {
  expect(payload.iss).toBe(CLIENT_ID);
  expect(payload.sub).toBe(CLIENT_ID);
  expect(payload.aud).toBe(TOKEN_ENDPOINT.href);
  expect(typeof payload.jti).toBe("string");
  expect(typeof payload.iat).toBe("number");
  expect(payload.exp as number).toBeGreaterThan(payload.iat as number);
}

describe("privateKeyJwtClientAuthentication", () => {
  for (const kind of KINDS) {
    it(`signs with a PKCS#8 ${kind.name} PEM as ${kind.alg}`, async () => {
      const pair = await generate(kind);
      const pem = await toPem(pair.privateKey, "pkcs8", "PRIVATE KEY");

      const result = await createClientAssertion({
        privateKey: pem,
        clientId: CLIENT_ID,
        tokenEndpoint: TOKEN_ENDPOINT,
      });

      expect(result.client_assertion_type).toBe(
        CLIENT_ASSERTION_TYPE_JWT_BEARER,
      );
      // The SDK adds no client identification when the hook is supplied.
      expect(result.client_id).toBe(CLIENT_ID);
      expect(result.authorization).toBeNull();
      const { header, payload } = await verifyAssertion(
        result.client_assertion,
        pair.publicKey,
        kind,
      );
      expect(header.alg).toBe(kind.alg);
      expectRfc7523Claims(payload);
    });

    it(`signs with a private ${kind.name} JWK as ${kind.alg}`, async () => {
      const pair = await generate(kind);
      const jwk = await crypto.subtle.exportKey("jwk", pair.privateKey);
      // Web Crypto stamps `alg` on RSA JWKs; drop it so inference is exercised.
      delete jwk.alg;

      const result = await createClientAssertion({
        privateKey: JSON.stringify(jwk),
        clientId: CLIENT_ID,
        tokenEndpoint: TOKEN_ENDPOINT,
      });

      const { header, payload } = await verifyAssertion(
        result.client_assertion,
        pair.publicKey,
        kind,
      );
      expect(header.alg).toBe(kind.alg);
      expectRfc7523Claims(payload);
    });
  }

  it("parses a PEM pasted with its line breaks removed", async () => {
    const kind = KINDS[0]!;
    const pair = await generate(kind);
    const pem = await toPem(pair.privateKey, "pkcs8", "PRIVATE KEY");
    // A single-line input drops newlines on paste.
    const flattened = pem.replace(/\n/g, "");

    const result = await createClientAssertion({
      privateKey: `  ${flattened}  `,
      clientId: CLIENT_ID,
      tokenEndpoint: TOKEN_ENDPOINT,
    });
    await verifyAssertion(result.client_assertion, pair.publicKey, kind);
  });

  it("lets a JWK's own alg win over inference", async () => {
    const pair = await generate(KINDS[3]!);
    const jwk = await crypto.subtle.exportKey("jwk", pair.privateKey);
    jwk.alg = "PS256";

    const result = await createClientAssertion({
      privateKey: JSON.stringify(jwk),
      clientId: CLIENT_ID,
      tokenEndpoint: TOKEN_ENDPOINT,
    });
    const { header } = await verifyAssertion(
      result.client_assertion,
      await crypto.subtle.importKey(
        "jwk",
        {
          ...(await crypto.subtle.exportKey("jwk", pair.publicKey)),
          alg: "PS256",
        },
        { name: "RSA-PSS", hash: "SHA-256" },
        false,
        ["verify"],
      ),
      {
        ...KINDS[3]!,
        verify: { name: "RSA-PSS", saltLength: 32 } as RsaPssParams,
      },
    );
    expect(header.alg).toBe("PS256");
  });

  it("signs a fresh assertion on each call, so a retry never repeats a jti", async () => {
    const pair = await generate(KINDS[0]!);
    const pem = await toPem(pair.privateKey, "pkcs8", "PRIVATE KEY");
    const first = await createClientAssertion({
      privateKey: pem,
      clientId: CLIENT_ID,
      tokenEndpoint: TOKEN_ENDPOINT,
    });
    const second = await createClientAssertion({
      privateKey: pem,
      clientId: CLIENT_ID,
      tokenEndpoint: TOKEN_ENDPOINT,
    });
    const jti = (assertion: string) => decodeJson(assertion.split(".")[1]!).jti;
    expect(jti(second.client_assertion)).not.toBe(jti(first.client_assertion));
  });

  it("rejects an unusable key when the hook is built, before any request", async () => {
    await expect(
      privateKeyJwtClientAuthentication({
        privateKey: "-----BEGIN PUBLIC KEY-----\nAA\n-----END PUBLIC KEY-----",
        clientId: CLIENT_ID,
      }),
    ).rejects.toThrow(/has no private part/);
  });

  it("wraps a key that parses but cannot sign, without echoing it", async () => {
    // Shaped like an EC private JWK, but the members are not a real key.
    const jwk = { kty: "EC", crv: "P-256", x: "AA", y: "AA", d: "c2VjcmV0" };
    const err = await createClientAssertion({
      privateKey: JSON.stringify(jwk),
      clientId: CLIENT_ID,
      tokenEndpoint: TOKEN_ENDPOINT,
    }).catch((e: unknown) => e);

    expect(err).toBeInstanceOf(Error);
    const message = (err as Error).message;
    expect(message).toMatch(
      /^Resource AS client private key: cannot sign the assertion: /,
    );
    expect(message).not.toContain("c2VjcmV0");
    expect((err as Error).cause).toBeDefined();
  });
});

describe("parseClientPrivateKey", () => {
  async function rejection(raw: string): Promise<string> {
    const err = await parseClientPrivateKey(raw).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(Error);
    return (err as Error).message;
  }

  it("rejects an empty key", async () => {
    expect(await rejection("   ")).toBe(
      "Resource AS client private key: is empty",
    );
  });

  it("rejects text that is neither a PEM nor a JWK", async () => {
    expect(await rejection("not-a-key")).toMatch(/not a PEM block/);
  });

  it("rejects a SEC1 EC PEM with the openssl conversion command", async () => {
    const message = await rejection(
      "-----BEGIN EC PRIVATE KEY-----\nMHcCAQEE\n-----END EC PRIVATE KEY-----",
    );
    expect(message).toMatch(/SEC1/);
    expect(message).toContain("openssl pkcs8 -topk8 -nocrypt");
  });

  it("rejects a PKCS#1 RSA PEM with the openssl conversion command", async () => {
    const message = await rejection(
      "-----BEGIN RSA PRIVATE KEY-----\nMIIE\n-----END RSA PRIVATE KEY-----",
    );
    expect(message).toMatch(/PKCS#1/);
    expect(message).toContain("openssl pkcs8 -topk8 -nocrypt");
  });

  it("rejects an encrypted PKCS#8 PEM", async () => {
    expect(
      await rejection(
        "-----BEGIN ENCRYPTED PRIVATE KEY-----\nMIIE\n-----END ENCRYPTED PRIVATE KEY-----",
      ),
    ).toMatch(/encrypted/);
  });

  it("rejects a public-key PEM as having no private part", async () => {
    const pair = await generate(KINDS[0]!);
    const pem = await toPem(pair.publicKey, "spki", "PUBLIC KEY");
    expect(await rejection(pem)).toMatch(/no private part/);
  });

  it("rejects an unknown PEM label", async () => {
    expect(
      await rejection(
        "-----BEGIN OPENSSH PRIVATE KEY-----\nb3Bl\n-----END OPENSSH PRIVATE KEY-----",
      ),
    ).toMatch(/unsupported PEM type `OPENSSH PRIVATE KEY`/);
  });

  it("rejects a PEM body that is not base64", async () => {
    expect(
      await rejection(
        "-----BEGIN PRIVATE KEY-----\n@@@@\n-----END PRIVATE KEY-----",
      ),
    ).toMatch(/not valid base64/);
  });

  it("rejects a PKCS#8 body that no supported algorithm imports", async () => {
    expect(
      await rejection(
        `-----BEGIN PRIVATE KEY-----\n${btoa("not a key")}\n-----END PRIVATE KEY-----`,
      ),
    ).toMatch(/unsupported PKCS#8 key/);
  });

  it("rejects invalid JSON without quoting it", async () => {
    const message = await rejection('{"kty":"EC","d":"topsecret"');
    expect(message).toMatch(/not valid JSON/);
    expect(message).not.toContain("topsecret");
  });

  it("rejects a JWK with no kty", async () => {
    expect(await rejection('{"d":"x"}')).toMatch(/no `kty`/);
  });

  it("rejects a symmetric JWK", async () => {
    expect(await rejection('{"kty":"oct","k":"c2VjcmV0"}')).toMatch(
      /symmetric/,
    );
  });

  it("rejects a public JWK as having no private part", async () => {
    const pair = await generate(KINDS[0]!);
    const jwk = await crypto.subtle.exportKey("jwk", pair.publicKey);
    expect(await rejection(JSON.stringify(jwk))).toMatch(/public key/);
  });

  it("rejects a JWK alg that is not an asymmetric signing algorithm", async () => {
    expect(
      await rejection('{"kty":"EC","crv":"P-256","d":"x","alg":"HS256"}'),
    ).toMatch(/not an asymmetric signing algorithm/);
    expect(
      await rejection('{"kty":"EC","crv":"P-256","d":"x","alg":7}'),
    ).toMatch(/not an asymmetric signing algorithm/);
  });

  it("rejects a JWK whose algorithm cannot be inferred", async () => {
    expect(await rejection('{"kty":"EC","crv":"secp256k1","d":"x"}')).toMatch(
      /cannot infer the signing algorithm/,
    );
    expect(await rejection('{"kty":"OKP","crv":"X25519","d":"x"}')).toMatch(
      /cannot infer the signing algorithm/,
    );
  });
});
