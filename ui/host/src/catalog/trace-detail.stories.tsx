import type { Meta, StoryObj } from "@storybook/react-vite";
import { expect } from "storybook/test";
import { TraceDetailView } from "../dashboards/trace/detail";
import { traceDetail } from "./fixtures";

const meta = {
  id: "components-trace-detail", title: "Components/Trace detail", component: TraceDetailView,
  args: { result: traceDetail, dark: false },
  render: (args, { globals }) => <TraceDetailView {...args} dark={globals.colorScheme === "dark"} />,
} satisfies Meta<typeof TraceDetailView>;
export default meta;
type Story = StoryObj<typeof meta>;
export const Checkout: Story = { play: async ({ canvas, canvasElement, userEvent }) => {
  const toggle = canvas.getByRole("switch", { name: /^Critical path/ });
  await expect(toggle).toBeChecked();
  await expect(canvas.getAllByRole("img", { name: /on critical path/ })).toHaveLength(4);
  const segments = () => canvasElement.querySelectorAll<HTMLElement>("[data-critical-path-segment]");
  await expect(segments()).toHaveLength(6);
  const rows = [...canvasElement.querySelectorAll<HTMLElement>("[data-waterfall] tbody tr")];
  const heights = rows.map(row => row.getBoundingClientRect().height);
  const lefts = rows.map(row => row.querySelector(".waterfall-toggle")!.getBoundingClientRect().left);
  const operationLefts = rows.map(row => row.querySelector(".waterfall-operation > p")!.getBoundingClientRect().left);
  for (const [i, row] of rows.entries()) {
    await expect(heights[i]).toBe(heights[0]);
    await expect(heights[i]).toBeLessThanOrEqual(32);
    await expect(lefts[i] - lefts[0]).toBe(Number(row.dataset.depth) * 16);
    await expect(operationLefts[i] - operationLefts[0]).toBe(Number(row.dataset.depth) * 16);
    await expect(row.querySelector(".waterfall-toggle")!.getBoundingClientRect().width).toBe(20);
  }
  for (const marked of segments()) {
    const base = marked.parentElement!.firstElementChild!;
    await expect(getComputedStyle(marked).backgroundColor).toBe(getComputedStyle(base).backgroundColor);
    await expect(Number(getComputedStyle(base).opacity)).toBeLessThan(1);
    await expect(marked.getBoundingClientRect().height).toBe(base.getBoundingClientRect().height);
  }
  const offPath = canvas.getByRole("img", { name: /^GET \/receipt on cart took 15 ms$/ });
  await expect(offPath.querySelector("[data-critical-path-segment]")).toBeNull();
  const offPathBase = offPath.firstElementChild!;
  await expect(Number(getComputedStyle(offPathBase).opacity)).toBeLessThan(1);
  await userEvent.click(toggle);
  await expect(toggle).not.toBeChecked();
  await expect(segments()).toHaveLength(0);
  await expect(getComputedStyle(offPathBase).opacity).toBe("1");
  await expect(canvas.queryAllByRole("img", { name: /on critical path/ })).toHaveLength(0);
  await userEvent.click(toggle);
  await expect(segments()).toHaveLength(6);
  await userEvent.click(canvas.getByRole("tab", { name: "Flame graph" }));
  await expect(canvas.queryByRole("switch", { name: /^Critical path/ })).toBeNull();
  await userEvent.click(canvas.getByRole("tab", { name: "Waterfall" }));
  await expect(canvas.getByRole("switch", { name: /^Critical path/ })).toBeChecked();
  await expect(segments()).toHaveLength(6);
  await expect(canvas.getByText(traceDetail.data.trace_id.slice(0, 8), { exact: true })).toHaveAttribute("title", traceDetail.data.trace_id);
  await expect(canvas.getByText(traceDetail.data.logs[0].body, { exact: true })).toBeVisible();
} };

export const CheckoutWithError: Story = {
  ...Checkout,
  args: { result: { ...traceDetail, data: { ...traceDetail.data, has_error: true, spans: traceDetail.data.spans.map((span, i) => i === 0 || span.operation === "GET /receipt" ? { ...span, status: "STATUS_CODE_ERROR" } : span) } } },
};
