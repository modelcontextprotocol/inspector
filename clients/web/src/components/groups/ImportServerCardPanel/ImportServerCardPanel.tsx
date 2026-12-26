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
 *
 * Step 3 is one accordion, its pleats in the order a user works through them
 * (#3398): what the validation found, which remote, the values to fill in,
 * what will be saved, the server's name, and last the raw card for reference.
 * The working pleats start open; the name pleat starts closed but names the
 * server in its header, so a collapsed pleat still says what it holds.
 */

import { useState, type FormEvent } from "react";
import { RiArrowDownSLine, RiCheckLine } from "react-icons/ri";
import {
  Accordion,
  Alert,
  Anchor,
  Badge,
  Button,
  Divider,
  Group,
  Loader,
  Menu,
  Radio,
  Stack,
  Text,
  TextInput,
} from "@mantine/core";
import type { CatalogRow } from "@inspector/core/extension/server-card/importCard.js";
import type {
  CardImportCatalog,
  CardImportConfigure,
  CardImportError,
  CardImportStep,
} from "../../../hooks/useServerCardImport";
import {
  isActionableCardTarget,
  type CardTargetAction,
} from "../../../utils/cardTarget";
import { useValueChange } from "../../../hooks/useValueChange";
import { ContentViewer } from "../../elements/ContentViewer/ContentViewer";
import { ClearButton } from "../../elements/ClearButton/ClearButton";
import {
  formatValidationSummary,
  firstBlocker,
  remoteInputsTitle,
  withNamePleat,
} from "../../../utils/importPleats";
import {
  AddServerFooter,
  LaunchPreviewDetails,
  PleatTitle,
  ValidationList,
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
   * Opens the hosting checks for what step 1 holds. When provided (#3369
   * wires it), step 1's button becomes a Fetch / Check dropdown (#3398);
   * without it the button is a plain Fetch.
   */
  onCheckCard?: (target: string) => void;
  /**
   * Switches to the registry `server.json` import. When provided, step 1's
   * "Import from registry config" hint is a link (#3398).
   */
  onOpenRegistryImport?: () => void;
}

const BodyStack = Stack.withProps({ gap: "md" });

const HintText = Text.withProps({ size: "sm", c: "dimmed" });

const TargetRow = Group.withProps({
  gap: "xs",
  align: "flex-end",
  wrap: "nowrap",
});

const TargetInput = TextInput.withProps({ flex: 1 });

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

const PleatStack = Stack.withProps({ gap: "sm" });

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

type TargetAction = CardTargetAction;

const RegistryImportLink = Anchor.withProps({
  component: "button",
  type: "button",
  inherit: true,
});

const ACTION_LABELS: Record<TargetAction, string> = {
  fetch: "Fetch",
  check: "Check",
};

interface TargetPrompt {
  label: string;
  placeholder: string;
  hint: string;
}

// What the field asks for follows the selected action (#3400). Fetch finds
// a card behind an MCP server URL; Check takes any URL as the card itself,
// so asking it for a server URL would check the endpoint as though it were
// the card.
const TARGET_PROMPTS: Record<TargetAction, TargetPrompt> = {
  fetch: {
    label: "Card URL, MCP server URL, or domain",
    placeholder: "https://example.com/mcp",
    hint: "A domain is looked up at /.well-known/ai-catalog.json. An MCP server URL is looked up at <url>/server-card.",
  },
  check: {
    label: "Card URL, catalog URL, or domain",
    placeholder: "https://example.com/mcp/server-card",
    hint: "A domain is checked at /.well-known/ai-catalog.json. A URL is checked as the card or catalog it points to, so give the card's URL, not the MCP server's.",
  },
};

const SplitDivider = Divider.withProps({
  orientation: "vertical",
  color: "white",
});

// A fixed minimum width, so switching between Fetch and Check does not
// resize the input beside it.
const RunAction = Button.withProps({ type: "submit", miw: 84 });

const ActionChooser = Button.withProps({ type: "button", px: "xs" });

interface FetchCheckSplitButtonProps {
  action: TargetAction;
  disabled: boolean;
  onActionChange: (action: TargetAction) => void;
}

/**
 * Step 1's action as a split button (#3398). The main part is the form's
 * submit and runs the selected action, so Enter in the field runs it too.
 * The arrow, set off by a divider, opens a menu that chooses which action
 * that is.
 */
function FetchCheckSplitButton({
  action,
  disabled,
  onActionChange,
}: FetchCheckSplitButtonProps) {
  return (
    <Button.Group>
      <RunAction disabled={disabled}>{ACTION_LABELS[action]}</RunAction>
      <SplitDivider />
      {/* Stays inline: `Menu` is a compound, non-`factory()` component, so
          its `.withProps()` returns a props object rather than a component. */}
      <Menu position="bottom-end">
        <Menu.Target>
          {/* Never disabled: choosing an action needs no input, and input
              only Fetch accepts must not trap a user who selected Check. */}
          <ActionChooser aria-label="Choose action">
            <RiArrowDownSLine size={20} />
          </ActionChooser>
        </Menu.Target>
        <Menu.Dropdown>
          {(Object.keys(ACTION_LABELS) as TargetAction[]).map((option) => (
            <Menu.Item
              key={option}
              rightSection={
                option === action ? <RiCheckLine aria-hidden /> : null
              }
              // The check is decorative; `aria-current` tells a screen reader
              // which action is selected. Mantine fixes the item's role at
              // `menuitem`, so `menuitemradio` + `aria-checked` isn't available.
              aria-current={option === action ? "true" : undefined}
              onClick={() => onActionChange(option)}
            >
              {ACTION_LABELS[option]}
            </Menu.Item>
          ))}
        </Menu.Dropdown>
      </Menu>
    </Button.Group>
  );
}

interface TargetStepProps {
  input: string;
  onInputChange: (value: string) => void;
  onFetch: () => void;
  onCheckCard?: (target: string) => void;
  onOpenRegistryImport?: () => void;
}

function TargetStep({
  input,
  onInputChange,
  onFetch,
  onCheckCard,
  onOpenRegistryImport,
}: TargetStepProps) {
  const [action, setAction] = useState<TargetAction>("fetch");
  // Without onCheckCard there is no Check to select, so the step is Fetch.
  const effectiveAction: TargetAction = onCheckCard ? action : "fetch";
  const prompt = TARGET_PROMPTS[effectiveAction];
  // Enabled only for input the selected action would accept (#3398).
  const actionable = isActionableCardTarget(input, effectiveAction);
  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (!actionable) return;
    if (action === "check" && onCheckCard) onCheckCard(input);
    else onFetch();
  };
  return (
    <form onSubmit={submit}>
      <BodyStack>
        <TargetRow>
          <TargetInput
            data-autofocus
            label={prompt.label}
            placeholder={prompt.placeholder}
            value={input}
            onChange={(e) => onInputChange(e.currentTarget.value)}
          />
          {onCheckCard ? (
            <FetchCheckSplitButton
              action={action}
              disabled={!actionable}
              onActionChange={setAction}
            />
          ) : (
            <Button type="submit" disabled={!actionable}>
              Fetch
            </Button>
          )}
        </TargetRow>
        <HintText>{prompt.hint}</HintText>
        <HintText>
          Have the JSON already? Paste it in{" "}
          {onOpenRegistryImport ? (
            <RegistryImportLink onClick={onOpenRegistryImport}>
              Import from registry config
            </RegistryImportLink>
          ) : (
            "Import from registry config"
          )}
          .
        </HintText>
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

/** The pleats open on arrival: everything but the name and the raw card. */
const OPEN_PLEATS = ["validation", "remote", "inputs", "saved"];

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
  // When the server id is what blocks Add Server, its pleat opens so the
  // field that fixes it is in view (#3398).
  const [openPleats, setOpenPleats] = useState<string[]>(() =>
    withNamePleat(OPEN_PLEATS, configure.nameBlocked),
  );
  useValueChange(configure.nameBlocked, (blocked) =>
    setOpenPleats((open) => withNamePleat(open, blocked)),
  );
  const hasInputs =
    remoteInputs.fields.length > 0 ||
    remoteInputs.fixedVariables.length > 0 ||
    remoteInputs.fixedHeaders.length > 0;
  // Trimmed as saving trims it: a whitespace-only override falls back to the
  // card's name, so the header names the server that Add Server will save.
  const serverName =
    configure.nameOverride.trim() || configure.defaultServerName;
  return (
    <BodyStack>
      <HeaderStart>
        <BackButton onClick={onBack}>← Back</BackButton>
        <HeaderText>{formatConfigureHeader(configure)}</HeaderText>
      </HeaderStart>

      {/* Accordion stays inline: a compound, `multiple`-discriminated generic,
          so `.withProps()` loses its JSX call signature. */}
      <Accordion
        multiple
        variant="separated"
        value={openPleats}
        onChange={setOpenPleats}
      >
        <Accordion.Item value="validation">
          <Accordion.Control>
            <PleatTitle
              title="Validation"
              meta={formatValidationSummary(configure.validation)}
            />
          </Accordion.Control>
          <Accordion.Panel>
            <ValidationList validation={configure.validation} />
          </Accordion.Panel>
        </Accordion.Item>

        {configure.remotes.length > 1 && (
          <Accordion.Item value="remote">
            <Accordion.Control>
              <PleatTitle
                title="Remote"
                meta={`${configure.remotes.length} offered`}
              />
            </Accordion.Control>
            <Accordion.Panel>
              <Radio.Group
                aria-label="Remote"
                value={String(configure.selectedRemoteIndex)}
                onChange={(value) => onSelectRemote(Number(value))}
              >
                <RowList>
                  {configure.remotes.map((label, index) => (
                    <Radio key={label} value={String(index)} label={label} />
                  ))}
                </RowList>
              </Radio.Group>
            </Accordion.Panel>
          </Accordion.Item>
        )}

        {hasInputs && (
          <Accordion.Item value="inputs">
            <Accordion.Control>
              <PleatTitle title={remoteInputsTitle(configure.remoteInputs)} />
            </Accordion.Control>
            <Accordion.Panel>
              <RemoteInputFields
                {...remoteInputs}
                onChange={onRemoteInputChange}
              />
            </Accordion.Panel>
          </Accordion.Item>
        )}

        <Accordion.Item value="saved">
          <Accordion.Control>
            <PleatTitle title="What will be saved" />
          </Accordion.Control>
          <Accordion.Panel>
            <PleatStack>
              <LaunchPreviewDetails preview={configure.launchPreview} />
            </PleatStack>
          </Accordion.Panel>
        </Accordion.Item>

        <Accordion.Item value="server-name">
          <Accordion.Control>
            <PleatTitle title="Server name" meta={serverName} />
          </Accordion.Control>
          <Accordion.Panel>
            <PleatStack>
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
            </PleatStack>
          </Accordion.Panel>
        </Accordion.Item>

        <Accordion.Item value="card-json">
          <Accordion.Control>
            <PleatTitle title="Card JSON" />
          </Accordion.Control>
          <Accordion.Panel>
            {/* The same viewer Connection Info's Card JSON pleat uses:
                highlighted as JSON, with a copy button (#3398). */}
            <ContentViewer
              block={{ type: "text", text: configure.cardJson }}
              copyable
              jsonLabel="Server Card JSON"
            />
          </Accordion.Panel>
        </Accordion.Item>
      </Accordion>

      {submitError && <ErrorAlert>{submitError}</ErrorAlert>}
      <AddServerFooter
        disabled={!configure.canAdd}
        reason={firstBlocker(configure.validation)}
        onAddServer={onAddServer}
      />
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
  onOpenRegistryImport,
}: ImportServerCardPanelProps) {
  switch (view.step) {
    case "target":
      return (
        <TargetStep
          input={input}
          onInputChange={onInputChange}
          onFetch={onFetch}
          onCheckCard={onCheckCard}
          onOpenRegistryImport={onOpenRegistryImport}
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
