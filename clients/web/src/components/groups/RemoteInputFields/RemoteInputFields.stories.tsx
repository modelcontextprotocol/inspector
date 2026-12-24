import type { Meta, StoryObj } from "@storybook/react-vite";
import { fn } from "storybook/test";
import { RemoteInputFields, type RemoteFieldView } from "./RemoteInputFields";

const base = {
  required: false,
  secret: false,
  initialValue: "",
};

const FIELDS: RemoteFieldView[] = [
  {
    ...base,
    key: "region",
    path: "variables.region",
    section: "variable",
    label: "region",
    control: "select",
    required: true,
    choices: ["us-east", "eu-west"],
    description: "Data residency region",
    value: "us-east",
  },
  {
    ...base,
    key: "X-Acme-Tenant",
    path: "headers.X-Acme-Tenant",
    section: "header",
    label: "X-Acme-Tenant",
    control: "text",
    required: true,
    placeholder: "e.g. acme-prod",
    value: "",
  },
  {
    ...base,
    key: "X-Api-Key",
    path: "headers.X-Api-Key",
    section: "header",
    label: "X-Api-Key",
    control: "password",
    required: true,
    secret: true,
    value: "",
  },
  {
    ...base,
    key: "X-Debug",
    path: "headers.X-Debug",
    section: "header",
    label: "X-Debug",
    control: "boolean",
    value: "false",
  },
];

const meta: Meta<typeof RemoteInputFields> = {
  title: "Groups/RemoteInputFields",
  component: RemoteInputFields,
  args: {
    fields: FIELDS,
    fixedVariables: [],
    fixedHeaders: [{ name: "X-Client", value: "inspector" }],
    warnings: [],
    onChange: fn(),
  },
};

export default meta;
type Story = StoryObj<typeof RemoteInputFields>;

export const Default: Story = {};

export const WithWarning: Story = {
  args: {
    warnings: [
      "X-Cert is declared as a file path, but a header has no file to read: enter the value itself.",
    ],
  },
};
