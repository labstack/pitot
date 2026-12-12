import type { Meta, StoryObj } from "@storybook/react-vite";
import { expect } from "storybook/test";
import { Product, pageParameters } from "../catalog/product";

const meta = {
  id: "pages-dashboards", title: "Pages/Dashboards", component: Product,
  args: { path: "/dashboards" },
  parameters: { ...pageParameters, docs: { ...pageParameters.docs, description: { component: "The index lists dashboards and marks the default. The app home opens the default dashboard." } } },
} satisfies Meta<typeof Product>;
export default meta;
type Story = StoryObj<typeof meta>;
export const NoDashboards: Story = { parameters: { scenario: { empty: true } }, play: async ({ canvas }) => { await expect(await canvas.findByRole("heading", { name: "No dashboards yet" })).toBeVisible(); } };
export const ListsDashboards: Story = { play: async ({ canvas }) => { await expect(await canvas.findByRole("link", { name: "Commerce health" })).toBeVisible(); } };

export const RootRedirect: Story = { args: { path: "/" }, play: async ({ canvas }) => {
  await expect(await canvas.findByRole("heading", { name: "Commerce health" })).toBeVisible();
} };
