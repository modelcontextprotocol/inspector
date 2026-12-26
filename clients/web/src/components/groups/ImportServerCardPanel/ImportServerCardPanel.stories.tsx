import type { Meta, StoryObj } from "@storybook/react-vite";
import { fn } from "storybook/test";
import { SERVER_CARD_SCHEMA_URL } from "@inspector/core/extension/server-card/constants.js";
import type { FoundCard } from "@inspector/core/extension/server-card/importCard.js";
import { ImportServerCardPanel } from "./ImportServerCardPanel";

const FOUND: FoundCard = {
  card: {
    $schema: SERVER_CARD_SCHEMA_URL,
    name: "acme/docs-search",
    version: "1.1.0",
    description: "Full-text search over Acme product documentation",
    remotes: [
      {
        type: "streamable-http",
        url: "https://mcp-host-saas.com/acme/{region}/mcp",
      },
    ],
  },
  cardUrl: "https://mcp-host-saas.com/acme/docs/server-card",
  viaReserved: false,
  source: {
    kind: "url",
    cardUrl: "https://mcp-host-saas.com/acme/docs/server-card",
  },
};

const meta: Meta<typeof ImportServerCardPanel> = {
  title: "Groups/ImportServerCardPanel",
  component: ImportServerCardPanel,
  args: {
    input: "",
    canRetry: true,
    onInputChange: fn(),
    onFetch: fn(),
    onRetry: fn(),
    onBack: fn(),
    onSelectRow: fn(),
    onContinue: fn(),
    onSelectRemote: fn(),
    onRemoteInputChange: fn(),
    onServerNameChange: fn(),
    onAddServer: fn(),
  },
};

export default meta;
type Story = StoryObj<typeof ImportServerCardPanel>;

export const Target: Story = {
  args: { view: { step: "target" }, input: "https://weather.example.com/mcp" },
};

export const Loading: Story = {
  args: {
    view: {
      step: "loading",
      message: "Fetching https://acme.com/.well-known/ai-catalog.json…",
    },
  },
};

export const Catalog: Story = {
  args: {
    view: {
      step: "catalog",
      catalog: {
        catalogUrl: "https://acme.com/.well-known/ai-catalog.json",
        domain: "acme.com",
        selectedIdentifier: "docs",
        rows: [
          {
            identifier: "review",
            title: "Code Review",
            description: "Reviews pull requests against your style guide",
            version: "2.4.0",
            listedBy: "acme.com",
            hostedBy: "acme.com",
            otherDomain: false,
            found: FOUND,
          },
          {
            identifier: "docs",
            title: "Docs Search",
            description: "Full-text search over Acme product documentation",
            version: "1.1.0",
            listedBy: "acme.com",
            hostedBy: "mcp-host-saas.com",
            otherDomain: true,
            found: FOUND,
          },
          {
            identifier: "ci",
            title: "CI/CD",
            listedBy: "acme.com",
            hostedBy: "acme.com",
            otherDomain: false,
            error: "Card could not be fetched: HTTP 404",
          },
        ],
      },
    },
  },
};

export const Configure: Story = {
  args: {
    view: {
      step: "configure",
      configure: {
        found: FOUND,
        title: "Docs Search",
        sourceLabel: "from https://mcp-host-saas.com/acme/docs/server-card",
        cardJson: JSON.stringify(FOUND.card, null, 2),
        validation: [
          {
            type: "success",
            message: 'Valid Server Card (v1 schema) for "acme/docs-search".',
          },
          { type: "warning", message: "Missing required input: X-Api-Key" },
        ],
        remotes: [
          "streamable-http  https://mcp-host-saas.com/acme/{region}/mcp",
          "sse  https://mcp-host-saas.com/acme/{region}/sse",
        ],
        selectedRemoteIndex: 0,
        remoteInputs: {
          fields: [
            {
              key: "region",
              path: "variables.region",
              section: "variable",
              label: "region",
              control: "select",
              required: true,
              secret: false,
              choices: ["us-east", "eu-west"],
              description: "Data residency region",
              initialValue: "",
              value: "us-east",
            },
            {
              key: "X-Api-Key",
              path: "headers.X-Api-Key",
              section: "header",
              label: "X-Api-Key",
              control: "password",
              required: true,
              secret: true,
              initialValue: "",
              value: "",
            },
          ],
          fixedVariables: [],
          fixedHeaders: [{ name: "X-Client", value: "inspector" }],
          warnings: [],
        },
        launchPreview: {
          kind: "url",
          value: "https://mcp-host-saas.com/acme/{region}/mcp",
          env: [],
        },
        defaultServerName: "docs-search",
        nameOverride: "",
        canAdd: false,
        nameBlocked: false,
      },
    },
  },
};

export const NotFound: Story = {
  args: {
    view: {
      step: "error",
      error: {
        message:
          "No Server Card at https://weather.example.com/mcp or at https://weather.example.com/mcp/server-card.",
        details: [
          "https://weather.example.com/mcp: HTTP 405",
          "https://weather.example.com/mcp/server-card: HTTP 404",
        ],
      },
    },
  },
};
