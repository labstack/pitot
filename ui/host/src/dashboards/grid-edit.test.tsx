import { PanelGrid } from "./grid";
import { gridPixels, gridUnit, unitsPerRow } from "./layout";
import { MantineProvider } from "@mantine/core";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import type { Layout } from "react-grid-layout";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { DashboardSpec, PanelResult, VarValue } from "../../../panels/types";
import { EditorView } from "@codemirror/view";

type GridOptions = { children: ReactNode; className: string; width?: number; layouts: { lg: Layout; md: Layout; sm: Layout }; dragConfig: {enabled:boolean;handle:string;cancel:string}; resizeConfig:{enabled:boolean}; rowHeight: number; onBreakpointChange?(breakpoint: string): void; onDragStop(next: Layout): void; onResizeStop(next: Layout, oldItem?: Layout[number], newItem?: Layout[number]): void; onLayoutChange?: (next: Layout) => void };
const grid = vi.hoisted(() => ({ current: undefined as GridOptions | undefined }));
vi.mock("react-grid-layout", async importOriginal => ({
  ...await importOriginal<typeof import("react-grid-layout")>(),
  Responsive: (props: GridOptions) => { grid.current = props; return <div>{props.children}</div>; },
}));

const spec: DashboardSpec = { version: 1, name: "Notes", time: { range: "1h" }, panels: [
  { id: "note", title: "Note", viz: "text", content: "Hello", grid: { x: 3, y: 0, w: 6, h: 3 } },
] };
const record = { id: "d1", name: "Notes", version: 3, spec, is_default: false, description: "", created_at: "t", updated_at: "t" };
const cleanups: (() => void)[] = [];
const fetchMock = vi.fn<typeof fetch>();
let measuredWidth = 1200;
let reportWidth: ((width: number) => void) | undefined;
let reportContent: ((width: number) => void) | undefined;
const rendered = (items: Layout): Layout => items.map(item => ({ ...item, y: item.y * unitsPerRow, h: item.h * unitsPerRow }));
const settle = () => act(async () => { await new Promise((resolve) => setTimeout(resolve, 20)); });
beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("fetch", fetchMock);
  grid.current = undefined;
  measuredWidth = 1200;
  reportWidth = undefined;
  reportContent = undefined;
  vi.stubGlobal("ResizeObserver", class {
    constructor(private callback: ResizeObserverCallback) {}
    observe(target: Element) {
      const report = (width:number) => this.callback([{ target, contentRect: { width } } as ResizeObserverEntry], this as unknown as ResizeObserver);
      if(!target.closest("[data-panel]"))reportWidth=report;
      if (!reportContent && target.classList.contains("dashboard-panel-intrinsic")) reportContent = report;
      if (measuredWidth > 0) report(measuredWidth);
    }
    unobserve() {}
    disconnect() {}
  });
  fetchMock.mockReset();
  fetchMock.mockResolvedValue(new Response(JSON.stringify(record), { headers: { "content-type": "application/json" } }));
});
afterEach(async () => {
  await act(async () => { cleanups.splice(0).forEach((cleanup) => cleanup()); });
  vi.unstubAllGlobals();
  document.body.innerHTML = "";
});
async function render(editing = true, dashboardSpec = spec, canManage = false, options: { results?: PanelResult[]; vars?: Record<string, VarValue>; onWiden?: () => void; onZoomReset?: () => void; zoomed?: boolean } = {}) {
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  const client = new QueryClient();
  cleanups.push(() => { root.unmount(); client.clear(); });
  const onEditExit = vi.fn();
  const rerender = async (editing: boolean, version = 2) => { await act(async () => { root.render(<MantineProvider><QueryClientProvider client={client}>
    <PanelGrid dashboardId="d1" version={version} spec={dashboardSpec} vars={options.vars ?? {}} results={new Map(options.results?.map(result => [result.id, result]))} fetching={false} editing={editing}
      onWiden={options.onWiden} onZoomReset={options.onZoomReset} zoomed={options.zoomed}
      canManage={canManage} agentAvailable={false} onOpenChat={vi.fn()} onVariable={vi.fn()} onView={vi.fn()} onVisible={vi.fn()} onEditExit={onEditExit} />
  </QueryClientProvider></MantineProvider>); }); };
  await rerender(editing);
  return { host, client, rerender, onEditExit, save: () => [...host.querySelectorAll<HTMLButtonElement>("button")].find((el) => el.textContent === "Save layout")! };
}

