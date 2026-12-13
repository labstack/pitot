import { test as base, expect, type Frame } from "@playwright/test";
import axe from "axe-core";

export const test = base.extend<{ scanApp: (frame: Frame) => Promise<void> }>({
  scanApp: async ({ page }, use, info) => {
    await use(async frame => {
      await frame.evaluate(axe.source);
      const backdrop = await page.locator("body").evaluate(body => getComputedStyle(body).backgroundColor);
      const report = await frame.evaluate(async backdrop => {
        // Axe scans this opaque-origin document in isolation. Use the host's
        // surface for contrast calculations and restore the transparent root.
        const root = document.documentElement;
        const original = root.style.backgroundColor;
        root.style.backgroundColor = backdrop;
        try {
          return await (window as typeof window & { axe: typeof axe }).axe.run(document);
        } finally {
          root.style.backgroundColor = original;
        }
      }, backdrop);
      await info.attach("mcp-axe.json", { body: JSON.stringify(report), contentType: "application/json" });
      expect(report.violations.filter(v => v.impact === "serious" || v.impact === "critical")).toEqual([]);
    });
  },
});
