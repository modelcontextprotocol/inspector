/**
 * `private_key_jwt` client authentication for EMA leg 3 (#2989).
 *
 * A resource authorization server can require the client redeeming an ID-JAG
 * to prove possession of a registered key rather than present a secret. This
 * module turns the per-server "Resource AS Client Private Key" into the two
 * form parameters RFC 7523 §2.2 defines — `client_assertion_type` and a
 * `client_assertion` signed with that key, `iss` = `sub` = the client id.
 *
 * Signing is the SDK's `createPrivateKeyJwtAuth`, so `core/` takes no new
 * dependency. What is left here is the part the helper does not do:
 *
 * - **Accepting the key in the shapes people actually hold.** A PKCS#8 PEM or a
 *   private JWK. A PEM is normalized to a JWK through Web Crypto (available in
 *   every runtime the Inspector runs in), because the SDK helper only imports
 *   RSA and EC keys from PEM; going through a JWK lets an Ed25519 PEM sign too.
 *   Whitespace inside a PEM is ignored, so a key pasted into a single-line
 *   input — which drops its line breaks — still parses.
 * - **Inferring the algorithm from the key.** A JWK's own `alg` wins;
 *   otherwise it follows from the key type and curve. For a PEM, ES256, ES384,
 *   ES512, RS256 and EdDSA are tried in that order and the first import that
 *   succeeds decides.
 * - **`aud` is passed explicitly as the token endpoint.** The helper would
 *   default it to the AS metadata `issuer`; RFC 7523 §3 allows either, but the
 *   token endpoint URL is the value every server accepts.
 * - **Errors that say what to do and never echo the key.** A SEC1 / PKCS#1
 *   PEM is rejected with the `openssl pkcs8` command that converts it, and a
 *   public key or public JWK as having no private part. No message here, and
 *   no error this module rethrows, carries any of the key material.
 *
 * Known gap: the SDK helper writes no `kid` into the assertion header, so a
 * server that selects the verification key by `kid` (rather than trying each
 * key registered for the client) will not accept the assertion. Closing that
 * needs an option in the SDK helper.
 */
import { createPrivateKeyJwtAuth } from "@modelcontextprotocol/client";

/** RFC 7523 §2.2 `client_assertion_type` for a JWT bearer client assertion. */
export const CLIENT_ASSERTION_TYPE_JWT_BEARER =
  "urn:ietf:params:oauth:client-assertion-type:jwt-bearer";

/** The two form parameters a `private_key_jwt` token request carries. */
export interface ClientAssertionParams {
  client_assertion_type: typeof CLIENT_ASSERTION_TYPE_JWT_BEARER;
  client_assertion: string;
}

/** A private key ready to sign with: a private JWK and its JWS algorithm. */
export interface ParsedClientPrivateKey {
  jwk: Record<string, unknown>;
  alg: string;
}

/** Asymmetric JWS algorithms a `private_key_jwt` assertion can be signed with. */
const SUPPORTED_ALGS = new Set([
  "RS256",
  "RS384",
  "RS512",
  "PS256",
  "PS384",
  "PS512",
  "ES256",
  "ES384",
  "ES512",
  "EdDSA",
]);

const ERROR_PREFIX = "Resource AS client private key";

const PKCS8_CONVERT_HINT =
  "convert it to PKCS#8 with `openssl pkcs8 -topk8 -nocrypt -in key.pem -out key-pkcs8.pem`";

