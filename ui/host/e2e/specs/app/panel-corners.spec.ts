import { test, expect } from "../../fixtures/test";
import { cardSelector, chooseView, openSurface, readyCard, spec, type Surface, type Scenario } from "../../support/accessibility-support";
import type { Frame, Page } from "../../fixtures/test";

// An opaque descendant must not paint square corners over an unclipped rounded
// container, such as a panel body or notes footer over its card's bottom corners.
async function cornerIssues(target: Page | Frame): Promise<string[]> {
  return target.evaluate(() => {
    const out = new Set<string>();
    const name = (e: Element) => e.tagName.toLowerCase() + (e.getAttribute("data-panel") ? `[data-panel=${e.getAttribute("data-panel")}]` : "") + (e.getAttribute("data-panel-body") !== null ? "[data-panel-body]" : "") + "." + String(e.className).split(" ").slice(0, 2).join(".");
    for (const el of Array.from(document.querySelectorAll("*"))) {
      const cs = getComputedStyle(el);
      if (cs.overflowX !== "visible" || cs.overflowY !== "visible") continue;
      const box = el.getBoundingClientRect();
      if (box.width < 8 || box.height < 8) continue;
      const bw = parseFloat(cs.borderLeftWidth) || 0;
      const corners: [string, number, number, number][] = [
        ["top-left", parseFloat(cs.borderTopLeftRadius) || 0, box.left + bw + 1, box.top + bw + 1],
        ["top-right", parseFloat(cs.borderTopRightRadius) || 0, box.right - bw - 1, box.top + bw + 1],
        ["bottom-left", parseFloat(cs.borderBottomLeftRadius) || 0, box.left + bw + 1, box.bottom - bw - 1],
        ["bottom-right", parseFloat(cs.borderBottomRightRadius) || 0, box.right - bw - 1, box.bottom - bw - 1],
      ];
      if (corners.every(c => c[1] < 3)) continue;
      for (const d of Array.from(el.querySelectorAll("*"))) {
        const ds = getComputedStyle(d);
        const bg = ds.backgroundColor;
        const m = bg.match(/rgba?\(([^)]+)\)/);
        if (!m) continue;
        const parts = m[1].split(",").map(s => parseFloat(s));
        if (parts.length === 4 && parts[3] < 0.5) continue;
        const b = d.getBoundingClientRect();
        if (!b.width || !b.height) continue;
        const own: Record<string, number> = { "top-left": parseFloat(ds.borderTopLeftRadius) || 0, "top-right": parseFloat(ds.borderTopRightRadius) || 0, "bottom-left": parseFloat(ds.borderBottomLeftRadius) || 0, "bottom-right": parseFloat(ds.borderBottomRightRadius) || 0 };
        // Skip if an intermediate ancestor clips the descendant.
        let clipped = false;
        for (let a = d.parentElement; a && a !== el; a = a.parentElement) { const as = getComputedStyle(a); if (as.overflowX !== "visible" || as.overflowY !== "visible") { clipped = true; break; } }
        if (clipped) continue;
        for (const [corner, r, x, y] of corners) {
          if (r < 3) continue;
          if (x >= b.left && x <= b.right && y >= b.top && y <= b.bottom && own[corner] < r - bw - 1) out.add(`${name(el)} ${corner} r=${r} covered by ${name(d)} bg=${bg}`);
        }
      }
    }
    return [...out];
  });
}

