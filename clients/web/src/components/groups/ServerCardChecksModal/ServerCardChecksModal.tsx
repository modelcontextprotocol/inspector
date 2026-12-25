/**
 * The Server Card hosting-checks modal (#3369): the per-check report
 * `core/extension/server-card/checks.ts` produces, grouped as the spec's
 * Surface 3 lays it out, with a Re-run action.
 *
 * Everything below the target is one accordion (#3398): the checks in a pleat
 * whose header carries the pass/warn/fail summary, open on arrival, then one
 * pleat per catalog entry and the requests the run made, both closed.
 *
 * Presentational: it renders a {@link HostingChecksState} and reports clicks.
 * The run itself lives in a `HostingChecksStore` the caller owns and reads
 * with `useServerCardChecks`, so the report survives the modal closing and a
 * stale run can never paint over a newer one.
 */

import {
  Accordion,
  Alert,
  Badge,
  Button,
  CloseButton,
  Code,
  getDefaultZIndex,
  Group,
  Loader,
  Modal,
  ScrollArea,
  Stack,
  Table,
  Text,
} from "@mantine/core";
import {
  formatHostingCheckSummary,
  HOSTING_CHECK_GROUP_TITLES,
  type HostingCheck,
  type HostingCheckGroup,
  type HostingCheckReport,
  type HostingCheckRequest,
  type HostingCheckSummary,
  type HostingCheckStatus,
} from "@inspector/core/extension/server-card/checks.js";
import type { HostingChecksState } from "@inspector/core/extension/server-card/checksStore.js";

// Opened from inside other modals (Connection Info, the import flow), so it
// stacks one layer above them: both share Mantine's default modal z-index,
// and a tie left this report behind the modal that opened it.
const AppModalLg = Modal.Root.withProps({
  size: "xl",
  centered: true,
  scrollAreaComponent: ScrollArea.Autosize,
  zIndex: getDefaultZIndex("modal") + 1,
});

const ModalHeaderRow = Group.withProps({
  justify: "space-between",
  wrap: "nowrap",
  w: "100%",
});

const TargetRow = Group.withProps({
  justify: "space-between",
  wrap: "nowrap",
  gap: "sm",
});

const TargetUrl = Code.withProps({ fz: "sm" });

const RerunButton = Button.withProps({ variant: "light", size: "xs" });

const PleatLabel = Group.withProps({ gap: "xs", wrap: "nowrap" });

const PleatMeta = Text.withProps({ size: "sm", c: "dimmed" });

const GroupTitle = Text.withProps({ size: "sm", fw: 600 });

const ChecksTable = Table.withProps({
  verticalSpacing: 4,
  withRowBorders: false,
  layout: "fixed",
});

const StatusCell = Table.Td.withProps({ w: 80 });

const LabelCell = Table.Td.withProps({ w: 150, fz: "sm" });

const DetailCell = Table.Td.withProps({ fz: "sm" });

// `wrapAnywhere`: a detail can be one unbroken token (an ETag, a URL), which
// would otherwise run past the modal's edge.
const DetailText = Text.withProps({
  size: "sm",
  variant: "wrapAnywhere",
});

const StatusBadge = Badge.withProps({
  size: "sm",
  variant: "light",
  fullWidth: true,
});

const RunningRow = Group.withProps({ gap: "sm" });

const MutedText = Text.withProps({ size: "sm", c: "dimmed" });

const RequestText = Text.withProps({ size: "xs", ff: "monospace" });

/** Mantine colour name and label for each grade. */
const STATUS_BADGE: Readonly<
  Record<HostingCheckStatus, { color: string; label: string }>
> = {
  pass: { color: "green", label: "Pass" },
  warn: { color: "yellow", label: "Warn" },
  fail: { color: "red", label: "Fail" },
  skip: { color: "gray", label: "Skip" },
};

/** `checks` in display order, one entry per non-empty group. */
function groupChecks(
  checks: readonly HostingCheck[],
): [HostingCheckGroup, HostingCheck[]][] {
  const order = Object.keys(HOSTING_CHECK_GROUP_TITLES) as HostingCheckGroup[];
  return order
    .map((group): [HostingCheckGroup, HostingCheck[]] => [
      group,
      checks.filter((c) => c.group === group),
    ])
    .filter(([, rows]) => rows.length > 0);
}

/** One request as the Requests list shows it. */
function requestLine(request: HostingCheckRequest): string {
  const outcome =
    request.status !== undefined
      ? String(request.status)
      : `no answer (${request.error ?? "unknown error"})`;
  return `${request.method} ${request.url} → ${outcome} · ${request.purpose}`;
}

function ChecksGroups({ checks }: { checks: readonly HostingCheck[] }) {
  return (
    <Stack gap="sm">
      {groupChecks(checks).map(([group, rows]) => (
        <Stack key={group} gap={2}>
          <GroupTitle>{HOSTING_CHECK_GROUP_TITLES[group]}</GroupTitle>
          <ChecksTable aria-label={HOSTING_CHECK_GROUP_TITLES[group]}>
            <Table.Tbody>
              {rows.map((row) => (
                <Table.Tr key={`${row.group}/${row.id}`}>
                  <StatusCell>
                    <StatusBadge color={STATUS_BADGE[row.status].color}>
                      {STATUS_BADGE[row.status].label}
                    </StatusBadge>
                  </StatusCell>
                  <LabelCell>{row.label}</LabelCell>
                  <DetailCell>
                    <DetailText>{row.detail}</DetailText>
                  </DetailCell>
                </Table.Tr>
              ))}
            </Table.Tbody>
          </ChecksTable>
        </Stack>
      ))}
    </Stack>
  );
}

