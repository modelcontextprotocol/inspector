/**
 * The Server Card (SEP-2127) section of the Connection Info modal (#3368): the
 * card the connected server publishes, where it was looked up, and where it
 * disagrees with the live connection. The live value is always the
 * authoritative one; the card is advisory.
 *
 * A pure view over a `ServerCardDocumentState` (`core/extension/server-card`):
 * loading happens in the store, which the modal's opener drives. "No card
 * offered" is a neutral state, never a warning, because most servers are in
 * it. `extensionsInfo` entries are listed with their trust verdict and are
 * never acted on here.
 *
 * **Run hosting checks** renders only when `onRunHostingChecks` is supplied:
 * the hosting-checks modal (#3369) is composed elsewhere, and this section
 * neither imports nor knows about it.
 */

import { useState } from "react";
import {
  Anchor,
  Badge,
  Button,
  Code,
  Collapse,
  Group,
  SimpleGrid,
  Stack,
  Table,
  Text,
  Title,
} from "@mantine/core";
import {
  DIFFERENCE_FIELD_LABELS,
  describeDifferenceCount,
  describeLookup,
  describeNoCard,
  describeNotReported,
  describeProvenance,
  SERVER_CARD_SPEC_URL,
} from "@inspector/core/extension/server-card/display.js";
import {
  UNTRUSTED_REASON_LABELS,
  type ExtensionsInfoEntry,
} from "@inspector/core/extension/server-card/extensionsInfo.js";
import type {
  FoundServerCard,
  ServerCardDocumentState,
} from "@inspector/core/extension/server-card/serverCardDocument.js";
import { ContentViewer } from "../../elements/ContentViewer/ContentViewer";
import { useTickingClock } from "../../../hooks/useTickingClock";

export interface ServerCardSectionProps {
  state: ServerCardDocumentState;
  /** Revalidates the card, bypassing a fresh cache entry. */
  onRefresh?: () => void;
  /**
   * Opens the hosting checks for a card URL (#3369). The action is rendered
   * only when this is supplied and the card has a URL of its own.
   */
  onRunHostingChecks?: (cardUrl: string) => void;
}

export const SERVER_CARD_SECTION_TITLE = "Server Card (SEP-2127)";
export const RUN_HOSTING_CHECKS_LABEL = "Run hosting checks";

const SectionHeading = Title.withProps({
  // Same level and size as the modal's other section headings.
  order: 3,
  size: "h5",
  variant: "section",
});

const HeaderRow = Group.withProps({ justify: "space-between", wrap: "nowrap" });

const HeaderActions = Group.withProps({ gap: "xs", wrap: "nowrap" });

const SectionAction = Button.withProps({ variant: "light", size: "xs" });

const FieldLabel = Text.withProps({ size: "sm", fw: 600 });

const ValueText = Text.withProps({ size: "sm" });

// `wrapAnywhere` lets an unbroken value (a long ETag or URL) wrap inside the
// modal instead of running past its edge (#3395).
const MetaText = Text.withProps({
  size: "xs",
  c: "dimmed",
  variant: "wrapAnywhere",
});

const FieldGrid = SimpleGrid.withProps({ cols: 2, spacing: "xs" });

const FieldStack = Stack.withProps({ gap: 2 });

const EntryRow = Group.withProps({ gap: "xs", wrap: "wrap" });

const TrustBadge = Badge.withProps({ variant: "light", size: "sm" });

const ViewToggle = Button.withProps({ variant: "subtle", size: "compact-xs" });

const DifferenceTable = Table.withProps({
  withTableBorder: true,
  verticalSpacing: "xs",
  fz: "sm",
});

// Underlined: inside a sentence, color alone does not mark it as a link.
const LearnMoreLink = Anchor.withProps({
  target: "_blank",
  size: "xs",
  underline: "always",
});

const MatchText = Text.withProps({ size: "sm", c: "green" });