test("paints resize grips above the cards in layout edit mode", async ({ page, request }, info) => {
  test.skip(info.project.use.viewport?.width !== 1440, "layout editing requires a wide grid");
  await openSurface(page, request, info, "dashboard");
  const panel = spec.panels.find(panel => panel.viz === "stat")!;
  const card = await readyCard(page, panel);
  await page.getByRole("button", { name: "Edit layout" }).click();
  const save = page.getByRole("button", { name: "Save layout" });
  await expect(save).toBeDisabled();
  await expect(save).not.toHaveCSS("background-color", "rgba(0, 0, 0, 0)");
  await save.locator("..").hover();
  await expect(page.getByRole("tooltip")).toHaveText("No layout changes");
  const history = page.getByRole("button", { name: "History", exact: true });
  expect(await save.evaluate((el, history) => Boolean(history.compareDocumentPosition(el) & Node.DOCUMENT_POSITION_FOLLOWING), await history.elementHandle())).toBe(true);
  const handle = page.locator(`.react-grid-item[data-panel="${panel.id}"] > .react-resizable-handle`);
  await expect(handle).toBeVisible();
  const grip = (await handle.boundingBox())!;
  const edge = (await card.boundingBox())!;
  expect(grip.width).toBeGreaterThanOrEqual(12);
  expect(grip.height).toBeGreaterThanOrEqual(12);
  expect(grip.y + grip.height).toBeLessThanOrEqual(edge.y + edge.height);
  await page.mouse.move(0, 0);
  const shot = async () => (await handle.screenshot({ scale: "css" })).toString("base64");
  const marked = await shot();
  await page.addStyleTag({ content: ".react-resizable-handle::after { visibility: hidden !important; }" });
  const unmarked = await shot();
  // Check actual painted pixels. The grip element can be visible to
  // Playwright even if the card covers its mark.
  const changed = await page.evaluate(async screenshots => {
    const images = await Promise.all(screenshots.map(async screenshot => {
      const image = new Image();
      image.src = `data:image/png;base64,${screenshot}`;
      await image.decode();
      const canvas = document.createElement("canvas");
      canvas.width = image.width; canvas.height = image.height;
      const context = canvas.getContext("2d")!;
      context.drawImage(image, 0, 0);
      return context.getImageData(0, 0, image.width, image.height).data;
    }));
    let changed = 0;
    for (let i = 0; i < images[0].length; i += 4) {
      if (Math.abs(images[0][i] - images[1][i]) >= 20) changed++;
    }
    return changed;
  }, [marked, unmarked]);
  expect(changed).toBeGreaterThanOrEqual(20);
  await expect(page.locator(cardSelector(panel.id)).getByRole("img", { name: "Drag handle" })).toBeVisible();
});

test("scrolls the complete CopyCode spec inside the card", async ({ page, request }, info) => {
  test.skip(info.project.use.viewport?.width !== 1440, "checked at desktop width");
  await openSurface(page, request, info, "dashboard");
  const panel = spec.panels.find(panel => panel.viz === "timeseries")!;
  const card = await readyCard(page, panel);
  await chooseView(page, card, "Spec");
  const code = card.getByRole("region", { name: "Panel spec" });
  await expect(card.getByRole("button", { name: "Copy spec" })).toBeVisible();
  const unusedSpace = await code.evaluate(el => {
    const body = el.closest("[data-panel-body]")!;
    const padding = parseFloat(getComputedStyle(body).paddingBottom);
    return body.getBoundingClientRect().bottom - padding - el.getBoundingClientRect().bottom;
  });
  expect(unusedSpace).toBeLessThanOrEqual(1);
  await code.focus();
  await code.press("End");
  await expect.poll(() => code.evaluate(el => {
    const last = el.lastChild!;
    const range = document.createRange();
    range.setStart(last, (last.textContent?.length ?? 1) - 1);
    range.setEndAfter(last);
    const body = el.closest("[data-panel-body]")!;
    return Math.round(range.getBoundingClientRect().bottom - Math.min(el.getBoundingClientRect().bottom, body.getBoundingClientRect().bottom));
  })).toBeLessThanOrEqual(0);
});

for (const surface of ["dashboard", "chat"] as Surface[]) for (const scenario of [undefined] as (Scenario | undefined)[]) {
  test(`${surface} panels keep their rounded corners in every view`, async ({ page, request }, info) => {
    // Geometry does not depend on theme or width; one project keeps CI short.
    test.skip(info.project.name !== "app-1100-light", "checked once, at app-1100-light");
    const panel = spec.panels.find(p => p.viz === "logs")!;
    const document = await openSurface(page, request, info, surface, scenario ? panel : undefined, scenario);
    const panels = scenario ? [panel] : spec.panels;
    const issues: string[] = [];
    for (const p of panels) {
      const card = await readyCard(document, p, scenario);
      for (const mode of (p.viz === "text" ? ["Chart", "Spec"] : ["Chart", "Data", "Spec"]) as ("Chart" | "Data" | "Spec")[]) {
        await chooseView(document, card, mode);
        for (const issue of await cornerIssues(document)) issues.push(`${p.id}/${mode}: ${issue}`);
      }
      await chooseView(document, card, "Chart");
    }
    for (const issue of await cornerIssues(page)) issues.push(`page: ${issue}`);
    await info.attach("corner-issues.json", { body: JSON.stringify([...new Set(issues)], null, 2), contentType: "application/json" });
    expect(issues).toEqual([]);
  });
}
