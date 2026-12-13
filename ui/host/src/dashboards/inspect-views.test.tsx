import { choosePanelView } from "../../tests/panel-view";
import { afterEach, expect, it, vi } from "vitest";
import { MantineProvider } from "@mantine/core";
import { act } from "react";
import { createRoot } from "react-dom/client";
import type { Panel, PanelResult } from "../../../panels/types";
import { PanelCard } from "./panel-card";
import { gaugeOption, chartThemeFor } from "../../../panels/compile";
import { analysisOption } from "../../../panels/analysis";
vi.mock("./echart-canvas",()=>({EChartCanvas:()=> <div/>}));
const cleanups:(()=>void)[]=[];
afterEach(async()=>{await act(async()=>cleanups.splice(0).forEach(fn=>fn()));vi.restoreAllMocks();document.body.innerHTML="";});
const result:PanelResult={id:"p",status:"ok",elapsed_ms:1,frame:{columns:[{name:"calls",type:"number",role:"measure"}],values:[[1]],rows:1}};
it("can leave result Data view after switching visualization to table", async () => {
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  cleanups.push(() => root.unmount());
  const draw = (viz: Panel["viz"]) => act(async () => root.render(<MantineProvider env="test"><PanelCard
    resultMode panel={{ id: "p", title: "Query", viz }} title="Query results" result={result}
    loading={false} group="g" editing={false} agentAvailable={false}
  /></MantineProvider>));
  const choose = async (view: "Data" | "Chart") => {
    await act(async () => host.querySelector<HTMLButtonElement>('[aria-label="Results menu"]')!.click());
    await vi.waitFor(() => expect(document.querySelector(`[data-panel-view="${view}"]`)).not.toBeNull());
    await act(async () => document.querySelector<HTMLElement>(`[data-panel-view="${view}"]`)!.click());
  };
  await draw("bar");
  await choose("Data");
  await draw("table");
  expect(host.querySelector("[data-panel-data] tbody tr")).not.toBeNull();
  await choose("Chart");
  expect(host.querySelector("[data-panel-data]")).toBeNull();
  expect(host.querySelector("tbody tr")).not.toBeNull();
});

it("shows folded log constants in an Explore result without result controls", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  cleanups.push(() => root.unmount());
  const logs: PanelResult = { ...result, frame: { rows: 2, columns: ["service", "namespace", "body"].map(name => ({ name, type: "string", role: "dimension" })), values: [["checkout", "checkout"], ["shop", "shop"], ["received", "complete"]] } };
  const draw = (resultHeading?: string) => act(async () => root.render(<MantineProvider env="test"><PanelCard
    resultMode resultHeading={resultHeading} panel={{ id: "p", title: "Query", viz: "logs" }} title="Query results" result={logs}
    loading={false} group="g" editing={false} agentAvailable={false}
  /></MantineProvider>));
  await draw();
  expect([...host.querySelectorAll(".result-card-title p")].map(label => label.textContent)).toEqual(["Service: checkout", "Namespace: shop"]);
  expect([...host.querySelectorAll("th")].map(header => header.textContent)).toEqual(["Body"]);
  expect(host.querySelector("tbody")?.textContent).toContain("complete");
  await draw("Log volume");
  expect(host.querySelector("h2")?.textContent).toBe("Log volume");
});

it("uses the panel description as the subtitle and offers inspection in the menu", async () => {
  const host = await render({ id: "p", title: "Requests", description: "Requests grouped by service.", viz: "table", drill: "traces" });
  expect(host.querySelector("[data-panel-subtitle]")?.textContent).toBe("Requests grouped by service.");
  expect(host.querySelector('[data-panel-view="Data"]')).toBeNull();
  await act(async () => host.querySelector<HTMLButtonElement>('[aria-label="Requests menu"]')!.click());
  await vi.waitFor(() => expect(document.querySelector('[data-panel-view="Data"]')?.textContent).toBe("View data"));
});
it.each([false,true])('Data exposes the full refresh error as safe text (stale=%s)',async stale=>{
  const message='Out of Memory: '+'details '.repeat(120)+'<b id="injected">final diagnostic</b>';
  const h=await render({id:'p',title:'Requests',viz:'table'},
    {...result,status:'error',frame:stale?result.frame:undefined,error:message});
  await choosePanelView(h, "Data");
  const detail=h.querySelector<HTMLElement>('[data-panel-error-detail]');
  expect(detail?.textContent).toBe(message);
  expect(detail?.style.userSelect).toBe('text');
  expect(detail?.style.whiteSpace).toBe('pre-wrap');
  expect(detail?.style.overflowWrap).toBe('anywhere');
  expect(h.querySelector('#injected')).toBeNull();
  expect(h.querySelector('[data-panel-data] tbody tr')!==null).toBe(stale);
});
async function render(panel:Panel, r:PanelResult=result, onSelect?: (value:string)=>void, height=300) {
 vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT",true);
 const host=document.createElement("div");document.body.append(host);const root=createRoot(host);cleanups.push(()=>root.unmount());
 await act(async()=>root.render(<MantineProvider><PanelCard panel={panel} title={panel.title} result={r} loading={false} height={height} group="g" editing={false} agentAvailable={false} onView={vi.fn()} onCopyLink={vi.fn()} onExplain={vi.fn()} onSelect={onSelect}/></MantineProvider>));
 return host;
}

