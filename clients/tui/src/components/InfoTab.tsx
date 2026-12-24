/**
 * The TUI's Info tab: the selected server's configuration, the connected
 * server's information and the roots the client advertises, with `e` opening
 * the roots editor. Like the rest of the TUI it has no Reveal control, so
 * credential header values and env values are only ever shown masked.
 */

import { useRef } from "react";
import { Box, useInput, type Key } from "ink";
import { Text } from "./Text.js";
import { ScrollView, type ScrollViewRef } from "ink-scroll-view";
import { scrollByKey } from "../utils/scrollKeys.js";
import type {
  MCPServerConfig,
  ServerState,
} from "@inspector/core/mcp/index.js";
import type { InspectorServerSettings } from "@inspector/core/mcp/types.js";
import {
  REDACTED_HEADER_VALUE,
  redactUrlQuery,
} from "@inspector/core/mcp/fetchTracking.js";
import { redactEnv } from "@inspector/core/mcp/redactEnv.js";
import { isSensitiveHeaderName } from "@inspector/core/mcp/sensitiveNames.js";
import type { Root } from "@modelcontextprotocol/client";
import type { ServerCardDocumentState } from "@inspector/core/extension/server-card/serverCardDocument.js";
import { ServerCardBlock } from "./ServerCardBlock.js";

interface InfoTabProps {
  serverName: string | null;
  serverConfig: MCPServerConfig | null;
  // HTTP headers live on the per-server settings (pair-array form), not on the
  // transport `serverConfig` — `mcpConfigToServerEntries` lifts the on-disk
  // `headers` map into `InspectorServerSettings.headers`. Read them here so the
  // SSE / streamable-http header display reflects the real source.
  serverSettings?: InspectorServerSettings | null;
  serverState: ServerState | null;
  width: number;
  height: number;
  focused?: boolean;
  /** The roots the client currently advertises to this server (#2432). */
  roots?: Root[];
  /** Open the roots editor — bound to `e` while this pane is focused. */
  onEditRoots?: () => void;
  /**
   * The connected server's Server Card (#3368). The block renders only when
   * this is supplied, which the owner does for a connected HTTP server.
   */
  serverCard?: ServerCardDocumentState;
  /** Revalidate the Server Card — bound to `c` while this pane is focused. */
  onRefreshServerCard?: () => void;
}

/**
 * The configured headers as one display line, with every credential header's
 * value masked (#3131). The TUI has no Reveal control, so — like its Network
 * tab (#3077) — it only ever shows redacted copies; which names count as
 * credentials is `core/mcp/sensitiveNames.ts`, the same rule the Network tab
 * and `servers/show` use.
 */
function formatHeaders(
  headers: ReadonlyArray<{ key: string; value: string }>,
): string {
  return headers
    .map(
      ({ key, value }) =>
        `${key}=${isSensitiveHeaderName(key) ? REDACTED_HEADER_VALUE : value}`,
    )
    .join(", ");
}