describe("dashboard layout editing", () => {
  it("captures the edit base version even when the dashboard refreshes while the dialog is open", async () => {
    const frame = { columns: [{ name: "total", type: "number", role: "measure" }], values: [[4]], rows: 1 };
    fetchMock.mockImplementation(async (input, init) => String(input) === "/api/telemetry/schema" ? Response.json({ signals: {}, sql_relations: {} })
      : String(input) === "/api/queries/run" ? Response.json({ results: [{ id: "explore", status: "ok", elapsed_ms: 1, frame }] })
      : init?.method === "PATCH" || init?.method === "PUT" ? Response.json({ code: "dashboard_version_conflict", message: "Conflict" }, { status: 409 })
      : Response.json(record));
    const sqlSpec: DashboardSpec = { ...spec, panels: [{ id: "sql", title: "SQL", viz: "stat", sql: "SELECT count(*) AS total FROM spans WHERE $__window(start_time)" }] };
    const { host, rerender } = await render(false, sqlSpec, true);
    await act(async () => host.querySelector<HTMLButtonElement>('[aria-label="SQL menu"]')!.click());
    await act(async () => [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')].find(item => item.textContent === "Edit panel")!.click());
    const textbox = await vi.waitFor(() => { const el = document.querySelector<HTMLElement>('[data-sql-editor] [role="textbox"]'); expect(el).not.toBeNull(); return el!; });
    const view = EditorView.findFromDOM(textbox)!;
    await act(async () => view.dispatch({ changes: { from: 0, to: view.state.doc.length, insert: "SELECT count(*) + 1 AS total FROM spans WHERE $__window(start_time)" } }));
    await rerender(false, 9);
    await act(async () => [...document.querySelectorAll<HTMLButtonElement>("button")].find(button => button.textContent === "Run")!.click());
    await vi.waitFor(() => expect([...document.querySelectorAll<HTMLButtonElement>("button")].find(button => button.textContent === "Save panel")!.disabled).toBe(false));
    await act(async () => [...document.querySelectorAll<HTMLButtonElement>("button")].find(button => button.textContent === "Save panel")!.click());
    await vi.waitFor(() => expect(document.body.textContent).toContain("Someone saved this dashboard since you opened it"));
    // Outside layout editing nothing can have moved, so only the panel changes.
    const patch = fetchMock.mock.calls.find(([, init]) => init?.method === "PATCH")!;
    expect(JSON.parse(String(patch[1]?.body))).toEqual({ base_version: 2, message: "Edited SQL", operations: [{ op: "update_panel", id: "sql", set: { sql: "SELECT count(*) + 1 AS total FROM spans WHERE $__window(start_time)" } }] });
  });
  it.each([true, false])("gates Edit panel on SQL panels by the dashboard manage permission (%s), independently of layout mode", async canManage => {
    const sqlSpec: DashboardSpec = { ...spec, panels: [{ id: "sql", title: "SQL", viz: "stat", sql: "SELECT count(*) FROM spans WHERE $__window(start_time)" }] };
    const { host, rerender } = await render(false, sqlSpec, canManage);
    for (const editing of [false, true]) {
      await rerender(editing);
      await act(async () => host.querySelector<HTMLButtonElement>('[aria-label="SQL menu"]')!.click());
      expect([...document.querySelectorAll('[role="menuitem"]')].some(item => item.textContent === "Edit panel")).toBe(canManage);
      await act(async () => document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })));
    }
  });
  it.each([true, false])("offers Edit panel for structured panels only to dashboard editors (%s)", async canManage => {
    const { host } = await render(false, { ...spec, panels: [{ id: "structured", title: "Structured", viz: "stat", query: { from: "spans", measures: ["count()"] } }] }, canManage);
    await act(async () => host.querySelector<HTMLButtonElement>('[aria-label="Structured menu"]')!.click());
    expect([...document.querySelectorAll('[role="menuitem"]')].some(item => item.textContent === "Edit panel")).toBe(canManage);
  });
  it("returns focus to Add panel when the editor closes", async () => {
    fetchMock.mockImplementation(async () => Response.json({ signals: {}, sql_relations: {} }));
    const { host } = await render(true, spec, true);
    const add = [...host.querySelectorAll<HTMLButtonElement>("button")].find(button => button.textContent === "Add panel")!;
    add.focus();
    await act(async () => add.click());
    const cancel = await vi.waitFor(() => { const el = [...document.querySelectorAll<HTMLButtonElement>("button")].find(button => button.textContent === "Cancel" && button.closest('[role="dialog"]')); expect(el).toBeTruthy(); return el!; });
    await act(async () => cancel.click());
    await vi.waitFor(() => expect(document.activeElement).toBe(add));
  });
  it.each([true, false])("offers Add panel while editing the layout only to dashboard editors (%s)", async canManage => {
    const { host } = await render(true, spec, canManage);
    expect([...host.querySelectorAll("button")].some(button => button.textContent === "Add panel")).toBe(canManage);
  });
  it("defaults service maps without a saved grid to large rows, preserving explicit sizes",async()=>{
    await render(false,{...spec,panels:[{id:"map",title:"Map",viz:"service_map"}]});
    expect(gridPixels(grid.current!.layouts.lg[0].h)).toBe(508);
    await render(false,{...spec,panels:[{id:"map",title:"Map",viz:"service_map",height:"s"}]});
    expect(gridPixels(grid.current!.layouts.lg[0].h)).toBe(144);
  });
  it("preserves authored stat heights without browser inflation", async () => {
    const dashboard: DashboardSpec = { ...spec, panels: [{ ...spec.panels[0], viz: "stat", grid: { x: 0, y: 0, w: 3, h: 3 } }] };
    await render(false, dashboard);
    expect(gridPixels(grid.current!.layouts.lg[0].h)).toBe(144);
    expect(dashboard.panels[0].grid?.h).toBe(3); expect(fetchMock).not.toHaveBeenCalled();
  });
  it("does not measure a saved fixed stat at the default grid height", async () => {
    const { host } = await render(false, { ...spec, panels: [
      { id: "fixed", title: "Fixed", viz: "stat", grid: { x: 0, y: 0, w: 6, h: 4 } },
      { id: "auto", title: "Automatic", viz: "stat", grid: { x: 6, y: 0, w: 6, h: 4, auto_height: true } },
    ] });
    expect(host.querySelector('[data-panel-mode][data-panel="fixed"] .dashboard-panel-intrinsic')).toBeNull();
    expect(host.querySelector('[data-panel-mode][data-panel="auto"] .dashboard-panel-intrinsic')).not.toBeNull();
  });
  it("waits for a visible container width and follows its resizing after a route transition", async () => {
    measuredWidth = 0;
    const { host } = await render(false);
    expect(grid.current).toBeUndefined();
    expect(host.querySelector('[data-panel="note"]')).toBeNull();
    expect(reportWidth).toBeTypeOf("function");
    await act(async () => reportWidth!(809));
    expect(grid.current!.width).toBe(809);
    expect(host.querySelector('[data-panel="note"]')).not.toBeNull();
    await act(async () => reportWidth!(903));
    expect(grid.current!.width).toBe(903);
    await act(async () => reportWidth!(809));
    expect(grid.current!.width).toBe(809);
  });

  it("uses fine rendering rows and keeps drag and resize disabled in view mode", async () => {
    await render(false);
    expect(grid.current!.rowHeight).toBe(gridUnit);
    expect(grid.current!.dragConfig.enabled).toBe(false);
    expect(grid.current!.resizeConfig.enabled).toBe(false);
  });

  it("saves user drag and resize changes with the base version and updates the dashboard cache", async () => {
    const { client, save } = await render();
    expect(save().disabled).toBe(true);
    // Initial small-screen compaction must not turn the 12-column preview into an edit.
    await act(async () => { grid.current!.onLayoutChange?.(grid.current!.layouts.sm); });
    expect(save().disabled).toBe(true);
    await act(async () => { grid.current!.onDragStop(rendered([{ i: "note", x: 0, y: 3, w: 6, h: 3 }])); });
    await act(async () => { grid.current!.onResizeStop(rendered([{ i: "note", x: 0, y: 3, w: 9, h: 6 }])); });
    expect(save().disabled).toBe(false);
    await act(async () => { save().click(); });
    await settle();
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe("/api/dashboards/d1");
    expect(init!.method).toBe("PUT");
    expect(JSON.parse(String(init!.body))).toMatchObject({ base_version: 2, message: "Edited layout", spec: { panels: [{ grid: { x: 0, y: 0, w: 9, h: 6 } }] } });
    expect(client.getQueryData(["dashboard", "d1"])).toEqual(record);
  });

  it("shows a version conflict without overwriting newer data", async () => {
    fetchMock.mockImplementation(async () => new Response(JSON.stringify({ code: "dashboard_version_conflict", message: "Conflict" }), { status: 409, headers: { "content-type": "application/json" } }));
    const { host, client, save } = await render();
    await act(async () => { grid.current!.onDragStop(rendered([{ i: "note", x: 0, y: 3, w: 6, h: 3 }])); });
    await act(async () => { save().click(); });
    await settle();
    expect(host.textContent).toContain("Someone saved this dashboard since you opened it.");
    expect(client.getQueryData(["dashboard", "d1"])).toBeUndefined();
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("removes a panel with a versioned patch only in edit mode", async () => {
    const { host, client } = await render();
    await act(async () => { host.querySelector<HTMLButtonElement>('[aria-label="Note menu"]')!.click(); });
    const remove = [...document.querySelectorAll<HTMLButtonElement>('[role="menuitem"]')].find((el) => el.textContent === "Remove panel")!;
    await act(async () => { remove.click(); });
    await settle();
    const [, init] = fetchMock.mock.calls[0];
    expect(init!.method).toBe("PATCH");
    expect(JSON.parse(String(init!.body))).toEqual({ operations: [{ op: "remove_panel", id: "note" }], base_version: 2, message: "Removed a panel" });
    expect(client.getQueryData(["dashboard", "d1"])).toEqual(record);
  });
  it("exits layout editing when the last panel is removed", async () => {
    fetchMock.mockResolvedValue(Response.json({ ...record, spec: { ...spec, panels: [] } }));
    const { host, onEditExit } = await render();
    await act(async () => host.querySelector<HTMLButtonElement>('[aria-label="Note menu"]')!.click());
    await act(async () => [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')].find(el => el.textContent === "Remove panel")!.click());
    await vi.waitFor(() => expect(onEditExit).toHaveBeenCalledOnce());
  });
  it.each([false, true])("offers another recovery action when the variable cannot be cleared (zoomed: %s)", async zoomed => {
    const widen = vi.fn(), reset = vi.fn();
    const dashboard: DashboardSpec = { ...spec,
      variables: [{ name: "svc", kind: "custom", options: ["checkout"], default: "checkout", include_all: false }],
      panels: [{ id: "p", title: "Requests", viz: "table", query: { from: "spans", where: ["service = $svc"] } }],
    };
    const result: PanelResult = { id: "p", status: "empty", elapsed_ms: 0, diagnosis: "No spans for service checkout in this time range. Without that filter, 120 match." };
    const { host } = await render(false, dashboard, false, { vars: { svc: "checkout" }, results: [result], zoomed, onWiden: widen, onZoomReset: reset });
    const buttons = Array.from(host.querySelectorAll("button"));
    expect(buttons.some(button => button.textContent === "Clear filter")).toBe(false);
    const action = buttons.find(button => button.textContent === (zoomed ? "Reset zoom" : "Widen time range"));
    expect(action).toBeDefined();
    await act(async () => action!.click());
    expect(zoomed ? reset : widen).toHaveBeenCalledOnce();
  });
});


it("ignores narrow breakpoint stop events and never dirties or saves the compact layout", async () => {
  measuredWidth = 700;
  const { host, save } = await render();
  expect(grid.current!.dragConfig.enabled).toBe(false);
  expect(grid.current!.resizeConfig.enabled).toBe(false);
  expect(host.textContent).toContain("only on a wider screen");
  await act(async () => { grid.current!.onDragStop(grid.current!.layouts.sm); grid.current!.onResizeStop(grid.current!.layouts.sm); });
  expect(save().disabled).toBe(true);
  await act(async () => { save().click(); reportWidth!(1200); });
  expect(save().disabled).toBe(true);
  expect(grid.current!.layouts.lg[0]).toMatchObject({ x: 3, w: 6 });
  expect(fetchMock).not.toHaveBeenCalled();
});

it("only uses a resized table's uncapped measurement while its rows are stacked", async () => {
  let stacked = false;
  const rect = HTMLElement.prototype.getBoundingClientRect;
  const boxes = vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function(this: HTMLElement) {
    return this.classList.contains("dashboard-panel-intrinsic") ? new DOMRect(0, 0, 320, stacked ? 2400 : 210) : rect.call(this);
  });
  const table: DashboardSpec = {...spec, panels: [{
    id: "table", title: "Table", viz: "table", grid: {x: 0, y: 0, w: 12, h: 3, auto_height: true},
  }]};
  try {
    const {host} = await render(true, table, false, {results: [{id: "table", status: "ok", elapsed_ms: 0, frame: {
      columns: [{name: "count", role: "measure", type: "number"}], values: [[10]], rows: 1,
    }}]});
    const atWidth = (width: number, stack: boolean) => act(async () => {
      stacked = stack;
      // In the browser the table's container query controls whether the header is visible.
      host.querySelector("thead")!.style.display = stack ? "none" : "";
      if (stack) expect(getComputedStyle(host.querySelector("thead")!).display).toBe("none");
      reportWidth!(width);
      reportContent!(width);
    });
    const old = grid.current!.layouts.lg[0];
    const resized = {...old, h: old.h + unitsPerRow};
    await act(async () => grid.current!.onResizeStop([resized], old, resized));
    expect(grid.current!.layouts.lg[0].h).toBe(resized.h);
    await atWidth(512, true);
    expect(grid.current!.width).toBe(512);
    expect(gridPixels(grid.current!.layouts.sm[0].h)).toBeGreaterThan(2400);
    await atWidth(900, false);
    expect(grid.current!.layouts.md[0].h).toBe(3 * unitsPerRow);
    await atWidth(1200, false);
    expect(grid.current!.layouts.lg[0].h).toBe(resized.h);
  } finally {
    boxes.mockRestore();
  }
});

it.each([false, true])("expands a short saved health panel without stretching its neighbour (explicit resize=%s)", async resize => {
  const dashboard: DashboardSpec = { ...spec, panels: [
    { id: "health", title: "Health", viz: "health", grid: { x: 0, y: 0, w: 4, h: 2 } },
    { id: "stat", title: "Stat", viz: "stat", grid: { x: 4, y: 0, w: 4, h: 4, auto_height: true } },
  ] };
  const rect = HTMLElement.prototype.getBoundingClientRect;
  const boxes = vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function(this: HTMLElement) {
    if (!this.classList.contains("dashboard-panel-intrinsic")) return rect.call(this);
    return new DOMRect(0, 0, 360, this.closest("[data-panel-mode]")?.getAttribute("data-panel") === "health" ? 400 : 124);
  });
  cleanups.push(() => boxes.mockRestore());
  const { save } = await render(true, dashboard);
  const [health, stat] = grid.current!.layouts.lg;
  expect(gridPixels(health.h)).toBeGreaterThanOrEqual(430);
  expect(gridPixels(stat.h)).toBe(140);
  if (resize) {
    const taller = { ...health, h: 12 * unitsPerRow };
    await act(async () => grid.current!.onResizeStop([taller, stat], health, taller));
    expect(grid.current!.layouts.lg[0].h).toBe(taller.h);
  }
  const [currentHealth, currentStat] = grid.current!.layouts.lg;
  await act(async () => grid.current!.onDragStop([currentHealth, { ...currentStat, x: 8 }]));
  await act(async () => { save().click(); });
  await settle();
  const [, init] = fetchMock.mock.calls[0];
  expect(JSON.parse(String(init?.body)).spec.panels).toMatchObject([
    { id: "health", grid: { h: resize ? 12 : 2 } },
    { id: "stat", grid: { x: 8 } },
  ]);
});

describe("narrow stacked tables on desktop", () => {
  const dashboard: DashboardSpec = { ...spec, panels: [
    { id: "table", title: "Table", viz: "table", grid: { x: 0, y: 0, w: 4, h: 3 } },
    { id: "stat", title: "Stat", viz: "stat", grid: { x: 4, y: 0, w: 4, h: 4, auto_height: true } },
  ] };
  const results: PanelResult[] = [{ id: "table", status: "ok", elapsed_ms: 0, frame: {
    columns: [{ name: "count", role: "measure", type: "number" }],
    values: [Array.from({ length: 15 }, (_, i) => i + 1)],
    rows: 15,
  } }];

  async function renderStacked(beforeStack?: () => Promise<void>) {
    const rect = HTMLElement.prototype.getBoundingClientRect;
    const boxes = vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function(this: HTMLElement) {
      if (!this.classList.contains("dashboard-panel-intrinsic")) return rect.call(this);
      return new DOMRect(0, 0, 360, this.closest("[data-panel-mode]")?.getAttribute("data-panel") === "table" ? 1500 : 124);
    });
    cleanups.push(() => boxes.mockRestore());
    const view = await render(true, dashboard, false, { results });
    await beforeStack?.();
    await act(async () => {
      view.host.querySelector("thead")!.style.display = "none";
      reportContent!(1200);
    });
    return view;
  }

  it("caps a 15-row table and keeps the adjacent stat at its own height", async () => {
    const { host } = await renderStacked();
    const [table, stat] = grid.current!.layouts.lg;
    expect(table).toMatchObject({ w: 4, y: 0 });
    expect(gridPixels(table.h)).toBe(424);
    expect(stat).toMatchObject({ w: 4, y: 0 });
    expect(gridPixels(stat.h)).toBe(140);
    const scrollport = host.querySelector<HTMLElement>("[data-panel-table-scroll]")!;
    expect(scrollport.style.maxHeight).toBe("420px");
    expect(scrollport.style.overflow).toBe("auto");
  });

  it("preserves the table's saved height after dragging the stat and saving", async () => {
    const { save } = await renderStacked();
    const [table, stat] = grid.current!.layouts.lg;
    expect(table.h).toBeGreaterThan(3 * unitsPerRow);
    await act(async () => grid.current!.onDragStop([table, { ...stat, x: 8 }]));
    await act(async () => { save().click(); });
    await settle();
    const [, init] = fetchMock.mock.calls[0];
    expect(JSON.parse(String(init?.body)).spec.panels).toMatchObject([
      { id: "table", grid: { h: 3 } },
      { id: "stat", grid: { x: 8 } },
    ]);
  });

  it("keeps a height the user set before the table stacked", async () => {
    const { save } = await renderStacked(async () => {
      const [table, stat] = grid.current!.layouts.lg;
      const taller = { ...table, h: 6 * unitsPerRow };
      await act(async () => grid.current!.onResizeStop([taller, stat], table, taller));
    });
    const [table, stat] = grid.current!.layouts.lg;
    await act(async () => grid.current!.onDragStop([table, { ...stat, x: 8 }]));
    await act(async () => { save().click(); });
    await settle();
    const [, init] = fetchMock.mock.calls[0];
    expect(JSON.parse(String(init?.body)).spec.panels).toMatchObject([
      { id: "table", grid: { h: 6 } },
      { id: "stat", grid: { x: 8 } },
    ]);
  });
});

