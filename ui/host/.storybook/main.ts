import { withDesignConfig } from "@labstack/design/preset";
import { themeAlias } from "../build/theme.ts";
import type { StorybookConfig } from "@storybook/react-vite";

// Local review only, never published.
const config: StorybookConfig = {
  framework: "@storybook/react-vite",
  stories: ["../src/**/*.stories.tsx"],
  storySorts: [{ order: ["Pages", "Flows", "Components", "Layout", "Embedded"] }],
  staticDirs: [{ from: "../node_modules/.cache/pitot-catalog-apps", to: "/catalog-apps" }],
  viteFinal: vite => ({
    ...vite,
    resolve: { ...vite.resolve, alias: [...themeAlias, ...(Array.isArray(vite.resolve?.alias) ? vite.resolve.alias : Object.entries(vite.resolve?.alias ?? {}).map(([find, replacement]) => ({ find, replacement })))] },
    plugins: (vite.plugins ?? []).filter(plugin => !plugin || typeof plugin !== "object" || !("name" in plugin) || !/tanstack|exclude-product-catalog/.test(String(plugin.name))),
    server: { ...vite.server, fs: { allow: ["../.."] } },
  }),
};

export default withDesignConfig(config, {
  includeDeps: ["@tanstack/react-query", "@tanstack/react-router", "react-markdown", "remark-gfm", "@phosphor-icons/react", "react-grid-layout", "@modelcontextprotocol/ext-apps/app-bridge", "@modelcontextprotocol/client"],
});
