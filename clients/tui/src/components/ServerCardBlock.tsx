/**
 * The Server Card block of the TUI's Info tab (#3368): the connected server's
 * Server Card (SEP-2127), where it was looked up, its trust verdicts and its
 * differences from the live connection, matching the web Connection Info
 * section. The copy comes from `core/extension/server-card/display.ts`, so
 * the two clients say the same thing.
 *
 * A pure view over a `ServerCardDocumentState`; the Info tab's owner loads
 * the store. "No card offered" is neutral, as it is on the web.
 */

import { useEffect, useState } from "react";
import { Box } from "ink";
import { Text } from "./Text.js";
import {
  DIFFERENCE_FIELD_LABELS,
  describeDifferenceCount,
  describeLookup,
  describeNoCard,
  describeNotReported,
  describeProvenance,
} from "@inspector/core/extension/server-card/display.js";
import { UNTRUSTED_REASON_LABELS } from "@inspector/core/extension/server-card/extensionsInfo.js";
import type {
  FoundServerCard,
  ServerCardDocumentState,
} from "@inspector/core/extension/server-card/serverCardDocument.js";

interface ServerCardBlockProps {
  state: ServerCardDocumentState;
}

/** How often "fetched … ago" moves on. */
const AGE_TICK_MS = 1000;

/**
 * The wall clock, ticking while a card is shown. Seeded from the fetch time so
 * the first render is pure; the interval is the external system being
 * synchronized with.
 */
function useAgeClock(fetchedAt: number): number {
  const [now, setNow] = useState(fetchedAt);
  useEffect(() => {
    const id = setInterval(() => setNow(Date.now()), AGE_TICK_MS);
    return () => clearInterval(id);
  }, []);
  return Math.max(now, fetchedAt);
}

function FoundLines({ found }: { found: FoundServerCard }) {
  const now = useAgeClock(found.fetchedAt);
  const { card, reconciliation } = found;
  const notReported = describeNotReported(reconciliation.notReported);
  const differences = reconciliation.differences;
  return (
    <>
      <Text dimColor>Source: {found.cardUrl ?? found.lookup.url}</Text>
      <Text dimColor>
        {"  "}
        {describeLookup(found.lookup)}
      </Text>
      <Text dimColor>
        {"  "}
        {describeProvenance(found, now)}
      </Text>
      <Text dimColor>Name: {card.name}</Text>
      {card.title !== undefined && <Text dimColor>Title: {card.title}</Text>}
      <Text dimColor>Version: {card.version}</Text>
      {(card.remotes ?? []).map((remote) => (
        <Text key={`${remote.type} ${remote.url}`} dimColor>
          Remote: {remote.type} {remote.url}
          {remote.supportedProtocolVersions === undefined
            ? ""
            : ` (protocol versions: ${remote.supportedProtocolVersions.join(", ")})`}
        </Text>
      ))}
      {found.extensionsInfo.map((entry) => (
        <Text key={`${entry.remoteUrl} ${entry.key}`} dimColor>
          Extensions info: {entry.key}{" "}
          {entry.trust.trusted
            ? "[Trusted]"
            : `[Untrusted: ${UNTRUSTED_REASON_LABELS[entry.trust.reason]}]`}
        </Text>
      ))}
      <Box marginTop={1} flexDirection="column">
        {differences.length === 0 ? (
          <Text color="green">✓ {describeDifferenceCount(0)}</Text>
        ) : (
          <>
            <Text color="yellow">
              ⚠ {describeDifferenceCount(differences.length)}:
            </Text>
            {differences.map((difference) => (
              <Text key={difference.field}>
                {"  "}
                {DIFFERENCE_FIELD_LABELS[difference.field]}: card says{" "}
                {difference.cardValue}; server says {difference.liveValue}
              </Text>
            ))}
          </>
        )}
        {notReported !== undefined && <Text dimColor>{notReported}</Text>}
      </Box>
    </>
  );
}

function BlockBody({ state }: ServerCardBlockProps) {
  switch (state.status) {
    case "idle":
    case "loading":
      return <Text dimColor>Loading Server Card…</Text>;
    case "none":
      return (
        <>
          <Text dimColor>{describeNoCard(state.lookup, state.httpStatus)}</Text>
          <Text dimColor>A card is optional.</Text>
        </>
      );
    case "error":
      return (
        <>
          <Text color="red">{state.message}</Text>
          <Text dimColor>Looked up at {state.lookup.url}</Text>
        </>
      );
    case "found":
      return <FoundLines found={state} />;
  }
}

export function ServerCardBlock({ state }: ServerCardBlockProps) {
  return (
    <>
      <Box flexShrink={0} marginTop={2}>
        <Text bold>Server Card (SEP-2127)</Text>
      </Box>
      <Box flexShrink={0} marginTop={1} paddingLeft={2} flexDirection="column">
        <BlockBody state={state} />
      </Box>
    </>
  );
}
