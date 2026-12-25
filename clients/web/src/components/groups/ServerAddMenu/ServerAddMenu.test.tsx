import { describe, it, expect, vi } from "vitest";
import userEvent from "@testing-library/user-event";
import { renderWithMantine, screen } from "../../../test/renderWithMantine";
import { ServerAddMenu } from "./ServerAddMenu";

describe("ServerAddMenu", () => {
  it("renders the trigger button", () => {
    renderWithMantine(
      <ServerAddMenu
        onAddManually={() => {}}
        onImportConfig={() => {}}
        onImportServerJson={() => {}}
        onImportServerCard={() => {}}
      />,
    );
    expect(
      screen.getByRole("button", { name: /Add Servers/ }),
    ).toBeInTheDocument();
  });

  it("ends every item in an ellipsis, since each opens a dialog (#3398)", async () => {
    const user = userEvent.setup();
    renderWithMantine(
      <ServerAddMenu
        onAddManually={vi.fn()}
        onImportConfig={vi.fn()}
        onImportServerJson={vi.fn()}
        onImportServerCard={vi.fn()}
      />,
    );
    await user.click(screen.getByRole("button", { name: /Add Servers/ }));
    const items = await screen.findAllByRole("menuitem");
    expect(items.map((item) => item.textContent)).toEqual([
      "Add manually…",
      "Import from client config…",
      "Import from registry config…",
      "Import from Server Card…",
    ]);
  });

  it("invokes onAddManually when 'Add manually' is clicked", async () => {
    const user = userEvent.setup();
    const onAddManually = vi.fn();
    renderWithMantine(
      <ServerAddMenu
        onAddManually={onAddManually}
        onImportConfig={() => {}}
        onImportServerJson={() => {}}
        onImportServerCard={() => {}}
      />,
    );
    await user.click(screen.getByRole("button", { name: /Add Servers/ }));
    const item = screen.getByRole("menuitem", {
      name: /Add manually/,
      hidden: true,
    });
    await user.click(item);
    expect(onAddManually).toHaveBeenCalledTimes(1);
  });

  it("invokes onImportConfig when 'Import from client config' is clicked", async () => {
    const user = userEvent.setup();
    const onImportConfig = vi.fn();
    renderWithMantine(
      <ServerAddMenu
        onAddManually={() => {}}
        onImportConfig={onImportConfig}
        onImportServerJson={() => {}}
        onImportServerCard={() => {}}
      />,
    );
    await user.click(screen.getByRole("button", { name: /Add Servers/ }));
    const item = screen.getByRole("menuitem", {
      name: /Import from client config/,
      hidden: true,
    });
    await user.click(item);
    expect(onImportConfig).toHaveBeenCalledTimes(1);
  });

  it("invokes onImportServerJson when 'Import from registry config' is clicked", async () => {
    const user = userEvent.setup();
    const onImportServerJson = vi.fn();
    renderWithMantine(
      <ServerAddMenu
        onAddManually={() => {}}
        onImportConfig={() => {}}
        onImportServerJson={onImportServerJson}
        onImportServerCard={() => {}}
      />,
    );
    await user.click(screen.getByRole("button", { name: /Add Servers/ }));
    const item = screen.getByRole("menuitem", {
      name: /Import from registry config/,
      hidden: true,
    });
    await user.click(item);
    expect(onImportServerJson).toHaveBeenCalledTimes(1);
  });

  it("invokes onImportServerCard when 'Import from Server Card…' is clicked", async () => {
    const user = userEvent.setup();
    const onImportServerCard = vi.fn();
    renderWithMantine(
      <ServerAddMenu
        onAddManually={() => {}}
        onImportConfig={() => {}}
        onImportServerJson={() => {}}
        onImportServerCard={onImportServerCard}
      />,
    );
    await user.click(screen.getByRole("button", { name: /Add Servers/ }));
    const item = screen.getByRole("menuitem", {
      name: /Import from Server Card/,
      hidden: true,
    });
    await user.click(item);
    expect(onImportServerCard).toHaveBeenCalledTimes(1);
  });
});
