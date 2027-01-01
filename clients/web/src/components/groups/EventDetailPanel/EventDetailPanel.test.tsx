import { useState } from "react";
import { describe, it, expect, vi } from "vitest";
import userEvent from "@testing-library/user-event";
import type { EventSubscriptionMode } from "@inspector/core/mcp/state/eventSubscriptionsState.js";
import { renderWithMantine, screen } from "../../../test/renderWithMantine";
import { setAceTextByLabel } from "../../../test/aceEditor";
import {
  EventDetailPanel,
  type EventDetailPanelProps,
} from "./EventDetailPanel";
import type { SubscribeTuning } from "../../../utils/eventsUtils";
import {
  allModesType,
  headerAnnotatedType,
  pollOnlyType,
  unknownModeType,
  webhookOnlyType,
} from "../../../test/fixtures/events";
import { nestedObject } from "../../../test/fixtures/nestedJson";
import { MAX_JSON_FORMAT_DEPTH } from "../../../utils/jsonFormat";

const baseProps: EventDetailPanelProps = {
  eventType: allModesType,
  formValues: {},
  onFormChange: vi.fn(),
  mode: "poll",
  onModeChange: vi.fn(),
  tuning: {},
  onTuningChange: vi.fn(),
  onSubscribe: vi.fn(),
};

/** Holds the mode and tuning the way the screen does. */
function Stateful(props: Partial<EventDetailPanelProps>) {
  const [mode, setMode] = useState<EventSubscriptionMode | undefined>(
    props.mode ?? "poll",
  );
  const [tuning, setTuning] = useState<SubscribeTuning>({});
  const [formValues, setFormValues] = useState<Record<string, unknown>>({});
  return (
    <>
      <EventDetailPanel
        {...baseProps}
        {...props}
        mode={mode}
        onModeChange={setMode}
        tuning={tuning}
        onTuningChange={setTuning}
        formValues={formValues}
        onFormChange={setFormValues}
      />
      <output data-testid="state">{JSON.stringify({ mode, tuning })}</output>
    </>
  );
}

function state() {
  return JSON.parse(screen.getByTestId("state").textContent ?? "{}");
}

