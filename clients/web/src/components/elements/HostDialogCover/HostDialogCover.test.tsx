import type { ReactNode } from "react";
import { describe, it, expect, vi } from "vitest";
import userEvent from "@testing-library/user-event";
import { Drawer, Modal } from "@mantine/core";
import type { InspectorServerSettings } from "@inspector/core/mcp/types.js";
import { renderWithMantine, screen } from "../../../test/renderWithMantine";
import type { AppDownloadConfirmEntry } from "../../../lib/appDownloadConfirmController";
import { AppDownloadConfirmModal } from "../../groups/AppDownloadConfirmModal/AppDownloadConfirmModal";
import { ServerSettingsModal } from "../../groups/ServerSettingsModal/ServerSettingsModal";
import { ServerConfigModal } from "../../groups/ServerConfigModal/ServerConfigModal";
import { ServerRemoveConfirmModal } from "../../groups/ServerRemoveConfirmModal/ServerRemoveConfirmModal";
import { ClearOAuthConfirmModal } from "../../groups/ClearOAuthConfirmModal/ClearOAuthConfirmModal";
import { OutputValidationModal } from "../../groups/OutputValidationModal/OutputValidationModal";
import { UrlElicitationErrorModal } from "../../groups/UrlElicitationErrorModal/UrlElicitationErrorModal";
import { HostDialogCover } from "./HostDialogCover";
import { useHostDialogCovered } from "./useHostDialogCovered";

const download: AppDownloadConfirmEntry = {
  id: "app-download-0",
  appTitle: "Weather",
  count: 1,
  items: ["report.csv"],
};

/** The host's composition: the UI under the cover, the confirmation on top. */
function Host({
  pending,
  onDownloadSettle,
  children,
}: {
  pending: AppDownloadConfirmEntry | undefined;
  onDownloadSettle: (id: string, approved: boolean) => void;
  children: ReactNode;
}) {
  return (
    <>
      <HostDialogCover covered={pending !== undefined}>
        {children}
      </HostDialogCover>
      <AppDownloadConfirmModal entry={pending} onSettle={onDownloadSettle} />
    </>
  );
}

/**
 * Open `dialog` under a pending download confirmation, press Escape, and
 * check only the confirmation answered; then clear it and check Escape
 * reaches the dialog again. Returns nothing: every assertion is here.
 */
async function expectEscapeAnswersOnlyTheConfirmation(
  dialog: (onClose: () => void) => ReactNode,
  stillOpen: () => HTMLElement,
): Promise<void> {
  const onClose = vi.fn();
  const onDownloadSettle = vi.fn();
  const user = userEvent.setup();
  const { rerender } = renderWithMantine(
    <Host pending={download} onDownloadSettle={onDownloadSettle}>
      {dialog(onClose)}
    </Host>,
  );
  expect(screen.getByText("report.csv")).toBeInTheDocument();

  await user.keyboard("{Escape}");
  expect(onDownloadSettle).toHaveBeenCalledWith("app-download-0", false);
  expect(onClose).not.toHaveBeenCalled();
  expect(stillOpen()).toBeInTheDocument();

  rerender(
    <Host pending={undefined} onDownloadSettle={onDownloadSettle}>
      {dialog(onClose)}
    </Host>,
  );
  await user.keyboard("{Escape}");
  expect(onClose).toHaveBeenCalledTimes(1);
  expect(onDownloadSettle).toHaveBeenCalledTimes(1);
}

const emptySettings: InspectorServerSettings = {
  headers: [],
  env: [],
  metadata: {},
  connectionTimeout: 30000,
  requestTimeout: 60000,
  taskTtl: 60000,
  maxFetchRequests: 1000,
  roots: [],
};

