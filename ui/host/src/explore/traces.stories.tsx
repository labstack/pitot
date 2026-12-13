import type { Meta, StoryObj } from "@storybook/react-vite";
import { expect, screen } from "storybook/test";
import { Product, pageParameters } from "../catalog/product";
const meta = { id: "pages-traces", title: "Pages/Traces", component: Product, args: { path: "/traces" }, parameters: pageParameters } satisfies Meta<typeof Product>;
export default meta;
type Story = StoryObj<typeof meta>;
export const Ready: Story = { play: async ({ canvas, userEvent }) => {
  await expect(await canvas.findByRole("heading", { name: "Traces" })).toBeVisible();
  await userEvent.click(await canvas.findByRole("button", { name: "Results menu" }));
  await expect(await screen.findByRole("menuitem", { name: "Save to dashboard" })).toBeEnabled();
  await userEvent.keyboard("{Escape}");
  await expect((await canvas.findAllByText("POST /checkout", { exact: true }))[0]).toBeVisible();
} };
