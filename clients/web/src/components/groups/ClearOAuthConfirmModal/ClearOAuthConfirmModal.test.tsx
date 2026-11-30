import { describe, it, expect, vi } from "vitest";
import userEvent from "@testing-library/user-event";
import { renderWithMantine, screen } from "../../../test/renderWithMantine";
import { ClearOAuthConfirmModal } from "./ClearOAuthConfirmModal";

describe("ClearOAuthConfirmModal", () => {
  it("does not render when closed", () => {
    renderWithMantine(
      <ClearOAuthConfirmModal
        opened={false}
        serverName="remote"
        onConfirm={vi.fn()}
        onCancel={vi.fn()}
      />,
    );
    expect(screen.queryByText(/Are you sure\?/)).not.toBeInTheDocument();
  });

  it("asks for confirmation, naming the server", () => {
    renderWithMantine(
      <ClearOAuthConfirmModal
        opened
        serverName="remote"
        onConfirm={vi.fn()}
        onCancel={vi.fn()}
      />,
    );
    expect(screen.getByRole("dialog", { name: "Clear OAuth" })).toBeVisible();
    expect(screen.getByText(/Are you sure\?/)).toBeInTheDocument();
    expect(screen.getByText("remote")).toBeInTheDocument();
  });

  it("says the session will disconnect by default", () => {
    renderWithMantine(
      <ClearOAuthConfirmModal
        opened
        serverName="remote"
        onConfirm={vi.fn()}
        onCancel={vi.fn()}
      />,
    );
    expect(screen.getByText(/the session will disconnect/)).toBeInTheDocument();
  });

  it("says only that the stored state goes when nothing disconnects", () => {
    renderWithMantine(
      <ClearOAuthConfirmModal
        opened
        serverName="remote"
        disconnects={false}
        onConfirm={vi.fn()}
        onCancel={vi.fn()}
      />,
    );
    expect(screen.queryByText(/disconnect/)).not.toBeInTheDocument();
    expect(
      screen.getByText(/Connect to run a fresh authorization flow/),
    ).toBeInTheDocument();
  });

  it("confirms with the Clear OAuth button", async () => {
    const user = userEvent.setup();
    const onConfirm = vi.fn();
    const onCancel = vi.fn();
    renderWithMantine(
      <ClearOAuthConfirmModal
        opened
        serverName="remote"
        onConfirm={onConfirm}
        onCancel={onCancel}
      />,
    );
    await user.click(screen.getByRole("button", { name: "Clear OAuth" }));
    expect(onConfirm).toHaveBeenCalledTimes(1);
    expect(onCancel).not.toHaveBeenCalled();
  });

  it("cancels with the Cancel button", async () => {
    const user = userEvent.setup();
    const onConfirm = vi.fn();
    const onCancel = vi.fn();
    renderWithMantine(
      <ClearOAuthConfirmModal
        opened
        serverName="remote"
        onConfirm={onConfirm}
        onCancel={onCancel}
      />,
    );
    await user.click(screen.getByRole("button", { name: "Cancel" }));
    expect(onCancel).toHaveBeenCalledTimes(1);
    expect(onConfirm).not.toHaveBeenCalled();
  });
});
