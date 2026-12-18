/**
 * One server in the server list: its name, transport and status,
 * connect/disconnect, Connection Info, and the catalog actions (Clone, Edit,
 * Remove, Settings, Clear OAuth). A dumb display component: drag-and-drop lives
 * in `SortableServerCard`, and the highlight and error borders are driven by
 * props the parent sets and clears.
 */

import { useEffect, useRef, type ReactNode } from "react";
import {
  Anchor,
  Badge,
  Button,
  Card,
  Code,
  Group,
  Stack,
  Text,
  UnstyledButton,
} from "@mantine/core";
import type {
  MCPServerConfig,
  ServerEntry,
  ServerType,
} from "@inspector/core/mcp/types.js";
import { ServerStatusIndicator } from "../../elements/ServerStatusIndicator/ServerStatusIndicator";
import { TransportBadge } from "../../elements/TransportBadge/TransportBadge";
import { ConnectionToggle } from "../../elements/ConnectionToggle/ConnectionToggle";
import { ContentViewer } from "../../elements/ContentViewer/ContentViewer";
import {
  describeProtocolEraMismatch,
  suggestedEraNames,
  type ProtocolEraMismatch,
} from "../../../utils/protocolEraMismatch";
import { CARD_SCROLL_DELAY_MS } from "../../views/InspectorView/monitorColumnAnimation";

export interface ServerCardProps extends ServerEntry {
  activeServer?: string;
  onToggleConnection: (id: string) => void;
  onConnectionInfo: (id: string) => void;
  onSettings: (id: string) => void;
  onEdit: (id: string) => void;
  onClone: (id: string) => void;
  onRemove: (id: string) => void;
  /**
   * Clears this server's stored OAuth state (#3099), connected or not. Pass it
   * only when the server has stored OAuth credentials; omitted, no button
   * shows. The parent confirms before clearing.
   *
   * Not hidden in a read-only session: the credentials are runtime state, not
   * part of the catalog, so — like Connection Info — clearing them is no
   * catalog write.
   */
  onClearOAuth?: (id: string) => void;
  compact?: boolean;
  /**
   * When false (read-only session), the catalog mutation actions
   * (Clone / Edit / Remove / Settings) are hidden; connect and Connection Info
   * remain. Defaults to true.
   */
  writable?: boolean;
  /**
   * Optional drag-handle affordance rendered at the start of the card header,
   * before the server name. Supplied by the sortable wrapper
   * (`SortableServerCard`); omitted when the card is rendered outside a reorder
   * context, so the card stays a dumb display component with no knowledge of
   * drag-and-drop.
   */
  dragHandle?: ReactNode;
  /**
   * When true, the card is freshly added: it draws a green border to draw the
   * eye. Cleared by `onClearHighlight` on any click on the card.
   */
  highlighted?: boolean;
  /**
   * When true, this server's last connection attempt failed: the card draws a
   * red border to flag it (#1621). The parent clears this when another server
   * is connected or a new connection is attempted.
   */
  errored?: boolean;
  /**
   * Why the last connection attempt failed, shown under the header while
   * `errored` is set (#2783). The failure toast auto-closes after a few
   * seconds, which left a bare "Failed" with no reason once it had gone.
   */
  errorMessage?: string;
  /**
   * Set when that failure was the server refusing the connection's protocol
   * version and another protocol era would reach it (#3274): shown under
   * `errorMessage` as advice, with a link to the setting that fixes it.
   */
  eraMismatch?: ProtocolEraMismatch;
  /**
   * When true, this server just connected successfully: the card draws the green
   * highlight border and scrolls itself into view once the monitoring sidebar
   * has opened — the success mirror of `errored` (#1682). The parent clears this
   * on disconnect or a new connection attempt.
   */
  justConnected?: boolean;
  /**
   * Whether a highlighted card scrolls itself into view. When several cards are
   * highlighted at once (a batch import) only the first should scroll, so the
   * list jumps to the start of the batch rather than fighting over the viewport.
   * Defaults to true.
   */
  scrollOnHighlight?: boolean;
  /** Called when a highlighted card is clicked, to dismiss the green border. */
  onClearHighlight?: () => void;
  /**
   * When true, this is the selected server (#3099): the card draws a blue
   * border, and while disconnected the header's Clear OAuth acts on it.
   */
  selected?: boolean;
  /** Called with this card's id when anywhere on the card is clicked. */
  onSelect?: (id: string) => void;
}

const HeaderRow = Group.withProps({
  justify: "space-between",
  wrap: "nowrap",
});

const HeaderLeft = Group.withProps({
  gap: "sm",
  wrap: "nowrap",
  miw: 0,
  flex: 1,
});

const MetaRow = Group.withProps({
  gap: "sm",
  mih: 30,
});

const HeaderRight = Group.withProps({
  gap: "sm",
  wrap: "nowrap",
});

const ActionsRow = Group.withProps({
  gap: "xs",
});

