/**
 * Whether what the user typed into the Server Card import's first step can be
 * acted on (#3398), so its Fetch / Check button is enabled only then.
 *
 * Each action defers to the parser that will run it: Fetch to
 * `classifyCardTarget`, Check to `parseHostingCheckTarget`, which is
 * stricter (it reads a schemeless `host/path` as no target at all). Both
 * accept any single word as a host name, so `a` or `https://exa` midway
 * through typing would read as valid; the host must also look like one a
 * fetch could reach: `localhost`, an IP address, or a dotted name whose last
 * label is at least two characters.
 */

import { classifyCardTarget } from "@inspector/core/extension/server-card/importCard.js";
import { parseHostingCheckTarget } from "@inspector/core/extension/server-card/checks.js";

export type CardTargetAction = "fetch" | "check";

const IPV4 = /^\d{1,3}(\.\d{1,3}){3}$/;
const DOTTED_NAME = /\.[a-z0-9-]{2,}$/i;

function isPlausibleHost(hostname: string): boolean {
  return (
    hostname === "localhost" ||
    hostname.startsWith("[") ||
    IPV4.test(hostname) ||
    DOTTED_NAME.test(hostname)
  );
}

/** The URL the action would request, or `undefined` when it would refuse. */
function targetUrl(
  input: string,
  action: CardTargetAction,
): string | undefined {
  if (action === "check") {
    try {
      return parseHostingCheckTarget(input).url;
    } catch {
      return undefined;
    }
  }
  const target = classifyCardTarget(input);
  if (target.kind === "invalid") return undefined;
  return target.kind === "card" ? target.url : target.catalogUrl;
}

export function isActionableCardTarget(
  input: string,
  action: CardTargetAction,
): boolean {
  const url = targetUrl(input, action);
  return url !== undefined && isPlausibleHost(new URL(url).hostname);
}
