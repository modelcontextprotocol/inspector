/**
 * Body of the Server Card import dialog (#3367), one step at a time:
 * 1. where is the card (a card URL, an MCP server URL, or a domain);
 * 2. for a domain, which of its AI Catalog's cards, each row showing where
 *    the listing came from and where traffic would go;
 * 3. configure the chosen remote's variables and headers, review exactly
 *    what will be saved, and add it.
 *
 * Dumb: the step and everything in it come from `useServerCardImport`. Step
 * 3 reuses the registry import panel's validation list and launch preview, so
 * both imports describe what they save the same way.
 */

import type { FormEvent } from "react";
import {
  Accordion,
  Alert,
  Anchor,
  Badge,
  Button,
  Code,
  Divider,
  Group,
  Loader,
  Radio,
  Stack,
  Text,
  TextInput,
  Title,
} from "@mantine/core";
import type { CatalogRow } from "@inspector/core/extension/server-card/importCard.js";
import type {
  CardImportCatalog,
  CardImportConfigure,
  CardImportError,
  CardImportStep,
} from "../../../hooks/useServerCardImport";
import { ClearButton } from "../../elements/ClearButton/ClearButton";
import {
  LaunchPreviewBlock,
  ValidationResults,
} from "../ImportServerJsonPanel/ImportServerJsonPanel";
import { RemoteInputFields } from "../RemoteInputFields/RemoteInputFields";

export interface ImportServerCardPanelProps {
  input: string;
  view: CardImportStep;
  canRetry: boolean;
  submitError?: string;
  onInputChange: (value: string) => void;
  onFetch: () => void;
  onRetry: () => void;
  onBack: () => void;
  onSelectRow: (identifier: string) => void;
  onContinue: () => void;
  onSelectRemote: (index: number) => void;
  onRemoteInputChange: (key: string, value: string) => void;
  onServerNameChange: (name: string) => void;
  onAddServer: () => void;
  /**
   * Opens the hosting checks for what step 1 holds. The "Check a Server
   * Card…" link renders only when this is provided (#3369 wires it).
   */
  onCheckCard?: (target: string) => void;
}

const BodyStack = Stack.withProps({ gap: "md" });

const HintText = Text.withProps({ size: "sm", c: "dimmed" });

const TargetRow = Group.withProps({
  gap: "xs",
  align: "flex-end",
  wrap: "nowrap",
});

const TargetInput = TextInput.withProps({
  label: "Card URL, MCP server URL, or domain",
  placeholder: "https://example.com/mcp",
  flex: 1,
});

const StepHeader = Group.withProps({
  justify: "space-between",
  align: "center",
  wrap: "nowrap",
});

const HeaderStart = Group.withProps({ gap: "xs", wrap: "nowrap", miw: 0 });

const HeaderText = Text.withProps({ size: "sm", fw: 500, truncate: "end" });

// `flex: "none"` keeps the button at its own width: in the nowrap header a
// long card name would otherwise shrink it to "← Bac" (#3395).
const BackButton = Button.withProps({
  variant: "subtle",
  size: "xs",
  flex: "none",
});

const SmallButton = Button.withProps({ variant: "default", size: "xs" });

const FooterRow = Group.withProps({ justify: "flex-end" });

const RowList = Stack.withProps({ gap: "sm" });

const RowTitle = Group.withProps({ gap: "xs", wrap: "nowrap" });

const RowName = Text.withProps({ size: "sm", fw: 500 });

const CheckCardLink = Anchor.withProps({
  component: "button",
  type: "button",
  size: "sm",
});

const RowVersion = Text.withProps({ size: "sm", c: "dimmed" });

const RowMeta = Stack.withProps({ gap: 2 });

const RowLine = Text.withProps({ size: "sm", c: "dimmed" });

const RowError = Text.withProps({ size: "sm", c: "red" });

const OtherDomainBadge = Badge.withProps({
  color: "orange",
  variant: "status",
});

const ErrorAlert = Alert.withProps({ color: "red", variant: "light" });

const ErrorDetails = Stack.withProps({ gap: 2 });

const ErrorDetail = Text.withProps({ size: "sm", ff: "monospace" });

const LoadingRow = Group.withProps({ gap: "sm" });

const CardContents = Code.withProps({ block: true });

const DefaultNameInput = TextInput.withProps({
  label: "From the card",
  description: "The id derived from the card's name.",
  readOnly: true,
});

const OverrideNameInput = TextInput.withProps({
  label: "Override",
  description: "Optional. Used instead of the name above.",
  rightSectionPointerEvents: "auto",
});

interface TargetStepProps {
  input: string;
  onInputChange: (value: string) => void;
  onFetch: () => void;
  onCheckCard?: (target: string) => void;
}