describe("EventDetailPanel", () => {
  it("shows the type, its modes and its schemas as text", async () => {
    renderWithMantine(<EventDetailPanel {...baseProps} />);
    // The title, and again as the Mcp-Name header value.
    expect(screen.getAllByText("incident.created")).toHaveLength(2);
    expect(screen.getByText(/new incident is created/)).toBeInTheDocument();
    expect(screen.getByText("webhook")).toBeInTheDocument();
    await userEvent.click(
      screen.getByRole("button", { name: "Payload schema" }),
    );
    expect(screen.getByText(/"incidentId"/)).toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: "Input schema" }));
    expect(screen.getByText(/"severity"/)).toBeInTheDocument();
  });

  it("says when a type has no payload schema", async () => {
    renderWithMantine(
      <EventDetailPanel {...baseProps} eventType={headerAnnotatedType} />,
    );
    await userEvent.click(
      screen.getByRole("button", { name: "Payload schema" }),
    );
    expect(screen.getByText(/occurrences are not validated/)).toBeVisible();
  });

  it("names the Mcp-Name header and every mirrored Mcp-Param header", () => {
    renderWithMantine(
      <EventDetailPanel {...baseProps} eventType={headerAnnotatedType} />,
    );
    expect(screen.getByText("Mcp-Name")).toBeInTheDocument();
    expect(screen.getAllByText("deploy.completed")).toHaveLength(2);
    expect(screen.getByText("Mcp-Param-Region")).toBeInTheDocument();
  });

  it("offers only the subscribable modes, and switches between them", async () => {
    renderWithMantine(<Stateful />);
    const group = screen.getByRole("radiogroup", { name: "Delivery mode" });
    expect(group).toHaveTextContent("Poll");
    expect(group).toHaveTextContent("Push");
    expect(group).toHaveTextContent("Webhook");
    // Poll tuning: maxEvents, not heartbeatMs.
    expect(screen.getByLabelText("maxEvents")).toBeInTheDocument();
    expect(screen.queryByLabelText("heartbeatMs")).not.toBeInTheDocument();
    await userEvent.click(screen.getByText("Push"));
    expect(state().mode).toBe("push");
    expect(screen.getByLabelText("heartbeatMs")).toBeInTheDocument();
    expect(screen.queryByLabelText("maxEvents")).not.toBeInTheDocument();
  });

  it("reports each tuning field as a whole number, or unset when cleared", async () => {
    renderWithMantine(<Stateful />);
    await userEvent.type(screen.getByLabelText("maxAgeMs"), "6000");
    await userEvent.type(screen.getByLabelText("maxEvents"), "5");
    expect(state().tuning).toEqual({ maxAgeMs: 6000, maxEvents: 5 });
    await userEvent.clear(screen.getByLabelText("maxEvents"));
    expect(state().tuning).toEqual({ maxAgeMs: 6000 });
    await userEvent.click(screen.getByText("Push"));
    await userEvent.type(screen.getByLabelText("heartbeatMs"), "15000");
    expect(state().tuning).toEqual({ maxAgeMs: 6000, heartbeatMs: 15000 });
  });

  it("subscribes, and gates the button on a mode and the required arguments", async () => {
    const onSubscribe = vi.fn();
    const { rerender } = renderWithMantine(
      <EventDetailPanel {...baseProps} onSubscribe={onSubscribe} />,
    );
    await userEvent.click(screen.getByRole("button", { name: "Subscribe" }));
    expect(onSubscribe).toHaveBeenCalledTimes(1);

    // `region` is required and empty.
    rerender(
      <EventDetailPanel
        {...baseProps}
        eventType={headerAnnotatedType}
        onSubscribe={onSubscribe}
      />,
    );
    expect(screen.getByRole("button", { name: "Subscribe" })).toBeDisabled();
  });

  it("offers Unsubscribe instead of Subscribe when the form addresses a live subscription", async () => {
    const onSubscribe = vi.fn();
    const onUnsubscribe = vi.fn();
    renderWithMantine(
      <EventDetailPanel
        {...baseProps}
        eventType={headerAnnotatedType}
        onSubscribe={onSubscribe}
        onUnsubscribe={onUnsubscribe}
      />,
    );
    expect(
      screen.queryByRole("button", { name: "Subscribe" }),
    ).not.toBeInTheDocument();
    // Enabled even though the form would not pass subscribe validation.
    await userEvent.click(screen.getByRole("button", { name: "Unsubscribe" }));
    expect(onUnsubscribe).toHaveBeenCalledTimes(1);
    expect(onSubscribe).not.toHaveBeenCalled();
  });

  it("refuses Unsubscribe while the arguments draft does not parse", async () => {
    const onUnsubscribe = vi.fn();
    renderWithMantine(
      <EventDetailPanel
        {...baseProps}
        eventType={headerAnnotatedType}
        formValues={{ region: "us-west1" }}
        onUnsubscribe={onUnsubscribe}
      />,
    );
    const button = screen.getByRole("button", { name: "Unsubscribe" });
    expect(button).toBeEnabled();
    await userEvent.click(screen.getByLabelText("Edit as JSON"));
    await setAceTextByLabel(/Arguments JSON/, '{"region":');
    expect(screen.getByRole("button", { name: "Unsubscribe" })).toBeDisabled();
  });

  it("refuses a restored maxEvents of 0", () => {
    renderWithMantine(
      <EventDetailPanel {...baseProps} tuning={{ maxEvents: 0 }} />,
    );
    expect(screen.getByRole("button", { name: "Subscribe" })).toBeDisabled();
  });

  it("explains a type with no subscribable mode", () => {
    renderWithMantine(
      <EventDetailPanel
        {...baseProps}
        eventType={unknownModeType}
        mode={undefined}
      />,
    );
    expect(
      screen.getByText(/no delivery mode the Inspector can/),
    ).toBeVisible();
    expect(screen.queryByRole("radiogroup")).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Subscribe" })).toBeDisabled();
  });

  it("shows why the last subscribe was refused", () => {
    renderWithMantine(
      <EventDetailPanel
        {...baseProps}
        eventType={pollOnlyType}
        subscribeError="does not advertise push delivery"
      />,
    );
    expect(screen.getByText("Subscribe failed")).toBeInTheDocument();
    expect(
      screen.getByText("does not advertise push delivery"),
    ).toBeInTheDocument();
  });

  describe("webhook (#3031)", () => {
    const SECRET = `whsec_${"Z".repeat(43)}=`;

    it("takes a callback URL, a TTL or no expiry, and shows the secret masked", async () => {
      const onRegenerate = vi.fn();
      const { container } = renderWithMantine(
        <Stateful
          eventType={webhookOnlyType}
          mode="webhook"
          webhookSecret={SECRET}
          onRegenerateWebhookSecret={onRegenerate}
        />,
      );
      expect(screen.queryByLabelText("maxEvents")).not.toBeInTheDocument();
      expect(screen.queryByLabelText("heartbeatMs")).not.toBeInTheDocument();
      expect(container.innerHTML).not.toContain(SECRET.slice(6));
      expect(screen.getByText(/does not receive its deliveries/)).toBeVisible();
      const subscribe = screen.getByRole("button", { name: "Subscribe" });
      expect(subscribe).toBeDisabled();

      await userEvent.type(
        screen.getByLabelText("Callback URL"),
        "http://hooks.example.com",
      );
      expect(screen.getByText(/must use https/)).toBeInTheDocument();
      expect(subscribe).toBeDisabled();
      await userEvent.clear(screen.getByLabelText("Callback URL"));
      await userEvent.type(
        screen.getByLabelText("Callback URL"),
        "https://hooks.example.com/in",
      );
      expect(subscribe).toBeEnabled();

      await userEvent.type(screen.getByLabelText("ttlMs"), "60000");
      expect(state().tuning).toMatchObject({
        callbackUrl: "https://hooks.example.com/in",
        ttlMs: 60000,
      });
      await userEvent.click(screen.getByLabelText(/No expiry/));
      expect(state().tuning.noExpiry).toBe(true);
      expect(screen.getByLabelText("ttlMs")).toBeDisabled();

      await userEvent.click(screen.getByRole("button", { name: "Regenerate" }));
      expect(onRegenerate).toHaveBeenCalledOnce();
      expect(
        screen.getByRole("button", { name: "Copy webhook secret" }),
      ).toBeInTheDocument();
    });

    it("leaves the secret to the engine when none is given", () => {
      renderWithMantine(
        <EventDetailPanel
          {...baseProps}
          eventType={webhookOnlyType}
          mode="webhook"
        />,
      );
      expect(screen.queryByText("Signing secret")).not.toBeInTheDocument();
    });

    it("offers the Inspector's receiver as the callback URL (#3064)", async () => {
      const receiver = "https://t.example/webhooks/events";
      renderWithMantine(
        <Stateful
          eventType={webhookOnlyType}
          mode="webhook"
          webhookReceiverUrl={receiver}
        />,
      );
      expect(screen.getByText(receiver)).toBeVisible();
      expect(screen.getByText(/shown in the occurrence log/)).toBeVisible();
      const use = screen.getByRole("button", {
        name: "Use the Inspector's receiver",
      });
      await userEvent.click(use);
      expect(state().tuning.callbackUrl).toBe(receiver);
      expect(screen.getByLabelText("Callback URL")).toHaveValue(receiver);
      expect(use).toBeDisabled();
    });

    it("shows the card's webhook server identity only with the receiver (#3370)", () => {
      const { unmount } = renderWithMantine(
        <Stateful
          eventType={webhookOnlyType}
          mode="webhook"
          webhookReceiverUrl="https://t.example/webhooks/events"
          webhookServerIdentity={{ kind: "none" }}
        />,
      );
      expect(screen.getByTestId("webhook-server-identity")).toHaveAttribute(
        "data-kind",
        "none",
      );
      unmount();
      renderWithMantine(
        <Stateful
          eventType={webhookOnlyType}
          mode="webhook"
          webhookServerIdentity={{ kind: "none" }}
        />,
      );
      expect(
        screen.queryByTestId("webhook-server-identity"),
      ).not.toBeInTheDocument();
    });

    it("does not offer a local receiver URL the form would refuse (#3137)", async () => {
      const receiver = "http://127.0.0.1:6274/webhooks/events";
      const onSetAddress = vi.fn();
      renderWithMantine(
        <Stateful
          eventType={webhookOnlyType}
          mode="webhook"
          webhookReceiverUrl={receiver}
          onSetWebhookReceiverAddress={onSetAddress}
        />,
      );
      expect(
        screen.queryByRole("button", { name: "Use the Inspector's receiver" }),
      ).not.toBeInTheDocument();
      expect(screen.getByText(`Tunnel forwards to: ${receiver}`)).toBeVisible();
      await userEvent.click(
        screen.getByRole("button", { name: "Set a public address…" }),
      );
      expect(onSetAddress).toHaveBeenCalledOnce();
      expect(state().tuning.callbackUrl).toBeUndefined();
    });

    it("treats an https loopback receiver as not usable either", () => {
      renderWithMantine(
        <EventDetailPanel
          {...baseProps}
          eventType={webhookOnlyType}
          mode="webhook"
          webhookReceiverUrl="https://localhost:6274/webhooks/events"
        />,
      );
      // No way to set the address was passed, so only the local URL shows.
      expect(screen.queryByRole("button", { name: /public address/ })).toBe(
        null,
      );
      expect(
        screen.getByText(/Tunnel forwards to: https:\/\/localhost/),
      ).toBeVisible();
    });

    it("does not call a configured http public address a tunnel target", () => {
      renderWithMantine(
        <EventDetailPanel
          {...baseProps}
          eventType={webhookOnlyType}
          mode="webhook"
          webhookReceiverUrl="http://my-tunnel.example/webhooks/events"
        />,
      );
      expect(
        screen.getByText(
          "Receiving at http://my-tunnel.example/webhooks/events (needs https to be a callback)",
        ),
      ).toBeVisible();
      expect(screen.queryByText(/Tunnel forwards to/)).toBe(null);
    });

    it("refuses a typed private-host callback with a clear message", async () => {
      renderWithMantine(
        <Stateful eventType={webhookOnlyType} mode="webhook" />,
      );
      await userEvent.type(
        screen.getByLabelText("Callback URL"),
        "https://192.168.1.10/hook",
      );
      expect(screen.getByText(/host must be public/)).toBeVisible();
      expect(screen.getByRole("button", { name: "Subscribe" })).toBeDisabled();
    });
  });

  it("shows a schema past the depth bound compact", async () => {
    const payloadSchema = nestedObject(MAX_JSON_FORMAT_DEPTH + 1);
    renderWithMantine(
      <EventDetailPanel
        {...baseProps}
        eventType={{ ...allModesType, payloadSchema }}
      />,
    );
    await userEvent.click(
      screen.getByRole("button", { name: "Payload schema" }),
    );
    expect(screen.getByText(JSON.stringify(payloadSchema))).toBeInTheDocument();
  });
});
