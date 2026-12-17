import type { Meta, StoryObj } from "@storybook/react-vite";
import { expect, waitFor, within } from "storybook/test";
import { Product, pageParameters } from "../catalog/product";

const meta = {
  id: "layout-command-palette", title: "Layout/Command palette", component: Product,
  args: { path: "/dashboards" },
  parameters: pageParameters,
} satisfies Meta<typeof Product>;
export default meta;
type Story = StoryObj<typeof meta>;

export const Results: Story = {
  play: async ({ canvas, userEvent }) => {
    await userEvent.click(await canvas.findByRole("button", { name: /^(Search$|Search or jump to)/ }));
    const palette = within(await within(document.body).findByRole("dialog", { name: "Search or jump to" }));
    const input = palette.getByRole("combobox");
    await waitFor(() => expect(input).toHaveFocus());
    await expect(getComputedStyle(input).outlineStyle).toBe("none");
    const result = await palette.findByRole("option", { name: "Dashboards" });
    await waitFor(() => expect(result).toBeVisible());
  },
};

export const NoResults: Story = {
  play: async ({ canvas, userEvent }) => {
    const portal = within(document.body);
    await waitFor(() => expect(portal.queryByRole("dialog", { name: "Search or jump to" })).not.toBeInTheDocument());
    await userEvent.click(await canvas.findByRole("button", { name: /^(Search$|Search or jump to)/ }));
    const palette = within(await portal.findByRole("dialog", { name: "Search or jump to" }));
    await userEvent.type(palette.getByRole("combobox"), "no-matching-results");
    await expect(await palette.findByText("No results found.")).toBeVisible();
  },
};
