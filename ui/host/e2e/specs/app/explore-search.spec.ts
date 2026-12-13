import { test, expect } from "../../fixtures/test";

test("keeps the Explore editor and Run button in place while typing, running and showing a problem", async ({ page }) => {
  await page.goto("/explore");
  const editor = page.getByRole("textbox", { name: "PitotQL query" });
  const run = page.getByRole("button", { name: "Run", exact: true });
  await expect(editor).toBeVisible();
  await page.evaluate(() => document.fonts.ready);
  const editorTop = (await editor.boundingBox())!.y;
  const runTop = (await run.boundingBox())!.y;
  const sameTop = async () => {
    expect(Math.abs((await editor.boundingBox())!.y - editorTop)).toBeLessThanOrEqual(1);
    expect(Math.abs((await run.boundingBox())!.y - runTop)).toBeLessThanOrEqual(1);
  };
  await editor.fill("spans | count() by service");
  await sameTop();
  await run.click();
  await expect(page.locator("[data-panel-body]").getByRole("application", { name: /bar chart/ })).toBeVisible();
  await expect(page.getByRole("heading", { name: "Query results" })).toBeVisible();
  await sameTop();
  await editor.fill("spans | countt() by service");
  await run.click();
  await expect(page.getByRole("alert").filter({ hasText: "Unknown function countt." })).toBeVisible();
  await sameTop();
});

test("reveals trace row actions when reached by keyboard", async ({ page }) => {
  await page.goto("/traces");
  const row = page.locator("[data-search-page] tbody tr").first();
  await page.mouse.move(0, 0);
  await expect(row).toBeVisible();
  const copy = row.getByRole("button", { name: "Copy trace ID" });
  await expect(copy).toHaveCSS("opacity", "0");
  await row.focus();
  await expect(copy).toHaveCSS("opacity", "1");
  const trace = row.locator("button[data-trace-id]");
  await trace.press("Tab");
  await expect(copy).toBeFocused();
  await expect(copy).toHaveCSS("opacity", "1");
});

test("inspects the full trace histogram with the keyboard", async ({ page }) => {
  await page.goto("/traces");
  const chart = page.getByRole("application", { name: /Trace duration/ });
  await expect(chart).toBeVisible();
  await chart.press("ArrowRight");
  await expect(chart.locator("[aria-live]").filter({ hasText: /Traces.*ms|Traces.* s/ })).toBeAttached();
});

test("contains wide Explore results in a horizontal scroll region", async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto("/explore?tab=sql");
  const editor = page.getByRole("textbox", { name: "Explore SQL" });
  const columns = Array.from({ length: 24 }, (_, index) => `service AS label_${index}`).join(", ");
  await editor.fill(`SELECT ${columns} FROM spans WHERE $__window(start_time) LIMIT 1`);
  await page.getByRole("button", { name: "Run", exact: true }).click();
  const region = page.getByRole("region", { name: "Query result table" });
  await expect(region.getByRole("row")).toHaveCount(2);
  await expect(page.getByRole("heading", { name: "Query results" })).toBeVisible();
  expect(await region.evaluate(node => node.scrollWidth > node.clientWidth)).toBe(true);
  await region.focus();
  await region.press("ArrowRight");
  await expect.poll(() => region.evaluate(node => node.scrollLeft)).toBeGreaterThan(0);
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(1440);
  expect(await region.evaluate(node => node.scrollHeight)).toBe(await region.evaluate(node => node.clientHeight));
});
