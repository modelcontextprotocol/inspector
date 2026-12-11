/**
 * App-wide Mantine defaults for `Select`: the shared `md` radius.
 */

import { Select } from "@mantine/core";

export const ThemeSelect = Select.extend({
  defaultProps: {
    radius: "md",
  },
});
