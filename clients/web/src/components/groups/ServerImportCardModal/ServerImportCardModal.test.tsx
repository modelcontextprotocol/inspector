import { describe, it, expect, vi } from "vitest";
import userEvent from "@testing-library/user-event";
import {
  renderWithMantine,
  screen,
  waitFor,
} from "../../../test/renderWithMantine";
import {
  SERVER_CARD_MEDIA_TYPE,
  SERVER_CARD_SCHEMA_URL,
} from "@inspector/core/extension/server-card/constants.js";
import { ServerImportCardModal } from "./ServerImportCardModal";

const CARD = {
  $schema: SERVER_CARD_SCHEMA_URL,
  name: "acme/modal-test",
  version: "1.0.0",
  description: "A card for the modal test.",
  remotes: [{ type: "sse", url: "https://modal.test/sse" }],
};

// The modal uses the backend relay; route it to a card host stand-in.
vi.mock("../../../lib/webProxiedFetch", () => ({
  getWebProxiedFetch: () => async (input: RequestInfo | URL) =>
    String(input) === "https://modal.test/server-card"
      ? new Response(JSON.stringify(CARD), {
          status: 200,
          headers: { "content-type": SERVER_CARD_MEDIA_TYPE },
        })
      : new Response(null, { status: 404 }),
}));

describe("ServerImportCardModal", () => {
  it("renders nothing when closed", () => {
    renderWithMantine(
      <ServerImportCardModal
        opened={false}
        existingIds={[]}
        onClose={vi.fn()}
        onAddServer={vi.fn()}
      />,
    );
    expect(
      screen.queryByText("Import from Server Card"),
    ).not.toBeInTheDocument();
  });

  it("fetches a card, adds the server and closes", async () => {
    const user = userEvent.setup();
    const onClose = vi.fn();
    const onAddServer = vi.fn(async () => {});
    renderWithMantine(
      <ServerImportCardModal
        opened
        existingIds={[]}
        onClose={onClose}
        onAddServer={onAddServer}
        onCheckCard={vi.fn()}
      />,
    );
    expect(screen.getByText("Import from Server Card")).toBeInTheDocument();
    await user.type(
      screen.getByLabelText("Card URL, MCP server URL, or domain"),
      "https://modal.test/server-card",
    );
    // With onCheckCard wired, Fetch is a split button; its main part fetches.
    await user.click(screen.getByRole("button", { name: "Fetch" }));
    const add = await screen.findByRole("button", { name: "Add Server" });
    await waitFor(() => expect(add).toBeEnabled());
    await user.click(add);
    await waitFor(() => expect(onClose).toHaveBeenCalled());
    expect(onAddServer).toHaveBeenCalledWith(
      "modal-test",
      { type: "sse", url: "https://modal.test/sse" },
      expect.objectContaining({
        serverCard: { kind: "url", cardUrl: "https://modal.test/server-card" },
      }),
    );
  });

  it("passes the registry-import switch through to its link (#3398)", async () => {
    const user = userEvent.setup();
    const onOpenRegistryImport = vi.fn();
    renderWithMantine(
      <ServerImportCardModal
        opened
        existingIds={[]}
        onClose={vi.fn()}
        onAddServer={vi.fn()}
        onOpenRegistryImport={onOpenRegistryImport}
      />,
    );
    await user.click(
      screen.getByRole("button", { name: "Import from registry config" }),
    );
    expect(onOpenRegistryImport).toHaveBeenCalledTimes(1);
  });

  it("stays open when the add fails, and retries a failed lookup", async () => {
    const user = userEvent.setup();
    const onClose = vi.fn();
    renderWithMantine(
      <ServerImportCardModal
        opened
        existingIds={[]}
        onClose={onClose}
        onAddServer={vi.fn(async () => Promise.reject(new Error("nope")))}
      />,
    );
    await user.type(
      screen.getByLabelText("Card URL, MCP server URL, or domain"),
      "https://nothing.test/server-card",
    );
    await user.click(screen.getByRole("button", { name: "Fetch" }));
    await user.click(await screen.findByRole("button", { name: "Retry" }));
    await screen.findByRole("button", { name: "Retry" });
    await user.click(screen.getByRole("button", { name: "Back" }));
    const input = screen.getByLabelText("Card URL, MCP server URL, or domain");
    await user.clear(input);
    await user.type(input, "https://modal.test/server-card");
    await user.click(screen.getByRole("button", { name: "Fetch" }));
    await user.click(await screen.findByRole("button", { name: "Add Server" }));
    expect(await screen.findByText("nope")).toBeInTheDocument();
    expect(onClose).not.toHaveBeenCalled();
  });
});
