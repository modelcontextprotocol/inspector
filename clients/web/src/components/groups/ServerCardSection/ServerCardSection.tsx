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
 * It renders no heading of its own: Connection Info titles it as one of its
 * accordion pleats with `SERVER_CARD_SECTION_TITLE`, and the actions sit in a
 * row at the top of the pleat's content.
 *
 * Layout (#3398): the answer a reader opens this for, whether the card agrees
 * with the live server, comes first; then the card's fields as a label/value
 * table whose narrow label column leaves the long values (URLs, the ETag,
 * remotes) most of the width; then the raw card JSON as a closed accordion
 * pleat, the same disclosure the import flow uses.
 *
 * **Run hosting checks** renders only when `onRunHostingChecks` is supplied:
 * the hosting-checks modal (#3369) is composed elsewhere, and this section
 * neither imports nor knows about it.
 */

import { useState, type ReactNode } from "react";
import {
  Accordion,
  Anchor,
  Badge,
  Button,
  Code,
  Collapse,
  Group,
  Stack,
  Table,
  Text,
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

// Plain "Server Card", without the "(SEP-2127)" the naming rule asks for on a
// first mention: as a pleat among Connection Info's sections the reference
// was noise (#3398).
export const SERVER_CARD_SECTION_TITLE = "Server Card";
export const RUN_HOSTING_CHECKS_LABEL = "Run hosting checks";

const ActionRow = Group.withProps({ gap: "xs" });

const SectionAction = Button.withProps({ variant: "light", size: "xs" });

// `wrapAnywhere` lets an unbroken value (a URL, a card name) wrap inside its
// cell instead of widening the table past the modal.
const ValueText = Text.withProps({ size: "sm", variant: "wrapAnywhere" });

// `wrapAnywhere` lets an unbroken value (a long ETag or URL) wrap inside the
// modal instead of running past its edge (#3395).
const MetaText = Text.withProps({
  size: "xs",
  c: "dimmed",
  variant: "wrapAnywhere",
});

// Label/value rows. `layout: "fixed"` holds the label column at `FieldLabel`'s
// width whatever the values hold, so a long URL wraps in the value column
// rather than squeezing the labels or the modal (#3398).
const FieldTable = Table.withProps({
  variant: "vertical",
  layout: "fixed",
  verticalSpacing: "xs",
  withRowBorders: false,
});

const FieldLabel = Table.Th.withProps({ w: 120, fz: "sm", fw: 600 });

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

interface FieldRowProps {
  label: string;
  children: ReactNode;
}

function FieldRow({ label, children }: FieldRowProps) {
  return (
    <Table.Tr>
      <FieldLabel>{label}</FieldLabel>
      <Table.Td>{children}</Table.Td>
    </Table.Tr>
  );
}

function Agreement({ found }: { found: FoundServerCard }) {
  const differences = found.reconciliation.differences;
  if (differences.length === 0) {
    return (
      <MatchText data-testid="server-card-match">
        ✓ {describeDifferenceCount(0)}
      </MatchText>
    );
  }
  return (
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
              <Table.Td>{DIFFERENCE_FIELD_LABELS[difference.field]}</Table.Td>
              <Table.Td>{difference.cardValue}</Table.Td>
              <Table.Td>{difference.liveValue}</Table.Td>
            </Table.Tr>
          ))}
        </Table.Tbody>
      </DifferenceTable>
    </Stack>
  );
}

function FoundCard({ found }: { found: FoundServerCard }) {
  const now = useTickingClock(found.fetchedAt);
  const { card, reconciliation } = found;
  const notReported = describeNotReported(reconciliation.notReported);
  const remotes = card.remotes ?? [];
  return (
    <Stack gap="sm">
      <Agreement found={found} />
      {notReported !== undefined && <MetaText>{notReported}</MetaText>}

      <FieldTable aria-label="Server Card fields">
        <Table.Tbody>
          <FieldRow label="Source">
            <FieldStack>
              <ValueText>{found.cardUrl ?? found.lookup.url}</ValueText>
              <MetaText>{describeLookup(found.lookup)}</MetaText>
              <MetaText>{describeProvenance(found, now)}</MetaText>
            </FieldStack>
          </FieldRow>
          <FieldRow label="Name">
            <ValueText>{card.name}</ValueText>
          </FieldRow>
          {card.title !== undefined && (
            <FieldRow label="Title">
              <ValueText>{card.title}</ValueText>
            </FieldRow>
          )}
          <FieldRow label="Version">
            <ValueText>{card.version}</ValueText>
          </FieldRow>
          <FieldRow label="Description">
            <ValueText>{card.description}</ValueText>
          </FieldRow>
          <FieldRow label="Remotes">
            <FieldStack>
              {remotes.length === 0 ? (
                <ValueText>—</ValueText>
              ) : (
                remotes.map((remote) => (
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
          </FieldRow>
          {found.extensionsInfo.length > 0 && (
            <FieldRow label="Extensions info">
              <Stack gap="xs">
                {found.extensionsInfo.map((entry) => (
                  <ExtensionsInfoRow
                    key={`${entry.remoteUrl} ${entry.key}`}
                    entry={entry}
                  />
                ))}
              </Stack>
            </FieldRow>
          )}
        </Table.Tbody>
      </FieldTable>

      {/* Accordion stays inline: a compound, `multiple`-discriminated generic,
          so `.withProps()` loses its JSX call signature. */}
      <Accordion variant="separated">
        <Accordion.Item value="card-json">
          <Accordion.Control>Card JSON</Accordion.Control>
          <Accordion.Panel>
            <ContentViewer
              block={{ type: "text", text: JSON.stringify(card, null, 2) }}
              copyable
              jsonLabel="Server Card JSON"
            />
          </Accordion.Panel>
        </Accordion.Item>
      </Accordion>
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
    <Stack gap="sm" data-testid="server-card-section">
      {(runChecks || onRefresh) && (
        <ActionRow>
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
        </ActionRow>
      )}
      <SectionBody state={state} hasChecks={runChecks !== undefined} />
    </Stack>
  );
}
