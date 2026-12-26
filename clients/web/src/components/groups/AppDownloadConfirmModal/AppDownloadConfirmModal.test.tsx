import { describe, it, expect, vi } from "vitest";
import userEvent from "@testing-library/user-event";
import {
  fireEvent,
  renderWithMantine,
  screen,
  waitFor,
} from "../../../test/renderWithMantine";
import { AppDownloadConfirmModal } from "./AppDownloadConfirmModal";

const entry = {
  id: "app-download-0",
  appTitle: "Weather",
  count: 2,
  items: ["report.csv", "↗ https://example.com/a.pdf"],
};

describe("AppDownloadConfirmModal", () => {
  it("renders nothing while no confirmation is pending", () => {
    renderWithMantine(
      <AppDownloadConfirmModal entry={undefined} onSettle={vi.fn()} />,
    );
    expect(
      screen.queryByRole("dialog", { name: "Download from MCP App" }),
    ).not.toBeInTheDocument();
  });

  it("names the app, the count and every item", () => {
    renderWithMantine(
      <AppDownloadConfirmModal entry={entry} onSettle={vi.fn()} />,
    );
    expect(
      screen.getByRole("dialog", { name: "Download from MCP App" }),
    ).toBeVisible();
    expect(screen.getByText("Weather")).toBeInTheDocument();
    expect(screen.getByText(/wants to download or open 2 item/)).toBeVisible();
    expect(screen.getByText("report.csv")).toBeInTheDocument();
    expect(screen.getByText("↗ https://example.com/a.pdf")).toBeInTheDocument();
  });

  it("approves on Download", async () => {
    const onSettle = vi.fn();
    renderWithMantine(
      <AppDownloadConfirmModal entry={entry} onSettle={onSettle} />,
    );
    await userEvent.click(screen.getByRole("button", { name: "Download" }));
    expect(onSettle).toHaveBeenCalledWith("app-download-0", true);
  });

  it("declines on Cancel", async () => {
    const onSettle = vi.fn();
    renderWithMantine(
      <AppDownloadConfirmModal entry={entry} onSettle={onSettle} />,
    );
    await userEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(onSettle).toHaveBeenCalledWith("app-download-0", false);
  });

  it("declines when the dialog is closed with Escape", async () => {
    const onSettle = vi.fn();
    renderWithMantine(
      <AppDownloadConfirmModal entry={entry} onSettle={onSettle} />,
    );
    await userEvent.keyboard("{Escape}");
    expect(onSettle).toHaveBeenCalledWith("app-download-0", false);
  });

  it("starts each queued confirmation with focus back on Cancel", async () => {
    const onSettle = vi.fn();
    const { rerender } = renderWithMantine(
      <AppDownloadConfirmModal entry={entry} onSettle={onSettle} />,
    );
    await waitFor(() =>
      expect(screen.getByRole("button", { name: "Cancel" })).toHaveFocus(),
    );
    screen.getByRole("button", { name: "Download" }).focus();

    rerender(
      <AppDownloadConfirmModal
        entry={{ ...entry, id: "app-download-1", items: ["next.csv"] }}
        onSettle={onSettle}
      />,
    );
    expect(screen.getByText("next.csv")).toBeInTheDocument();
    await waitFor(() =>
      expect(screen.getByRole("button", { name: "Cancel" })).toHaveFocus(),
    );
  });

  it("cannot be approved while held, by pointer or keyboard, but can be declined", async () => {
    const onSettle = vi.fn();
    const held = { ...entry, approvalHeld: true };
    const { rerender } = renderWithMantine(
      <AppDownloadConfirmModal entry={held} onSettle={onSettle} />,
    );
    const download = screen.getByRole("button", { name: "Download" });
    const cancel = screen.getByRole("button", { name: "Cancel" });
    await waitFor(() => expect(cancel).toHaveFocus());

    fireEvent.click(download);
    download.focus();
    expect(download).not.toHaveFocus();
    await userEvent.tab();
    expect(download).not.toHaveFocus();
    expect(onSettle).not.toHaveBeenCalled();

    cancel.focus();
    await userEvent.keyboard("{Enter}");
    expect(onSettle).toHaveBeenCalledExactlyOnceWith("app-download-0", false);

    // Released: focus has not moved to Download by itself.
    rerender(<AppDownloadConfirmModal entry={entry} onSettle={onSettle} />);
    expect(cancel).toHaveFocus();
    await userEvent.click(download);
    expect(onSettle).toHaveBeenLastCalledWith("app-download-0", true);
  });

  it("closes when its entry is withdrawn without an answer", () => {
    const onSettle = vi.fn();
    const { rerender } = renderWithMantine(
      <AppDownloadConfirmModal entry={entry} onSettle={onSettle} />,
    );
    rerender(<AppDownloadConfirmModal entry={undefined} onSettle={onSettle} />);
    expect(screen.queryByText("report.csv")).not.toBeInTheDocument();
    expect(onSettle).not.toHaveBeenCalled();
  });
});