export function InfoTab({
  serverName,
  serverConfig,
  serverSettings = null,
  serverState,
  width,
  height,
  focused = false,
  roots = [],
  onEditRoots,
  serverCard,
  onRefreshServerCard,
}: InfoTabProps) {
  const headerPairs = serverSettings?.headers ?? [];
  // Shared header display for the sse / streamable-http branches (identical for
  // both transports — the header source is `serverSettings`, not the transport).
  const headersBlock =
    headerPairs.length > 0 ? (
      <Box marginTop={1}>
        <Text dimColor>Headers: {formatHeaders(headerPairs)}</Text>
      </Box>
    ) : null;
  const scrollViewRef = useRef<ScrollViewRef>(null);

  // Handle keyboard input for scrolling
  useInput(
    (input: string, key: Key) => {
      if (focused) {
        if (input === "e" && onEditRoots) {
          onEditRoots();
        } else if (input === "c" && onRefreshServerCard) {
          onRefreshServerCard();
        } else {
          scrollByKey(scrollViewRef.current, key);
        }
      }
    },
    { isActive: focused },
  );

  return (
    <Box width={width} height={height} flexDirection="column" paddingX={1}>
      <Box paddingY={1} flexShrink={0}>
        <Text bold backgroundColor={focused ? "yellow" : undefined}>
          Info
        </Text>
      </Box>

      {serverName ? (
        <>
          {/* Scrollable content area - takes remaining space */}
          <Box height={height - 4} overflow="hidden" paddingTop={1}>
            <ScrollView ref={scrollViewRef} height={height - 4}>
              {/* Server Configuration */}
              <Box flexShrink={0} marginTop={1}>
                <Text bold>Server Configuration</Text>
              </Box>
              {serverConfig ? (
                <Box
                  flexShrink={0}
                  marginTop={1}
                  paddingLeft={2}
                  flexDirection="column"
                >
                  {serverConfig.type === undefined ||
                  serverConfig.type === "stdio" ? (
                    <>
                      <Text dimColor>Type: stdio</Text>
                      <Text dimColor>Command: {serverConfig.command}</Text>
                      {serverConfig.args && serverConfig.args.length > 0 && (
                        <Box marginTop={1} flexDirection="column">
                          <Text dimColor>Args:</Text>
                          {serverConfig.args.map((arg: string, idx: number) => (
                            <Box
                              key={`arg-${idx}`}
                              paddingLeft={2}
                              marginTop={idx === 0 ? 0 : 0}
                            >
                              <Text dimColor>{arg}</Text>
                            </Box>
                          ))}
                        </Box>
                      )}
                      {serverConfig.env &&
                        Object.keys(serverConfig.env).length > 0 && (
                          <Box marginTop={1}>
                            <Text dimColor>
                              Env:{" "}
                              {Object.entries(redactEnv(serverConfig.env))
                                .map(([k, v]) => `${k}=${v}`)
                                .join(", ")}
                            </Text>
                          </Box>
                        )}
                      {serverConfig.cwd && (
                        <Box marginTop={1}>
                          <Text dimColor>CWD: {serverConfig.cwd}</Text>
                        </Box>
                      )}
                    </>
                  ) : serverConfig.type === "sse" ? (
                    <>
                      <Text dimColor>Type: sse</Text>
                      <Text dimColor>
                        URL: {redactUrlQuery(serverConfig.url)}
                      </Text>
                      {headersBlock}
                    </>
                  ) : serverConfig.type === "streamable-http" ? (
                    <>
                      <Text dimColor>Type: streamable-http</Text>
                      <Text dimColor>
                        URL: {redactUrlQuery(serverConfig.url)}
                      </Text>
                      {headersBlock}
                    </>
                  ) : null}
                </Box>
              ) : (
                <Box marginTop={1} paddingLeft={2}>
                  <Text dimColor>No configuration available</Text>
                </Box>
              )}

              {/* Server Info */}
              {serverState &&
                serverState.status === "connected" &&
                serverState.serverInfo && (
                  <>
                    <Box flexShrink={0} marginTop={2}>
                      <Text bold>Server Information</Text>
                    </Box>
                    <Box
                      flexShrink={0}
                      marginTop={1}
                      paddingLeft={2}
                      flexDirection="column"
                    >
                      {serverState.serverInfo.name && (
                        <Text dimColor>
                          Name: {serverState.serverInfo.name}
                        </Text>
                      )}
                      {serverState.serverInfo.version && (
                        <Box marginTop={1}>
                          <Text dimColor>
                            Version: {serverState.serverInfo.version}
                          </Text>
                        </Box>
                      )}
                      {serverState.instructions && (
                        <Box marginTop={1} flexDirection="column">
                          <Text dimColor>Instructions:</Text>
                          <Box paddingLeft={2} marginTop={1}>
                            <Text dimColor>{serverState.instructions}</Text>
                          </Box>
                        </Box>
                      )}
                    </Box>
                  </>
                )}

              {serverState && serverState.status === "error" && (
                <Box flexShrink={0} marginTop={2}>
                  <Text bold color="red">
                    Error
                  </Text>
                  {serverState.error && (
                    <Box marginTop={1} paddingLeft={2}>
                      <Text color="red">{serverState.error}</Text>
                    </Box>
                  )}
                </Box>
              )}

              {serverState && serverState.status === "disconnected" && (
                <Box flexShrink={0} marginTop={2}>
                  <Text dimColor>Server not connected</Text>
                </Box>
              )}
              {serverCard && <ServerCardBlock state={serverCard} />}
              {/* Roots advertised to the server (#2432) */}
              <Box flexShrink={0} marginTop={2}>
                <Text bold>Roots ({roots.length})</Text>
              </Box>
              <Box
                flexShrink={0}
                marginTop={1}
                paddingLeft={2}
                flexDirection="column"
              >
                {roots.length === 0 ? (
                  <Text dimColor>None</Text>
                ) : (
                  roots.map((root, idx) => (
                    <Text key={`root-${idx}`} dimColor>
                      {root.uri}
                      {root.name ? ` (${root.name})` : ""}
                    </Text>
                  ))
                )}
              </Box>
            </ScrollView>
          </Box>

          {/* Fixed keyboard help footer at bottom - only show when focused */}
          {focused && (
            <Box
              flexShrink={0}
              height={1}
              justifyContent="center"
              backgroundColor="gray"
            >
              <Text bold color="white">
                ↑/↓ to scroll, + to zoom
                {onEditRoots ? ", e to edit roots" : ""}
                {onRefreshServerCard ? ", c to refresh card" : ""}
              </Text>
            </Box>
          )}
        </>
      ) : null}
    </Box>
  );
}