it("loads the latest dashboard on conflict and clears errors when leaving edit mode", async () => {
  fetchMock.mockImplementation(async () => new Response(JSON.stringify({ code: "dashboard_version_conflict", message: "Conflict" }), { status: 409, headers: { "content-type": "application/json" } }));
  const { host, client, save, rerender, onEditExit } = await render();
  const invalidate = vi.spyOn(client, "invalidateQueries");
  const conflict = async () => {
    await act(async () => { grid.current!.onDragStop(rendered([{ i: "note", x: 0, y: 3, w: 6, h: 3 }])); });
    await act(async () => { save().click(); });
    await settle();
    expect(host.textContent).toContain("Someone saved");
  };
  await conflict();
  await act(async () => { [...host.querySelectorAll<HTMLButtonElement>("button")].find((el) => el.textContent === "Load latest")!.click(); });
  await settle();
  expect(invalidate).toHaveBeenCalledWith({ queryKey: ["dashboard", "d1"] });
  expect(onEditExit).toHaveBeenCalledOnce();
  expect(host.textContent).not.toContain("Someone saved");
  await conflict();
  await rerender(false);
  await settle();
  expect(host.textContent).not.toContain("Someone saved");
  await rerender(true);
  expect(host.textContent).not.toContain("Someone saved");
});


