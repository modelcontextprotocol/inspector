/**
 * App-wide Mantine defaults for `Switch`: a fully rounded (`xl`) radius.
 */

import { Switch } from "@mantine/core";

export const ThemeSwitch = Switch.extend({
  defaultProps: {
    radius: "xl",
  },
});
