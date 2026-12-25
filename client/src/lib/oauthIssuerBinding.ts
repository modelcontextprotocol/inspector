/**
 * Issuer binding for the OAuth steps v1 runs itself, matching what the SDK's
 * `auth()` does (1.32 and later): stored client credentials are stamped with
 * the authorization server URL that discovery used, and are never presented to
 * a different one. The SDK does not export these helpers.
 */

/** Compares two server URLs as parsed, tolerating one trailing `/`. */
function isSameIssuer(a: string, b: string): boolean {
  const normalize = (value: string) => {
    try {
      return new URL(value).href.replace(/\/$/, "");
    } catch {
      return value.replace(/\/$/, "");
    }
  };
  return normalize(a) === normalize(b);
}

/** True when `stored` carries a stamp naming a different authorization server. */
export function isBoundElsewhere(
  stored: { issuer?: string },
  issuer: string,
): boolean {
  return (
    typeof stored.issuer === "string" && !isSameIssuer(stored.issuer, issuer)
  );
}

export function boundElsewhereError(
  stored: { issuer?: string },
  issuer: string,
): Error {
  return new Error(
    `The OAuth client credentials are bound to authorization server ${stored.issuer} and were not sent to ${issuer}. ` +
      "If the server's authorization server has legitimately moved, clear the OAuth Client ID and enter it again.",
  );
}
