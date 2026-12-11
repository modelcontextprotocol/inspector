/**
 * App-wide Mantine defaults for `TextInput`: the shared `md` radius.
 */

import { TextInput } from "@mantine/core";

export const ThemeTextInput = TextInput.extend({
  defaultProps: {
    radius: "md",
  },
});