it("keeps unsaved survivor grids when removing a panel", async () => {
 const two = { ...spec, panels: [...spec.panels, { ...spec.panels[0], id: "other", title: "Other", grid: { x: 0, y: 3, w: 6, h: 3 } }] };
 const { host } = await render(true, two);
 await act(async () => { grid.current!.onResizeStop(rendered([{ i: "note", x: 0, y: 0, w: 8, h: 3 }, { i: "other", x: 0, y: 3, w: 6, h: 3 }])); });
 await act(async () => { host.querySelector<HTMLButtonElement>('[aria-label="Other menu"]')!.click(); });
 await act(async () => { [...document.querySelectorAll<HTMLButtonElement>('[role="menuitem"]')].find(el => el.textContent === "Remove panel")!.click(); });
 await settle();
 const [,init] = fetchMock.mock.calls[0];
 expect(init!.method).toBe("PUT");
 expect(JSON.parse(String(init!.body))).toMatchObject({ base_version: 2, spec: { panels: [{ id: "note", grid: { x: 0, y: 0, w: 8, h: 3 } }] } });
});

it("duplicates with a unique id after the original in a user edit version", async () => {
 const {host}=await render();
 await act(async () => { host.querySelector<HTMLButtonElement>('[aria-label="Note menu"]')!.click(); });
 const copy=[...document.querySelectorAll<HTMLButtonElement>('[role="menuitem"]')].find(el=>el.textContent==="Duplicate");
 expect(copy).toBeDefined();
 await act(async () => {copy!.click();});await settle();
 const [,init]=fetchMock.mock.calls[0];const body=JSON.parse(String(init!.body));
 expect(init!.method).toBe("PATCH");expect(body.base_version).toBe(2);
 expect(body.operations[0]).toMatchObject({op:"add_panel",after:"note",panel:{title:"Note (copy)",content:"Hello"}});
 expect(body.operations[0].panel.id).toMatch(/^[a-z][a-z0-9_]{0,39}$/);expect(body.operations[0].panel.id).not.toBe("note");
});

