import { test, expect } from "../../fixtures/test";

test("opens a Settings section from its hash and updates navigation as you scroll", async ({ page }) => {
  await page.route("**/api/auth/status", async route => {
    const response = await route.fetch();
    await route.fulfill({ response, json: { ...await response.json(), account_ownership: "identity_provider_roles" } });
  });

  await page.goto("/settings#user-accounts");
  const navigation = page.getByRole("navigation", { name: "Settings sections" });
  const accounts = navigation.getByRole("link", { name: "User accounts" });
  const telemetry = navigation.getByRole("link", { name: "Telemetry" });
  await expect(page.getByRole("textbox", { name: "Authorization" })).toBeVisible();
  await expect(page.getByRole("heading", { name: "User accounts" })).toBeInViewport();
  await expect(accounts).toHaveAttribute("aria-current", "location");

  await page.locator("#telemetry").evaluate(async section => {
    const lateContent = document.createElement("div");
    lateContent.style.height = "80px";
    section.prepend(lateContent);
    // Deliver the layout-induced scroll before ResizeObserver sees the taller section.
    void document.documentElement.scrollHeight;
    window.dispatchEvent(new Event("scroll"));
    await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
  });
  await expect(accounts).toHaveAttribute("aria-current", "location");

  await page.mouse.wheel(0, -2000);
  await expect(telemetry).toHaveAttribute("aria-current", "location");
  await expect(page).toHaveURL(/#user-accounts$/);

  await page.mouse.wheel(0, 2000);
  await expect(navigation.getByRole("link", { name: "Connected agents" })).toHaveAttribute("aria-current", "location");

  await accounts.click();
  await expect(accounts).toHaveAttribute("aria-current", "location");
  await expect(page.getByRole("heading", { name: "User accounts" })).toBeInViewport();
});