function TargetStep({
  input,
  onInputChange,
  onFetch,
  onCheckCard,
}: TargetStepProps) {
  const submit = (event: FormEvent) => {
    event.preventDefault();
    onFetch();
  };
  return (
    <form onSubmit={submit}>
      <BodyStack>
        <TargetRow>
          <TargetInput
            data-autofocus
            value={input}
            onChange={(e) => onInputChange(e.currentTarget.value)}
          />
          <Button type="submit" disabled={input.trim() === ""}>
            Fetch
          </Button>
        </TargetRow>
        <HintText>
          A domain is looked up at /.well-known/ai-catalog.json. An MCP server
          URL is looked up at &lt;url&gt;/server-card.
        </HintText>
        <HintText>
          Have the JSON already? Paste it in Import from registry config.
        </HintText>
        {onCheckCard && (
          <CheckCardLink onClick={() => onCheckCard(input)}>
            Check a Server Card…
          </CheckCardLink>
        )}
      </BodyStack>
    </form>
  );
}

interface CatalogRowLabelProps {
  row: CatalogRow;
}

function formatListing(row: CatalogRow): string {
  return `Listed by ${row.listedBy} · Hosted by ${row.hostedBy ?? "—"}`;
}

/** One catalog entry: title, version, description, and where it lives. */
function CatalogRowLabel({ row }: CatalogRowLabelProps) {
  return (
    <RowMeta>
      <RowTitle>
        <RowName>{row.title}</RowName>
        <RowVersion>{row.version ?? "—"}</RowVersion>
      </RowTitle>
      {row.description && <RowLine>{row.description}</RowLine>}
      {row.error && <RowError>{`✗ ${row.error}`}</RowError>}
      <RowTitle>
        <RowLine>{formatListing(row)}</RowLine>
        {row.otherDomain && <OtherDomainBadge>Other domain</OtherDomainBadge>}
      </RowTitle>
    </RowMeta>
  );
}

interface CatalogStepProps {
  catalog: CardImportCatalog;
  onBack: () => void;
  onRetry: () => void;
  onSelectRow: (identifier: string) => void;
  onContinue: () => void;
}

function formatCatalogHeader(catalog: CardImportCatalog): string {
  const count = catalog.rows.length;
  return `${catalog.domain} · AI Catalog · ${count} Server Card${count === 1 ? "" : "s"}`;
}

function CatalogStep({
  catalog,
  onBack,
  onRetry,
  onSelectRow,
  onContinue,
}: CatalogStepProps) {
  const selected = catalog.rows.find(
    (row) => row.identifier === catalog.selectedIdentifier,
  );
  return (
    <BodyStack>
      <StepHeader>
        <HeaderStart>
          <BackButton onClick={onBack}>← Back</BackButton>
          <HeaderText>{formatCatalogHeader(catalog)}</HeaderText>
        </HeaderStart>
        <SmallButton onClick={onRetry}>Refresh</SmallButton>
      </StepHeader>
      <Radio.Group
        aria-label="Server Cards in the catalog"
        value={catalog.selectedIdentifier ?? null}
        onChange={onSelectRow}
      >
        <RowList>
          {catalog.rows.map((row) => (
            <Radio
              key={row.identifier}
              value={row.identifier}
              disabled={row.found === undefined}
              label={<CatalogRowLabel row={row} />}
            />
          ))}
        </RowList>
      </Radio.Group>
      <HintText>
        Nothing connects from here: Continue only opens the next step.
      </HintText>
      <FooterRow>
        <Button onClick={onContinue} disabled={selected?.found === undefined}>
          Continue →
        </Button>
      </FooterRow>
    </BodyStack>
  );
}

interface ConfigureStepProps {
  configure: CardImportConfigure;
  submitError?: string;
  onBack: () => void;
  onSelectRemote: (index: number) => void;
  onRemoteInputChange: (key: string, value: string) => void;
  onServerNameChange: (name: string) => void;
  onAddServer: () => void;
}

function formatConfigureHeader(configure: CardImportConfigure): string {
  return `${configure.title} · ${configure.sourceLabel}`;
}

