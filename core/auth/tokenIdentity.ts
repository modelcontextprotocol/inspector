/**
 * Whether two access tokens were issued to the same user, through the same
 * client, by the same authorization server (#3322).
 *
 * A silent refresh cannot change any of the three; an interactive sign-in can,
 * because the browser may be signed in as someone else. A running MCP session
 * may outlive a change of token but not a change of identity, since what it
 * holds was listed for and opened by the first one.
 *
 * Only a match the tokens themselves show counts. An opaque token, or a JWT
 * without these claims, may belong to anyone, so the answer is `false`. The
 * signature is not verified: both tokens came from the token endpoint, and a
 * wrong answer costs what the server allows the token anyway.
 */
import { decodeJwtPayload } from "./ema/jwt.js";

/** RFC 9068's name for the client, then the ones other issuers use for it. */
const CLIENT_CLAIMS = ["client_id", "azp", "cid", "appid"];

/** Issuer, subject and client, or `undefined` unless the token names all three. */
function identityOf(accessToken: string): string | undefined {
  const claims = decodeJwtPayload(accessToken)?.payload;
  const client = CLIENT_CLAIMS.map((name) => claims?.[name]).find(Boolean);
  const identity = [claims?.iss, claims?.sub, client];
  return identity.every((part) => typeof part === "string" && part !== "")
    ? JSON.stringify(identity)
    : undefined;
}

export function isSameTokenIdentity(before: string, after: string): boolean {
  const identity = identityOf(before);
  return identity !== undefined && identity === identityOf(after);
}
