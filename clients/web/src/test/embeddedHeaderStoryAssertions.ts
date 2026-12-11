import { expect, within } from "storybook/test";

/** Sub-pixel slack for comparing two rendered edges. */
const EDGE_TOLERANCE_PX = 1;

/**
 * The right edge of the list's content: its scroll viewport's box, less the
 * scrollbar gutter `offsetScrollbars` reserves, which is where the cards end.
 */
function listContentRight(canvasElement: HTMLElement): number {
  const viewport = canvasElement.querySelector(".mantine-ScrollArea-viewport");
  if (!(viewport instanceof HTMLElement)) {
    throw new Error("scroll viewport not found");
  }
  const gutter = parseFloat(getComputedStyle(viewport).paddingInlineEnd);
  return viewport.getBoundingClientRect().right - gutter;
}

/**
 * Assert an embedded monitoring panel's header with items (#3238): the
 * expand/collapse toggle in the title row, and the overflow menu at the right
 * of the row below, opposite the compact filter, its right edge lined up with
 * the list's cards rather than overshooting them into the scrollbar gutter.
 * `filterLabel` names the compact filter's trigger; `withToggle` is false for a
 * panel that has none (Logs). Shared by the Logs/Protocol/Network stories.
 */
export async function expectEmbeddedHeaderControls(
  canvasElement: HTMLElement,
  { filterLabel, withToggle }: { filterLabel: string; withToggle: boolean },
) {
  const canvas = within(canvasElement);
  const filter = canvas.getByRole("button", { name: filterLabel });
  const menu = canvas.getByRole("button", { name: "More actions" });
  const filterRow = filter.parentElement;
  await expect(filterRow?.lastElementChild).toBe(menu);
  if (withToggle) {
    const toggle = canvas.getByRole("button", {
      name: /^(Expand|Collapse) all$/,
    });
    await expect(filterRow).not.toContainElement(toggle);
  }
  await expect(
    Math.abs(
      menu.getBoundingClientRect().right - listContentRight(canvasElement),
    ),
  ).toBeLessThanOrEqual(EDGE_TOLERANCE_PX);
}

/**
 * Assert an empty embedded monitoring panel's header (#3238): nothing to
 * filter, sort, clear, export or expand, so the title stands alone.
 */
export async function expectEmbeddedHeaderTitleOnly(
  canvasElement: HTMLElement,
  title: string,
) {
  const canvas = within(canvasElement);
  await expect(canvas.getByText(title)).toBeInTheDocument();
  await expect(
    canvas.queryByRole("button", { name: "More actions" }),
  ).toBeNull();
  await expect(
    canvas.queryByRole("button", { name: /^(Expand|Collapse) all$/ }),
  ).toBeNull();
  await expect(canvas.queryByRole("button", { name: /^Filter / })).toBeNull();
}
