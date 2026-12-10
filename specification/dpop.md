# Inspector V2 Auth — DPoP (RFC 9449 / SEP-1932)

### [Brief](README.md) | [V1 Problems](v1_problems.md) | [V2 Scope](v2_scope.md) | [V2 Tech Stack](v2_web_client.md) | [V2 UX](v2_ux.md) | [V2 Auth](v2_auth.md) | [V2 New Spec Impact](v2_new_spec_impact.md)

Design note for [#2981](https://github.com/modelcontextprotocol/inspector/issues/2981). The three decisions below were approved by the maintainer before implementation and recorded on the issue.

The proof crypto is the SDK's (`@modelcontextprotocol/client` 2.5.0): `generateDpopKeyPair`, `DpopSession`, the `OAuthClientProvider.dpop()` hook, `withDpopFromProvider` on the HTTP transports, and the `use_dpop_nonce` retry. The Inspector owns only where the key lives, how it persists, and when it is used.

## 1. Key custody — the key lives where the token exchange runs

| Client | Token exchange | Presents the tokens | Key |
| --- | --- | --- | --- |
| CLI, `mcpdo`, TUI | in-process (SDK `auth()`) | in-process transport | in-process, from `OAuthStorage` |
| Web | the browser (SDK `auth()` through the backend's `/api/fetch` proxy) | the backend's transport (`createRemoteAuthProvider`) | generated in the browser, persisted through `RemoteOAuthStorage` to the backend's store, and pushed to the backend's provider in `RemoteAuthState.dpopKey` |

A DPoP-bound token can only be presented with a proof from the key it is bound to, so in the web client the browser and the backend must sign with the **same** key. The browser generates it (it runs the exchange) and the backend receives it with the tokens in the auth state it already gets on connect and on every token change.

## 2. Persistence — a JWK beside the tokens, cleared with them

- `ServerOAuthState.dpopKey` holds `{ alg, publicJwk, thumbprint, privateJwk }` (`core/auth/dpop.ts`). The key is generated **extractable** so it can be exported to a JWK and stored; the session built from a stored key re-imports the private half non-extractable.
- Node storage splits it like a refresh token (`core/auth/node/oauth-secrets.ts`): the public half stays in `oauth.json`, the private JWK goes to the secret store under the `dpop-key` field, and `MCP_INSPECTOR_PERSIST_TOKENS=none` persists neither.
- `clearTokens` removes the key once no token remains for the server. The provider stores the key that signed a token request beside the tokens it bound, so the stored pair stays consistent.
- The stored key is authoritative. A provider reads it on every `dpop()` call, rebuilding its session only when the stored thumbprint has changed, so a long-lived provider adopts the key of tokens another provider re-authorized. Providers sharing one storage mint at most one key per server between them.
- Key material and proofs are never logged; `core/mcp/sensitiveNames.ts` redacts the `DPoP` header.

## 3. Switch — opt-in per server, default off

`oauth.dpop` in `mcp.json` (`oauthDpop` in `InspectorServerSettings`), written only when `true`, with a checkbox in the web Server Settings. When it is off the provider exposes no `dpop()` and nothing changes. When it is on but the authorization server returns Bearer tokens, the SDK presents them as Bearer. It is not applied under enterprise-managed authorization, whose leg-3 token request is minted by the Inspector rather than the SDK.

## Challenges

A resource server challenges a DPoP-bound token under the `DPoP` scheme (RFC 9449 §7.1), possibly alongside a `Bearer` challenge in the same header. `parseWwwAuthenticateBearer` (`core/auth/challenge.ts`) reads either scheme's auth-params, preferring the challenge that carries an `error`, so `insufficient_scope` step-up, `resource_metadata` discovery and `error_description` behave the same under both (#3195). A `use_dpop_nonce` 401 is not a challenge to recover from: the intercept fetch passes it through to the SDK's nonce retry.

## Testing

`test-servers/src/test-server-dpop.ts` gives the composable OAuth test server a DPoP mode (`oauth.dpop`, `oauth.dpopRequireNonce`) that verifies proofs, binds tokens to the proof key, and demands its nonce on both the token endpoint and the resource. End-to-end tests run the Node path (`inspectorClient-oauth-e2e.test.ts`) and the web split (`inspectorClient-oauth-remote-storage-e2e.test.ts`) against it. The scope check answers a DPoP-bound token's `insufficient_scope` under the `DPoP` scheme, and the direct mid-session step-up test (`inspectorClient-oauth-direct-mid-session-e2e.test.ts`) runs under both schemes.
