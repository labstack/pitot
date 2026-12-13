import { test, expect } from "../../fixtures/test";

test.beforeEach(async ({ page }) => {
  await page.setViewportSize({ width: 1100, height: 630 });
  await page.route("**/api/auth/status", async route => {
    const response = await route.fetch();
    await route.fulfill({ response, json: { ...await response.json(), agent_available: true } });
  });
  await page.route("**/api/agent/threads?*", route => route.fulfill({ json: {
    items: Array.from({ length: 12 }, (_, i) => ({ id: `recent-${i}`, title: `Recent investigation ${i}` })),
    next_cursor: null,
  } }));
});

test("reveals the active dashboard again when the rail is expanded", async ({ page }) => {
  await page.goto("/");
  const navigation = page.getByRole("navigation", { name: "Navigation" });
  const viewport = navigation.locator(".mantine-ScrollArea-viewport");
  const active = navigation.getByRole("link", { name: /System overview/ }).and(navigation.locator('[aria-current="page"]'));
  await expect(active).toBeVisible();
  const scrollPosition = () => viewport.evaluate(node => node.scrollTop);
  await expect.poll(scrollPosition).toBeGreaterThan(0);

  await page.getByRole("button", { name: "Collapse navigation" }).click();
  await expect(viewport).toHaveCount(0);
  await page.getByRole("button", { name: "Expand navigation" }).click();
  await expect(active).toBeVisible();
  await expect.poll(scrollPosition, { timeout: 3000 }).toBeGreaterThan(0);
  await expect(active).toBeInViewport({ ratio: 0.9 });
});

test("reveals the active dashboard when its saved section is opened", async ({ page }) => {
  await page.addInitScript(() => localStorage.setItem("pitot.rail.dashboards", "closed"));
  await page.goto("/");
  const navigation = page.getByRole("navigation", { name: "Navigation" });
  const section = navigation.getByRole("button", { name: "Saved dashboards", expanded: false });
  await expect(navigation.getByRole("link", { name: "Recent investigation 0" })).toBeVisible();
  await expect(section).toBeVisible();
  await section.evaluate((button: HTMLButtonElement) => button.click());
  const active = navigation.getByRole("link", { name: /System overview/ }).and(navigation.locator('[aria-current="page"]'));
  await expect(active).toBeInViewport({ ratio: 0.9, timeout: 3000 });
});
