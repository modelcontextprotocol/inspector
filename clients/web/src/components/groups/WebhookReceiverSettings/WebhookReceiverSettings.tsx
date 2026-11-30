import { useState } from "react";
import { Button, Group, Paper, Stack, Text, TextInput } from "@mantine/core";
import { useValueChange } from "../../../hooks/useValueChange";

export interface WebhookReceiverSettingsProps {
  /** The callback URL the backend's receiver is reached at now. */
  url: string;
  /** The configured URL a reset returns to (flag, env var, or the bind). */
  defaultUrl?: string;
  /**
   * Re-point the receiver: a public base address, or `null` to restore the
   * default. Rejects with the backend's reason on a refused value.
   */
  onChange: (address: string | null) => Promise<void>;
}

const SectionPaper = Paper.withProps({
  withBorder: true,
  p: "md",
});

const SectionStack = Stack.withProps({
  gap: "xs",
});

const SectionTitle = Text.withProps({
  size: "sm",
  fw: 600,
});

const HintText = Text.withProps({
  size: "sm",
  c: "dimmed",
});

const CurrentText = Text.withProps({
  size: "xs",
  c: "var(--inspector-text-secondary)",
  truncate: "end",
});

const ActionRow = Group.withProps({
  gap: "xs",
  justify: "flex-end",
});

const ApplyButton = Button.withProps({
  size: "compact-sm",
});

const ResetButton = Button.withProps({
  size: "compact-sm",
  variant: "subtle",
});

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/**
 * The Events webhook receiver's public address (#3064): the URL a tunnel or
 * reverse proxy exposes the Inspector's receiver at. A deployment property,
 * not a connection one, so it lives in Client Settings rather than a
 * server's — and it is held by the backend for the life of the process, so a
 * user who starts a tunnel mid-session re-points the receiver here without a
 * restart. It is deliberately not written to `client.json`: a tunnel's
 * address rarely survives a restart, and a stale one saved there would
 * outrank the `--webhook-public-address` flag on the next launch.
 */
export function WebhookReceiverSettings({
  url,
  defaultUrl,
  onChange,
}: WebhookReceiverSettingsProps) {
  const [draft, setDraft] = useState(url);
  const [error, setError] = useState<string>();
  const [saving, setSaving] = useState(false);
  // The backend's value moved (a save here, or another tab): show it.
  useValueChange(url, (next) => {
    setDraft(next);
    setError(undefined);
  });

  // Owns its failures: a refusal is shown under the field.
  const submit = async (address: string | null): Promise<void> => {
    setSaving(true);
    setError(undefined);
    try {
      await onChange(address);
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setSaving(false);
    }
  };

  return (
    <SectionPaper>
      <SectionStack>
        <SectionTitle>Webhook receiver (Events)</SectionTitle>
        <HintText>
          The public address MCP servers deliver webhook events to: a tunnel or
          reverse proxy you run that forwards to this Inspector. Held until the
          Inspector restarts.
        </HintText>
        <TextInput
          label="Public address"
          placeholder="https://your-tunnel.example.com"
          value={draft}
          error={error}
          onChange={(event) => setDraft(event.currentTarget.value)}
        />
        <CurrentText title={url}>Receiving at {url}</CurrentText>
        <ActionRow>
          {defaultUrl !== undefined && (
            <ResetButton
              disabled={saving || url === defaultUrl}
              // void: `submit` catches and shows its own failure.
              onClick={() => void submit(null)}
            >
              Reset
            </ResetButton>
          )}
          <ApplyButton
            disabled={saving || draft.trim() === "" || draft === url}
            // void: `submit` catches and shows its own failure.
            onClick={() => void submit(draft)}
          >
            Apply
          </ApplyButton>
        </ActionRow>
      </SectionStack>
    </SectionPaper>
  );
}
