import { test, expect } from "../../fixtures/test";

const traceId = "0123456789abcdef0123456789abcdef";

test("closes phone navigation when the palette starts a new chat on the chat page", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.route("**/api/auth/status", async route => {
    const response = await route.fetch();
    await route.fulfill({ response, json: { ...await response.json(), agent_available: true } });
  });
  await page.goto("/chat");
  const navigation = page.getByRole("button", { name: "Open navigation" });
  await navigation.click();
  const drawer = page.getByRole("dialog").filter({ has: page.getByRole("navigation", { name: "Navigation" }) });
  await expect(drawer).toBeVisible();
  await page.keyboard.press("Control+k");
  const palette = page.getByRole("dialog", { name: "Search or jump to" });
  await palette.getByRole("option", { name: "New chat", exact: true }).click();
  await expect(page).toHaveURL(/\/chat$/);
  await expect(drawer).toBeHidden();
  await expect(page.getByRole("textbox", { name: "Message Pitot" })).toBeVisible();
});

test("keeps palette search steady and opens services, trace IDs and unsent drafts", async ({ page }) => {
  const chatPosts: string[] = [];
  page.on("request", request => {
    if (request.method() === "POST" && /^\/api\/agent(?:\/runs)?$/.test(new URL(request.url()).pathname)) chatPosts.push(request.url());
  });
  await page.route("**/api/auth/status", async route => {
    const response = await route.fetch();
    await route.fulfill({ response, json: { ...await response.json(), agent_available: true } });
  });
  await page.route("**/api/agent/threads?*", route => {
    const query = new URL(route.request().url()).searchParams.get("q");
    // The server matches the original title, while rendering the renamed one.
    const items = !query || query === "checkout" ? [{ id: "palette-chat", title: "Payments follow-up" }] : [];
    return route.fulfill({ json: { items, next_cursor: null } });
  });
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
  await expect(pages.getByRole("option", { name: "Settings" })).toBeVisible();
  await expect(pages.getByRole("option", { name: "Show all 6" })).toHaveCount(0);
  await search.fill("no-such-result");
  await expect(palette.getByText("No results found.")).toBeVisible();
  expect(Math.abs((await search.boundingBox())!.y - initialY)).toBeLessThan(2);

  await search.fill("checkout");
  await expect(palette.getByRole("group", { name: "Chats, 1 result" })
    .getByRole("option", { name: "Payments follow-up" })).toBeVisible();

  await search.fill("");
  await expect(pages.getByRole("option", { name: "Explore", selected: true })).toBeVisible();
  await search.press("ArrowDown");
  await expect(pages.getByRole("option", { name: "Logs", selected: true })).toBeVisible();
  await search.fill("server");
  await expect(palette.getByRole("group", { name: "Services, 2 results" })).toBeVisible();
  const firstMatch = palette.getByRole("option", { name: "monk/server", selected: true });
  await expect(firstMatch).toBeVisible();
  await expect(search).toHaveAttribute("aria-activedescendant", (await firstMatch.getAttribute("id"))!);
  await search.press("Enter");
  await expect(page).toHaveURL(/\/traces\?/);
  expect(decodeURIComponent(page.url())).toMatch(/namespace.*monk/);
  expect(decodeURIComponent(page.url())).toMatch(/service.*server/);
  await page.keyboard.press("Meta+k");
  await page.context().grantPermissions(["clipboard-read", "clipboard-write"]);
  await page.evaluate(id => navigator.clipboard.writeText(id), traceId);
  await search.press(process.platform === "darwin" ? "Meta+v" : "Control+v");
  await expect(palette.getByRole("option").first()).toHaveText(`Open trace ${traceId}`);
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


test("returns editor focus to the visible search trigger after resizing to a phone", async ({ page }) => {
  await page.goto("/dashboards");
  const desktopSearch = page.getByRole("button", { name: /Search or jump to/ });
  await desktopSearch.click();
  await page.getByRole("dialog", { name: "Search or jump to" }).getByRole("option", { name: "New dashboard" }).click();
  const editor = page.getByRole("dialog", { name: "New dashboard" });
  await expect(editor).toBeVisible();

  await page.setViewportSize({ width: 390, height: 844 });
  await expect(desktopSearch).toBeHidden();
  await editor.getByRole("button", { name: "Cancel", exact: true }).click();
  await expect(editor).toBeHidden();
  await expect(page.getByRole("button", { name: "Search", exact: true })).toBeFocused();
});

test("hands off focus from the phone navigation drawer to the dashboard editor", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.emulateMedia({ reducedMotion: "no-preference" });
  await page.goto("/dashboards");
  const openNavigation = page.getByRole("button", { name: "Open navigation" });
  await openNavigation.click();
  const drawer = page.getByRole("dialog").filter({ has: page.getByRole("navigation", { name: "Navigation" }) });
  await expect(drawer).toBeVisible();

  await page.keyboard.press("Control+k");
  const palette = page.getByRole("dialog", { name: "Search or jump to" });
  await palette.getByRole("combobox").fill("New dashboard");
  await palette.getByRole("combobox").press("Enter");
  const editor = page.getByRole("dialog", { name: "New dashboard" });
  await expect(editor).toBeVisible();
  await expect(drawer).toBeHidden({ timeout: 3000 });
  await expect(editor.getByRole("textbox", { name: "Dashboard name" })).toBeFocused();
  await editor.getByRole("button", { name: "Cancel", exact: true }).click();
  await expect(editor).toBeHidden();
  await expect(page.getByRole("button", { name: "Search", exact: true })).toBeFocused();

  await openNavigation.click();
  await drawer.getByRole("button", { name: "Close navigation" }).click();
  await expect(drawer).toBeHidden();
  await expect(openNavigation).toBeFocused();
});

test("keeps the selected service when a dashboard match arrives above it", async ({ page }) => {
  let loadDashboards!: () => void;
  const dashboardsReady = new Promise<void>(resolve => { loadDashboards = resolve; });
  await page.route("**/api/dashboards", async route => {
    await dashboardsReady;
    await route.fulfill({ json: { dashboards: [{ id: "server-overview", name: "Server overview" }] } });
  });
  await page.route("**/api/telemetry/schema?*", async route => {
    const namespace = new URL(route.request().url()).searchParams.get("namespace");
    await route.fulfill({ json: namespace ? { services: [{ value: "server" }] } : {
      signals: { traces: { columns: [{ name: "namespace", values: [{ value: "monk" }, { value: "orbit" }] }] } },
    } });
  });
  try {
    await page.goto("/explore");
    await page.getByRole("button", { name: /Search or jump to/ }).click();
    const palette = page.getByRole("dialog", { name: "Search or jump to" });
    const search = palette.getByRole("combobox");
    await search.fill("server");
    await expect(palette.getByRole("option", { name: "monk/server", selected: true })).toBeVisible();
    const orbit = palette.getByRole("option", { name: "orbit/server", selected: true });
    await search.press("ArrowDown");
    await expect(orbit).toBeVisible();
    const selectedId = await orbit.getAttribute("id");

    loadDashboards();
    await expect(palette.getByRole("option", { name: "Server overview" })).toBeVisible();
    await expect(orbit).toBeVisible({ timeout: 3000 });
    await expect(search).toHaveAttribute("aria-activedescendant", selectedId!);
    await search.press("Enter");
    await expect(page).toHaveURL(/\/traces\?/);
    expect(decodeURIComponent(page.url())).toMatch(/namespace.*orbit/);
  } finally {
    loadDashboards();
  }
});
