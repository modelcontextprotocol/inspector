/**
 * The Events webhook signing secret for the connected server: one per server
 * entry for the page's life (#3370). See the comment on
 * `useServerWebhookSecret`.
 */

import { useCallback, useState } from "react";
import { generateWebhookSecret } from "@inspector/core/extension/events/webhookSecret.js";

/** The key the secret held while no server is connected is stored under. */
const NO_SERVER = "";

export interface ServerWebhookSecret {
  /** The secret the next webhook subscribe on the current server sends. */
  secret: string;
  /** Replace the current server's secret (the subscribe form's Regenerate). */
  regenerate: () => void;
  /** Carry a server's secret to its new id when the entry's id is edited. */
  rename: (fromId: string, toId: string) => void;
  /** Drop a removed server's secret. */
  forget: (id: string) => void;
}

/**
 * The signing secret the next webhook subscribe sends, kept **per server
 * entry** and generated on first use. Why it is keyed, and how each event in
 * a server entry's life is handled:
 *
 * - **Distinct across servers.** The backend receiver keeps a secret's
 *   trusted Server Card keys, so a secret two servers shared would let one
 *   server's registration replace the other's keys.
 * - **Reconnect: kept.** A server derives a webhook subscription's id from
 *   its principal, callback, event and arguments, so resubscribing after a
 *   reconnect gets the same id back. The new session's store has forgotten
 *   that id and cannot ask the receiver to re-bind it, so a changed secret
 *   would be refused with a 401 on every challenge and delivery.
 * - **Rename: carried** to the new id (`rename`), for the same reason.
 * - **Remove: dropped** (`forget`). A later entry that reuses the id is a
 *   different server and gets a fresh secret, so it cannot replace the
 *   removed server's keys on a secret that server may still deliver to.
 * - **Page reload: lost.** Held in memory only, never in the session snapshot
 *   an OAuth redirect restores, as before #3370; the subscription store does
 *   not survive a reload either.
 *
 * Keyed by a `Map`, not an object: a server id may be any string,
 * `constructor` and `__proto__` included.
 */
export function useServerWebhookSecret(
  serverId: string | undefined,
): ServerWebhookSecret {
  const key = serverId ?? NO_SERVER;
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
  // Stable, as App's config-submit and remove callbacks depend on them.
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
  const forget = useCallback(
    (id: string): void =>
      setSecrets((current) => {
        if (!current.has(id)) return current;
        const next = new Map(current);
        next.delete(id);
        return next;
      }),
    [],
  );
  return { secret, regenerate, rename, forget };
}
