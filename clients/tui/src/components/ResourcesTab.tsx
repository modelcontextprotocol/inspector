/**
 * The TUI's Resources tab: resources and resource templates in one filterable
 * list beside a details pane. Enter reads a resource in place, or asks App to
 * open ResourceTestModal for a template; an auth-recovery error is handed back
 * to App rather than shown as a plain failure.
 */

import React, { useState, useEffect, useRef, useMemo } from "react";
import { Box, useInput, type Key } from "ink";
import { Text } from "./Text.js";
import { ScrollView, type ScrollViewRef } from "ink-scroll-view";
import type { InspectorClient } from "@inspector/core/mcp/index.js";
import { AuthRecoveryRequiredError } from "@inspector/core/auth/challenge.js";
import type {
  Resource,
  ReadResourceResult,
} from "@modelcontextprotocol/client";
import { useSelectableList } from "../hooks/useSelectableList.js";
import { errorMessage } from "../utils/errorText.js";
import { useListFilter } from "../hooks/useListFilter.js";
import {
  ListFilterBar,
  LIST_FILTER_ROWS,
  filterCount,
} from "./ListFilterBar.js";

interface ResourceTemplate {
  name: string;
  title?: string;
  uriTemplate: string;
  description?: string;
}

interface ResourcesTabProps {
  resources: Resource[];
  resourceTemplates?: ResourceTemplate[];
  inspectorClient: InspectorClient | null;
  width: number;
  height: number;
  onCountChange?: (count: number) => void;
  focusedPane?: "list" | "details" | null;
  onViewDetails?: (
    resource: Resource | { content: ReadResourceResult },
  ) => void;
  onFetchResource?: (resource: Resource) => void;
  onFetchTemplate?: (template: ResourceTemplate) => void;
  onAuthRecoveryRequired?: (error: AuthRecoveryRequiredError) => void;
  modalOpen?: boolean;
  /** Told when the list filter starts or stops capturing keys (#2430). */
  onFilterEditingChange?: (editing: boolean) => void;
  /** Told when a kept list filter starts or stops claiming Esc (#2647). */
  onFilterEscapeClaimChange?: (claimed: boolean) => void;
}

type ResourceListItem =
  | { type: "resource"; data: Resource }
  | { type: "template"; data: ResourceTemplate };

/**
 * What the `/` filter matches a row against (#2430): its names and its URI,
 * since a resource is as often recognized by its URI as by its name.
 */
function resourceFilterFields(
  item: ResourceListItem,
): ReadonlyArray<string | undefined> {
  return item.type === "resource"
    ? [item.data.name, item.data.title, item.data.uri]
    : [item.data.name, item.data.title, item.data.uriTemplate];
}

/**
 * The absent-templates default, at module scope so it is the same array on
 * every render: `allItems` is memoized on it and feeds `useSelectableList`'s
 * `resetWhen`, which compares by identity (#3148). A `= []` default would be a
 * fresh array per render and reset the selection on every one.
 */
const NO_RESOURCE_TEMPLATES: ResourceTemplate[] = [];

