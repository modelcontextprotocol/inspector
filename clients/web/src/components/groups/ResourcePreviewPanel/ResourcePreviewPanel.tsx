/**
 * Preview panel for a read resource on the Resources screen: its metadata, the
 * rendered content, and the Refresh, View Source and Subscribe actions. View
 * Source exists because the rendered previews (Markdown, CSV, sandboxed HTML)
 * hide the underlying text; the card hugs short content and scrolls only its
 * middle region, so the actions stay pinned.
 */

import {
  Button,
  CloseButton,
  Flex,
  Group,
  ScrollArea,
  Stack,
  Text,
  Title,
} from "@mantine/core";
import { useState } from "react";
import type {
  BlobResourceContents,
  Resource,
  TextResourceContents,
} from "@modelcontextprotocol/client";
import { accessibleTextColor } from "../../elements/accessibleTextColor";
import { AnnotationBadge } from "../../elements/AnnotationBadge/AnnotationBadge";
import { ContentViewer } from "../../elements/ContentViewer/ContentViewer";
import { getMimeKind } from "../../elements/ContentViewer/contentViewerUtils";
import { CopyButton } from "../../elements/CopyButton/CopyButton";
import { SubscribeButton } from "../../elements/SubscribeButton/SubscribeButton";
import { inferMimeFromUri } from "../../../utils/inferMimeFromUri";

// h2 under the page's visually hidden h1 (#2827), sized as the h4 it was so
// the look is unchanged; sections below it are h3 (axe `heading-order`).
const PanelHeading = Title.withProps({ order: 2, size: "h4" });

export interface ResourcePreviewPanelProps {
  resource: Resource;
  contents: (TextResourceContents | BlobResourceContents)[];
  lastUpdated?: Date;
  isSubscribed: boolean;
  /**
   * Whether the connected server advertises the `resources.subscribe`
   * capability. When false, the Subscribe/Unsubscribe button is hidden.
   * Defaults to true so the button renders unless explicitly unsupported.
   */
  subscriptionsSupported?: boolean;
  onRefresh: () => void;
  onSubscribe: () => void;
  onUnsubscribe: () => void;
  /**
   * When provided, a top-left X button dismisses the panel. The host
   * (`ResourcesScreen`) decides what to show in its place — either the
   * originating template form or the empty state.
   */
  onClose?: () => void;
}

function formatLastUpdated(date: Date): string {
  return `Last updated: ${date.toLocaleString()}`;
}

// MIME kinds whose rendered preview (react-markdown, the CSV table, the
// sandboxed HTML iframe) hides the underlying text. For these the panel offers
// a "View Source" toggle that swaps the renderer for the raw resource text.
const SOURCE_TOGGLEABLE_KINDS = new Set(["markdown", "csv", "html"]);

// MIME forced on ContentViewer in source mode so it routes through the plain
// preformatted-text renderer regardless of the resource's real type.
const SOURCE_MIME = "text/plain";

function isSourceToggleable(mimeType: string): boolean {
  return SOURCE_TOGGLEABLE_KINDS.has(getMimeKind(mimeType));
}

const HeaderRow = Group.withProps({
  justify: "space-between",
  wrap: "nowrap",
  flex: "0 0 auto",
});

const HeaderLeft = Group.withProps({
  gap: "xs",
  wrap: "nowrap",
});

const UriGroup = Group.withProps({
  gap: "xs",
  wrap: "nowrap",
});

const UriText = Text.withProps({
  size: "sm",
  // Scheme-aware readable blue: `c="blue"` renders blue-4 in dark mode, which
  // falls just under WCAG AA (4.38:1) on the card. `-light-color` clears it in
  // both schemes (see `accessibleTextColor`).
  c: accessibleTextColor("blue"),
  truncate: "end",
});

const MetaRow = Group.withProps({
  justify: "space-between",
  wrap: "nowrap",
  flex: "0 0 auto",
});

const TimestampText = Text.withProps({
  size: "xs",
  c: "dimmed",
});

const MimeText = Text.withProps({
  size: "sm",
  c: "dimmed",
});

// Actions sit at the left (`flex-start`) so the pointer travels the shortest
// distance from the sidebar controls / the form fields above; annotation badges
// trail them.
const FooterRow = Group.withProps({
  justify: "flex-start",
  flex: "0 0 auto",
});

const AnnotationGroup = Group.withProps({
  gap: "xs",
});

const ActionGroup = Group.withProps({
  gap: "xs",
});

// Subtle footer action button. Shared by Refresh and the View Source toggle so
// the two stay visually identical (the toggle is deliberately styled to match
// Refresh, which sits immediately to its right).
const FooterButton = Button.withProps({
  variant: "subtle",
  size: "sm",
});

