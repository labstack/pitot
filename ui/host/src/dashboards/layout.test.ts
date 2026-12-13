import { readFileSync } from "node:fs";
import { expect, it } from "vitest";
import { contentRows, defaultRows, fragmentPanelHeight, fullscreenPanelHeight, gridPixels, pixels, savedLayout, unitsPerRow, usesContentHeight } from "./layout";

it("uses content height for un-sized stats and preserves authored heights", () => {
  const stat = { id: "stat", title: "Stat", viz: "stat" as const };
  for (const height of [undefined, "s"] as const) {
    expect(defaultRows({ ...stat, height })).toBe(4);
    expect(fragmentPanelHeight({ ...stat, height })).toBe(height ? pixels(4) : undefined);
  }
  expect(fragmentPanelHeight({ ...stat, height: "m" })).toBe(pixels(6));
  expect(fragmentPanelHeight({ ...stat, height: "l" })).toBe(pixels(10));
  expect(fragmentPanelHeight({ ...stat, grid: { x: 0, y: 0, w: 3, h: 3 } })).toBe(pixels(3));
});

it("keeps compact panels content-sized in the fullscreen view", () => {
  for (const viz of ["stat", "gauge", "text"] as const) {
    expect(fullscreenPanelHeight({ id: "p", title: "Panel", viz, grid: { x: 0, y: 0, w: 6, h: 10 } }, 760)).toBeUndefined();
  }
  const chart = { id: "p", title: "Panel", viz: "timeseries" as const, grid: { x: 0, y: 0, w: 6, h: 6, auto_height: true } };
  expect(usesContentHeight(chart)).toBe(false);
  expect(fullscreenPanelHeight(chart, 760)).toBe(760);
});

it("mirrors the Go height tables and row unit for every size and visualization", () => {
  const go = readFileSync("../../internal/dashboard/layout.go", "utf8");
  const table = (name: string) => {
    const match = go.match(new RegExp(`var ${name} = map\\[string\\]int\\{([^}]+)\\}`));
    expect(match, `Go ${name} table`).not.toBeNull();
    return Object.fromEntries([...match![1].matchAll(/"([^"]+)":\s*(\d+)/g)].map(([, key, value]) => [key, Number(value)]));
  };
  const heights = table("heightRows"), minimums = table("minimumRows");
  expect(pixels(1)).toBe(Number(go.match(/const RowHeight = (\d+)/)![1]));
  for (const viz of ["stat", "gauge", "timeseries", "bar", "table", "text", "heatmap", "histogram", "scatter", "state_timeline", "logs", "log_patterns", "traces", "service_map", "health"] as const) {
    for (const height of ["s", "m", "l"] as const) {
      expect(defaultRows({ id: "p", title: "P", viz, height })).toBe(Math.max(heights[height], minimums[viz] ?? 0));
    }
  }
});

it("rounds content to four pixels without changing the persisted row scale", () => {
  expect(gridPixels(contentRows(155))).toBe(156);
  const items = [{ i: "table", x: 0, y: 0, w: 12, h: contentRows(155) },
    { i: "plot", x: 0, y: contentRows(155), w: 12, h: 6 * unitsPerRow }];
  expect(savedLayout(items)).toMatchObject([{ y: 0, h: 4 }, { y: 4, h: 6 }]);
});
