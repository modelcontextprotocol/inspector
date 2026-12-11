/**
 * Shows the messages a `prompts/get` returned for the selected prompt, with a
 * Copy All action. Optionally dismissable; the host screen decides what
 * replaces it.
 */

import {
  Button,
  CloseButton,
  Group,
  ScrollArea,
  Stack,
  Text,
  Title,
} from "@mantine/core";
import type { PromptMessage } from "@modelcontextprotocol/client";
import { MessageBubble } from "../../elements/MessageBubble/MessageBubble";

// h2 under the page's visually hidden h1 (#2827), sized as the h4 it was so
// the look is unchanged; sections below it are h3 (axe `heading-order`).
const PanelHeading = Title.withProps({ order: 2, size: "h4" });

export interface PromptMessagesDisplayProps {
  messages: PromptMessage[];
  onCopyAll?: () => void;
  /**
   * When provided, a top-left X button dismisses the panel. The host
   * (`PromptsScreen`) decides what to show in its place — typically
   * the prompt's argument form (if it has arguments) or the empty state.
   */
  onClose?: () => void;
}

const CopyAllButton = Button.withProps({
  variant: "subtle",
  size: "sm",
});

// Outer stack inside the PreviewCard: header stays pinned, the scroll
// region absorbs overflow. Mirrors ResourcePreviewPanel so prompts and
// resources share the same sized-to-content / cap-then-scroll behavior.
const PanelStack = Stack.withProps({
  gap: "md",
  miw: 0,
  mih: 0,
});

const HeaderRow = Group.withProps({
  justify: "space-between",
  flex: "0 0 auto",
});

const HeaderLeft = Group.withProps({
  gap: "xs",
  wrap: "nowrap",
});

// `0 1 auto` lets the scroll region shrink (but not grow) when the card
// hits its mah. `mih: 0` is required for flex children to shrink below
// their content's intrinsic height.
const MessagesScroll = ScrollArea.withProps({
  flex: "0 1 auto",
  miw: 0,
  mih: 0,
  type: "auto",
  scrollbars: "y",
  offsetScrollbars: true,
});

const MessagesStack = Stack.withProps({
  gap: "md",
});

export function PromptMessagesDisplay({
  messages,
  onCopyAll,
  onClose,
}: PromptMessagesDisplayProps) {
  return (
    // `data-testid` so a driver can wait on the messages having actually
    // RENDERED, not merely on `prompts/get` having returned (#2148) — see the
    // ResourcePreviewPanel counterpart for why the RPC status is not enough.
    <PanelStack data-testid="prompt-messages">
      <HeaderRow>
        <HeaderLeft>
          {onClose && (
            <CloseButton aria-label="Close messages" onClick={onClose} />
          )}
          <PanelHeading>Messages</PanelHeading>
        </HeaderLeft>
        {onCopyAll && messages.length > 0 && (
          <CopyAllButton onClick={onCopyAll}>Copy All</CopyAllButton>
        )}
      </HeaderRow>
      <MessagesScroll>
        <MessagesStack>
          {messages.length === 0 ? (
            <Text c="dimmed">No messages to display</Text>
          ) : (
            messages.map((message, index) => (
              <MessageBubble key={index} index={index} message={message} />
            ))
          )}
        </MessagesStack>
      </MessagesScroll>
    </PanelStack>
  );
}
