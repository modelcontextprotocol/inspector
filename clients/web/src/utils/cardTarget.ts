/**
 * Whether what the user typed into the Server Card import's first step can be
 * acted on (#3398), so its Fetch / Check button is enabled only then.
 *
 * Each action defers to the parser that will run it: Fetch to
 * `classifyCardTarget`, Check to `parseHostingCheckTarget`, which is
 * stricter (it reads a schemeless `host/path` as no target at all).
 *
 * An explicit `http(s)://` URL is taken as the parser takes it: a single-label
 * host (`http://devbox:8080/mcp`) is a real local-network target. Schemeless
 * input is screened further, because both parsers read any single word as a
 * host, so `a` midway through typing would otherwise read as valid: its host
 * must be `localhost`, an IP address, or a dotted name whose last label is at
 * least two characters, with a trailing DNS root dot allowed.
 */

import { classifyCardTarget } from "@inspector/core/extension/server-card/importCard.js";
import { parseHostingCheckTarget } from "@inspector/core/extension/server-card/checks.js";

export type CardTargetAction = "fetch" | "check";

const IPV4 = /^\d{1,3}(\.\d{1,3}){3}$/;
const EXPLICIT_HTTP = /^https?:\/\//i;
const DOTTED_NAME = /\.[a-z0-9-]{2,}$/i;

function isPlausibleHost(name: string): boolean {
  const hostname = name.endsWith(".") ? name.slice(0, -1) : name;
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
  if (url === undefined) return false;
  return (
    EXPLICIT_HTTP.test(input.trim()) || isPlausibleHost(new URL(url).hostname)
  );
}