describe("HostDialogCover", () => {
  function Probe() {
    return <>{useHostDialogCovered() ? "covered" : "uncovered"}</>;
  }

  it("publishes the cover to components that set their own keyboard props", () => {
    const { rerender } = renderWithMantine(
      <HostDialogCover covered>
        <Probe />
      </HostDialogCover>,
    );
    expect(screen.getByText("covered")).toBeInTheDocument();
    rerender(
      <HostDialogCover covered={false}>
        <Probe />
      </HostDialogCover>,
    );
    expect(screen.getByText("uncovered")).toBeInTheDocument();
  });

  it("reads uncovered outside any cover", () => {
    renderWithMantine(<Probe />);
    expect(screen.getByText("uncovered")).toBeInTheDocument();
  });

  describe.each([
    {
      kind: "Modal",
      render: (covered: boolean, onClose: () => void) => (
        <HostDialogCover covered={covered}>
          <Modal opened onClose={onClose} title="Plain">
            <button>inside</button>
          </Modal>
        </HostDialogCover>
      ),
    },
    {
      kind: "Modal.Root",
      render: (covered: boolean, onClose: () => void) => (
        <HostDialogCover covered={covered}>
          <Modal.Root opened onClose={onClose}>
            <Modal.Content aria-label="Plain">
              <Modal.Body>
                <button>inside</button>
              </Modal.Body>
            </Modal.Content>
          </Modal.Root>
        </HostDialogCover>
      ),
    },
    {
      kind: "Drawer",
      render: (covered: boolean, onClose: () => void) => (
        <HostDialogCover covered={covered}>
          <Drawer opened onClose={onClose} title="Plain">
            <button>inside</button>
          </Drawer>
        </HostDialogCover>
      ),
    },
    {
      kind: "Drawer.Root",
      render: (covered: boolean, onClose: () => void) => (
        <HostDialogCover covered={covered}>
          <Drawer.Root opened onClose={onClose}>
            <Drawer.Content aria-label="Plain">
              <Drawer.Body>
                <button>inside</button>
              </Drawer.Body>
            </Drawer.Content>
          </Drawer.Root>
        </HostDialogCover>
      ),
    },
  ])("a $kind beneath it", ({ render }) => {
    it("ignores Escape and is inert while covered, and recovers after", async () => {
      const onClose = vi.fn();
      const user = userEvent.setup();
      const { rerender } = renderWithMantine(render(true, onClose));
      const inside = screen.getByText("inside");
      expect(inside.closest("[inert]")).not.toBeNull();
      await user.keyboard("{Escape}");
      expect(onClose).not.toHaveBeenCalled();

      rerender(render(false, onClose));
      expect(screen.getByText("inside").closest("[inert]")).toBeNull();
      await user.keyboard("{Escape}");
      expect(onClose).toHaveBeenCalledTimes(1);
    });
  });

  describe("under a pending download confirmation", () => {
    it("keeps Server Settings open and unapplied while Escape declines the download", async () => {
      await expectEscapeAnswersOnlyTheConfirmation(
        (onClose) => (
          <ServerSettingsModal
            opened
            settings={emptySettings}
            serverType="streamable-http"
            isStdio={false}
            onClose={onClose}
            onSettingsChange={vi.fn()}
          />
        ),
        () => screen.getByText("Server Settings"),
      );
    });

    it("keeps what the user typed in the server form", async () => {
      const user = userEvent.setup();
      const onClose = vi.fn();
      const onDownloadSettle = vi.fn();
      const form = (pending: AppDownloadConfirmEntry | undefined) => (
        <Host pending={pending} onDownloadSettle={onDownloadSettle}>
          <ServerConfigModal
            opened
            mode="add"
            existingIds={[]}
            onClose={onClose}
            onSubmit={vi.fn()}
          />
        </Host>
      );
      const { rerender } = renderWithMantine(form(undefined));
      await user.type(screen.getByLabelText(/Server ID/i), "alpha");

      rerender(form(download));
      await user.keyboard("{Escape}");
      expect(onDownloadSettle).toHaveBeenCalledWith("app-download-0", false);
      expect(onClose).not.toHaveBeenCalled();

      rerender(form(undefined));
      expect(screen.getByLabelText(/Server ID/i)).toHaveValue("alpha");
    });

    it.each([
      {
        name: "Remove server confirmation",
        dialog: (onClose: () => void) => (
          <ServerRemoveConfirmModal
            opened
            target={{
              id: "alpha",
              name: "alpha",
              config: { type: "stdio", command: "node" },
              connection: { status: "disconnected" },
            }}
            onConfirm={vi.fn()}
            onCancel={onClose}
          />
        ),
        text: "Remove server?",
      },
      {
        name: "Clear OAuth confirmation",
        dialog: (onClose: () => void) => (
          <ClearOAuthConfirmModal
            opened
            serverName="alpha"
            onConfirm={vi.fn()}
            onCancel={onClose}
          />
        ),
        text: "Clear OAuth",
      },
      {
        name: "Output validation details",
        dialog: (onClose: () => void) => (
          <OutputValidationModal opened onClose={onClose} message="bad" />
        ),
        text: "Output schema validation",
      },
      {
        name: "URL elicitation details",
        dialog: (onClose: () => void) => (
          <UrlElicitationErrorModal opened onClose={onClose} details="x" />
        ),
        text: "URL elicitation required",
      },
    ])("keeps the $name open", async ({ dialog, text }) => {
      await expectEscapeAnswersOnlyTheConfirmation(
        dialog,
        () => screen.getAllByText(text)[0]!,
      );
    });
  });
});
