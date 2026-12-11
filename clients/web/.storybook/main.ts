/**
 * Storybook configuration for the web client: stories and MDX docs live beside
 * their components under `src/`, built with the React + Vite framework. The
 * vitest addon is what runs those stories as tests in the gate's Storybook
 * stage; a11y and docs add the accessibility and documentation panels.
 */

import type { StorybookConfig } from "@storybook/react-vite";

const config: StorybookConfig = {
  stories: ["../src/**/*.mdx", "../src/**/*.stories.@(js|jsx|mjs|ts|tsx)"],
  addons: [
    "@chromatic-com/storybook",
    "@storybook/addon-vitest",
    "@storybook/addon-a11y",
    "@storybook/addon-docs",
    "@storybook/addon-onboarding",
  ],
  framework: "@storybook/react-vite",
};
export default config;