const Spacer = Flex.withProps({});

// The panel sizes to its content: when the resource body is short the
// Card hugs it; when the body would overflow the Card's `mah`, the
// browser shrinks shrinkable flex items (only ContentScroll, since the
// header / meta / footer rows opt out with `flex: 0 0 auto`) and the
// inner ScrollArea takes over scrolling — keeping the subscribe button
// pinned at the bottom edge of the cap.
const PanelStack = Stack.withProps({
  gap: "md",
  miw: 0,
  mih: 0,
});

// Middle scroll region: basis sized to its own content, can shrink to
// fit the available space when content overflows, never grows past its
// content (so a short resource body doesn't push the footer down).
const ContentScroll = ScrollArea.withProps({
  flex: "0 1 auto",
  miw: 0,
  mih: 0,
  type: "auto",
  scrollbars: "y",
  offsetScrollbars: true,
});

const ContentStack = Stack.withProps({
  gap: "md",
});

function effectiveMime(
  itemMime: string | undefined,
  resource: Resource,
): string {
  return (
    itemMime ??
    resource.mimeType ??
    inferMimeFromUri(resource.uri) ??
    "application/octet-stream"
  );
}

export function ResourcePreviewPanel({
  resource,
  contents,
  lastUpdated,
  isSubscribed,
  subscriptionsSupported = true,
  onRefresh,
  onSubscribe,
  onUnsubscribe,
  onClose,
}: ResourcePreviewPanelProps) {
  const { uri, annotations } = resource;
  const mimeType = effectiveMime(contents[0]?.mimeType, resource);

  const [showSource, setShowSource] = useState(false);
  // Reset to the rendered view when the previewed resource changes (the panel
  // is reused, not remounted, across resources). React's documented
  // "adjust state during render" pattern — no effect, so no cascading render.
  const [prevUri, setPrevUri] = useState(uri);
  if (uri !== prevUri) {
    setPrevUri(uri);
    setShowSource(false);
  }
  const sourceToggleable = isSourceToggleable(mimeType);

  return (
    // `data-testid` so a driver can wait on the preview having actually
    // RENDERED, not merely on `resources/read` having returned (#2148). The
    // read status flips as soon as the RPC resolves, so a smoke stopping there
    // would stay green with this panel removed. A `data-*` attribute is not
    // part of a component's typed props, so it is passed at the call site.
    <PanelStack data-testid="resource-preview">
      <HeaderRow>
        <HeaderLeft>
          {onClose && (
            <CloseButton aria-label="Close preview" onClick={onClose} />
          )}
          <PanelHeading>Resource</PanelHeading>
        </HeaderLeft>
        <UriGroup>
          <UriText>{uri}</UriText>
          <CopyButton value={uri} />
        </UriGroup>
      </HeaderRow>
      <ContentScroll>
        <ContentStack>
          {contents.map((item, index) => {
            const itemMime = effectiveMime(item.mimeType, resource);
            // The toggle is gated on the first content item but applies per
            // item: in source mode only the source-toggleable items (the ones
            // whose rendered view hides their text) switch to plain text, so a
            // mixed multi-part resource doesn't force an image/PDF blob through
            // the text decoder.
            const renderMime =
              showSource && isSourceToggleable(itemMime)
                ? SOURCE_MIME
                : itemMime;
            return (
              <ContentViewer
                key={index}
                contents={item}
                mimeType={renderMime}
                copyable
              />
            );
          })}
        </ContentStack>
      </ContentScroll>
      <MetaRow>
        {lastUpdated ? (
          <TimestampText>{formatLastUpdated(lastUpdated)}</TimestampText>
        ) : (
          <Spacer />
        )}
        {contents.length <= 1 && <MimeText>{mimeType}</MimeText>}
      </MetaRow>
      <FooterRow>
        <ActionGroup>
          {subscriptionsSupported && (
            <SubscribeButton
              subscribed={isSubscribed}
              onToggle={isSubscribed ? onUnsubscribe : onSubscribe}
            />
          )}
          <FooterButton onClick={onRefresh}>Refresh</FooterButton>
          {sourceToggleable && (
            <FooterButton
              aria-pressed={showSource}
              onClick={() => setShowSource((shown) => !shown)}
            >
              {showSource ? "View Rendered" : "View Source"}
            </FooterButton>
          )}
        </ActionGroup>
        <AnnotationGroup>
          {annotations?.audience && (
            <AnnotationBadge facet="audience" value={annotations.audience} />
          )}
          {annotations?.priority !== undefined && (
            <AnnotationBadge facet="priority" value={annotations.priority} />
          )}
        </AnnotationGroup>
      </FooterRow>
    </PanelStack>
  );
}
