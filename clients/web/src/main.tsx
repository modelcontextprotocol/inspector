/**
 * Browser bootstrap for the web SPA: mounts `App` under StrictMode inside the
 * `MantineProvider` carrying the project theme and CSS-variable resolver, plus
 * the global stylesheets. Excluded from the web coverage whitelist as a
 * bootstrap.
 */

import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { MantineProvider } from "@mantine/core";
import { Notifications } from "@mantine/notifications";
import "@mantine/core/styles.css";
import "@mantine/notifications/styles.css";
import "./theme/fonts/fonts.css";
import "./App.css";
import { theme } from "./theme/theme";
import { cssVariablesResolver } from "./theme/cssVariables";
import App from "./App";

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <MantineProvider
      theme={theme}
      defaultColorScheme="auto"
      cssVariablesResolver={cssVariablesResolver}
    >
      <Notifications position="bottom-right" />
      <App />
    </MantineProvider>
  </StrictMode>,
);
