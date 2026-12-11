/**
 * The test server's DPoP proof verifier (#2981), which the DPoP e2e tests
 * trust to reject what a real authorization server would: in particular a
 * proof whose header says ES256 but whose key is not P-256.
 */
import crypto from "node:crypto";
import { beforeEach, describe, expect, it } from "vitest";
import {
  clearDpopTestData,
  jwkThumbprint,
  verifyDpopProof,
} from "@modelcontextprotocol/inspector-test-server";

const URL_ = "https://as.example.com/oauth/token";

function proof(
  key: crypto.KeyObject,
  publicJwk: crypto.JsonWebKey,
  hash = "sha256",
): string {
  const enc = (v: object) =>
    Buffer.from(JSON.stringify(v)).toString("base64url");
  const head = enc({ typ: "dpop+jwt", alg: "ES256", jwk: publicJwk });
  const body = enc({
    htm: "POST",
    htu: URL_,
    iat: Math.floor(Date.now() / 1000),
    jti: crypto.randomUUID(),
  });
  const sig = crypto.sign(hash, Buffer.from(`${head}.${body}`), {
    key,
    dsaEncoding: "ieee-p1363",
  });
  return `${head}.${body}.${sig.toString("base64url")}`;
}

function ecKey(namedCurve: string) {
  const { privateKey, publicKey } = crypto.generateKeyPairSync("ec", {
    namedCurve,
  });
  return { privateKey, jwk: publicKey.export({ format: "jwk" }) };
}

const check = { method: "POST", url: URL_, requireNonce: false };

describe("test server verifyDpopProof", () => {
  beforeEach(() => clearDpopTestData());

  it("accepts an ES256 proof from a P-256 key and names its thumbprint", () => {
    const { privateKey, jwk } = ecKey("P-256");
    expect(verifyDpopProof(proof(privateKey, jwk), check)).toEqual({
      ok: true,
      jkt: jwkThumbprint(jwk as Record<string, unknown>),
    });
  });

  it("rejects an ES256-labelled proof from a P-384 key", () => {
    const { privateKey, jwk } = ecKey("P-384");
    expect(verifyDpopProof(proof(privateKey, jwk), check)).toEqual({
      ok: false,
      error: "invalid_dpop_proof",
    });
  });

  it("rejects an ES256-labelled proof carrying an RSA key", () => {
    const { publicKey } = crypto.generateKeyPairSync("rsa", {
      modulusLength: 2048,
    });
    const header = proof(
      ecKey("P-256").privateKey,
      publicKey.export({ format: "jwk" }),
    );
    expect(verifyDpopProof(header, check).ok).toBe(false);
  });

  it("rejects a header carrying the private key", () => {
    const { privateKey, jwk } = ecKey("P-256");
    const withD = { ...jwk, d: privateKey.export({ format: "jwk" }).d };
    expect(verifyDpopProof(proof(privateKey, withD), check).ok).toBe(false);
  });
});
