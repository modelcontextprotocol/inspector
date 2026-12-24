/**
 * The Events webhook signing secret for the connected server: one per server
 * for the page's life (#3370). See the comment on `useServerWebhookSecret`.
 */

import { useCallback, useState } from "react";
import { generateWebhookSecret } from "@inspector/core/extension/events/webhookSecret.js";

/** The key the secret held while no server is connected is stored under. */
const NO_SERVER = "";

/**
 * The signing secret the next webhook subscribe sends, kept **per server id**
 * and generated on first use.
 *
 * - **Distinct across servers.** The backend receiver keeps a secret's
 *   trusted Server Card keys (#3370), so a secret two servers shared would let
 *   one server's registration replace the other's keys.
 * - **Stable across a reconnect to the same server.** A server derives a
 *   webhook subscription's id from its principal, callback, event and
 *   arguments, so resubscribing after a reconnect gets the same id back. The
 *   new session's subscription store has forgotten that id, so it cannot ask
 *   the receiver to re-bind it; if the secret had changed, the receiver would
 *   keep checking the id against the old one and refuse every challenge and
 *   delivery with a 401. Reusing the secret leaves the binding correct.
 *
 * Held in memory only, never in the session snapshot an OAuth redirect
 * restores; `regenerate` replaces the current server's secret on request, and
 * `rename` carries a server's secret to its new id when the entry's id is
 * edited, so the grants made under the old id keep verifying.
 */
export function useServerWebhookSecret(
  serverId: string | undefined,
): [
  secret: string,
  regenerate: () => void,
  rename: (fromId: string, toId: string) => void,
] {
  const key = serverId ?? NO_SERVER;
  // A Map, not an object: a server id may be any string, `constructor` and
  // `__proto__` included, and must never resolve to an inherited member.
  const [secrets, setSecrets] = useState<ReadonlyMap<string, string>>(
    () => new Map([[key, generateWebhookSecret()]]),
  );
  let secret = secrets.get(key);
  if (secret === undefined) {
    // First use for this server: adjusted during render (React re-renders
    // before committing), so no frame shows another server's secret. A
    // replayed render only draws another unused secret.
    secret = generateWebhookSecret();
    setSecrets(new Map(secrets).set(key, secret));
  }
  const regenerate = (): void =>
    setSecrets((current) => new Map(current).set(key, generateWebhookSecret()));
  // Stable: App's config-submit callback depends on it.
  const rename = useCallback(
    (fromId: string, toId: string): void =>
      setSecrets((current) => {
        const moved = current.get(fromId);
        if (moved === undefined || fromId === toId) return current;
        const next = new Map(current);
        next.delete(fromId);
        return next.set(toId, moved);
      }),
    [],
  );
  return [secret, regenerate, rename];
}
