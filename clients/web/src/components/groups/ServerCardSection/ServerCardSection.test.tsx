import { describe, it, expect, vi } from "vitest";
import userEvent from "@testing-library/user-event";
import { renderWithMantine, screen } from "../../../test/renderWithMantine";
import {
  RUN_HOSTING_CHECKS_LABEL,
  SERVER_CARD_SECTION_TITLE,
  ServerCardSection,
} from "./ServerCardSection";
import {
  FOUND_INLINE,
  FOUND_MATCHING,
  FOUND_REDIRECTED_UNTRUSTED,
  FOUND_WITH_DIFFERENCES,
  LOAD_ERROR,
  LOADING,
  NOT_OFFERED,
} from "../../../test/fixtures/serverCard";
import { getAceText } from "../../../test/aceEditor";
import { nestedObject } from "../../../test/fixtures/nestedJson";
import { MAX_JSON_FORMAT_DEPTH } from "../../../utils/jsonFormat";

describe("ServerCardSection", () => {
  it("shows a found card that matches the live connection", () => {
    renderWithMantine(<ServerCardSection state={FOUND_MATCHING} />);
    // Connection Info titles the section as a pleat; it has no heading.
    expect(
      screen.queryByRole("heading", { name: SERVER_CARD_SECTION_TITLE }),
    ).not.toBeInTheDocument();
    expect(screen.getByText("com.example/weather")).toBeInTheDocument();
    expect(screen.getByText("Weather")).toBeInTheDocument();
    expect(
      screen.getByText(/Same origin · HTTPS · fetched .* ago · ETag "a1b2"/),
    ).toBeInTheDocument();
    expect(screen.getByText(/Reserved location/)).toBeInTheDocument();
    expect(
      screen.getByText(/protocol versions: 2026-07-28/),
    ).toBeInTheDocument();
    expect(screen.getByText("Trusted")).toBeInTheDocument();
    expect(screen.getByTestId("server-card-match")).toHaveTextContent(
      "Card matches the live connection",
    );
  });

  it("lets a long unbroken provenance value wrap inside the modal (#3395)", () => {
    renderWithMantine(<ServerCardSection state={FOUND_MATCHING} />);
    expect(screen.getByText(/ETag "a1b2"/)).toHaveStyle({
      overflowWrap: "anywhere",
    });
  });

  it("puts the agreement status before the card fields (#3398)", () => {
    const { unmount } = renderWithMantine(
      <ServerCardSection state={FOUND_MATCHING} />,
    );
    const fields = screen.getByRole("table", { name: "Server Card fields" });
    expect(
      screen.getByTestId("server-card-match").compareDocumentPosition(fields) &
        Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
    unmount();

    renderWithMantine(<ServerCardSection state={FOUND_WITH_DIFFERENCES} />);
    const table = screen.getByRole("table", { name: "Server Card fields" });
    const differences = screen
      .getByRole("columnheader", { name: "Server says (live)" })
      .closest("table");
    for (const before of [
      screen.getByTestId("server-card-differences"),
      differences,
    ]) {
      expect(
        before!.compareDocumentPosition(table) &
          Node.DOCUMENT_POSITION_FOLLOWING,
      ).toBeTruthy();
    }
  });

  it("lists differences with the live value", () => {
    renderWithMantine(<ServerCardSection state={FOUND_WITH_DIFFERENCES} />);
    expect(screen.getByTestId("server-card-differences")).toHaveTextContent(
      "2 differences from the live connection",
    );
    expect(
      screen.getByRole("columnheader", { name: "Server says (live)" }),
    ).toBeInTheDocument();
    expect(screen.getByText("1.2.0")).toBeInTheDocument();
    expect(screen.getByText("protocol version")).toBeInTheDocument();
  });

  it("marks a redirected card's entries untrusted and names skipped fields", () => {
    renderWithMantine(<ServerCardSection state={FOUND_REDIRECTED_UNTRUSTED} />);
    expect(
      screen.getByText(
        /^Redirected: https:\/\/weather\.example\.com → https:\/\/cards\.example\.net · HTTPS/,
      ),
    ).toBeInTheDocument();
    expect(screen.getByText("Untrusted")).toBeInTheDocument();
    expect(
      screen.getByText(
        /Redirected from another origin\. Its values won't be used\./,
      ),
    ).toBeInTheDocument();
    expect(
      screen.getByText(/Not compared, not reported by the server: name/),
    ).toBeInTheDocument();
  });

  it("shows an inline card with no remotes", () => {
    renderWithMantine(<ServerCardSection state={FOUND_INLINE} />);
    expect(screen.getByText(/Inline in an AI Catalog/)).toBeInTheDocument();
    expect(screen.getByText(FOUND_INLINE.lookup.url)).toBeInTheDocument();
    expect(screen.getByText("—")).toBeInTheDocument();
  });

  it("toggles the card JSON and an entry's JSON", async () => {
    const user = userEvent.setup();
    renderWithMantine(<ServerCardSection state={FOUND_MATCHING} />);
    const cardToggle = screen.getByRole("button", { name: "Card JSON" });
    expect(cardToggle).toHaveAttribute("aria-expanded", "false");
    await user.click(cardToggle);
    expect(cardToggle).toHaveAttribute("aria-expanded", "true");
    await user.click(screen.getByRole("button", { name: "View" }));
    expect(screen.getByRole("button", { name: "Hide" })).toHaveAttribute(
      "aria-expanded",
      "true",
    );
  });

  it("treats no card as a neutral state", () => {
    renderWithMantine(<ServerCardSection state={NOT_OFFERED} />);
    expect(screen.getByTestId("server-card-none")).toHaveTextContent(
      "This server doesn't publish a Server Card at https://weather.example.com/mcp/server-card (404).",
    );
    expect(screen.getByRole("link", { name: "Learn more ↗" })).toHaveAttribute(
      "href",
      "https://github.com/modelcontextprotocol/ext-server-card",
    );
  });

  it("shows an error, pointing at the hosting checks when available", () => {
    const { unmount } = renderWithMantine(
      <ServerCardSection state={LOAD_ERROR} />,
    );
    expect(screen.getByTestId("server-card-error")).toHaveTextContent(
      /failed validation.*Looked up at/,
    );
    unmount();
    renderWithMantine(
      <ServerCardSection state={LOAD_ERROR} onRunHostingChecks={vi.fn()} />,
    );
    expect(screen.getByTestId("server-card-error")).toHaveTextContent(
      `${RUN_HOSTING_CHECKS_LABEL} for the details.`,
    );
  });

  it("shows loading for idle and loading states", () => {
    const { unmount } = renderWithMantine(
      <ServerCardSection state={{ status: "idle" }} />,
    );
    expect(screen.getByText("Loading Server Card…")).toBeInTheDocument();
    unmount();
    renderWithMantine(
      <ServerCardSection state={LOADING} onRefresh={vi.fn()} />,
    );
    expect(screen.getByText("Loading Server Card…")).toBeInTheDocument();
  });

  it("calls Refresh, and offers no actions without handlers", async () => {
    const user = userEvent.setup();
    const onRefresh = vi.fn();
    const { unmount } = renderWithMantine(
      <ServerCardSection state={FOUND_MATCHING} />,
    );
    expect(screen.queryByRole("button", { name: "Refresh" })).toBeNull();
    expect(
      screen.queryByRole("button", { name: RUN_HOSTING_CHECKS_LABEL }),
    ).toBeNull();
    unmount();
    renderWithMantine(
      <ServerCardSection state={FOUND_MATCHING} onRefresh={onRefresh} />,
    );
    await user.click(screen.getByRole("button", { name: "Refresh" }));
    expect(onRefresh).toHaveBeenCalledOnce();
  });

  it("runs the hosting checks against the card URL", async () => {
    const user = userEvent.setup();
    const onRun = vi.fn();
    const { unmount } = renderWithMantine(
      <ServerCardSection
        state={FOUND_REDIRECTED_UNTRUSTED}
        onRunHostingChecks={onRun}
      />,
    );
    await user.click(
      screen.getByRole("button", { name: RUN_HOSTING_CHECKS_LABEL }),
    );
    expect(onRun).toHaveBeenCalledWith("https://cards.example.net/weather");
    unmount();

    renderWithMantine(
      <ServerCardSection state={NOT_OFFERED} onRunHostingChecks={onRun} />,
    );
    await user.click(
      screen.getByRole("button", { name: RUN_HOSTING_CHECKS_LABEL }),
    );
    expect(onRun).toHaveBeenLastCalledWith(
      "https://weather.example.com/mcp/server-card",
    );
  });

  it("uses the lookup URL for a found card with no card URL of its own", async () => {
    const user = userEvent.setup();
    const onRun = vi.fn();
    renderWithMantine(
      <ServerCardSection
        state={{ ...FOUND_MATCHING, cardUrl: undefined }}
        onRunHostingChecks={onRun}
      />,
    );
    await user.click(
      screen.getByRole("button", { name: RUN_HOSTING_CHECKS_LABEL }),
    );
    expect(onRun).toHaveBeenCalledWith(FOUND_MATCHING.lookup.url);
  });

  it("offers no hosting checks for an inline card or an idle state", () => {
    const onRun = vi.fn();
    const { unmount } = renderWithMantine(
      <ServerCardSection state={FOUND_INLINE} onRunHostingChecks={onRun} />,
    );
    expect(
      screen.queryByRole("button", { name: RUN_HOSTING_CHECKS_LABEL }),
    ).toBeNull();
    unmount();
    const inlineMissing = renderWithMantine(
      <ServerCardSection
        state={{ status: "none", lookup: FOUND_INLINE.lookup, httpStatus: 404 }}
        onRunHostingChecks={onRun}
      />,
    );
    expect(
      screen.queryByRole("button", { name: RUN_HOSTING_CHECKS_LABEL }),
    ).toBeNull();
    inlineMissing.unmount();
    renderWithMantine(
      <ServerCardSection
        state={{ status: "idle" }}
        onRunHostingChecks={onRun}
      />,
    );
    expect(
      screen.queryByRole("button", { name: RUN_HOSTING_CHECKS_LABEL }),
    ).toBeNull();
  });

  it("offers the checks for an inline lookup that resolved to a card URL", () => {
    renderWithMantine(
      <ServerCardSection
        state={{ ...FOUND_INLINE, cardUrl: "https://weather.example.com/card" }}
        onRunHostingChecks={vi.fn()}
      />,
    );
    expect(
      screen.getByRole("button", { name: RUN_HOSTING_CHECKS_LABEL }),
    ).toBeInTheDocument();
  });

  it("shows a card and an entry past the depth bound compact", () => {
    const deep = nestedObject(MAX_JSON_FORMAT_DEPTH + 1);
    const card = { ...FOUND_MATCHING.card, _meta: deep };
    const [entry] = FOUND_MATCHING.extensionsInfo;
    const { container } = renderWithMantine(
      <ServerCardSection
        state={{
          ...FOUND_MATCHING,
          card,
          extensionsInfo: [{ ...entry, value: deep }],
        }}
      />,
    );
    const shown = [...container.querySelectorAll(".ace_editor")].map((node) =>
      getAceText(node.parentElement ?? undefined),
    );
    expect(shown).toEqual([JSON.stringify(deep), JSON.stringify(card)]);
  });
});
