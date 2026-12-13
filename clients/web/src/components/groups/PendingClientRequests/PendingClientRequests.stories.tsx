import type { Meta, StoryObj } from "@storybook/react-vite";
import type { ElicitRequest } from "@modelcontextprotocol/client";
import { fn } from "storybook/test";
import { PendingClientRequests } from "./PendingClientRequests";
import { SamplingRequestPanel } from "../SamplingRequestPanel/SamplingRequestPanel";
import { ElicitationFormPanel } from "../ElicitationFormPanel/ElicitationFormPanel";

const meta: Meta<typeof PendingClientRequests> = {
  title: "Groups/PendingClientRequests",
  component: PendingClientRequests,
};

export default meta;
type Story = StoryObj<typeof PendingClientRequests>;

const elicitFormRequest = {
  message: "Please provide your database connection details.",
  requestedSchema: {
    type: "object" as const,
    properties: {
      host: { type: "string" as const, title: "Host" },
      port: { type: "string" as const, title: "Port" },
    },
  },
} satisfies ElicitRequest["params"];

const elicitDeployRequest = {
  message: "Please confirm the deployment target.",
  requestedSchema: {
    type: "object" as const,
    properties: {
      environment: {
        type: "string" as const,
        title: "Environment",
        enum: ["staging", "production"],
      },
      confirm: { type: "boolean" as const, title: "Confirm deployment" },
    },
  },
} satisfies ElicitRequest["params"];

const samplingPanel = (
  <SamplingRequestPanel
    request={{
      messages: [
        {
          role: "user",
          content: {
            type: "text",
            text: "Please analyze the following code and suggest improvements.",
          },
        },
      ],
      maxTokens: 1024,
    }}
    draftResult={{
      role: "assistant",
      content: { type: "text", text: "" },
      model: "claude-sonnet-4-20250514",
    }}
    onResultChange={fn()}
    onSend={fn()}
    onReject={fn()}
  />
);

export const SingleSampling: Story = {
  args: { count: 1, children: samplingPanel },
};

export const SingleElicitation: Story = {
  args: {
    count: 1,
    children: (
      <ElicitationFormPanel
        request={elicitFormRequest}
        serverName="postgres-server"
        values={{}}
        onChange={fn()}
        onSubmit={fn()}
        onDecline={fn()}
        onCancel={fn()}
      />
    ),
  },
};

export const MultipleMixed: Story = {
  args: {
    count: 2,
    children: (
      <>
        {samplingPanel}
        <ElicitationFormPanel
          request={elicitDeployRequest}
          serverName="deploy-server"
          values={{}}
          onChange={fn()}
          onSubmit={fn()}
          onDecline={fn()}
          onCancel={fn()}
        />
      </>
    ),
  },
};
