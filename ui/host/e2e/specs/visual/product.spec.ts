import { fonts } from "../../../../tokens";
import { storyNow, exploreQuery, traceIDs } from "../../../src/catalog/fixtures";
import { makeService, type Scenario } from "../../../src/catalog/requests";
import { test, expect, type Page } from "../../fixtures/test";

const board = "/dashboards/commerce-health";
const heading = (page: Page, name: string) => page.getByRole("heading", { name, exact: true });
const traceButton = (page: Page) => page.locator(`button[data-trace-id="${traceIDs[0]}"]`);
const cases: {
  name: string;
  path: string;
  scenario?: Scenario;
  ready: (page: Page, width: number) => Promise<void>;
}[] = [
  { name: "sign-in", path: "/chat", scenario: { signedOut: true }, ready: async page => {
    await expect(heading(page, "Sign in to Pitot")).toBeVisible();
  } },
  { name: "shell", path: "/chat", ready: async (page, width) => {
    if (width === 390) await page.getByRole("button", { name: "Open navigation" }).click();
    await expect(page.getByRole("navigation", { name: "Navigation", exact: true }).getByRole("link", { name: "Dashboards", exact: true })).toBeVisible();
  } },
  { name: "dashboards", path: "/dashboards", ready: async page => {
    await expect(page.getByRole("main").getByRole("link", { name: "Commerce health" })).toBeVisible();
  } },
  { name: "dashboard", path: board, ready: async page => {
    await expect(heading(page, "Commerce health")).toBeVisible();
    await expect(page.getByRole("region", { name: "Service health: degraded; 4 services" })).toBeVisible();
    await expect(page.locator("[data-panel-loading]")).toHaveCount(0);
    // The health panel has a saved fixed height. Its distribution and legend
    // must fit inside the card at both desktop and phone widths.
    for (const mark of [page.getByRole("group", { name: "Service health distribution" }), page.getByRole("list", { name: "Service health legend" })]) {
      await expect.poll(() => mark.evaluate(el => {
        const body = el.closest("[data-panel-body]")!;
        return Math.round(body.getBoundingClientRect().bottom - el.getBoundingClientRect().bottom);
      })).toBeGreaterThanOrEqual(0);
    }
  } },
  { name: "panel-fullscreen", path: board + "?view=traffic", ready: async page => {
    await expect(page.getByRole("dialog", { name: "Requests by service" }).locator("canvas")).toBeVisible();
  } },
  { name: "explore", path: `/explore?q=${encodeURIComponent(exploreQuery)}`, ready: async page => {
    await expect(page.getByRole("button", { name: "Save to dashboard" })).toBeEnabled();
    await expect(page.getByRole("main").locator("canvas")).toBeVisible();
  } },
  { name: "logs", path: "/logs", ready: async page => {
    await expect(page.getByText("Payment authorization retried after 300 ms", { exact: true })).toBeVisible();
  } },
  { name: "traces", path: "/traces", ready: async page => {
    const button = traceButton(page);
    await expect(button).toBeVisible();
    await expect(button).toHaveCSS("font-family", /Geist Mono/);
  } },
  { name: "trace-detail", path: "/traces", ready: async page => {
    await traceButton(page).click();
    await expect(page.getByRole("switch", { name: /Critical path/ })).toBeVisible();
  } },
  { name: "alerts", path: "/alerts", ready: async page => {
    await expect(page.getByRole("button", { name: "New rule" })).toBeVisible();
    await expect(page.getByText("Checkout errors", { exact: true }).first()).toBeVisible();
  } },
  { name: "rule-form", path: "/alerts", ready: async page => {
    await page.getByRole("button", { name: "New rule" }).click();
    await expect(page.getByRole("dialog").getByRole("heading", { name: "Rule", exact: true })).toBeVisible();
  } },
  { name: "settings", path: "/settings", ready: async page => {
    await expect(page.getByText("Operations assistant", { exact: true })).toBeVisible();
  } },
  { name: "ingest-tokens", path: "/settings/ingest", ready: async page => {
    await expect(page.getByRole("table", { name: "Ingest tokens" }).getByText("production-collector")).toBeVisible();
  } },
  { name: "failure", path: board, scenario: { dashboard: "error" }, ready: async page => {
    await expect(heading(page, "Dashboard not found")).toBeVisible();
  } },
  { name: "chat", path: "/chat/commerce-review", scenario: { chat: "answered" }, ready: async page => {
    await expect(page.getByText(/Checkout needs attention:/)).toBeVisible();
    await expect(page.frameLocator('iframe[title="Pitot analysis view"]').getByRole("region", { name: /Service health: .*; 4 services/ })).toBeVisible();
  } },
];

for (const { width, height, colorScheme } of [
  { width: 1440, height: 900, colorScheme: "light" },
  { width: 1440, height: 900, colorScheme: "dark" },
  { width: 390, height: 844, colorScheme: "light" },
] as const) {
  test.describe(`${width} ${colorScheme}`, () => {
    test.use({ viewport: { width, height }, colorScheme });
    for (const { name, path, scenario, ready } of cases) {
      test(name, async ({ page, baseURL }, info) => {
        const origin = new URL(baseURL ?? "").origin;
        const service = makeService(scenario, (_input, init) => fetch(new URL("/panels.html", origin), init), origin);
        let fontsReady: Promise<void> | undefined;
        const routeErrors: string[] = [];
        const pageErrors: string[] = [];
        page.on("pageerror", error => pageErrors.push(error.message));
        try {
          await page.route(`${origin}/api/**`, async route => {
            const request = route.request();
            try {
              // Canvas doesn't request its axis font through the DOM. Load it
              // before the first response can trigger chart layout or paint.
              fontsReady ??= page.evaluate(async families => {
                await Promise.all([document.fonts.load(`14px ${families.body}`), document.fonts.load(`11px ${families.mono}`)]);
              }, fonts);
              await fontsReady;
              const response = await service.handle(request.url(), {
                method: request.method(), headers: request.headers(), body: request.postData(),
              });
              await route.fulfill({ status: response.status, headers: Object.fromEntries(response.headers), body: Buffer.from(await response.arrayBuffer()) });
            } catch (error) {
              routeErrors.push(`${request.method()} ${new URL(request.url()).pathname}: ${String(error)}`);
              await route.abort("failed");
            }
          });
          await page.clock.setFixedTime(storyNow);
          await page.goto(path);
          await ready(page, width);
          await expect(page.locator("html")).toHaveAttribute("data-mantine-color-scheme", colorScheme);
          await expect(page).toHaveScreenshot(`${name}-${width}-${colorScheme}.png`, { maxDiffPixels: 0 });
          expect(service.unexpected, "Unrecorded API requests").toEqual([]);
          expect(routeErrors, "Route errors").toEqual([]);
          expect(pageErrors, "Page errors").toEqual([]);
        } finally {
          if (routeErrors.length || pageErrors.length || service.unexpected.length) {
            await info.attach("browser-errors", {
              contentType: "application/json",
              body: JSON.stringify({ routeErrors, pageErrors, unexpected: service.unexpected }, null, 2),
            });
          }
          service.dispose();
        }
      });
    }
  });
}
