/**
 * Streamable HTTP routing headers for `events/*` requests (SEP-3415, "Streamable
 * HTTP: Routing Headers"; SEP-2243).
 *
 * The spec applies the transport's tool rules unchanged, "with the event type in
 * place of the tool definition, `events/list` in place of `tools/list`", so this
 * reuses the `x-mcp-header` scanner and header builder in `core/json/xMcpHeader.ts`
 * rather than a second copy:
 *
 * - An event type whose `inputSchema` annotations violate the transport's
 *   constraints is **excluded** from `events/list`, with a warning
 *   ({@link partitionEventTypesByHeaderValidity}).
 * - `events/poll`, `events/stream`, `events/subscribe` and `events/unsubscribe`
 *   carry an `Mcp-Param-{Name}` header per annotated argument
 *   ({@link mcpParamHeadersForEvent}). It travels on the per-request `headers`
 *   option exactly as the tools path sends it, which also crosses the web
 *   client's remote relay (it forwards the `Mcp-Param-` prefix).
 *
 * The same four requests carry `Mcp-Name: <params.name>`, which is not built
 * here: the SDK's Streamable HTTP transport derives it from the body since 2.6.0
 * (#3337), and owns the name, so the per-request `headers` option cannot set it.
 */

import {
  buildMcpParamHeaders,
  scanXMcpHeaderDeclarations,
} from "../../json/xMcpHeader.js";
import type { EventType } from "./schemas.js";

/** An event type left out of `events/list` for invalid annotations. */
export interface ExcludedEventType {
  eventType: EventType;
  /** The first violated constraint, as the scanner words it. */
  reason: string;
}

/**
 * Split an `events/list` page into the event types a Streamable HTTP client may
 * keep and the ones it MUST exclude for invalid `x-mcp-header` annotations.
 * Order is preserved in both halves.
 */
export function partitionEventTypesByHeaderValidity(eventTypes: EventType[]): {
  kept: EventType[];
  excluded: ExcludedEventType[];
} {
  const kept: EventType[] = [];
  const excluded: ExcludedEventType[] = [];
  for (const eventType of eventTypes) {
    const scan = scanXMcpHeaderDeclarations(eventType.inputSchema);
    if (scan.valid) kept.push(eventType);
    else excluded.push({ eventType, reason: scan.reason });
  }
  return { kept, excluded };
}

/**
 * The `Mcp-Param-*` headers one `events/*` request must carry for `eventType`
 * and its `arguments`. `{}` when the type declares no `x-mcp-header`, when its
 * annotations are invalid (it would have been excluded), or when no annotated
 * argument has a value.
 */
export function mcpParamHeadersForEvent(
  eventType: EventType,
  args: Record<string, unknown> | undefined,
): Record<string, string> {
  const scan = scanXMcpHeaderDeclarations(eventType.inputSchema);
  if (!scan.valid || scan.declarations.length === 0) return {};
  return buildMcpParamHeaders(scan.declarations, args ?? {});
}