/** Candidate Web Crypto imports for a PKCS#8 key, tried in order. */
const PKCS8_CANDIDATES: readonly {
  alg: string;
  params: RsaHashedImportParams | EcKeyImportParams | Algorithm;
}[] = [
  { alg: "ES256", params: { name: "ECDSA", namedCurve: "P-256" } },
  { alg: "ES384", params: { name: "ECDSA", namedCurve: "P-384" } },
  { alg: "ES512", params: { name: "ECDSA", namedCurve: "P-521" } },
  { alg: "RS256", params: { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" } },
  { alg: "EdDSA", params: { name: "Ed25519" } },
];

function keyError(message: string): Error {
  return new Error(`${ERROR_PREFIX}: ${message}`);
}

function inferJwkAlg(jwk: Record<string, unknown>): string | undefined {
  if (jwk.kty === "RSA") return "RS256";
  if (jwk.kty === "EC") {
    if (jwk.crv === "P-256") return "ES256";
    if (jwk.crv === "P-384") return "ES384";
    if (jwk.crv === "P-521") return "ES512";
    return undefined;
  }
  if (jwk.kty === "OKP" && jwk.crv === "Ed25519") return "EdDSA";
  return undefined;
}

function parseJwk(text: string): ParsedClientPrivateKey {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    // The parser's own message can quote the input, so it is not passed on.
    throw keyError("looks like a JWK but is not valid JSON");
  }
  // Only text starting with `{` reaches here, and valid JSON that starts with
  // `{` is always an object — so this single cast is sound.
  const jwk = parsed as Record<string, unknown>;
  if (typeof jwk.kty !== "string") {
    throw keyError("the JWK has no `kty`");
  }
  if (jwk.kty === "oct") {
    throw keyError(
      "a symmetric (`oct`) JWK cannot be used for private_key_jwt; use an RSA, EC or Ed25519 private key",
    );
  }
  if (typeof jwk.d !== "string" || jwk.d === "") {
    throw keyError(
      "the JWK is a public key (it has no private part `d`); supply the private JWK",
    );
  }
  if (jwk.alg !== undefined) {
    if (typeof jwk.alg !== "string" || !SUPPORTED_ALGS.has(jwk.alg)) {
      throw keyError(
        `the JWK's \`alg\` is not an asymmetric signing algorithm (expected one of ${[...SUPPORTED_ALGS].join(", ")})`,
      );
    }
    return { jwk, alg: jwk.alg };
  }
  const alg = inferJwkAlg(jwk);
  if (!alg) {
    throw keyError(
      "cannot infer the signing algorithm from the JWK; add an `alg`, or use an RSA, EC (P-256, P-384, P-521) or Ed25519 key",
    );
  }
  return { jwk, alg };
}

function decodeBase64(body: string): Uint8Array<ArrayBuffer> {
  let binary: string;
  try {
    binary = atob(body);
  } catch {
    throw keyError("the PEM body is not valid base64");
  }
  return Uint8Array.from(binary, (c) => c.charCodeAt(0));
}

async function parsePem(text: string): Promise<ParsedClientPrivateKey> {
  const match = /-----BEGIN ([A-Z0-9 ]+)-----([\s\S]*?)-----END \1-----/.exec(
    text,
  );
  if (!match) {
    throw keyError(
      "not a PEM block (expected `-----BEGIN PRIVATE KEY-----` … `-----END PRIVATE KEY-----`) or a private JWK",
    );
  }
  const label = match[1]!;
  if (label === "EC PRIVATE KEY" || label === "RSA PRIVATE KEY") {
    const format = label === "EC PRIVATE KEY" ? "SEC1" : "PKCS#1";
    throw keyError(
      `this is a ${format} \`${label}\` PEM; ${PKCS8_CONVERT_HINT}`,
    );
  }
  if (label === "ENCRYPTED PRIVATE KEY") {
    throw keyError(
      `the PEM is encrypted; decrypt it to an unencrypted PKCS#8 key with \`openssl pkcs8 -topk8 -nocrypt -in key.pem -out key-pkcs8.pem\``,
    );
  }
  if (label === "PUBLIC KEY" || label === "CERTIFICATE") {
    throw keyError(
      `a \`${label}\` PEM has no private part; supply the PKCS#8 private key`,
    );
  }
  if (label !== "PRIVATE KEY") {
    throw keyError(
      `unsupported PEM type \`${label}\`; expected a PKCS#8 \`PRIVATE KEY\``,
    );
  }
  const der = decodeBase64(match[2]!.replace(/\s+/g, ""));
  for (const candidate of PKCS8_CANDIDATES) {
    let key: CryptoKey;
    try {
      key = await globalThis.crypto.subtle.importKey(
        "pkcs8",
        der,
        candidate.params,
        true,
        ["sign"],
      );
    } catch {
      continue;
    }
    // Spread into a plain object: `JsonWebKey` is an interface, which is not
    // assignable to the SDK helper's `Record<string, unknown>` parameter.
    const jwk = { ...(await globalThis.crypto.subtle.exportKey("jwk", key)) };
    return { jwk, alg: candidate.alg };
  }
  throw keyError(
    "unsupported PKCS#8 key; expected an EC (P-256, P-384, P-521), RSA or Ed25519 private key",
  );
}

/**
 * Parse a configured private key (PKCS#8 PEM or private JWK) and infer the
 * JWS algorithm to sign with. Throws an error naming the problem — never the
 * key — when the input cannot be used.
 */
export async function parseClientPrivateKey(
  raw: string,
): Promise<ParsedClientPrivateKey> {
  const text = raw.trim();
  if (!text) throw keyError("is empty");
  return text.startsWith("{") ? parseJwk(text) : parsePem(text);
}

/**
 * Build the RFC 7523 client assertion for a token request: signed with
 * `privateKey`, `iss` = `sub` = `clientId`, `aud` = `tokenEndpoint`.
 */
export async function createClientAssertion(params: {
  privateKey: string;
  clientId: string;
  tokenEndpoint: URL;
}): Promise<ClientAssertionParams> {
  const { jwk, alg } = await parseClientPrivateKey(params.privateKey);
  const addClientAuth = createPrivateKeyJwtAuth({
    issuer: params.clientId,
    subject: params.clientId,
    privateKey: jwk,
    alg,
    audience: params.tokenEndpoint.href,
  });
  const form = new URLSearchParams();
  try {
    await addClientAuth(new Headers(), form, params.tokenEndpoint);
  } catch (err) {
    // A key that parses but cannot sign (a malformed JWK member, say). The
    // underlying message names the failure, not the key, and is kept as cause.
    const message = err instanceof Error ? err.message : String(err);
    throw new Error(`${ERROR_PREFIX}: cannot sign the assertion: ${message}`, {
      cause: err,
    });
  }
  const assertion = form.get("client_assertion");
  /* v8 ignore next 3 -- defensive: the SDK helper always sets the assertion
     when it resolves; this guards against a future SDK change. */
  if (!assertion) {
    throw keyError("the SDK did not produce a client assertion");
  }
  return {
    client_assertion_type: CLIENT_ASSERTION_TYPE_JWT_BEARER,
    client_assertion: assertion,
  };
}
