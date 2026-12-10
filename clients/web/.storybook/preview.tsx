/**
 * Storybook's global preview: wraps every story in the app's MantineProvider
 * (theme, CSS-variable resolver, fonts, App.css) and drives its color scheme
 * from the toolbar, so a story renders the way the app does.
 */

import type { Preview } from "@storybook/react-vite";
import { MantineProvider, useMantineColorScheme } from "@mantine/core";
import { Notifications } from "@mantine/notifications";
import "@mantine/core/styles.css";
import "@mantine/notifications/styles.css";
import "../src/theme/fonts/fonts.css";
import "../src/App.css";
import { theme } from "../src/theme/theme";
import { cssVariablesResolver } from "../src/theme/cssVariables";
import { useEffect } from "react";

// eslint-disable-next-line react-refresh/only-export-components -- Storybook requires this module to export its `preview` config, so the local wrapper cannot live in a components-only file
function ColorSchemeWrapper({
  colorScheme,
  children,
}: {
  colorScheme: "light" | "dark";
  children: React.ReactNode;
}) {
  const { setColorScheme } = useMantineColorScheme();

  useEffect(() => {
    setColorScheme(colorScheme);
  }, [colorScheme, setColorScheme]);

  return <>{children}</>;
}

const preview: Preview = {
  globalTypes: {
    colorScheme: {
      description: "Mantine color scheme",
      toolbar: {
        title: "Color Scheme",
        icon: "mirror",
        items: [
          { value: "light", title: "Light", icon: "sun" },
          { value: "dark", title: "Dark", icon: "moon" },
        ],
        dynamicTitle: true,
      },
    },
  },
  initialGlobals: {
    colorScheme: "light",
  },
  decorators: [
    (Story, context) => {
      const isFullscreen = context.parameters?.layout === "fullscreen";
      return (
        <MantineProvider
          theme={theme}
          defaultColorScheme="light"
          cssVariablesResolver={cssVariablesResolver}
        >
          <ColorSchemeWrapper
            colorScheme={context.globals.colorScheme ?? "light"}
          >
            <Notifications position="top-right" />
            {isFullscreen ? (
              <div style={{ height: "100vh", overflow: "hidden" }}>
                <Story />
              </div>
            ) : (
              <Story />
            )}
          </ColorSchemeWrapper>
        </MantineProvider>
      );
    },
  ],
  parameters: {
    controls: {
      matchers: {
        color: /(background|color)$/i,
        date: /Date$/i,
      },
    },
    a11y: {
      // `'error'` fails the Storybook play-function tests (part of `npm run local:gate`)
      // on any axe violation, so the zero-violation state this PR reached is
      // enforced going forward rather than being a point-in-time result.
      test: "error",
      // Stories render presentational components (and whole screens) in
      // isolation, outside the app's `AppShell` — which is what provides the
      // page landmarks (`<main>`, nav) in the real app. The `region` rule
      // ("all content must live inside a landmark") is therefore a page-level
      // concern that can't be satisfied in Storybook isolation and would fire on
      // essentially every story; it's covered by the app shell at runtime, not
      // by the components under test. Disable it here so the a11y panel surfaces
      // only rules the components can actually own.
      config: {
        rules: [{ id: "region", enabled: false }],
      },
    },
    layout: "centered",
  },
};

export default preview;