const WarningText = Text.withProps({
  size: "sm",
  c: "var(--inspector-warning-text)",
});

const ErrorText = Text.withProps({ size: "sm", c: "red" });

/** The card's own URL, for actions that need one; inline cards have none. */
function hostingChecksTarget(
  state: ServerCardDocumentState,
): string | undefined {
  if (state.status === "idle") return undefined;
  if (state.lookup.kind === "saved-inline") {
    return state.status === "found" ? state.cardUrl : undefined;
  }
  return state.status === "found"
    ? (state.cardUrl ?? state.lookup.url)
    : state.lookup.url;
}

function ExtensionsInfoRow({ entry }: { entry: ExtensionsInfoEntry }) {
  const [open, setOpen] = useState(false);
  const toggle = () => setOpen((value) => !value);
  return (
    <FieldStack data-testid="server-card-extensions-entry">
      <EntryRow>
        <ValueText>{entry.key}</ValueText>
        <TrustBadge color={entry.trust.trusted ? "green" : "gray"}>
          {entry.trust.trusted ? "Trusted" : "Untrusted"}
        </TrustBadge>
        <ViewToggle onClick={toggle} aria-expanded={open}>
          {open ? "Hide" : "View"}
        </ViewToggle>
      </EntryRow>
      {!entry.trust.trusted && (
        <MetaText>
          {UNTRUSTED_REASON_LABELS[entry.trust.reason]}. Its values won't be
          used.
        </MetaText>
      )}
      <Collapse in={open}>
        <ContentViewer
          block={{ type: "text", text: JSON.stringify(entry.value, null, 2) }}
          copyable
          jsonLabel={`${entry.key} extensions info JSON`}
        />
      </Collapse>
    </FieldStack>
  );
}

function FoundCard({ found }: { found: FoundServerCard }) {
  const [jsonOpen, setJsonOpen] = useState(false);
  const toggleJson = () => setJsonOpen((value) => !value);
  const now = useTickingClock(found.fetchedAt);
  const { card, reconciliation } = found;
  const notReported = describeNotReported(reconciliation.notReported);
  const differences = reconciliation.differences;
  return (
    <Stack gap="sm">
      <FieldGrid>
        <FieldLabel>Source</FieldLabel>
        <FieldStack>
          <ValueText>{found.cardUrl ?? found.lookup.url}</ValueText>
          <MetaText>{describeLookup(found.lookup)}</MetaText>
          <MetaText>{describeProvenance(found, now)}</MetaText>
        </FieldStack>

        <FieldLabel>Name</FieldLabel>
        <ValueText>{card.name}</ValueText>

        {card.title !== undefined && (
          <>
            <FieldLabel>Title</FieldLabel>
            <ValueText>{card.title}</ValueText>
          </>
        )}

        <FieldLabel>Version</FieldLabel>
        <ValueText>{card.version}</ValueText>

        <FieldLabel>Description</FieldLabel>
        <ValueText>{card.description}</ValueText>

        <FieldLabel>Remotes</FieldLabel>
        <FieldStack>
          {(card.remotes ?? []).length === 0 ? (
            <ValueText>—</ValueText>
          ) : (
            (card.remotes ?? []).map((remote) => (
              <FieldStack key={`${remote.type} ${remote.url}`}>
                <ValueText>
                  {remote.type} <Code>{remote.url}</Code>
                </ValueText>
                {remote.supportedProtocolVersions !== undefined && (
                  <MetaText>
                    protocol versions:{" "}
                    {remote.supportedProtocolVersions.join(", ")}
                  </MetaText>
                )}
              </FieldStack>
            ))
          )}
        </FieldStack>

        {found.extensionsInfo.length > 0 && (
          <>
            <FieldLabel>Extensions info</FieldLabel>
            <Stack gap="xs">
              {found.extensionsInfo.map((entry) => (
                <ExtensionsInfoRow
                  key={`${entry.remoteUrl} ${entry.key}`}
                  entry={entry}
                />
              ))}
            </Stack>
          </>
        )}
      </FieldGrid>

      {differences.length === 0 ? (
        <MatchText data-testid="server-card-match">
          ✓ {describeDifferenceCount(0)}
        </MatchText>
      ) : (
        <Stack gap="xs">
          <WarningText data-testid="server-card-differences">
            ⚠ {describeDifferenceCount(differences.length)}:
          </WarningText>
          <DifferenceTable>
            <Table.Thead>
              <Table.Tr>
                <Table.Th>Field</Table.Th>
                <Table.Th>Card says</Table.Th>
                <Table.Th>Server says (live)</Table.Th>
              </Table.Tr>
            </Table.Thead>
            <Table.Tbody>
              {differences.map((difference) => (
                <Table.Tr key={difference.field}>
                  <Table.Td>
                    {DIFFERENCE_FIELD_LABELS[difference.field]}
                  </Table.Td>
                  <Table.Td>{difference.cardValue}</Table.Td>
                  <Table.Td>{difference.liveValue}</Table.Td>
                </Table.Tr>
              ))}
            </Table.Tbody>
          </DifferenceTable>
        </Stack>
      )}
      {notReported !== undefined && <MetaText>{notReported}</MetaText>}

      <Group>
        <ViewToggle onClick={toggleJson} aria-expanded={jsonOpen}>
          {jsonOpen ? "▾ Card JSON" : "▸ Card JSON"}
        </ViewToggle>
      </Group>
      <Collapse in={jsonOpen}>
        <ContentViewer
          block={{ type: "text", text: JSON.stringify(card, null, 2) }}
          copyable
          jsonLabel="Server Card JSON"
        />
      </Collapse>
    </Stack>
  );
}

