/**
 * App-wide Mantine theme for `Input`: the input background from the
 * `--inspector-input-background` token.
 */

import { Input } from "@mantine/core";

export const ThemeInput = Input.extend({
  styles: () => ({
    input: {
      backgroundColor: "var(--inspector-input-background)",
    },
  }),
});