it.each([false,true])('short narrow error cards expose Data through keyboard menu navigation (stale=%s)',async stale=>{
  const observer=globalThis.ResizeObserver;
  vi.stubGlobal('ResizeObserver',class {
    constructor(private callback:ResizeObserverCallback){}
    observe(target:Element){this.callback([{target,contentRect:{width:300,height:92}} as ResizeObserverEntry],this as unknown as ResizeObserver);}
    disconnect(){} unobserve(){}
  });
  try {
    const message='Out of Memory: '+'details '.repeat(120)+'final diagnostic';
    const h=await render({id:'p',title:'Requests',viz:'table'},
      {...result,status:'error',frame:stale?result.frame:undefined,error:message},undefined,180);
    expect(h.querySelector('[data-panel-view="Data"]')).toBeNull();
    const menu=h.querySelector<HTMLButtonElement>('[aria-label^="Requests menu"]')!;
    await act(async()=>{menu.focus();menu.click();});
    const data = document.querySelector<HTMLElement>('[role="menuitem"][data-panel-view="Data"]')!;
    await act(async()=>data.focus());
    await act(async()=>document.activeElement!.dispatchEvent(new KeyboardEvent('keydown',{key:'ArrowDown',bubbles:true,cancelable:true})));
    expect(document.activeElement?.getAttribute('data-panel-view')).toBe('Spec');
    await act(async()=>document.activeElement!.dispatchEvent(new KeyboardEvent('keydown',{key:'ArrowUp',bubbles:true,cancelable:true})));
    await act(async()=>(document.activeElement as HTMLElement).click());
    expect(h.querySelector('[data-panel-error-detail]')?.textContent).toBe(message);
    expect(h.querySelector('[data-panel-data] tbody tr')!==null).toBe(stale);
    expect(h.querySelector<HTMLElement>('[data-panel-body]')?.style.overflow).toBe('auto');
  } finally {vi.stubGlobal('ResizeObserver',observer);}
});

it.each([{width:219,height:180},{width:300,height:139},{width:238,height:56}])("renders a meter in short and narrow bodies (%j)", size => {
  const option = gaugeOption({id:"g",title:"Gauge",viz:"gauge",min:0,max:10,thresholds:[{value:1,status:"warn"}]},1.76,chartThemeFor(false),"percent",size) as any;
  expect(option.series).toEqual([]);
  expect(option.graphic.find((g:any)=>g.id==="gauge-marker").shape.height).toBe(16);
  expect(option.graphic.find((g:any)=>g.id==="gauge-track").shape.height).toBe(10);
  expect(option.graphic.filter((g:any)=>g.type==="text").map((g:any)=>g.style.text)).toEqual(expect.arrayContaining(["0%","10%"]));
});
it("omits the subtitle when the panel has no description", async () => {
  const host = await render({ id: "p", title: "Panel", viz: "table", drill: "traces" });
  expect(host.querySelector("[data-panel-subtitle]")).toBeNull();
});

it("distinguishes dotted attributes with the same final segment", async () => {
  const panel: Panel = { id: "p", title: "Resources", viz: "table" };
  const host = await render(panel, { ...result, frame: { rows: 1, columns: [
    { name: "resource['k8s.pod.name']", type: "string", role: "dimension" },
    { name: "host.name", type: "string", role: "dimension" },
  ], values: [["api"], ["node-1"]] } });
  expect([...host.querySelectorAll("th")].map(header => header.textContent)).toEqual(["Pod name", "Host name"]);
});