function SectionBody({
  state,
  hasChecks,
}: {
  state: ServerCardDocumentState;
  hasChecks: boolean;
}) {
  switch (state.status) {
    case "idle":
    case "loading":
      return <MetaText>Loading Server Card…</MetaText>;
    case "none":
      return (
        <FieldStack data-testid="server-card-none">
          <ValueText>
            {describeNoCard(state.lookup, state.httpStatus)}
          </ValueText>
          <MetaText>
            A card is optional.{" "}
            <LearnMoreLink href={SERVER_CARD_SPEC_URL}>
              Learn more ↗
            </LearnMoreLink>
          </MetaText>
        </FieldStack>
      );
    case "error":
      return (
        <FieldStack data-testid="server-card-error">
          <ErrorText>{state.message}</ErrorText>
          <MetaText>
            {hasChecks
              ? `${RUN_HOSTING_CHECKS_LABEL} for the details.`
              : `Looked up at ${state.lookup.url}.`}
          </MetaText>
        </FieldStack>
      );
    case "found":
      return <FoundCard found={state} />;
  }
}

export function ServerCardSection({
  state,
  onRefresh,
  onRunHostingChecks,
}: ServerCardSectionProps) {
  const checksTarget = hostingChecksTarget(state);
  const runChecks =
    onRunHostingChecks !== undefined && checksTarget !== undefined
      ? () => onRunHostingChecks(checksTarget)
      : undefined;
  return (
    <Stack gap="xs" data-testid="server-card-section">
      <HeaderRow>
        <SectionHeading>{SERVER_CARD_SECTION_TITLE}</SectionHeading>
        <HeaderActions>
          {runChecks && (
            <SectionAction onClick={runChecks}>
              {RUN_HOSTING_CHECKS_LABEL}
            </SectionAction>
          )}
          {onRefresh && (
            <SectionAction
              onClick={onRefresh}
              loading={state.status === "loading"}
            >
              Refresh
            </SectionAction>
          )}
        </HeaderActions>
      </HeaderRow>
      <SectionBody state={state} hasChecks={runChecks !== undefined} />
    </Stack>
  );
}