export function ResourcesTab({
  resources,
  resourceTemplates = NO_RESOURCE_TEMPLATES,
  inspectorClient,
  width,
  height,
  onCountChange,
  focusedPane = null,
  onViewDetails,
  onFetchResource,
  onFetchTemplate,
  onAuthRecoveryRequired,
  modalOpen = false,
  onFilterEditingChange,
  onFilterEscapeClaimChange,
}: ResourcesTabProps) {
  const [error, setError] = useState<string | null>(null);
  const [resourceContent, setResourceContent] =
    useState<ReadResourceResult | null>(null);
  const [loading, setLoading] = useState<boolean>(false);
  const [shouldFetchResource, setShouldFetchResource] = useState<string | null>(
    null,
  );
  const scrollViewRef = useRef<ScrollViewRef>(null);

  // Combined list: resources first, then templates - memoized to prevent unnecessary recalculations
  const allItems = useMemo(
    (): ResourceListItem[] => [
      ...resources.map((r) => ({ type: "resource" as const, data: r })),
      ...resourceTemplates.map((t) => ({ type: "template" as const, data: t })),
    ],
    [resources, resourceTemplates],
  );
  const totalCount = useMemo(
    () => resources.length + resourceTemplates.length,
    [resources.length, resourceTemplates.length],
  );

  const visibleCount = Math.max(1, height - 7 - LIST_FILTER_ROWS);
  const filter = useListFilter(allItems, resourceFilterFields, {
    enabled: !modalOpen && focusedPane === "list",
    onEditingChange: onFilterEditingChange,
    onEscapeClaimChange: onFilterEscapeClaimChange,
  });
  const shownItems = filter.items;
  const { selectedIndex, firstVisible, setSelection } = useSelectableList(
    shownItems.length,
    visibleCount,
    { resetWhen: shownItems },
  );
  const selectedItem = useMemo(
    () => shownItems[selectedIndex] || null,
    [shownItems, selectedIndex],
  );

  // Handle arrow key navigation when focused
  useInput(
    (input: string, key: Key) => {
      // The filter goes first: while it is editing, Enter and letters belong
      // to the query, not to the list.
      if (filter.handleInput(input, key)) return;

      // Handle Enter key to fetch resource (works from both list and details)
      if (
        key.return &&
        selectedItem &&
        inspectorClient &&
        (onFetchResource || onFetchTemplate)
      ) {
        if (selectedItem.type === "resource" && selectedItem.data.uri) {
          // Trigger fetch for regular resource
          setShouldFetchResource(selectedItem.data.uri);
          if (onFetchResource) {
            onFetchResource(selectedItem.data);
          }
        } else if (selectedItem.type === "template" && onFetchTemplate) {
          // Open modal for template
          onFetchTemplate(selectedItem.data);
        }
        return;
      }

      if (focusedPane === "list") {
        if (key.upArrow && selectedIndex > 0) {
          setSelection(selectedIndex - 1);
        } else if (key.downArrow && selectedIndex < shownItems.length - 1) {
          setSelection(selectedIndex + 1);
        }
        return;
      }

      if (focusedPane === "details") {
        // Handle '+' key to view in full screen modal
        if (input === "+" && resourceContent && onViewDetails) {
          onViewDetails({ content: resourceContent });
          return;
        }

        // Scroll the details pane using ink-scroll-view
        if (key.upArrow) {
          scrollViewRef.current?.scrollBy(-1);
        } else if (key.downArrow) {
          scrollViewRef.current?.scrollBy(1);
        } else if (key.pageUp) {
          const viewportHeight =
            scrollViewRef.current?.getViewportHeight() || 1;
          scrollViewRef.current?.scrollBy(-viewportHeight);
        } else if (key.pageDown) {
          const viewportHeight =
            scrollViewRef.current?.getViewportHeight() || 1;
          scrollViewRef.current?.scrollBy(viewportHeight);
        }
      }
    },
    {
      isActive:
        !modalOpen && (focusedPane === "list" || focusedPane === "details"),
    },
  );

  // Reset scroll when selection changes
  useEffect(() => {
    scrollViewRef.current?.scrollTo(0);
  }, [selectedIndex]);

  // Clear fetched content when resources change
  const prevResourcesRef = useRef<Resource[]>(resources);
  useEffect(() => {
    if (prevResourcesRef.current !== resources) {
      setResourceContent(null);
      setShouldFetchResource(null);
      prevResourcesRef.current = resources;
    }
  }, [resources]);

  const isResource = selectedItem?.type === "resource";
  const isTemplate = selectedItem?.type === "template";
  const selectedResource = isResource ? selectedItem.data : null;
  const selectedTemplate = isTemplate ? selectedItem.data : null;

  // Fetch resource content when shouldFetchResource is set
  useEffect(() => {
    if (!shouldFetchResource || !inspectorClient) return;

    const fetchContent = async () => {
      setLoading(true);
      setError(null);
      try {
        const invocation =
          await inspectorClient.readResource(shouldFetchResource);
        setResourceContent(invocation.result);
      } catch (err) {
        if (err instanceof AuthRecoveryRequiredError) {
          onAuthRecoveryRequired?.(err);
          return;
        }
        setError(
          err instanceof Error ? errorMessage(err) : "Failed to read resource",
        );
        setResourceContent(null);
      } finally {
        setLoading(false);
        setShouldFetchResource(null);
      }
    };

    // An effect body is synchronous, and fetchContent already catches
    // everything it can throw, so there is no rejection left to own.
    void fetchContent();
  }, [shouldFetchResource, inspectorClient, onAuthRecoveryRequired]);

  const listWidth = Math.floor(width * 0.4);
  const detailWidth = width - listWidth;

  // Update count when items change - use ref to track previous count and only call when it actually changes
  const prevCountRef = useRef<number>(totalCount);
  useEffect(() => {
    if (prevCountRef.current !== totalCount) {
      prevCountRef.current = totalCount;
      onCountChange?.(totalCount);
    }
  }, [totalCount, onCountChange]);

  return (
    <Box flexDirection="row" width={width} height={height}>
      {/* Resources and Templates List */}
      <Box
        width={listWidth}
        height={height}
        borderStyle="single"
        borderTop={false}
        borderBottom={false}
        borderLeft={false}
        borderRight={true}
        flexDirection="column"
        paddingX={1}
      >
        <Box paddingY={1}>
          <Text
            bold
            backgroundColor={focusedPane === "list" ? "yellow" : undefined}
          >
            Resources (
            {filterCount(filter.active, shownItems.length, totalCount)})
          </Text>
        </Box>
        <ListFilterBar
          query={filter.query}
          editing={filter.editing}
          focused={focusedPane === "list" && !modalOpen}
        />
        {error ? (
          <Box paddingY={1}>
            <Text color="red">{error}</Text>
          </Box>
        ) : totalCount === 0 ? (
          <Box paddingY={1}>
            <Text dimColor>No resources available</Text>
          </Box>
        ) : shownItems.length === 0 ? (
          <Box paddingY={1}>
            <Text dimColor>No resources match the filter</Text>
          </Box>
        ) : (
          <Box
            flexDirection="column"
            height={visibleCount}
            overflow="hidden"
            flexShrink={0}
          >
            {shownItems
              .slice(firstVisible, firstVisible + visibleCount)
              .map((item, i) => {
                const index = firstVisible + i;
                const isSelected = index === selectedIndex;
                // Fallback ordinals count from the UNFILTERED list, so a row
                // keeps its number when a filter hides its neighbours.
                const ordinal = filter.indices[index];
                const label =
                  item.type === "resource"
                    ? item.data.name ||
                      item.data.uri ||
                      `Resource ${ordinal + 1}`
                    : item.data.name ||
                      `Template ${ordinal - resources.length + 1}`;
                // Keyed by the unfiltered position too: a server can repeat a
                // URI, and colliding keys would let React reuse the wrong row
                // once a filter hides one of the duplicates (Copilot).
                const key = `${ordinal}:${
                  item.type === "resource"
                    ? item.data.uri
                    : item.data.uriTemplate
                }`;
                return (
                  <Box key={key} paddingY={0} flexShrink={0}>
                    {/* One rendered line per row (#2826); the detail pane
                        shows the full name. */}
                    <Text wrap="truncate-end">
                      {isSelected ? "▶ " : "  "}
                      {label}
                    </Text>
                  </Box>
                );
              })}
          </Box>
        )}
      </Box>

      {/* Resource Details */}
      <Box
        width={detailWidth}
        height={height}
        paddingX={1}
        flexDirection="column"
        overflow="hidden"
      >
        {selectedResource ? (
          <>
            {/* Fixed header */}
            <Box flexShrink={0} paddingTop={1}>
              <Text
                bold
                backgroundColor={
                  focusedPane === "details" ? "yellow" : undefined
                }
                {...(focusedPane === "details" ? {} : { color: "cyan" })}
              >
                {selectedResource.name || selectedResource.uri}
              </Text>
            </Box>

            {/* Scrollable content area */}
            <ScrollView ref={scrollViewRef} height={height - 3}>
              {/* Description */}
              {selectedResource.description && (
                <>
                  {selectedResource.description
                    .split("\n")
                    .map((line: string, idx: number) => (
                      <Box
                        key={`desc-${idx}`}
                        marginTop={idx === 0 ? 1 : 0}
                        flexShrink={0}
                      >
                        <Text dimColor>{line}</Text>
                      </Box>
                    ))}
                </>
              )}

              {/* URI */}
              {selectedResource.uri && (
                <Box marginTop={1} flexShrink={0}>
                  <Text dimColor>URI: {selectedResource.uri}</Text>
                </Box>
              )}

              {/* MIME Type */}
              {selectedResource.mimeType && (
                <Box marginTop={1} flexShrink={0}>
                  <Text dimColor>MIME Type: {selectedResource.mimeType}</Text>
                </Box>
              )}

              {/* Resource Content */}
              {loading && (
                <Box marginTop={1} flexShrink={0}>
                  <Text color="yellow">Loading resource content...</Text>
                </Box>
              )}

              {!loading && resourceContent && (
                <>
                  <Box marginTop={1} flexShrink={0}>
                    <Text bold>Content:</Text>
                  </Box>
                  <Box marginTop={1} paddingLeft={2} flexShrink={0}>
                    <Text dimColor>
                      {JSON.stringify(resourceContent, null, 2)}
                    </Text>
                  </Box>
                </>
              )}

              {!loading && !resourceContent && selectedResource.uri && (
                <Box marginTop={1} flexShrink={0}>
                  <Text dimColor>[Enter to Fetch Resource]</Text>
                </Box>
              )}
            </ScrollView>

            {/* Fixed footer - only show when details pane is focused */}
            {focusedPane === "details" && (
              <Box
                flexShrink={0}
                height={1}
                justifyContent="center"
                backgroundColor="gray"
              >
                <Text bold color="white">
                  {resourceContent
                    ? "↑/↓ to scroll, + to zoom"
                    : "Enter to fetch, ↑/↓ to scroll"}
                </Text>
              </Box>
            )}
          </>
        ) : selectedTemplate ? (
          <>
            {/* Fixed header */}
            <Box flexShrink={0} paddingTop={1}>
              <Text
                bold
                backgroundColor={
                  focusedPane === "details" ? "yellow" : undefined
                }
                {...(focusedPane === "details" ? {} : { color: "cyan" })}
              >
                {selectedTemplate.name}
              </Text>
            </Box>

            {/* Scrollable content area */}
            <ScrollView ref={scrollViewRef} height={height - 3}>
              {/* Description */}
              {selectedTemplate.description && (
                <>
                  {selectedTemplate.description
                    .split("\n")
                    .map((line: string, idx: number) => (
                      <Box
                        key={`desc-${idx}`}
                        marginTop={idx === 0 ? 1 : 0}
                        flexShrink={0}
                      >
                        <Text dimColor>{line}</Text>
                      </Box>
                    ))}
                </>
              )}

              {/* URI Template */}
              {selectedTemplate.uriTemplate && (
                <Box marginTop={1} flexShrink={0}>
                  <Text dimColor>
                    URI Template: {selectedTemplate.uriTemplate}
                  </Text>
                </Box>
              )}

              <Box marginTop={1} flexShrink={0}>
                <Text dimColor>[Enter to Fetch Resource]</Text>
              </Box>
            </ScrollView>

            {/* Fixed footer - only show when details pane is focused */}
            {focusedPane === "details" && (
              <Box
                flexShrink={0}
                height={1}
                justifyContent="center"
                backgroundColor="gray"
              >
                <Text bold color="white">
                  Enter to fetch
                </Text>
              </Box>
            )}
          </>
        ) : (
          <Box paddingY={1} flexShrink={0}>
            <Text dimColor>Select a resource or template to view details</Text>
          </Box>
        )}
      </Box>
    </Box>
  );
}
