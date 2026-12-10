/**
 * The OAuth provider the web backend hands its MCP transport. The backend never
 * runs interactive OAuth itself; the browser (or CLI) does and pushes the
 * resulting tokens here, so this provider only injects them and can be
 * hot-swapped as they change.
 */

import type { OAuthClientProvider } from "@modelcontextprotocol/client";
import type {
  OAuthClientInformation,
  OAuthClientMetadata,
  OAuthTokens,
} from "@modelcontextprotocol/client";
import type { DpopSession } from "@modelcontextprotocol/client";
import type { RemoteAuthState } from "../types.js";
import {
  dpopSessionFromStoredKey,
  isCompleteDpopKey,
} from "../../../auth/dpop.js";

const REMOTE_OAUTH_STUB_METADATA: OAuthClientMetadata = {
  redirect_uris: [],
  scope: "",
};

export interface RemoteAuthProviderHandle {
  provider: OAuthClientProvider;
  setAuthState: (authState: RemoteAuthState) => void;
  getAuthState: () => RemoteAuthState;
}

function cloneAuthState(state: RemoteAuthState): RemoteAuthState {
  return {
    ...(state.oauthTokens && {
      oauthTokens: { ...state.oauthTokens },
    }),
    ...(state.oauthClient && {
      oauthClient: { ...state.oauthClient },
    }),
    ...(state.dpopKey && { dpopKey: state.dpopKey }),
  };
}

/**
 * Mutable OAuth provider for the remote backend MCP transport.
 * Browser (or CLI) owns interactive OAuth; this injects Bearer tokens and can
 * be hot-updated via {@link RemoteAuthProviderHandle.setAuthState}.
 */
export function createRemoteAuthProvider(
  initialAuthState?: RemoteAuthState,
): RemoteAuthProviderHandle | undefined {
  if (!initialAuthState?.oauthTokens && !initialAuthState?.oauthClient) {
    return undefined;
  }

  let authState = cloneAuthState(initialAuthState);
  /**
   * The session over the current {@link RemoteAuthState.dpopKey}, rebuilt
   * when a pushed auth state carries a different key (#2981). Cached because
   * the SDK asks on every request and the session remembers server nonces.
   */
  let dpopSession:
    | { thumbprint: string; session: Promise<DpopSession> }
    | undefined;

  const provider = {
    get clientMetadata(): OAuthClientMetadata {
      return REMOTE_OAUTH_STUB_METADATA;
    },
    get redirectUrl(): string {
      return "";
    },
    async tokens(): Promise<OAuthTokens | undefined> {
      return authState.oauthTokens as OAuthTokens | undefined;
    },
    // #2981: the SDK transport signs a DPoP proof for every request when this
    // resolves to a session, and presents a `token_type: DPoP` token with the
    // `DPoP` scheme. The browser ran the token exchange with this same key
    // and pushed it with the tokens; without one, requests are unchanged.
    async dpop(): Promise<DpopSession | undefined> {
      const key = authState.dpopKey;
      // The body is the browser's, so the key is shape-checked before use.
      if (!isCompleteDpopKey(key)) return undefined;
      if (dpopSession?.thumbprint !== key.thumbprint) {
        const session = dpopSessionFromStoredKey(key);
        const entry = { thumbprint: key.thumbprint, session };
        dpopSession = entry;
        // A failed import is not cached: the next request tries again. `void`
        // because this branch only observes — the SDK awaits `session` itself
        // and owns its rejection.
        void session.catch(() => {
          if (dpopSession === entry) dpopSession = undefined;
        });
      }
      return dpopSession.session;
    },
    async clientInformation(): Promise<OAuthClientInformation | undefined> {
      if (!authState.oauthClient?.client_id) {
        return undefined;
      }
      return {
        client_id: authState.oauthClient.client_id,
        ...(authState.oauthClient.client_secret && {
          client_secret: authState.oauthClient.client_secret,
        }),
      };
    },
    async saveTokens(tokens: OAuthTokens) {
      authState = {
        ...authState,
        oauthTokens: {
          access_token: tokens.access_token,
          token_type: tokens.token_type,
          expires_in: tokens.expires_in,
          refresh_token: tokens.refresh_token,
          scope: tokens.scope,
          id_token: tokens.id_token,
        },
      };
    },
    codeVerifier() {
      return undefined;
    },
    async saveCodeVerifier() {
      // No-op
    },
    clear() {
      authState = {};
    },
    async redirectToAuthorization() {
      throw new Error(
        "OAuth re-authorization must be performed in the Inspector web client (remote server cannot complete OAuth flows)",
      );
    },
    state() {
      return "";
    },
    // This provider implements only the members the remote backend transport
    // exercises (token get/save, client info, non-interactive redirect); the
    // interactive-only members the SDK never calls on the server side are stubbed
    // with narrower shapes (e.g. `codeVerifier()` returns `undefined`, not the
    // interface's `string | Promise<string>`), so it can't be assigned to the
    // full `OAuthClientProvider` without the double cast.
  } as unknown as OAuthClientProvider;

  return {
    provider,
    setAuthState(next: RemoteAuthState) {
      authState = cloneAuthState(next);
    },
    getAuthState() {
      return cloneAuthState(authState);
    },
  };
}