it("uses readable column names, visible units and shared timestamps in both tables", async () => {
  const panel: Panel = { id: "p", title: "Endpoints", viz: "table" };
  const host = await render(panel, { ...result, frame: { rows: 1, columns: [
    { name: "http.route", type: "string", role: "dimension" },
    { name: "sdk_language", type: "string", role: "dimension" },
    { name: "used_bytes", type: "number", role: "measure" },
    { name: "sdk_version", type: "string", role: "dimension" },
    { name: "time", type: "time", role: "time" },
  ], values: [["/checkout"], ["go"], [1048576], [null], [1000]] } });
  const headers = () => [...host.querySelectorAll("th")].map(header => header.textContent);
  expect(headers()).toEqual(["Route", "SDK language", "Used", "Time"]);
  expect(host.querySelector("tbody")?.textContent).toContain("1.0 MiB");
  const timestamp = host.querySelector("time")?.textContent;
  expect(timestamp).toBeTruthy();
  await choosePanelView(host, "Data");
  expect(headers()).toEqual(["Route", "SDK language", "Used", "SDK version", "Time"]);
  expect(host.querySelector("time")?.textContent).toBe(timestamp);
});
it.each(["scatter","histogram"] as const)("%s reserves grid space for titles outside the data",viz=>{
 const frame={columns:[{name:"operation",type:"string" as const,role:"dimension" as const},{name:"calls",type:"number" as const,role:"measure" as const},{name:"p95",type:"number" as const,role:"measure" as const}],values:[["GET"],[100],[50]],rows:1};
 const o=analysisOption({id:"p",title:"Panel",viz},{...result,frame},chartThemeFor(false),{width:500,height:210}) as any;
 expect(o.yAxis.nameGap).toBeGreaterThanOrEqual(8);expect(o.yAxis.nameTextStyle.verticalAlign).toBe("bottom");expect(o.grid.top).toBeGreaterThanOrEqual(28);
 if(viz==="scatter"){expect(o.xAxis.nameLocation).toBe("middle");expect(o.xAxis.nameGap).toBeGreaterThanOrEqual(28);expect(o.grid.bottom).toBeGreaterThanOrEqual(32);}
});
it.each([false,true])("health rows align service identity, request errors and p95 (interactive=%s)",async interactive=>{
 const frame={columns:[{name:"service",type:"string" as const,role:"dimension" as const},{name:"health",type:"string" as const,role:"dimension" as const},{name:"error_rate",type:"number" as const,role:"measure" as const}],values:[["cart"],["unhealthy"],[7]],rows:1,health:{health:"unhealthy" as const,service_count:1,total_spans: 100, requests: 100, request_errors: 7,error_rate:7,error_trend:[],counts:{healthy:0,degraded:0,unhealthy:1, unknown: 0}}};
 const h=await render({id:"p",title:"Health",viz:"health"},{...result,frame},interactive?vi.fn():undefined);
 const row=h.querySelector<HTMLElement>('[data-health-service]')!;
 expect(row.style.display).toBe("grid");expect(row.style.gridTemplateColumns).toBe("12px minmax(0, 1fr) auto 80px");expect(row.style.textAlign).toBe("left");
 expect((row.children[1] as HTMLElement).style.textAlign).toBe("left");expect((row.children[2] as HTMLElement).style.textAlign).toBe("right");expect((row.children[3] as HTMLElement).style.textAlign).toBe("right");
});
it.each([false,true])("table body shows a 16px fade only for measured scrolling (%s)",async overflow=>{
 vi.spyOn(HTMLElement.prototype,"scrollHeight","get").mockImplementation(function(this:HTMLElement){return this.hasAttribute("data-panel-body")&&overflow?300:100;});
 vi.spyOn(HTMLElement.prototype,"clientHeight","get").mockReturnValue(100);
 const h=await render({id:"p",title:"Patterns",viz:"log_patterns"},{...result,frame:{...result.frame!,truncated:true}});
 const fade=h.querySelector<HTMLElement>('[data-panel-scroll-fade]');
 if(overflow){expect(fade).not.toBeNull();expect(fade!.style.height).toBe("16px");expect(fade!.style.pointerEvents).toBe("none");}else expect(fade).toBeNull();
 const body=h.querySelector('[data-panel-body]')!,note=h.querySelector('[data-panel-notes]')!;
 expect(body.contains(note)).toBe(false);expect(body.nextElementSibling).toBe(note);
});

it("uses singular row counts in the panel data footer", async () => {
 const host=await render({id:"p",title:"Requests",viz:"table"});
 await choosePanelView(host, "Data");
 expect(host.querySelector('[data-panel-data]')?.textContent).toContain('Ran in 1 ms, 1 row.');
 expect(host.textContent).not.toContain('1 rows');
});
