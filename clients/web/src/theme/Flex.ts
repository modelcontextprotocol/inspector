import { Flex } from "@mantine/core";

export const ThemeFlex = Flex.extend({
  styles: (_theme, props) => {
    if (props.variant === "screen") {
      return {
        root: {
          overflow: "hidden",
        },
      };
    }
    // A column that scrolls as a whole: the Tools and Events screens' stacked
    // layout on a narrow screen (#3172). A Mantine ScrollArea cannot be used
    // there, because the pane must keep the same ancestors in both layouts so
    // its form is not remounted, and a ScrollArea's table-display content box
    // breaks the side-by-side layout's height sharing.
    if (props.variant === "scrollColumn") {
      return {
        root: {
          overflowY: "auto",
          minHeight: 0,
        },
      };
    }
    return { root: {} };
  },
});
