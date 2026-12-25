import { describe, it, expect, vi } from "vitest";
import userEvent from "@testing-library/user-event";
import {
  renderWithMantine,
  screen,
  within,
} from "../../../test/renderWithMantine";
import { formatHostingCheckSummary } from "@inspector/core/extension/server-card/checks.js";
import { ServerCardChecksModal } from "./ServerCardChecksModal";
import { CARD_REPORT, CATALOG_REPORT } from "./ServerCardChecksModal.fixtures";

function renderModal(
  state: Parameters<typeof ServerCardChecksModal>[0]["state"],
  opened = true,
) {
  const onRerun = vi.fn();
  const onClose = vi.fn();
  renderWithMantine(
    <ServerCardChecksModal
      opened={opened}
      state={state}
      onRerun={onRerun}
      onClose={onClose}
    />,
  );
  return { onRerun, onClose };
}

describe("ServerCardChecksModal", () => {
  it("renders nothing when closed", () => {
    renderModal({ status: "idle" }, false);
    expect(
      screen.queryByText("Server Card Hosting Checks"),
    ).not.toBeInTheDocument();
  });

  it("says nothing has run when idle", () => {
    renderModal({ status: "idle" });
    expect(screen.getByText("No checks have run.")).toBeInTheDocument();
  });

  it("shows the target while running", () => {
    renderModal({ status: "running", target: "x.test" });
    expect(screen.getByText("Checking x.test…")).toBeInTheDocument();
  });

  it("shows an error with a Re-run action", async () => {
    const { onRerun } = renderModal({
      status: "error",
      target: "?",
      message: "Not a URL or a domain: ?",
    });
    expect(screen.getByText("Not a URL or a domain: ?")).toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: "Re-run" }));
    expect(onRerun).toHaveBeenCalledOnce();
  });

  it("renders a card report grouped, with the summary and requests", async () => {
    const { onRerun, onClose } = renderModal({
      status: "done",
      target: CARD_REPORT.url,
      report: CARD_REPORT,
    });
    expect(screen.getByText(CARD_REPORT.url)).toBeInTheDocument();
    // The checks sit in an open pleat whose header carries the summary (#3398).
    expect(
      screen.getByRole("button", {
        name: /^Checks 12 passed · 1 warning · 2 failed · 1 skipped$/,
      }),
    ).toHaveAttribute("aria-expanded", "true");
    const exposed = within(screen.getByRole("table", { name: "CORS on GET" }));
    expect(exposed.getByText("Fail")).toBeInTheDocument();
    expect(
      exposed.getByText("Missing ETag, so browser clients can't revalidate"),
    ).toBeInTheDocument();
    expect(
      screen.getByRole("table", { name: "Consistency" }),
    ).toBeInTheDocument();

    await userEvent.click(
      screen.getByRole("button", { name: "Requests 4 sent" }),
    );
    expect(
      await screen.findByText(
        `OPTIONS ${CARD_REPORT.url} → 204 · CORS preflight`,
      ),
    ).toBeInTheDocument();

    await userEvent.click(screen.getByRole("button", { name: "Re-run" }));
    expect(onRerun).toHaveBeenCalledOnce();
    await userEvent.click(screen.getByRole("button", { name: "Close" }));
    expect(onClose).toHaveBeenCalled();
  });

  it("renders a catalog's entries and a request that got no answer", async () => {
    renderModal({
      status: "done",
      target: "example.com",
      report: CATALOG_REPORT,
    });
    await userEvent.click(
      screen.getByRole("button", {
        name: "Weather (weather) · card URL · 12 passed · 1 warning · 2 failed · 1 skipped",
      }),
    );
    expect(
      await screen.findAllByText(
        "OPTIONS https://weather.example.com/mcp/server-card → 204 · CORS preflight",
      ),
    ).not.toHaveLength(0);
    await userEvent.click(
      screen.getByRole("button", { name: "inline · inline card · 1 failed" }),
    );
    expect(await screen.findByText("name: Invalid string")).toBeInTheDocument();
    await userEvent.click(
      screen.getByRole("button", { name: "Requests 2 sent" }),
    );
    expect(
      await screen.findByText(
        `OPTIONS ${CATALOG_REPORT.url} → no answer (connect ECONNREFUSED) · CORS preflight`,
      ),
    ).toBeInTheDocument();
  });

  it("summarises only the catalog's own checks in the Checks pleat (#3398)", () => {
    renderModal({
      status: "done",
      target: "example.com",
      report: CATALOG_REPORT,
    });
    // The run's summary also counts the entries' checks, shown in their own
    // pleats; the Checks pleat counts the rows it shows.
    const count = (status: string) =>
      CATALOG_REPORT.checks.filter((check) => check.status === status).length;
    const shown = formatHostingCheckSummary({
      pass: count("pass"),
      warn: count("warn"),
      fail: count("fail"),
      skip: count("skip"),
    });
    expect(shown).not.toBe(formatHostingCheckSummary(CATALOG_REPORT.summary));
    expect(
      screen.getByRole("button", { name: `Checks ${shown}` }),
    ).toBeInTheDocument();
  });

  it("names an unexplained missing answer", async () => {
    renderModal({
      status: "done",
      target: CARD_REPORT.url,
      report: {
        ...CARD_REPORT,
        requests: [
          { purpose: "Plain GET", method: "GET", url: CARD_REPORT.url },
        ],
      },
    });
    await userEvent.click(
      screen.getByRole("button", { name: "Requests 1 sent" }),
    );
    expect(
      await screen.findByText(
        `GET ${CARD_REPORT.url} → no answer (unknown error) · Plain GET`,
      ),
    ).toBeInTheDocument();
  });
});
