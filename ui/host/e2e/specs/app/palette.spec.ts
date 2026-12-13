import { test, expect } from "../../fixtures/test";

const traceId = "0123456789abcdef0123456789abcdef";

test("keeps palette search steady and opens services, trace IDs and unsent drafts", async ({ page }) => {
  const chatPosts: string[] = [];
  page.on("request", request => {
    if (request.method() === "POST" && /^\/api\/agent(?:\/runs)?$/.test(new URL(request.url()).pathname)) chatPosts.push(request.url());
  });
  await page.route("**/api/auth/status", async route => {
    const response = await route.fetch();
    await route.fulfill({ response, json: { ...await response.json(), agent_available: true } });
  });
  await page.route("**/api/agent/threads?*", route => route.fulfill({
    json: { items: [{ id: "palette-chat", title: "Checkout investigation" }], next_cursor: null },
  }));
  await page.route("**/api/telemetry/schema?*", async route => {
    const namespace = new URL(route.request().url()).searchParams.get("namespace");
    await route.fulfill({ json: namespace ? { services: [{ value: "server" }] } : {
      signals: { traces: { columns: [{ name: "namespace", values: [{ value: "monk" }, { value: "orbit" }] }] } },
    } });
  });
  await page.goto("/dashboards");
  await expect(page.getByRole("table", { name: "Dashboards" })).toBeVisible();
  await expect(page).toHaveURL(/\/dashboards\/?$/);
  await page.keyboard.press("Control+k");
  const palette = page.getByRole("dialog", { name: "Search or jump to" });
  const search = palette.getByRole("combobox");
  const groups = palette.getByRole("group");
  await expect(groups).toHaveCount(5);
  expect(await groups.evaluateAll(items => items.map(item => item.getAttribute("aria-label")))).toEqual([
    "Pages, 6 results", expect.stringMatching(/^Dashboards, \d+ results?$/), "Services, 2 results", "Chats, 1 result", "Actions, 3 results",
  ]);
  const initialY = (await search.boundingBox())!.y;
  const pages = palette.getByRole("group", { name: "Pages, 6 results" });
  await expect(pages.getByRole("option", { name: "Explore", selected: true })).toBeVisible();
  await expect(pages.getByRole("option", { name: "Settings" })).toHaveCount(0);
  await pages.getByRole("option", { name: "Show all 6" }).click();
  await expect(pages.getByRole("option", { name: "Settings" })).toBeVisible();
  await search.fill("no-such-result");
  await expect(palette.getByText("No results found.")).toBeVisible();
  expect(Math.abs((await search.boundingBox())!.y - initialY)).toBeLessThan(2);

  await search.fill("server", { timeout: 5000 });
  await expect(palette.getByRole("option", { name: "monk/server" })).toBeVisible();
  await expect(palette.getByRole("group", { name: "Services, 2 results" })).toBeVisible();
  await search.press("ArrowDown");
  const highlighted = palette.getByRole("option", { selected: true });
  await expect(highlighted).toBeVisible();
  await expect(search).toHaveAttribute("aria-activedescendant", (await highlighted.getAttribute("id"))!);
  await palette.getByRole("option", { name: "orbit/server" }).click();
  await expect(page).toHaveURL(/\/traces\?/);
  expect(decodeURIComponent(page.url())).toMatch(/namespace.*orbit/);
  expect(decodeURIComponent(page.url())).toMatch(/service.*server/);
  await page.keyboard.press("Meta+k");
  await page.context().grantPermissions(["clipboard-read", "clipboard-write"]);
  await page.evaluate(id => navigator.clipboard.writeText(id), traceId);
  await search.press(process.platform === "darwin" ? "Meta+v" : "Control+v");
  await expect(palette.locator("[data-action]").first()).toHaveText(`Open trace ${traceId}`);
  await search.press("Enter");
  await expect(page).toHaveURL(new RegExp(traceId));
  await expect(page.getByRole("dialog", { name: "Trace" })).toBeVisible();
  await page.getByRole("button", { name: "Close trace" }).click();
  await page.keyboard.press("Control+k");
  await search.fill("create dashboard with ai");
  await expect(palette.getByRole("option", { name: "Create dashboard with AI", selected: true })).toBeVisible();
  await search.press("Enter");
  const composer = page.getByRole("textbox", { name: "Message Pitot" });
  await expect(composer).toHaveValue(/^Build me a dashboard for my services/);
  await expect(composer).toBeFocused();
  expect(chatPosts).toEqual([]);
});
