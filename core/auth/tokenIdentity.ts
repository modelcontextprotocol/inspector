/**
 * Who an access token was issued to: the user, through which client, by which
 * authorization server (#3322).
 *
 * A silent refresh cannot change any of the three; an interactive sign-in can,
 * because the browser may be signed in as someone else. A running MCP session
 * may outlive a change of token but not a change of identity, since what it
 * holds was listed for and opened by the first one.
 *
 * An opaque token, or a JWT without these claims, may belong to anyone, so it
 * has no identity to compare. The signature is not verified: the tokens come
 * from the token endpoint, and the server decides what each may do.
 */
import { decodeJwtPayload } from "./ema/jwt.js";

/** RFC 9068's name for the client, then the ones other issuers use for it. */
const CLIENT_CLAIMS = ["client_id", "azp", "cid", "appid"];

/**
 * Issuer, subject and client as one comparable string, or `undefined` unless
 * the token names all three.
 */
export function accessTokenIdentity(accessToken: string): string | undefined {
  const claims = decodeJwtPayload(accessToken)?.payload;
  const client = CLIENT_CLAIMS.map((name) => claims?.[name]).find(Boolean);
  const identity = [claims?.iss, claims?.sub, client];
  return identity.every((part) => typeof part === "string" && part !== "")
    ? JSON.stringify(identity)
    : undefined;
}