function ConfigureStep({
  configure,
  submitError,
  onBack,
  onSelectRemote,
  onRemoteInputChange,
  onServerNameChange,
  onAddServer,
}: ConfigureStepProps) {
  const { remoteInputs } = configure;
  const hasInputs =
    remoteInputs.fields.length > 0 ||
    remoteInputs.fixedVariables.length > 0 ||
    remoteInputs.fixedHeaders.length > 0;
  return (
    <BodyStack>
      <HeaderStart>
        <BackButton onClick={onBack}>← Back</BackButton>
        <HeaderText>{formatConfigureHeader(configure)}</HeaderText>
      </HeaderStart>

      {/* Accordion stays inline: a compound, `multiple`-discriminated generic,
          so `.withProps()` loses its JSX call signature. */}
      <Accordion variant="separated">
        <Accordion.Item value="card-contents">
          <Accordion.Control>Card Contents</Accordion.Control>
          <Accordion.Panel>
            <CardContents>{configure.cardJson}</CardContents>
          </Accordion.Panel>
        </Accordion.Item>
      </Accordion>
      <ValidationResults validation={configure.validation} />

      {configure.remotes.length > 1 && (
        <>
          <Divider />
          <Title order={5}>Remote Selection:</Title>
          <Radio.Group
            value={String(configure.selectedRemoteIndex)}
            onChange={(value) => onSelectRemote(Number(value))}
          >
            <RowList>
              {configure.remotes.map((label, index) => (
                <Radio key={label} value={String(index)} label={label} />
              ))}
            </RowList>
          </Radio.Group>
        </>
      )}

      {hasInputs && (
        <>
          <Divider />
          <RemoteInputFields {...remoteInputs} onChange={onRemoteInputChange} />
        </>
      )}

      <Divider />
      <LaunchPreviewBlock preview={configure.launchPreview} />

      {/* Accordion stays inline, as above. */}
      <Accordion variant="separated" defaultValue="server-name">
        <Accordion.Item value="server-name">
          <Accordion.Control>Server Name</Accordion.Control>
          <Accordion.Panel>
            <Stack gap="sm">
              <DefaultNameInput value={configure.defaultServerName} />
              <OverrideNameInput
                value={configure.nameOverride}
                onChange={(e) => onServerNameChange(e.currentTarget.value)}
                rightSection={
                  configure.nameOverride ? (
                    <ClearButton onClick={() => onServerNameChange("")} />
                  ) : null
                }
              />
            </Stack>
          </Accordion.Panel>
        </Accordion.Item>
      </Accordion>

      {submitError && <ErrorAlert>{submitError}</ErrorAlert>}
      <FooterRow>
        <Button onClick={onAddServer} disabled={!configure.canAdd}>
          Add Server
        </Button>
      </FooterRow>
    </BodyStack>
  );
}

interface ErrorStateProps {
  error: CardImportError;
  canRetry: boolean;
  onBack: () => void;
  onRetry: () => void;
}

function ErrorState({ error, canRetry, onBack, onRetry }: ErrorStateProps) {
  return (
    <BodyStack>
      <ErrorAlert title="Could not import">
        <Stack gap="xs">
          <Text size="sm">{error.message}</Text>
          {error.details.length > 0 && (
            <ErrorDetails>
              {error.details.map((detail) => (
                <ErrorDetail key={detail}>{detail}</ErrorDetail>
              ))}
            </ErrorDetails>
          )}
        </Stack>
      </ErrorAlert>
      <FooterRow>
        <SmallButton onClick={onBack}>Back</SmallButton>
        {canRetry && <SmallButton onClick={onRetry}>Retry</SmallButton>}
      </FooterRow>
    </BodyStack>
  );
}

export function ImportServerCardPanel({
  input,
  view,
  canRetry,
  submitError,
  onInputChange,
  onFetch,
  onRetry,
  onBack,
  onSelectRow,
  onContinue,
  onSelectRemote,
  onRemoteInputChange,
  onServerNameChange,
  onAddServer,
  onCheckCard,
}: ImportServerCardPanelProps) {
  switch (view.step) {
    case "target":
      return (
        <TargetStep
          input={input}
          onInputChange={onInputChange}
          onFetch={onFetch}
          onCheckCard={onCheckCard}
        />
      );
    case "loading":
      return (
        <LoadingRow role="status">
          <Loader size="sm" />
          <Text size="sm">{view.message}</Text>
        </LoadingRow>
      );
    case "catalog":
      return (
        <CatalogStep
          catalog={view.catalog}
          onBack={onBack}
          onRetry={onRetry}
          onSelectRow={onSelectRow}
          onContinue={onContinue}
        />
      );
    case "configure":
      return (
        <ConfigureStep
          configure={view.configure}
          submitError={submitError}
          onBack={onBack}
          onSelectRemote={onSelectRemote}
          onRemoteInputChange={onRemoteInputChange}
          onServerNameChange={onServerNameChange}
          onAddServer={onAddServer}
        />
      );
    case "error":
      return (
        <ErrorState
          error={view.error}
          canRetry={canRetry}
          onBack={onBack}
          onRetry={onRetry}
        />
      );
  }
}
