/**
 * The Flex and Group theme variants that pair a flat inline style with an
 * auto-assigned App.css class (#3142): the class must still land on the root,
 * since App.css keeps the nested / pseudo-selector half of each rule, and the
 * flat half must arrive as the variant's own style.
 */

import { describe, it, expect } from "vitest";
import { Flex, Group } from "@mantine/core";
import { renderWithMantine } from "../test/renderWithMantine";

describe("ThemeFlex class-bearing variants", () => {
  it("markdown assigns .markdown-content and its flat wrapping styles", () => {
    const { getByText } = renderWithMantine(<Flex variant="markdown">m</Flex>);
    const el = getByText("m");
    expect(el.className).toContain("markdown-content");
    expect(el.style.maxWidth).toBe("100%");
    expect(el.style.overflowWrap).toBe("anywhere");
  });

  it("resizeHandle assigns .resize-handle and keeps the background out of the inline style", () => {
    const { getByText } = renderWithMantine(
      <Flex variant="resizeHandle">r</Flex>,
    );
    const el = getByText("r");
    expect(el.className).toContain("resize-handle");
    expect(el.style.width).toBe("6px");
    expect(el.style.cursor).toBe("col-resize");
    // The resting background must stay in App.css, where `:hover` can
    // override it; an inline value would outrank the pseudo-selector.
    expect(el.style.backgroundColor).toBe("");
  });

  it("other variants assign no class", () => {
    const { getByText } = renderWithMantine(<Flex variant="screen">s</Flex>);
    const el = getByText("s");
    expect(el.className).not.toContain("markdown-content");
    expect(el.className).not.toContain("resize-handle");
  });
});

describe("ThemeGroup stackCell", () => {
  it("places the group in the shared, centered grid cell", () => {
    const { getByText } = renderWithMantine(
      <Group variant="stackCell">c</Group>,
    );
    const el = getByText("c");
    expect(el.style.gridArea).toContain("1 / 1");
    expect(el.style.placeSelf).toBe("center");
  });
});