const ServerName = Text.withProps({
  fw: 600,
  size: "lg",
  truncate: "end",
  miw: 0,
  flex: 1,
});

const ModeText = Text.withProps({
  size: "sm",
  c: "dimmed",
});

const ProtocolText = Text.withProps({
  size: "sm",
  c: "dimmed",
  ml: "auto",
});

const ConnectErrorText = Text.withProps({
  variant: "connectError",
  role: "alert",
});

const EraGuidanceText = Text.withProps({
  size: "sm",
});

// Underlined because it sits inside a sentence, where color alone would mark it.
const SettingsLink = Anchor.withProps({
  component: "button",
  type: "button",
  size: "sm",
  underline: "always",
});

const SubtleButton = Button.withProps({
  variant: "subtle",
  size: "xs",
});

// Raise the card's ContentViewer Code block (the command/URL) to the "on-card"
// surface — white in light mode — mirroring the Protocol/Network `inset` message
// cards, so it reads as raised on the card instead of blending with it. Set as a
// cascade var on the card root; the Code theme reads `--inspector-code-surface`.
const CARD_STYLES = {
  root: {
    "--inspector-code-surface": "var(--inspector-surface-code-oncard)",
  },
} as const;

const RemoveButton = Button.withProps({
  variant: "subtle",
  size: "xs",
  // `color` drives the subtle hover/active tint; `c` overrides just the label
  // to the AA-compliant danger red (red.6 text alone fell under contrast).
  color: "red.6",
  c: "var(--inspector-danger-text)",
});

function getTransport(config: MCPServerConfig): ServerType {
  return config.type ?? "stdio";
}

const TRANSPORT_DESCRIPTION: Record<ServerType, string> = {
  stdio: "Standard I/O",
  sse: "SSE (Server Sent Events) [deprecated]",
  "streamable-http": "Streamable HTTP",
};

function getCommandOrUrl(config: MCPServerConfig): string {
  if (config.type === "sse" || config.type === "streamable-http") {
    return config.url;
  }
  // Show the full argv for stdio so the card displays the same thing
  // that gets spawned. Otherwise a `command: "npx", args: ["-y", "pkg"]`
  // config renders as just "npx", which is misleading.
  const args = config.args ?? [];
  return args.length > 0
    ? `${config.command} ${args.join(" ")}`
    : config.command;
}