it("hides Duplicate when the user cannot edit", async()=>{
 const {host}=await render(false);
 await act(async()=>{host.querySelector<HTMLButtonElement>('[aria-label="Note menu"]')!.click();});
 expect([...document.querySelectorAll('[role="menuitem"]')].some(el=>el.textContent==="Duplicate")).toBe(false);
});

it("duplicates with unsaved layout in one PUT on plain HTTP", async () => {
 vi.stubGlobal("crypto", { randomUUID: undefined });
 const two = { ...spec, panels: [...spec.panels, { ...spec.panels[0], id: "other", title: "Other", grid: { x: 0, y: 3, w: 6, h: 3 } }] };
 const { host } = await render(true, two);
 await act(async () => { grid.current!.onResizeStop(rendered([{ i: "note", x: 0, y: 0, w: 8, h: 3 }, { i: "other", x: 0, y: 3, w: 6, h: 3 }])); });
 await act(async () => { host.querySelector<HTMLButtonElement>('[aria-label="Other menu"]')!.click(); });
 await act(async () => { [...document.querySelectorAll<HTMLButtonElement>('[role="menuitem"]')].find(el => el.textContent === "Duplicate")!.click(); });
 await settle();
 expect(fetchMock).toHaveBeenCalledOnce();
 const [, init] = fetchMock.mock.calls[0];
 const body = JSON.parse(String(init!.body));
 expect(init!.method).toBe("PUT");
 expect(body.base_version).toBe(2);
 expect(body.spec.panels).toHaveLength(3);
 expect(body.spec.panels[0]).toMatchObject({ id: "note", grid: { x: 0, y: 0, w: 8, h: 3 } });
 expect(body.spec.panels[1]).toMatchObject({ id: "other", grid: { x: 0, y: 3, w: 6, h: 3 } });
 expect(body.spec.panels[2]).toMatchObject({ title: "Other (copy)", content: "Hello" });
 expect(body.spec.panels[2].grid).toBeUndefined();
 expect(body.spec.panels[2].id).toMatch(/^[a-z][a-z0-9_]{0,39}$/);
 expect(two.panels.some(p => p.id === body.spec.panels[2].id)).toBe(false);
});

it("enables grid motion only while editing", async () => {
 const { rerender } = await render(false);
 expect(grid.current!.className).toBe("dashboard-grid");
 await rerender(true);
 expect(grid.current!.className).toContain("dashboard-grid-editing");
 await rerender(false);
 expect(grid.current!.className).not.toContain("dashboard-grid-editing");
});

it("preserves the complete layout height while the container is hidden", async () => {
 measuredWidth = 0;
 const tall = { ...spec, panels: [...spec.panels, { ...spec.panels[0], id: "bottom", grid: { x: 0, y: 18, w: 6, h: 6 } }] };
 const { host } = await render(false, tall);
 expect(host.querySelector<HTMLElement>("[data-grid-placeholder]")!.style.height).toBe(`${24 * 40 + 23 * 12}px`);
 await act(async () => reportWidth!(1200));
 expect(host.querySelector("[data-grid-placeholder]")).toBeNull();
});
it("mounts from synchronous geometry before observer delivery", async () => {
 measuredWidth = 0;
 const rect = vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockReturnValue({ width: 1200 } as DOMRect);
 await render(false);
 expect(grid.current!.width).toBe(1200);
 rect.mockRestore();
});