function RequestsList({
  requests,
}: {
  requests: readonly HostingCheckRequest[];
}) {
  return (
    <Stack gap={2}>
      {requests.map((request, index) => (
        <RequestText key={index}>{requestLine(request)}</RequestText>
      ))}
    </Stack>
  );
}

/** The title of a catalog entry's section. */
function entryTitle(entry: NonNullable<HostingCheckReport["entries"]>[number]) {
  const name =
    entry.displayName === undefined
      ? entry.identifier
      : `${entry.displayName} (${entry.identifier})`;
  const carriage = entry.carriage === "inline" ? "inline card" : "card URL";
  return `${name} · ${carriage} · ${formatHostingCheckSummary(entry.report.summary)}`;
}

/**
 * The grades of `checks` alone. A catalog run's `report.summary` also counts
 * its entries' checks, which sit in their own pleats, so the Checks pleat
 * summarises only the rows it shows.
 */
function summarizeShown(checks: readonly HostingCheck[]): HostingCheckSummary {
  const summary: HostingCheckSummary = { pass: 0, warn: 0, fail: 0, skip: 0 };
  for (const check of checks) summary[check.status] += 1;
  return summary;
}

/** A pleat header: its name, then a dimmed summary of what it holds. */
function PleatTitle({ title, meta }: { title: string; meta: string }) {
  return (
    <PleatLabel>
      <Text>{title}</Text>
      <PleatMeta>{meta}</PleatMeta>
    </PleatLabel>
  );
}

function Report({
  report,
  onRerun,
}: {
  report: HostingCheckReport;
  onRerun: () => void;
}) {
  return (
    <Stack gap="sm">
      <TargetRow>
        <TargetUrl>{report.url}</TargetUrl>
        <RerunButton onClick={onRerun}>Re-run</RerunButton>
      </TargetRow>
      {/* Inline, not a `.withProps()` subcomponent: `Accordion` is a compound
          generic whose `multiple` discriminant does not survive `withProps`. */}
      <Accordion multiple variant="separated" defaultValue={["checks"]}>
        <Accordion.Item value="checks">
          <Accordion.Control>
            <PleatTitle
              title="Checks"
              meta={formatHostingCheckSummary(summarizeShown(report.checks))}
            />
          </Accordion.Control>
          <Accordion.Panel>
            <ChecksGroups checks={report.checks} />
          </Accordion.Panel>
        </Accordion.Item>
        {(report.entries ?? []).map((entry) => (
          <Accordion.Item
            key={entry.identifier}
            value={`entry:${entry.identifier}`}
          >
            <Accordion.Control>{entryTitle(entry)}</Accordion.Control>
            <Accordion.Panel>
              <Stack gap="xs">
                <MutedText>{entry.report.url}</MutedText>
                <ChecksGroups checks={entry.report.checks} />
                {entry.report.requests.length > 0 && (
                  <RequestsList requests={entry.report.requests} />
                )}
              </Stack>
            </Accordion.Panel>
          </Accordion.Item>
        ))}
        <Accordion.Item value="requests">
          <Accordion.Control>
            <PleatTitle
              title="Requests"
              meta={`${report.requests.length} sent`}
            />
          </Accordion.Control>
          <Accordion.Panel>
            <RequestsList requests={report.requests} />
          </Accordion.Panel>
        </Accordion.Item>
      </Accordion>
    </Stack>
  );
}

function ChecksBody({
  state,
  onRerun,
}: {
  state: HostingChecksState;
  onRerun: () => void;
}) {
  switch (state.status) {
    case "idle":
      return <MutedText>No checks have run.</MutedText>;
    case "running":
      return (
        <RunningRow>
          <Loader size="sm" />
          <MutedText>Checking {state.target}…</MutedText>
        </RunningRow>
      );
    case "error":
      return (
        <Stack gap="sm">
          <Alert color="red" title="The checks could not run">
            {state.message}
          </Alert>
          <Group>
            <RerunButton onClick={onRerun}>Re-run</RerunButton>
          </Group>
        </Stack>
      );
    case "done":
      return <Report report={state.report} onRerun={onRerun} />;
  }
}

export interface ServerCardChecksModalProps {
  opened: boolean;
  state: HostingChecksState;
  onRerun: () => void;
  onClose: () => void;
}

export function ServerCardChecksModal({
  opened,
  state,
  onRerun,
  onClose,
}: ServerCardChecksModalProps) {
  return (
    // Compound Modal so the header stays put while the report scrolls, as in
    // ConnectionInfoModal (#1754).
    <AppModalLg opened={opened} onClose={onClose}>
      <Modal.Overlay />
      <Modal.Content>
        <Modal.Header>
          <ModalHeaderRow>
            <Modal.Title flex={1}>Server Card Hosting Checks</Modal.Title>
            <CloseButton aria-label="Close" onClick={onClose} />
          </ModalHeaderRow>
        </Modal.Header>
        <Modal.Body>
          <ChecksBody state={state} onRerun={onRerun} />
        </Modal.Body>
      </Modal.Content>
    </AppModalLg>
  );
}
