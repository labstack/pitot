import { choosePanelView } from "../../tests/panel-view";
import { MantineProvider } from "@mantine/core";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { PanelCard } from "./panel-card";
import { StatViz } from "./viz/stat";
import { chartThemeFor } from "../../../panels/compile";
import { seriesSlot } from "../../../chart";
import type { Panel, PanelResult } from "../../../panels/types";

vi.mock("./echart-canvas", () => ({ EChartCanvas: ({ label }: { label: string }) => <div role="img" aria-label={label} /> }));
const panel: Panel = { id: "p", title: "Latency", viz: "timeseries", query: { from: "spans" }, drill: "traces" };
const result: PanelResult = { id: "p", status: "ok", elapsed_ms: 1, frame: { columns: [{ name: "time", role: "time", type: "time" }, { name: "p95", role: "measure", type: "number", unit: "ms" }], values: [[1000], [500]], rows: 1 }, sql: "SELECT 1" };
const cleanup: (() => void)[] = [];
beforeEach(() => vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true));
afterEach(async () => { await act(async () => cleanup.splice(0).forEach(fn => fn())); vi.restoreAllMocks(); document.body.innerHTML = ""; });
async function render(p = panel, dark = false) {
  const host = document.createElement("div"); document.body.append(host); const root = createRoot(host); cleanup.push(() => root.unmount());
  await act(async () => root.render(<MantineProvider forceColorScheme={dark ? "dark" : "light"}><PanelCard panel={p} title={p.title} result={result} loading={false} height={300} group="g" editing={false} agentAvailable={false} onView={vi.fn()} onCopyLink={vi.fn()} onExplain={vi.fn()} /></MantineProvider>));
  return host;
}
it.each([false, true])("uses the same menu to open data, copy the spec and return to the chart (%s)", async dark => {
  const authored = { ...panel, grid: { x: 0, y: 0, w: 6, h: 4 } };
  const host = await render(authored, dark);
  expect((host.querySelector('[data-panel-title]') as HTMLElement).style.fontSize).toBe("var(--mantine-font-size-lg)");
  await choosePanelView(host, "Data");
  expect(host.querySelector("table")?.textContent).toContain("500 ms");
  expect(host.textContent).toContain("SELECT 1");
  await choosePanelView(host, "Spec");
  expect(JSON.parse(host.querySelector("pre")!.textContent!)).toEqual(panel);
  expect(host.querySelector('[data-panel-spec] button')).not.toBeNull();
  await choosePanelView(host, "Chart");
  expect(host.querySelector('[role="img"]')).not.toBeNull();
});

describe("headline panel values", () => {
  it("shows a flat comparison without a direction or sign", async () => {
    const host = document.createElement("div"); document.body.append(host); const root = createRoot(host); cleanup.push(() => root.unmount());
    await act(async () => root.render(<MantineProvider><StatViz panel={{ ...panel, viz: "stat", reduce: "last" }} result={{ ...result, previous: result.frame }} /></MantineProvider>));
    expect(host.querySelector("[data-stat-delta]")?.textContent).toBe("0%");
    expect(host.textContent).not.toMatch(/[▲▼]/);
  });
  it("honours comparison off and health/threshold badge labels", async () => {
    const host = document.createElement("div"); document.body.append(host); const root = createRoot(host); cleanup.push(() => root.unmount());
    const health = { health: "unhealthy", counts: { healthy: 0, degraded: 0, unhealthy: 1, unknown: 0 }, total_spans: 1, requests: 1, request_errors: 0, error_rate: 10, service_count: 1, error_trend: [] };
    await act(async () => root.render(<MantineProvider><StatViz compare={false} panel={{ ...panel, viz: "stat", reduce: "last" }} result={{ ...result, previous: result.frame, frame: { ...result.frame!, health } }} /></MantineProvider>));
    expect(host.querySelector('[data-stat-delta]')).toBeNull(); expect(host.querySelector('[data-stat-status]')?.textContent).toBe("Unhealthy");
    await act(async () => root.render(<MantineProvider><StatViz panel={{ ...panel, viz: "stat", reduce: "last", thresholds: [{ value: 100, status: "warn", label: "Budget breached" }] }} result={result} /></MantineProvider>));
    expect(host.querySelector('[data-stat-status]')?.textContent).toBe("Budget breached");
  });
  it.each([false, true])("renders bold value, threshold pill, range delta and slot-zero area (%s)", async dark => {
    const host = document.createElement("div"); document.body.append(host); const root = createRoot(host); cleanup.push(() => root.unmount());
    const p: Panel = { ...panel, viz: "stat", reduce: "last", better: "lower", thresholds: [{ value: 800, status: "warn" }] };
    const f = { ...result.frame!, values: [[0, 1800000, 3599999], [800, 1010, 1010]], rows: 3 };
    const r = { ...result, frame: f, previous: { ...f, values: [f.values[0], [344, 344, 344]] }, from_ms: 0, to_ms: 3600000 };
    await act(async () => root.render(<MantineProvider><StatViz panel={p} result={r} dark={dark} /></MantineProvider>));
    expect(host.querySelector("[data-labstack-stat] [data-stat-value]")?.textContent).toBe("1.01 s");
    expect(host.querySelector('[data-stat-status]')?.textContent).toBe("Degraded");
    expect(host.querySelector('[data-stat-status] .mantine-Badge-root')).not.toBeNull();
    expect(host.querySelector("[data-stat-delta]")?.textContent).toBe("+194%");
    expect(host.textContent).toContain("vs previous hour");
    expect(host.textContent).toContain("Worsened");
    const svg = host.querySelector("svg[data-sparkline], svg:has([data-sparkline-area])")!; expect(svg.getAttribute("height")).toBe("32");
    expect(svg.querySelector('[data-sparkline-area]')?.getAttribute("fill")).toBe(seriesSlot(0, dark));
    expect(svg.querySelector('[data-sparkline-area]')?.getAttribute("opacity")).toBe("0.18");
    expect(svg.querySelector('[data-sparkline-line]')?.getAttribute("stroke")).toBe(seriesSlot(0, dark));
    expect(chartThemeFor(dark).status.warn).toBeTruthy();
  });
  it.each([["higher", "bad", "Unhealthy"], ["lower", "ok", "Healthy"]] as const)("uses %s direction and a previous-day percentage-points delta", async (better, status, label) => {
    const host = document.createElement("div"); document.body.append(host); const root = createRoot(host); cleanup.push(() => root.unmount());
    const f = { ...result.frame!, columns: [{ ...result.frame!.columns[0] }, { ...result.frame!.columns[1], unit: "percent" }], values: [[0], [4.1]], rows: 1 };
    await act(async () => root.render(<MantineProvider><StatViz panel={{ ...panel, viz: "stat", reduce: "last", better, thresholds: [{ value: 5, status: "bad" }] }} result={{ ...result, frame: f, previous: { ...f, values: [[0], [7.1]] }, from_ms: 0, to_ms: 86400000 }} /></MantineProvider>));
    expect(host.textContent).toContain(label);
    expect(host.querySelector("[data-stat-delta]")?.textContent).toBe("−3.0 pts");
    expect(host.textContent).toContain("vs previous day");
    expect(host.textContent).toContain(status === "ok" ? "Improved" : "Worsened");
  });
});
