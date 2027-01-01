import { describe, it, expect, vi } from "vitest";
import userEvent from "@testing-library/user-event";
import { renderWithMantine, screen } from "../../../test/renderWithMantine";
import { EventLogPanel } from "./EventLogPanel";
import {
  authRequiredPoll,
  eventLog,
  subscriptions,
  terminatedPush,
} from "../../../test/fixtures/events";
import { nestedObject } from "../../../test/fixtures/nestedJson";
import { MAX_JSON_FORMAT_DEPTH } from "../../../utils/jsonFormat";

describe("EventLogPanel", () => {
  it("renders every entry kind, newest first", () => {
    renderWithMantine(
      <EventLogPanel
        entries={eventLog}
        subscriptions={subscriptions}
        onClear={vi.fn()}
      />,
    );
    const kinds = screen
      .getAllByTestId("event-log-entry")
      .map((e) => e.getAttribute("data-kind"));
    expect(kinds).toEqual([
      "event",
      "terminated",
      "reconnect",
      "error",
      "gap",
      "event",
      "event",
    ]);
    expect(screen.getByText("Occurrences (7)")).toBeInTheDocument();
    expect(screen.getByText(/Resuming from cursor c-42/)).toBeInTheDocument();
    expect(
      screen.getByText("-32025 ResourceExhausted: Too many streams"),
    ).toBeInTheDocument();
    expect(
      screen.getByText("Reconnecting: no heartbeat for 90 s"),
    ).toBeInTheDocument();
    expect(
      screen.getByText(/removed: -32023 NotFound: Event type removed/),
    ).toHaveTextContent(/Resume is offered/);
    expect(screen.getByText(/cursor c-41/)).toBeInTheDocument();
  });

  it("renders a payload as inert text, never as markup", () => {
    renderWithMantine(
      <EventLogPanel
        entries={eventLog}
        subscriptions={subscriptions}
        onClear={vi.fn()}
      />,
    );
    // The fixture's subject is `<b>not bold</b>`: it must arrive as text.
    expect(screen.getByText(/<b>not bold<\/b>/)).toBeInTheDocument();
    expect(document.querySelector("b")).toBeNull();
  });

  it("badges a webhook occurrence's v1a check, with what it means (#3370)", async () => {
    const event = eventLog.find((e) => e.kind === "event")!;
    const entries = (["verified", "failed", "absent", "no-keys"] as const).map(
      (serverIdentity, i) => ({ ...event, seq: 900 + i, serverIdentity }),
    );
    renderWithMantine(
      <EventLogPanel
        entries={[...entries, event]}
        subscriptions={subscriptions}
        onClear={vi.fn()}
      />,
    );
    expect(
      screen.getAllByTestId("server-identity-badge").map((b) => b.textContent),
    ).toEqual(["v1a not checked", "v1a absent", "v1a failed", "v1a verified"]);
    await userEvent.hover(screen.getByText("v1a failed"));
    expect(
      await screen.findByText(/none verified against the trusted Server Card/),
    ).toBeInTheDocument();
  });

  it("badges the recorded payload verdict: invalid, valid, or not checked", async () => {
    renderWithMantine(
      <EventLogPanel
        entries={eventLog}
        subscriptions={subscriptions}
        onClear={vi.fn()}
      />,
    );
    expect(screen.getByText("payload valid")).toBeInTheDocument();
    expect(screen.getByText("payload not checked")).toBeInTheDocument();
    await userEvent.hover(screen.getByText("payload invalid"));
    expect(
      await screen.findByText("data must have required property 'from'"),
    ).toBeInTheDocument();
  });

  it("does not offer a resume on a termination that has none", () => {
    renderWithMantine(
      <EventLogPanel
        entries={eventLog.filter((e) => e.kind === "terminated")}
        subscriptions={[
          {
            ...terminatedPush,
            termination: {
              ...terminatedPush.termination!,
              canResubscribe: false,
            },
          },
        ]}
        filteredTo="deploy.completed (push)"
        onClear={vi.fn()}
      />,
    );
    expect(
      screen.getByText("Occurrences — deploy.completed (push) (1)"),
    ).toBeInTheDocument();
    expect(screen.queryByText(/Resume is offered/)).not.toBeInTheDocument();
  });

  it("says what an auth challenge needs, not that the type is still listed", () => {
    const { reason, error } = authRequiredPoll.termination!;
    renderWithMantine(
      <EventLogPanel
        entries={[
          {
            seq: 1,
            at: new Date("2026-11-24T10:05:00Z"),
            subscription: authRequiredPoll.id,
            kind: "terminated",
            reason,
            error,
          },
        ]}
        subscriptions={[authRequiredPoll]}
        onClear={vi.fn()}
      />,
    );
    expect(
      screen.getByText(
        "auth_required: This operation needs additional scope: events:read. Authorize, then resume or subscribe again.",
      ),
    ).toBeInTheDocument();
  });

  it("clears, and says when there is nothing yet", async () => {
    const onClear = vi.fn();
    const { rerender } = renderWithMantine(
      <EventLogPanel entries={eventLog} subscriptions={[]} onClear={onClear} />,
    );
    await userEvent.click(screen.getByRole("button", { name: "Clear" }));
    expect(onClear).toHaveBeenCalled();
    rerender(
      <EventLogPanel entries={[]} subscriptions={[]} onClear={onClear} />,
    );
    expect(screen.getByText("No occurrences yet.")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Clear" })).toBeDisabled();
  });

  it("shows a payload past the depth bound compact", () => {
    const data = nestedObject(MAX_JSON_FORMAT_DEPTH + 1);
    const [first] = eventLog;
    if (first.kind !== "event") throw new Error("expected an event entry");
    renderWithMantine(
      <EventLogPanel
        entries={[{ ...first, occurrence: { ...first.occurrence, data } }]}
        subscriptions={subscriptions}
        onClear={vi.fn()}
      />,
    );
    expect(screen.getByText(JSON.stringify(data))).toBeInTheDocument();
  });
});
