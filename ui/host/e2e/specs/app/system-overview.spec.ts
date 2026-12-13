import { test, expect, type Response } from "../../fixtures/test";
import { cardSelector, chooseView, readyCard } from "../../support/accessibility-support";
import { chartLabel } from "../../support/setup-support";
import { panelResults } from "../../support/query-results";
import type { DashboardTime, Panel, PanelResult } from "../../../../panels/types";
import { frameRows } from "../../../../panels/rows";
import { statusFor } from "../../../../panels/thresholds";

const panels: Panel[] = [
  { id: "check_states", title: "Reachability", viz: "state_timeline" },
  { id: "service_map", title: "Services and external dependencies", viz: "service_map" },
  { id: "hosts", title: "Hosts", viz: "table" },
  { id: "versions", title: "Service versions", viz: "table" },
  { id: "service_health", title: "Service health", viz: "health" },
];

test("default system overview shows all six self-observation scenarios within two refreshes", async ({ page }, info) => {
  test.setTimeout(60_000); // Two of the default dashboard's 30-second intervals.
  // Reuse the seed's exact end, so time spent in global setup or other specs
  // cannot turn the live fixtures into stopped sources. Timers still run.
  const window = JSON.parse(process.env.PITOT_E2E_PERFORMANCE_WINDOW ?? "null") as { to: string } | null;
  if (!window) throw new Error("Global setup did not provide the seed window");
  await page.clock.setFixedTime(new Date(window.to));
  await page.addInitScript(theme => localStorage.setItem("mantine-color-scheme-value", theme), test.info().project.use.colorScheme!);
  await page.goto("/");
  await expect(page).toHaveURL(/\/dashboards\/[^/?]+/);
  // The server resolves a relative range with its own clock, which keeps
  // moving while other specs run, so pin the hour ending at the seed's end.
  const pinned = new URL(page.url());
  pinned.searchParams.set("from", new Date(new Date(window.to).getTime() - 3_600_000).toISOString());
  pinned.searchParams.set("to", new Date(window.to).toISOString());
  // Only collect requests for the pinned document. The first document's
  // relative-range responses can lose their bodies during navigation. Attach
  // before navigating so the pinned document's initial results are included.
  // Results stream one per line, so a refresh can abort a response after its
  // headers arrived; read each body as it completes and skip aborted ones.
  const bodies: Promise<PanelResult[]>[] = [];
  const collectResponse = (response: Response) => {
    if (new URL(response.url()).pathname !== "/api/queries/run" || !response.ok()) return;
    const time = (response.request().postDataJSON() as { time?: DashboardTime }).time;
    if (time?.from === pinned.searchParams.get("from") && time?.to === pinned.searchParams.get("to")) bodies.push(panelResults(response).catch(() => []));
  };
  page.on("response", collectResponse);
  await page.goto(pinned.pathname + pinned.search);
  await expect(page.getByText("System overview", { exact: true }).first()).toBeVisible();
  // The harness scrolls each ordinary saved panel into view to trigger its
  // existing visibility-based query and verifies that its renderer is populated.
  for (const panel of panels) await readyCard(page, panel);
  for (let refresh = 0; refresh < 2; refresh++) {
    const response = page.waitForResponse(response => new URL(response.url()).pathname === "/api/queries/run" && response.ok());
    await page.getByRole("button", { name: "Refresh now", exact: true }).click();
    await response;
    for (const panel of panels) await readyCard(page, panel);
  }
  page.off("response", collectResponse);
  const results = new Map<string, PanelResult>();
  for (const body of await Promise.all(bodies)) {
    for (const result of body) results.set(result.id, result);
  }

  const health = page.locator(cardSelector("service_health"));
  const legend = health.getByText(/^\d+ unhealthy$/);
  await expect.poll(() => legend.evaluate(el => {
    const card = el.closest("[data-panel-mode]")!;
    const body = el.closest("[data-panel-body]")!;
    return Math.round(Math.min(card.getBoundingClientRect().bottom, body.getBoundingClientRect().bottom) - el.getBoundingClientRect().bottom);
  })).toBeGreaterThanOrEqual(0);

  const hosts = page.locator(cardSelector("hosts"));
  await hosts.scrollIntoViewIfNeeded();
  const full = hosts.locator("tbody tr").filter({ has: page.locator('td[data-field="host"]').getByText("disk-full-host", { exact: true }) });
  await expect(full.locator('[data-field="filesystem_percent"]')).toHaveText("95.0%");
  await expect(full.locator('[data-field="mountpoint"]')).toHaveText("/data");
  await expect(full.locator('[data-field="status"]')).toHaveText("Unhealthy");
  await expect(full.locator('[data-field="pressure"]')).toHaveText("95.0%");
  expect(["end", "right"]).toContain(await full.locator('[data-field="pressure"]').evaluate(el => getComputedStyle(el).textAlign));
  await expect(full.locator('[data-field="status"] svg')).toHaveCount(1);
  const stopped = hosts.locator("tbody tr").filter({ has: page.locator('td[data-field="host"]').getByText("stopped-host", { exact: true }) });
  await expect(stopped.locator('[data-field="status"]')).toHaveText("Not reporting");
  await expect(stopped.locator('[data-field="status"] svg')).toHaveCount(1);
  await expect(hosts.locator('[data-field="reporting"]')).toHaveCount(0);
  const hostStatuses = hosts.locator('tbody td[data-field="status"]');
  await expect.soft(hostStatuses).toHaveText(["Unhealthy", "Not reporting"], {timeout: 2_000});
  await hosts.locator("thead").getByRole("button", {name: /Status/}).click();
  await expect(hostStatuses).toHaveText(["Unhealthy", "Not reporting"]);

  if (info.project.use.viewport?.width === 1440) {
    const fade = hosts.locator(".dashboard-table-scroll-fade");
    await expect(fade).toBeVisible();
    const cardBox = (await hosts.boundingBox())!;
    const fadeBox = (await fade.boundingBox())!;
    const screenshot = (await hosts.screenshot({ scale: "css", animations: "disabled" })).toString("base64");
    // Compare the straight bottom border under the fade with the same
    // border away from the fade. The rounded corners are outside this range.
    const unbroken = await page.evaluate(async ({ screenshot, from, to }) => {
      const image = new Image();
      image.src = `data:image/png;base64,${screenshot}`;
      await image.decode();
      const canvas = document.createElement("canvas");
      canvas.width = image.width;
      canvas.height = 1;
      const context = canvas.getContext("2d")!;
      context.drawImage(image, 0, image.height - 1, image.width, 1, 0, 0, image.width, 1);
      const row = context.getImageData(0, 0, image.width, 1).data;
      const border = row.slice(Math.floor(image.width / 2) * 4, Math.floor(image.width / 2) * 4 + 4);
      return row.slice(from * 4, to * 4).every((channel, index) => channel === border[index % 4]);
    }, { screenshot, from: Math.ceil(fadeBox.x - cardBox.x), to: Math.floor(fadeBox.x - cardBox.x + fadeBox.width) });
    expect(unbroken).toBe(true);
    const more = hosts.getByRole("button", { name: "Show more columns" });
    const total = hosts.getByRole("columnheader", { name: /Total/ });
    const [moreBox, totalBox] = await Promise.all([more.boundingBox(), total.boundingBox()]);
    expect.soft(moreBox && totalBox && moreBox.y + moreBox.height <= totalBox.y, "The scroll action clears the table heading").toBe(true);
    await more.click();
    const scrollport = hosts.locator("[data-panel-table-scroll]");
    await expect.poll(() => scrollport.evaluate(el => el.scrollWidth - el.clientWidth - el.scrollLeft)).toBeLessThanOrEqual(1);
  }

  const map = page.locator(cardSelector("service_map"));
  await map.scrollIntoViewIfNeeded();
  const wholeGraph = map.getByRole("button", { name: "Show whole Services and external dependencies graph", exact: true });
  if (await wholeGraph.isVisible()) await wholeGraph.click();
  const warehouse = map.getByRole("button", { name: /^smoke\/warehouse-api\./ });
  await expect(warehouse).toBeVisible();
  await expect(warehouse).toHaveAttribute("title", /^smoke\/warehouse-api\.example\.test · unknown\n/);
  const inbound = map.locator("svg path > title").filter({ hasText: "smoke/inventory → smoke/warehouse-api.example.test" });
  await expect(inbound).toContainText(/100(?:\.0+)?% failed/);

  const versions = page.locator(cardSelector("versions"));
  await versions.scrollIntoViewIfNeeded();
  const deployed = versions.locator("tbody tr").filter({ has: page.locator('td[data-field="service"]').getByText("checkout", { exact: true }) });
  await expect(deployed.locator('[data-field="version"]')).toHaveText("1.1.0");

  const checks = page.locator(cardSelector("check_states"));
  await checks.scrollIntoViewIfNeeded();
  await expect(checks.getByRole("application")).toHaveAttribute("aria-label", chartLabel(panels[0].title, "state_timeline", true)!);
  // Canvas colours aren't DOM text. Check the real rendered frame against the
  // shared threshold rule, then expose the exact endpoint/state in its Data view.
  const result = results.get("check_states");
  expect(result?.status).toBe("ok");
  const rows = frameRows(result!.frame!);
  for (const [target, state, failure] of [["down", "down", 1], ["stopped", "no recent result", 2]] as const) {
    const row = rows.filter(row => row.endpoint_from === `${target}.example.test/health`).at(-1);
    expect(row?.state, target).toBe(state);
    expect(row?.failure, target).toBe(failure);
    expect(statusFor(Number(row?.failure), [{ value: 1, status: "bad" }], "lower"), target).toBe("bad");
  }
  await chooseView(page, checks, "Data");
  for (const [target, state] of [["down", "down"], ["stopped", "no recent result"]]) {
    const row = checks.locator("tbody tr").filter({ hasText: `${target}.example.test/health` }).last();
    await expect(row.getByRole("cell", { name: state, exact: true })).toBeVisible();
  }

  await page.setViewportSize({ width: 512, height: 844 });
  const endpoints = page.locator(cardSelector("endpoints"));
  for (const table of [endpoints, hosts]) {
    await table.scrollIntoViewIfNeeded();
    await expect(table.locator("thead")).toBeHidden();
    await expect.poll(() => table.locator("[data-panel-table-scroll]").evaluate(el => el.scrollHeight - el.clientHeight)).toBeLessThanOrEqual(1);
  }
  await page.setViewportSize({ width: 390, height: 844 });
  await hosts.scrollIntoViewIfNeeded();
  await expect(hosts.getByRole("button", { name: "Show more columns" })).toHaveCount(0);
  await expect(full.locator('[data-field="status"]')).toBeVisible();
  await expect(full.locator('[data-field="pressure"]')).toBeVisible();
  await expect(endpoints.locator('td[data-field="p95"]').first()).toBeVisible();
  for (const table of [endpoints, hosts, page.locator(cardSelector("containers")), versions]) {
    await table.scrollIntoViewIfNeeded();
    const scrollport = table.locator("[data-panel-table-scroll]");
    const cells = await table.locator("td[data-label]").evaluateAll(items => items.map(cell => {
      const caption = getComputedStyle(cell, "::before");
      const contentLeft = cell.getBoundingClientRect().left + parseFloat(getComputedStyle(cell).paddingLeft);
      const badge = cell.querySelector(".mantine-Badge-root");
      const walker = document.createTreeWalker(cell, NodeFilter.SHOW_TEXT);
      let text = walker.nextNode();
      while (text && !text.textContent?.trim()) text = walker.nextNode();
      const range = document.createRange();
      if (text) range.selectNodeContents(text);
      const valueLeft = badge?.getBoundingClientRect().left ?? (text ? range.getBoundingClientRect().left : contentLeft);
      return {field: cell.getAttribute("data-field"), align: caption.textAlign, offset: Math.abs(valueLeft - contentLeft)};
    }));
    expect(cells.length).toBeGreaterThan(0);
    for (const {field, align, offset} of cells) {
      expect.soft(["start", "left"], `${field} caption aligns with its cell start`).toContain(align);
      expect.soft(offset, `${field} value aligns with its caption`).toBeLessThanOrEqual(1);
    }
    expect(await table.locator("tbody tr").last().evaluate(row => getComputedStyle(row).borderBottomWidth)).toBe("0px");
    await expect.poll(() => scrollport.evaluate(el => el.scrollHeight - el.clientHeight), {timeout: 3_000}).toBeLessThanOrEqual(1);
  }
  const phoneSort = hosts.getByRole("combobox", {name: "Sort by"});
  expect(await phoneSort.locator("option").filter({hasText: /Namespace,/}).allTextContents()).toEqual(["Namespace, A to Z", "Namespace, Z to A"]);
  await phoneSort.selectOption({label: "Status, best first"});
  await expect(hostStatuses).toHaveText(["Not reporting", "Unhealthy"]);
  await phoneSort.selectOption({label: "Status, worst first"});
  await expect(hostStatuses).toHaveText(["Unhealthy", "Not reporting"]);
  const metrics = health.locator("[data-health-tiles] > *");
  await expect.poll(async () => {
    const first = await metrics.first().boundingBox();
    const second = await metrics.nth(1).boundingBox();
    return first !== null && second !== null && second.y >= first.y + first.height;
  }).toBe(true);
  const trend = await health.locator("[data-health-trend]").boundingBox();
  const mobileLegend = await health.getByRole("list", { name: "Service health legend" }).boundingBox();
  expect(mobileLegend!.y).toBeGreaterThan(trend!.y + trend!.height);
});

test("a compact one-row table keeps a desktop header and omits phone sorting", async ({page}) => {
  await page.goto(`/dashboards/${process.env.PITOT_E2E_PERFORMANCE_ID}`);
  const table = page.locator(cardSelector("traces_all"));
  const header = table.getByRole("columnheader", {name: /Count distinct/i});
  const sort = table.getByRole("combobox", {name: "Sort by"});
  await expect(header).toBeVisible();
  await expect(sort).toBeHidden();
  await page.setViewportSize({width:390, height:844});
  await expect(header).toBeHidden();
  await expect(sort).toBeHidden();
  await expect(table.locator("tbody td")).toHaveText("1,440");
});
