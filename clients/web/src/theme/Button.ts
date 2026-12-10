/**
 * App-wide Mantine defaults for `Button`: the shared `md` radius.
 */

import { Button } from "@mantine/core";

export const ThemeButton = Button.extend({
  defaultProps: {
    radius: "md",
  },
});
