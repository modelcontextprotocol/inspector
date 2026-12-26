/**
 * Modal shell for Connection Info: a compound `Modal.Root` with a sticky header
 * and a scrolling body that renders `ConnectionInfoContent`. It only passes the
 * connection's details through; all content and formatting live in the content
 * component.
 */

import { CloseButton, Group, Modal, ScrollArea } from "@mantine/core";
import type {
  ClientCapabilities,
  DiscoverResult,
  InitializeResult,
  ProtocolEra,
} from "@modelcontextprotocol/client";
import type { ServerType } from "@inspector/core/mcp/types.js";
import type { ConnectionDiagnostics } from "@inspector/core/mcp/connectionDiagnostics.js";
import {
  ConnectionInfoContent,
  type ListCounts,
  type OAuthDetails,
} from "../ConnectionInfoContent/ConnectionInfoContent";
import type { ServerCardDocumentState } from "@inspector/core/extension/server-card/serverCardDocument.js";

const AppModalLg = Modal.Root.withProps({
  size: "lg",
  centered: true,
  scrollAreaComponent: ScrollArea.Autosize,
});

const ModalHeaderRow = Group.withProps({
  justify: "space-between",
  wrap: "nowrap",
  w: "100%",
});

export interface ConnectionInfoModalProps {
  opened: boolean;
  onClose: () => void;
  initializeResult: InitializeResult;
  /**
   * Whether the server actually reported `serverInfo`. False for a modern server
   * that omitted the optional `_meta` stamp — in which case `initializeResult`'s
   * name is a client-side catalog fallback, and the modal shows "not reported"
   * rather than passing it off as server-sent (#1772).
   */
  serverInfoReported: boolean;
  clientCapabilities: ClientCapabilities;
  transport: ServerType;
  protocolEra?: ProtocolEra;
  discoverResult?: DiscoverResult;
  /** Live connection activity for the Connection Activity section (#2318). */
  diagnostics?: ConnectionDiagnostics;
  /** Per-capability list counts for the Server Capabilities column (#2607). */
  listCounts?: ListCounts;
  oauth?: OAuthDetails;
  onClearOAuth?: () => void;
  /** The connected server's Server Card state (#3368); see the content. */
  serverCard?: ServerCardDocumentState;
  onRefreshServerCard?: () => void;
  /** Opens the hosting checks for a card URL (#3369). */
  onRunHostingChecks?: (cardUrl: string) => void;
}

export function ConnectionInfoModal({
  opened,
  onClose,
  initializeResult,
  serverInfoReported,
  clientCapabilities,
  transport,
  protocolEra,
  discoverResult,
  diagnostics,
  listCounts,
  oauth,
  onClearOAuth,
  serverCard,
  onRefreshServerCard,
  onRunHostingChecks,
}: ConnectionInfoModalProps) {
  return (
    // Compound Modal so the header lives in `Modal.Header` (sticky by design)
    // while `scrollAreaComponent` confines overflow to `Modal.Body` — otherwise
    // a long connection-info payload grows the whole modal past the viewport and
    // scrolls the header out of view (#1754, same fix as the settings modals in
    // #1698). The fade-down transition is supplied app-wide by `ThemeModalRoot`.
    <AppModalLg opened={opened} onClose={onClose}>
      <Modal.Overlay />
      <Modal.Content>
        <Modal.Header>
          <ModalHeaderRow>
            {/* `Modal.Title` (not a bare `Title`) registers the modal's
                accessible name — it wires the dialog's `aria-labelledby`. */}
            <Modal.Title flex={1}>Connection Info</Modal.Title>
            <CloseButton aria-label="Close" onClick={onClose} />
          </ModalHeaderRow>
        </Modal.Header>
        <Modal.Body>
          <ConnectionInfoContent
            initializeResult={initializeResult}
            serverInfoReported={serverInfoReported}
            clientCapabilities={clientCapabilities}
            transport={transport}
            protocolEra={protocolEra}
            discoverResult={discoverResult}
            diagnostics={diagnostics}
            listCounts={listCounts}
            oauth={oauth}
            onClearOAuth={onClearOAuth}
            serverCard={serverCard}
            onRefreshServerCard={onRefreshServerCard}
            onRunHostingChecks={onRunHostingChecks}
          />
        </Modal.Body>
      </Modal.Content>
    </AppModalLg>
  );
}
