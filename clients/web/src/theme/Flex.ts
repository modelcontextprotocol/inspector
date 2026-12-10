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
    // there, because the cards must keep the same ancestors in both layouts so
    // they are not remounted, and a ScrollArea's table-display content box
    // breaks the side-by-side layout's height sharing.
    if (props.variant === "scrollColumn") {
      return {
        root: {
          overflowY: "auto",
          minHeight: 0,
        },
      };
    }
    // Sorts an item after its siblings in a flex container: the Tools run
    // history, placed below the result in the stacked layout (#3172) while it
    // stays under the form pane in the DOM so it is never remounted.
    if (props.variant === "stackedLast") {
      return { root: { order: 1 } };
    }
    return { root: {} };
  },
});
