/**
 * Works out, from a failed connect, whether the server refused the connection's
 * protocol version (`-32022`) in a way that changing the server's Protocol Era
 * setting would fix, and words the advice the server card shows (#3274). It is
 * `utils` because it is a pure function of the thrown error and the configured
 * era.
 *
 * It only adds guidance. The original error stays on the card, so when no era
 * would help there is no guidance at all rather than advice that leads nowhere.
 */

import { isRecord } from "@inspector/core/json/isRecord.js";
import {
  MODERN_PROTOCOL_VERSION,
  type ServerProtocolEra,
} from "@inspector/core/mcp/types.js";
import {
  ProtocolErrorCode,
  SUPPORTED_PROTOCOL_VERSIONS,
} from "@modelcontextprotocol/client";
import {
  classifyMcpSpecError,
  classifyProtocolSpecError,
  type McpSpecError,
} from "./mcpNetworkHeaders";

export interface ProtocolEraMismatch {
  /** The era the failed attempt was made with. */
  configuredEra: ServerProtocolEra;
  /** The versions the server says it supports, when it listed any. */
  supported?: string[];
  /** The eras that could reach the server instead. Never empty. */
  suggestedEras: ServerProtocolEra[];
}

const ERA_LABEL: Record<ServerProtocolEra, string> = {
  legacy: "Legacy",
  auto: "Auto",
  modern: "Modern",
};

/**
 * The spec error inside a thrown connect error. It arrives in two shapes: an
 * in-band error (stdio, an HTTP 200, the modern probe) is thrown as a
 * `ProtocolError` carrying the code and data, while the HTTP 400 the spec pairs
 * with `-32022` fails the POST itself, so the JSON-RPC body survives only as
 * the `data.text` of the SDK's HTTP error.
 */
function specErrorOf(err: unknown): McpSpecError | null {
  if (!isRecord(err)) return null;
  if (typeof err.code === "number") {
    return classifyProtocolSpecError(err.code, err.data);
  }
  if (isRecord(err.data) && typeof err.data.text === "string") {
    return classifyMcpSpecError({ responseBody: err.data.text });
  }
  return null;
}

// Protocol versions are ISO dates, so they order as strings.
function isModernVersion(version: string): boolean {
  return version >= MODERN_PROTOCOL_VERSION;
}

function suggestEras(
  supported: string[] | undefined,
  configuredEra: ServerProtocolEra,
): ServerProtocolEra[] {
  // A server that named no versions may still accept the other era.
  if (configuredEra === "legacy") {
    const modern = supported?.includes(MODERN_PROTOCOL_VERSION) ?? true;
    return modern ? ["modern", "auto"] : [];
  }
  // The SDK's list is the versions its `initialize` handshake accepts.
  const legacy =
    supported?.some((v) => SUPPORTED_PROTOCOL_VERSIONS.includes(v)) ?? true;
  // Auto has already tried the modern version, so Modern would only repeat it.
  // It falls back to the legacy handshake only for a server that lists no
  // modern version; for one that lists any, the probe's refusal is final.
  const fallsBack = !supported?.some(isModernVersion);
  if (configuredEra === "auto") return legacy && !fallsBack ? ["legacy"] : [];
  if (!legacy) return [];
  return fallsBack ? ["legacy", "auto"] : ["legacy"];
}

/**
 * Whether the server refused the connection's protocol version (`-32022`), with
 * or without an era that would reach it instead.
 */
export function isProtocolVersionRefusal(err: unknown): boolean {
  return (
    specErrorOf(err)?.code === ProtocolErrorCode.UnsupportedProtocolVersion
  );
}

/**
 * The era mismatch behind a connect failure, or `undefined` when the failure is
 * something else or no other era would reach the server.
 */
export function protocolEraMismatchOf(
  err: unknown,
  configuredEra: ServerProtocolEra,
): ProtocolEraMismatch | undefined {
  const specError = specErrorOf(err);
  if (specError?.code !== ProtocolErrorCode.UnsupportedProtocolVersion) {
    return undefined;
  }
  const { supported } = specError;
  const suggestedEras = suggestEras(supported, configuredEra);
  if (suggestedEras.length === 0) return undefined;
  return { configuredEra, ...(supported && { supported }), suggestedEras };
}

/** What went wrong, in terms of the Protocol Era setting. */
export function describeProtocolEraMismatch({
  configuredEra,
  supported,
}: ProtocolEraMismatch): string {
  const refusal = `The server does not support the protocol version used by the ${ERA_LABEL[configuredEra]} protocol era.`;
  return supported
    ? `${refusal} It supports ${supported.join(", ")}.`
    : refusal;
}

/** The eras to switch to, as the setting labels them: "Modern or Auto". */
export function suggestedEraNames({
  suggestedEras,
}: ProtocolEraMismatch): string {
  return suggestedEras.map((era) => ERA_LABEL[era]).join(" or ");
}
