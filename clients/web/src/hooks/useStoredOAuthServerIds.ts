/**
 * Which catalog servers have stored OAuth credentials, read from the shared
 * web OAuth store so idle servers can offer Clear OAuth too. See the comment
 * on `useStoredOAuthServerIds` below.
 */

import { useEffect, useMemo, useState } from "react";
import type { OAuthStorage } from "@inspector/core/auth/storage.js";
import { getOAuthServerUrl } from "@inspector/core/mcp/config.js";
import type { MCPServerConfig } from "@inspector/core/mcp/types.js";

/**
 * Which catalog entries have stored OAuth credentials, connected or not
 * (#3099).
 *
 * The header's Clear OAuth (#3065) reads the live session's `getOAuthState()`,
 * so it can only answer for the connected server. A server card needs the same
 * answer for an idle server, where there is no client to ask, so this reads the
 * shared web OAuth store directly — the same store and the same URL key the
 * clear itself deletes from (`clearServerOAuthState`), so a server shows the
 * control exactly when there is something for it to remove.
 *
 * "Has credentials" means a stored access token, the same test the header
 * applies. A server with only a client registration or a half-finished flow
 * left behind shows nothing, as it does in the header.
 *
 * The store has no change event, so `revision` is the caller's signal that it
 * may have changed — a connect that authorized, a clear that settled. Each
 * change re-reads; a read that lands after a newer one was started is dropped,
 * so a slow answer can never overwrite a fresher one.
 */
export interface StoredOAuthServer {
  id: string;
  config: MCPServerConfig;
}

/** Stable empty answer, so a list with nothing stored doesn't churn renders. */
const NONE: readonly string[] = [];

/** `id` → OAuth URL for every entry that can hold OAuth state at all. */
function oauthTargets(
  servers: readonly StoredOAuthServer[],
): { id: string; url: string }[] {
  const targets: { id: string; url: string }[] = [];
  for (const server of servers) {
    const url = getOAuthServerUrl(server.config);
    if (url !== undefined) targets.push({ id: server.id, url });
  }
  return targets;
}

export function useStoredOAuthServerIds(
  storage: Pick<OAuthStorage, "getTokens">,
  servers: readonly StoredOAuthServer[],
  revision: string | number,
): readonly string[] {
  // A primitive key, so a fresh `servers` array with the same entries doesn't
  // re-read the store on every render.
  const targetsKey = useMemo(
    () => JSON.stringify(oauthTargets(servers)),
    [servers],
  );
  const [ids, setIds] = useState<readonly string[]>(NONE);

  useEffect(() => {
    const targets = JSON.parse(targetsKey) as { id: string; url: string }[];
    let cancelled = false;
    // A synchronous effect body cannot await; the chain ends in a catch below.
    void Promise.all(
      targets.map(async ({ id, url }) => {
        const tokens = await storage.getTokens(url);
        return tokens?.access_token ? id : undefined;
      }),
    )
      .then((found) => {
        if (cancelled) return;
        const stored = found.filter((id): id is string => id !== undefined);
        setIds(stored.length > 0 ? stored : NONE);
      })
      .catch(() => {
        // The store is unreadable (backend down, a 401 on the API token). Offer
        // nothing rather than keep a stale answer: a button for credentials we
        // can't confirm exist would promise a clear that may do nothing.
        if (cancelled) return;
        setIds(NONE);
      });
    return () => {
      cancelled = true;
    };
  }, [storage, targetsKey, revision]);

  return ids;
}
