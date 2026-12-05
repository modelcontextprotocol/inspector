/**
 * The one definition of which names carry credentials (#3023).
 *
 * Before this module there were five lists — the fetch tracker's header and
 * body sets, `--oauth-debug`'s field set, the CLI's `servers/show` header
 * rule, and the web Network tab's display-mask keys — and they had drifted:
 * the Network tab masked `registration_access_token` that the tracker did not
 * know, the tracker knew six headers while `servers/show` treated any
 * `*token*` / `*auth*` name as secret, and so a custom credential header
 * (`X-Auth-Token`, `Ocp-Apim-Subscription-Key`, #3076) reached the Network tab
 * in plain text. Every masker and redactor now asks this module, so display
 * masking and sink redaction cannot disagree about what a secret is.
 *
 * There are two predicates because there are two kinds of name, not two lists:
 *
 * - **Fields** (JSON keys, form parameters, URL query parameters) match
 *   **exactly**. These are protocol-defined names (RFC 6749, 7636, 7591/7592,
 *   7521/7523, 8693, 7009), and a substring rule would be wrong here: OAuth
 *   metadata is full of non-secret `*token*` names (`token_endpoint`,
 *   `token_type`, `token_endpoint_auth_methods_supported`) whose values are
 *   exactly what someone debugging a flow needs to read.
 * - **Headers** (and the free-form header-like keys of a server's config)
 *   match by **fragment**, because a credential header has no registry:
 *   every API gateway names its own (`X-Auth-Token`, `Api-Key`,
 *   `PRIVATE-TOKEN`, `X-Goog-Api-Key`). The fragments are the ones
 *   `servers/show` already used; the exact additions cover credential headers
 *   whose names contain none of them.
 */

/**
 * Field / query-parameter names whose values are credentials. Lowercase;
 * matched case-insensitively and exactly.
 */
export const SENSITIVE_FIELD_NAMES: ReadonlySet<string> = new Set([
  "access_token",
  "refresh_token",
  "id_token",
  "code",
  "code_verifier",
  "client_secret",
  "registration_access_token",
  "assertion",
  "client_assertion",
  "subject_token",
  "actor_token",
  "token",
  "password",
]);

/** A header name containing any of these (any casing) is a credential. */
const SENSITIVE_HEADER_FRAGMENTS: readonly string[] = [
  "auth",
  "cookie",
  "secret",
  "token",
  "password",
  "api-key",
  "apikey",
];

/** Credential headers whose names contain none of the fragments above. */
const SENSITIVE_HEADER_NAMES: ReadonlySet<string> = new Set([
  // RFC 9449: a signed proof bound to the access token it accompanies.
  "dpop",
  // Azure API Management's subscription key.
  "ocp-apim-subscription-key",
]);

/**
 * Headers a fragment matches that are not credentials. `WWW-Authenticate` is
 * the server's *challenge* — it names the scheme and the resource-metadata
 * URL, and it is the first thing anyone debugging an OAuth flow reads.
 */
const NON_SENSITIVE_HEADER_NAMES: ReadonlySet<string> = new Set([
  "www-authenticate",
]);

/** Whether `name` (any casing) is a credential-bearing field name. */
export function isSensitiveFieldName(name: string): boolean {
  return SENSITIVE_FIELD_NAMES.has(name.toLowerCase());
}

/** Whether `name` (any casing) is a credential-bearing header name. */
export function isSensitiveHeaderName(name: string): boolean {
  const lower = name.toLowerCase();
  if (NON_SENSITIVE_HEADER_NAMES.has(lower)) return false;
  if (SENSITIVE_HEADER_NAMES.has(lower)) return true;
  return SENSITIVE_HEADER_FRAGMENTS.some((fragment) =>
    lower.includes(fragment),
  );
}
