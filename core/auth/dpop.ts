/**
 * The Inspector's custody of a DPoP (RFC 9449 / SEP-1932) proof key: minting
 * one in a form that can be persisted beside the tokens it binds, and turning
 * the persisted form back into the SDK's `DpopSession`. Proof construction,
 * nonce handling and the `use_dpop_nonce` retry are the SDK's
 * (`@modelcontextprotocol/client` ≥ 2.5.0); nothing here signs anything.
 *
 * Why the key is extractable, against the SDK's non-extractable default: a
 * DPoP-bound access or refresh token is only usable with the key it was bound
 * to, so a key that dies with the process strands every persisted token. The
 * maintainer-approved design for #2981 (`specification/dpop.md`) therefore
 * stores it as a JWK in the same OAuth storage as the tokens — the OS
 * keychain / secret store on Node, never plaintext `oauth.json` — and clears
 * it whenever the tokens are cleared.
 *
 * Browser-safe: Web Crypto only, no Node imports. Never log a value of
 * {@link StoredDpopKey}: `privateJwk.d` is the private key.
 */

import {
  DpopSession,
  generateDpopKeyPair,
  type DpopKeyPair,
} from "@modelcontextprotocol/client";

/** The only algorithm the Inspector mints today — the SDK's default. */
export const DPOP_KEY_ALG = "ES256" as const;

/** The Web Crypto parameters for {@link DPOP_KEY_ALG}. */
const ES256_IMPORT_PARAMS: EcKeyImportParams = {
  name: "ECDSA",
  namedCurve: "P-256",
};

/**
 * A DPoP key as persisted. The public half and its RFC 7638 thumbprint are
 * stored as the SDK computed them, so restoring needs no JWK canonicalization
 * of our own. `privateJwk` is optional on the type because the Node secret
 * split moves it into the secret store and leaves the rest in `oauth.json`;
 * {@link isCompleteDpopKey} is what a reader checks before using one.
 */
export interface StoredDpopKey {
  alg: typeof DPOP_KEY_ALG;
  publicJwk: JsonWebKey;
  thumbprint: string;
  /** The private key. Secret-store material; absent from a split residue. */
  privateJwk?: JsonWebKey;
}

/** A {@link StoredDpopKey} with its private half present. */
export type CompleteDpopKey = StoredDpopKey & { privateJwk: JsonWebKey };

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** An EC P-256 JWK; `withPrivate` also requires the private scalar `d`. */
export function isEs256Jwk(value: unknown, withPrivate: boolean): boolean {
  if (!isRecord(value)) return false;
  if (value.kty !== "EC" || value.crv !== "P-256") return false;
  if (typeof value.x !== "string" || typeof value.y !== "string") return false;
  return withPrivate ? typeof value.d === "string" : value.d === undefined;
}

/**
 * Whether `value` is the persisted shape of a DPoP key, with or without its
 * private half. The public JWK must never carry `d` — a residue that did
 * would put the private key in plaintext.
 */
export function isStoredDpopKey(value: unknown): value is StoredDpopKey {
  if (!isRecord(value)) return false;
  if (value.alg !== DPOP_KEY_ALG) return false;
  if (typeof value.thumbprint !== "string" || value.thumbprint === "") {
    return false;
  }
  if (!isEs256Jwk(value.publicJwk, false)) return false;
  return value.privateJwk === undefined || isEs256Jwk(value.privateJwk, true);
}

/** Whether `value` is a persisted DPoP key that can sign. */
export function isCompleteDpopKey(value: unknown): value is CompleteDpopKey {
  return isStoredDpopKey(value) && value.privateJwk !== undefined;
}

/**
 * Mint a fresh, persistable DPoP key. Generated extractable — only so the
 * private half can be exported once, here, into the stored form; the
 * `CryptoKey` itself is dropped, and the session that signs with the key is
 * rebuilt from the JWK by {@link dpopSessionFromStoredKey} with a
 * non-extractable import.
 */
export async function createStoredDpopKey(): Promise<CompleteDpopKey> {
  const pair = await generateDpopKeyPair({
    alg: DPOP_KEY_ALG,
    extractable: true,
  });
  const privateJwk = await globalThis.crypto.subtle.exportKey(
    "jwk",
    pair.privateKey,
  );
  return {
    alg: DPOP_KEY_ALG,
    publicJwk: { ...(pair.publicJwk as JsonWebKey) },
    thumbprint: pair.thumbprint,
    privateJwk,
  };
}

/**
 * Rebuild the SDK session a stored key signs with. The private key is
 * imported non-extractable: from here on only the stored JWK can leave the
 * process, and it already lives where the tokens do.
 */
export async function dpopSessionFromStoredKey(
  stored: CompleteDpopKey,
): Promise<DpopSession> {
  const subtle = globalThis.crypto.subtle;
  // `ext`/`key_ops` describe the exporting key, and Web Crypto refuses an
  // import whose `key_ops` disagree with the usages asked for — drop both.
  const {
    ext: _privateExt,
    key_ops: _privateOps,
    ...privateJwk
  } = stored.privateJwk;
  const {
    ext: _publicExt,
    key_ops: _publicOps,
    ...publicJwk
  } = stored.publicJwk;
  const [privateKey, publicKey] = await Promise.all([
    subtle.importKey("jwk", privateJwk, ES256_IMPORT_PARAMS, false, ["sign"]),
    subtle.importKey("jwk", publicJwk, ES256_IMPORT_PARAMS, true, ["verify"]),
  ]);
  const keyPair: DpopKeyPair = {
    privateKey,
    publicKey,
    // The SDK embeds this in every proof's `jwk` header, so it is handed back
    // exactly as `generateDpopKeyPair` produced it.
    publicJwk: stored.publicJwk as DpopKeyPair["publicJwk"],
    thumbprint: stored.thumbprint,
    alg: stored.alg,
  };
  return DpopSession.create({ keyPair });
}