export function ServerCard({
  id,
  name,
  config,
  info,
  connection,
  activeServer,
  onToggleConnection,
  onConnectionInfo,
  onSettings,
  onEdit,
  onClone,
  onRemove,
  onClearOAuth,
  compact = false,
  writable = true,
  dragHandle,
  highlighted = false,
  errored = false,
  errorMessage,
  eraMismatch,
  justConnected = false,
  scrollOnHighlight = true,
  onClearHighlight,
  selected = false,
  onSelect,
}: ServerCardProps) {
  const isDimmed = activeServer !== undefined && activeServer !== id;
  const rootRef = useRef<HTMLDivElement>(null);

  // When freshly added, bring the card into view (it may be far down a long
  // list). Only the designated card scrolls (the first of a highlighted batch).
  useEffect(() => {
    if (highlighted && scrollOnHighlight) {
      rootRef.current?.scrollIntoView({ behavior: "smooth", block: "center" });
    }
  }, [highlighted, scrollOnHighlight]);

  // Scroll the failed card into view on the disconnected→errored transition
  // (#1621), deferred past the monitoring sidebar's open (`FAILED_CARD_SCROLL_
  // DELAY_MS`, derived from the column's slide duration) so the grid reflow
  // settles before `scrollIntoView` measures the card. Guarded by a ref so a
  // re-render while still errored doesn't re-scroll and fight the user if they've
  // scrolled away.
  const wasErroredRef = useRef(errored);
  useEffect(() => {
    const justErrored = errored && !wasErroredRef.current;
    wasErroredRef.current = errored;
    if (!justErrored) return;
    const timer = setTimeout(() => {
      rootRef.current?.scrollIntoView({ behavior: "smooth", block: "center" });
    }, CARD_SCROLL_DELAY_MS);
    return () => clearTimeout(timer);
  }, [errored]);

  // Success mirror of the errored scroll (#1682): on the →connected transition,
  // scroll the just-connected card into view, deferred past the monitoring
  // sidebar's open (same shared delay) so the grid reflow settles first. Edge-
  // guarded so a re-render while still connected doesn't re-scroll.
  const wasConnectedRef = useRef(justConnected);
  useEffect(() => {
    const justBecameConnected = justConnected && !wasConnectedRef.current;
    wasConnectedRef.current = justConnected;
    if (!justBecameConnected) return;
    const timer = setTimeout(() => {
      rootRef.current?.scrollIntoView({ behavior: "smooth", block: "center" });
    }, CARD_SCROLL_DELAY_MS);
    return () => clearTimeout(timer);
  }, [justConnected]);
  const transport = getTransport(config);
  const commandOrUrl = getCommandOrUrl(config);
  const version = info?.version;
  const protocolVersion =
    connection.status === "connected" ? connection.protocolVersion : undefined;

  // A dimmed card (another server is active) is inert, so the disabled variant
  // wins; otherwise a failed-connection card draws the red error border, then a
  // freshly-added or just-connected card draws the highlighted green border,
  // then the selected card draws the blue one (#3099).
  const variant = isDimmed
    ? "disabled"
    : errored
      ? "errored"
      : highlighted || justConnected
        ? "highlighted"
        : selected
          ? "selected"
          : undefined;

  // Any click on the card selects it (#3099) — including one on its own
  // buttons, which is what makes "the server I just acted on" the selected
  // one — and dismisses a freshly-added highlight.
  const handleCardClick = (): void => {
    if (highlighted) onClearHighlight?.();
    onSelect?.(id);
  };

  return (
    <Card
      ref={rootRef}
      variant={variant}
      styles={CARD_STYLES}
      onClick={handleCardClick}
      data-selected={selected || undefined}
      {...(isDimmed ? { "aria-disabled": true, inert: true } : {})}
    >
      <Stack gap="sm">
        <HeaderRow>
          <HeaderLeft>
            {dragHandle}
            {onSelect ? (
              // The name doubles as the card's keyboard-operable select
              // control (#3099): a real button, so Enter/Space selects without
              // touching the connection toggle, and `aria-pressed` exposes the
              // state. Its click bubbles to the card, whose handler selects.
              // `miw={0}` lets it shrink, so a long name still truncates
              // inside `ServerName` instead of overrunning the controls.
              <UnstyledButton miw={0} aria-pressed={selected}>
                <ServerName>{name}</ServerName>
              </UnstyledButton>
            ) : (
              <ServerName>{name}</ServerName>
            )}
          </HeaderLeft>
          <HeaderRight>
            <ServerStatusIndicator
              status={connection.status}
              retryCount={connection.retryCount}
              failed={errored}
              // The card has its own width and isn't subject to the header's
              // tab-row crowding, so always show the status label rather than
              // inheriting the header-motivated viewport breakpoint.
              showLabel
            />
            <ConnectionToggle
              status={connection.status}
              disabled={isDimmed}
              onToggle={() => onToggleConnection(id)}
              aria-label={`Connect or disconnect "${name}"`}
            />
          </HeaderRight>
        </HeaderRow>

        {/* Shown in compact mode too: the reason is the one thing a failed card
            has to say, and compact hides everything else below the header. */}
        {errored && errorMessage && (
          <ConnectErrorText>{errorMessage}</ConnectErrorText>
        )}
        {/* A read-only session has no Server Settings to link to, so it names
            the two places its era comes from instead. */}
        {errored && eraMismatch && (
          <EraGuidanceText>
            {describeProtocolEraMismatch(eraMismatch)} Set Protocol Era to{" "}
            {suggestedEraNames(eraMismatch)}{" "}
            {writable ? (
              <>
                in{" "}
                <SettingsLink onClick={() => onSettings(id)}>
                  Server Settings
                </SettingsLink>
                , then reconnect.
              </>
            ) : (
              <>
                with <Code>protocolEra</Code> in the config file, or{" "}
                <Code>--protocol-era</Code> for an ad-hoc server, then relaunch.
              </>
            )}
          </EraGuidanceText>
        )}

        {!compact && (
          <>
            <MetaRow>
              {version && <Badge variant="outline">{version}</Badge>}
              <TransportBadge transport={transport} />
              <ModeText>{TRANSPORT_DESCRIPTION[transport]}</ModeText>
              {protocolVersion && (
                <ProtocolText>MCP {protocolVersion}</ProtocolText>
              )}
            </MetaRow>

            <ContentViewer
              block={{ type: "text", text: commandOrUrl }}
              copyable
              wrap={false}
            />

            <Group justify="space-between">
              <ActionsRow>
                {writable && (
                  <>
                    <SubtleButton onClick={() => onClone(id)}>
                      Clone
                    </SubtleButton>
                    <SubtleButton onClick={() => onEdit(id)}>Edit</SubtleButton>
                    <RemoveButton onClick={() => onRemove(id)}>
                      Remove
                    </RemoveButton>
                  </>
                )}
              </ActionsRow>
              <ActionsRow>
                {onClearOAuth && (
                  <SubtleButton onClick={() => onClearOAuth(id)}>
                    Clear OAuth
                  </SubtleButton>
                )}
                {connection.status === "connected" && (
                  <SubtleButton onClick={() => onConnectionInfo(id)}>
                    Connection Info
                  </SubtleButton>
                )}
                {writable && (
                  <SubtleButton onClick={() => onSettings(id)}>
                    Settings
                  </SubtleButton>
                )}
              </ActionsRow>
            </Group>
          </>
        )}
      </Stack>
    </Card>
  );
}
