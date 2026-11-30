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
    expect(screen.getByText(/session will disconnect/)).toBeInTheDocument();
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

  it("says the grant will be revoked by default (#3099)", () => {
    renderWithMantine(
      <ClearOAuthConfirmModal
        opened
        serverName="remote"
        disconnects={false}
        onConfirm={vi.fn()}
        onCancel={vi.fn()}
      />,
    );
    expect(
      screen.getByText(/grant revoked at the authorization server/),
    ).toBeInTheDocument();
    expect(screen.queryByText(/stay valid/)).not.toBeInTheDocument();
  });

  it("warns that issued tokens stay valid when revoke on clear is off (#3099)", () => {
    renderWithMantine(
      <ClearOAuthConfirmModal
        opened
        serverName="remote"
        revokes={false}
        onConfirm={vi.fn()}
        onCancel={vi.fn()}
      />,
    );
    expect(screen.queryByText(/revoked at/)).not.toBeInTheDocument();
    expect(
      screen.getByText(/tokens already issued stay valid until they expire/),
    ).toBeInTheDocument();
    expect(screen.getByText(/session will disconnect/)).toBeInTheDocument();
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
