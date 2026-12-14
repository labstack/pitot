import type { Meta, StoryObj } from "@storybook/react-vite";
import { expect, screen } from "storybook/test";
import { Product, pageParameters } from "../catalog/product";
const meta = { id: "pages-logs", title: "Pages/Logs", component: Product, args: { path: "/logs" }, parameters: { ...pageParameters,  } } satisfies Meta<typeof Product>;
export default meta;
type Story = StoryObj<typeof meta>;
export const Ready: Story = { play: async ({ canvas, userEvent }) => {
  await expect(await canvas.findByRole("heading", { name: "Logs" })).toBeVisible();
  await expect(await canvas.findByRole("application", { name: "Log volume by severity: 3 series" })).toBeVisible();
  await userEvent.click(await canvas.findByRole("button", { name: "Results menu" }));
  await expect(await screen.findByRole("menuitem", { name: "Save to dashboard" })).toBeEnabled();
  await userEvent.keyboard("{Escape}");
  await expect(await canvas.findByText("Payment authorization retried after 300 ms", { exact: true })).toBeVisible();
} };
