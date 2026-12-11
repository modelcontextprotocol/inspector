/**
 * A minimal DPoP (RFC 9449) authorization- and resource-server half for the
 * composable test server, so the Inspector's DPoP client (#2981) can be
 * exercised against a real socket. Enabled per fixture with `oauth.dpop`.
 *
 * Deliberately faithful on what a client can get wrong — the proof's
 * signature, `typ`, `htm`, `htu`, `ath`, a replayed `jti`, the key a token is
 * bound to, and (with `oauth.dpopRequireNonce`) the server-nonce round trip
 * on both the token endpoint and the resource — and nothing else: no `iat`
 * window beyond a generous sanity check, and ES256 only, the one algorithm the
 * Inspector mints. Not a production verifier.
 */

import crypto from "node:crypto";

/** The nonce this fixture issues. Constant: freshness is not under test. */
export const DPOP_TEST_NONCE = "inspector-test-dpop-nonce";

/** `jkt` per DPoP-bound access or refresh token. */
const boundTokens = new Map<string, string>();
/** Every `jti` seen, to refuse a replayed proof (RFC 9449 §11.1). */
const seenJtis = new Set<string>();
/** Proofs accepted, per endpoint kind, for tests to assert on. */
const acceptedProofs = { token: 0, resource: 0 };

function base64UrlDecode(part: string): Buffer {
  return Buffer.from(part, "base64url");
}

function base64UrlJson(part: string): Record<string, unknown> | undefined {
  try {
    const parsed: unknown = JSON.parse(base64UrlDecode(part).toString("utf8"));
    return typeof parsed === "object" &&
      parsed !== null &&
      !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : undefined;
  } catch {
    return undefined;
  }
}

/** RFC 7638 SHA-256 thumbprint of an EC JWK. */
export function jwkThumbprint(jwk: Record<string, unknown>): string {
  const canonical = JSON.stringify({
    crv: jwk.crv,
    kty: jwk.kty,
    x: jwk.x,
    y: jwk.y,
  });
  return crypto.createHash("sha256").update(canonical).digest("base64url");
}

export type DpopVerification =
  | { ok: true; jkt: string }
  | { ok: false; error: "invalid_dpop_proof" | "use_dpop_nonce" };

/** Inputs to {@link verifyDpopProof}. */
export interface DpopProofCheck {
  method: string;
  /** The request URL; query and fragment are ignored, per RFC 9449 §4.3. */
  url: string;
  /** Required as the proof's `ath` when present (resource requests). */
  accessToken?: string;
  requireNonce: boolean;
}

/** Verify one `DPoP` request header (RFC 9449 §4.3). */
export function verifyDpopProof(
  header: string | undefined,
  check: DpopProofCheck,
): DpopVerification {
  const invalid = { ok: false, error: "invalid_dpop_proof" } as const;
  const parts = header?.split(".");
  if (!parts || parts.length !== 3) return invalid;
  const [encodedHeader, encodedPayload, encodedSignature] = parts as [
    string,
    string,
    string,
  ];
  const jose = base64UrlJson(encodedHeader);
  const claims = base64UrlJson(encodedPayload);
  if (!jose || !claims) return invalid;
  if (jose.typ !== "dpop+jwt" || jose.alg !== "ES256") return invalid;
  const jwk = jose.jwk;
  if (typeof jwk !== "object" || jwk === null || "d" in jwk) return invalid;
  // ES256 is ECDSA over P-256 (RFC 7518 §3.4): `alg` alone does not constrain
  // the key, and a P-384 key signing a SHA-256 digest would still verify.
  const { kty, crv } = jwk as Record<string, unknown>;
  if (kty !== "EC" || crv !== "P-256") return invalid;
  let key: crypto.KeyObject;
  try {
    key = crypto.createPublicKey({
      key: jwk as crypto.JsonWebKey,
      format: "jwk",
    });
  } catch {
    return invalid;
  }
  const signed = crypto.verify(
    "sha256",
    Buffer.from(`${encodedHeader}.${encodedPayload}`),
    { key, dsaEncoding: "ieee-p1363" },
    base64UrlDecode(encodedSignature),
  );
  if (!signed) return invalid;

  const target = new URL(check.url);
  if (claims.htm !== check.method.toUpperCase()) return invalid;
  if (claims.htu !== `${target.origin}${target.pathname}`) return invalid;
  if (typeof claims.iat !== "number") return invalid;
  if (Math.abs(Date.now() / 1000 - claims.iat) > 300) return invalid;
  if (typeof claims.jti !== "string" || seenJtis.has(claims.jti)) {
    return invalid;
  }
  if (check.accessToken !== undefined) {
    const ath = crypto
      .createHash("sha256")
      .update(check.accessToken)
      .digest("base64url");
    if (claims.ath !== ath) return invalid;
  }
  if (check.requireNonce && claims.nonce !== DPOP_TEST_NONCE) {
    return { ok: false, error: "use_dpop_nonce" };
  }
  seenJtis.add(claims.jti);
  return { ok: true, jkt: jwkThumbprint(jwk as Record<string, unknown>) };
}

/** Bind a token to the proof key it was issued against. */
export function bindDpopToken(token: string, jkt: string): void {
  boundTokens.set(token, jkt);
}

/** The `jkt` a token is bound to, or `undefined` for a Bearer token. */
export function getDpopTokenBinding(token: string): string | undefined {
  return boundTokens.get(token);
}

/** Count an accepted proof, for {@link getAcceptedDpopProofs}. */
export function recordAcceptedDpopProof(kind: "token" | "resource"): void {
  acceptedProofs[kind] += 1;
}

/** How many proofs the token endpoint and the resource accepted. */
export function getAcceptedDpopProofs(): { token: number; resource: number } {
  return { ...acceptedProofs };
}

/** Forget every binding, `jti` and count (with the rest of the OAuth state). */
export function clearDpopTestData(): void {
  boundTokens.clear();
  seenJtis.clear();
  acceptedProofs.token = 0;
  acceptedProofs.resource = 0;
}
