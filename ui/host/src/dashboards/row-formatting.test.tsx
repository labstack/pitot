import { formatTimestamp } from "../../../format";
import { MantineProvider, defaultCssVariablesResolver, DEFAULT_THEME, mergeMantineTheme } from "@mantine/core";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { pitotTheme, pitotCssVariables } from "../../../theme";
import { chartThemeFor } from "../../../panels/compile";
import { relativeLuminance } from "@labstack/ui";
import type { Frame, Panel, PanelResult } from "../../../panels/types";
import { PanelCard } from "./panel-card";
import { TableViz } from "./viz/table";
import { RowPanel } from "./viz/row-panel";
import { StateTimelineViz } from "./viz/state-timeline";
import { ok, warn, bad, surfaces } from "../../../tokens";
import postcss from "postcss";
import { readFileSync } from "node:fs";
import { RowText } from "./viz/cell-text";

const contrastRatio=(a:string,b:string)=>{const x=relativeLuminance(a),y=relativeLuminance(b);return (Math.max(x,y)+.05)/(Math.min(x,y)+.05);};
const toHex=(color:string)=>color.startsWith("#")?color:"#"+(color.match(/[\d.]+/g)??[]).slice(0,3).map(n=>Math.round(Number(n)).toString(16).padStart(2,"0")).join("");
function composite(color:string,surface:string) {
 if(color.startsWith("#")) return color;
 const values=color.match(/[\d.]+/g)!.map(Number),alpha=values[3]??1;
 return "#"+[1,3,5].map((at,i)=>Math.round(values[i]*alpha+parseInt(surface.slice(at,at+2),16)*(1-alpha)).toString(16).padStart(2,"0")).join("");
}
const declarations = postcss.parse(readFileSync("src/dashboards/dashboard.css", "utf8"));
function cssValue(selector: string, property: string) {
 let value = "";
 declarations.walkRules(selector, rule => {
  rule.walkDecls(property, declaration => { value = declaration.value; });
 });
 expect(value, `${property} in ${selector}`).not.toBe("");
 return value;
}
function rowColors(dark: boolean) {
 const theme = mergeMantineTheme(DEFAULT_THEME, pitotTheme);
 const scheme = dark ? "dark" : "light";
 const defaults = defaultCssVariablesResolver(theme);
 const vars: Record<string, string> = { ...defaults.variables, ...defaults[scheme], ...pitotCssVariables(theme)[scheme] };
 const resolve = (value: string): string => value.startsWith("var(") ? resolve(vars[value.slice(4, -1)]) : value;
 const highlight = cssValue(dark ? '[data-mantine-color-scheme="dark"] [data-highlight-match]' : "[data-highlight-match]", "background");
 // Resolve the CSS mix before testing contrast. happy-dom cannot composite it.
 const mix = highlight.match(/^color-mix\(in srgb, (var\(--[\w-]+\)) (\d+)%, transparent\)$/);
 expect(mix).not.toBeNull();
 const accent = resolve(mix![1]);
 const channels = [1, 3, 5].map(index => parseInt(accent.slice(index, index + 2), 16));
 return {
  ink: resolve(cssValue(".dashboard-row-text", "color")),
  chip: resolve(cssValue("[data-template-chip]", "background")),
  mark: `rgba(${channels.join(", ")}, ${Number(mix![2]) / 100})`,
 };
}
function badgeColors(badge: HTMLElement, dark: boolean) {
 const theme=mergeMantineTheme(DEFAULT_THEME,pitotTheme),scheme=dark?"dark":"light",defaults=defaultCssVariablesResolver(theme);
 const vars: Record<string,string>={...defaults.variables,...defaults[scheme],...pitotCssVariables(theme)[scheme]};
 const resolve=(value:string):string=>value.startsWith("var(")?resolve(vars[value.slice(4,-1)]):value;
 return {ink:resolve(badge.style.getPropertyValue("--badge-color")), background:resolve(badge.style.getPropertyValue("--badge-bg"))};
}
vi.mock("./echart-canvas",()=>({EChartCanvas:()=>null}));
let host: HTMLDivElement, root: Root;
beforeEach(()=>{vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT",true);host=document.createElement("div");document.body.append(host);root=createRoot(host);});
afterEach(async()=>{await act(async()=>root.unmount());host.remove();});
const mount = async (child:React.ReactNode,dark:boolean) => act(async()=>root.render(<MantineProvider theme={pitotTheme} forceColorScheme={dark?"dark":"light"}>{child}</MantineProvider>));
const panel:Panel={id:"logs",title:"Recent logs",viz:"logs",query:{from:"logs"},options:{highlight:"error"}};
const id="0123456789abcdef0123456789abcdef";
const body="Connection ERROR <*> <str> <num> <ip> <time> token=[REDACTED] "+"very long message ".repeat(25);
const frame:Frame={columns:[{name:"time",type:"time",role:"time"},{name:"severity",type:"string",role:"dimension"},{name:"service",type:"string",role:"dimension"},{name:"body",type:"string",role:"dimension"},{name:"trace_id",type:"string",role:"dimension"},{name:"namespace",type:"string",role:"dimension"}],values:[[Date.now(),Date.now()],["ERROR","ERROR"],["checkout","payments"],[body,"short message"],[id,""],["otel-demo","otel-demo"]],rows:2};
const result:PanelResult={id:"logs",status:"ok",elapsed_ms:1,frame};
it("retains constant context columns on single-row logs but hides them with at least two rows", async () => {
 await mount(<RowPanel panel={panel} result={{...result,frame:{...frame,rows:1,values:frame.values.map(values=>values.slice(0,1))}}} height={350} dark={false}/>,false);
 expect([...host.querySelectorAll("thead th")].map(e=>e.textContent)).toContain("Namespace");
 expect([...host.querySelectorAll("thead th")].map(e=>e.textContent)).toContain("Service");
 await mount(<RowPanel panel={panel} result={result} height={350} dark={false}/>,false);
 expect([...host.querySelectorAll("thead th")].map(e=>e.textContent)).not.toContain("Namespace");
});
it.each([false,true])("collector sync: state legend labels reach 4.5:1 in both themes (%s)",async dark=>{
 await mount(<StateTimelineViz panel={{id:"states",title:"States",viz:"state_timeline"}} result={result} height={200} dark={dark}/>,dark);
 for(const label of host.querySelectorAll<HTMLElement>('[aria-label="State legend"] [role="listitem"]')) {
  const color=label.style.color;
  const token=label.textContent?.includes("OK")?ok:label.textContent?.includes("Warn")?warn:bad;
  const hex=color.startsWith("rgb")?"#"+(color.match(/\d+/g)??[]).slice(0,3).map(n=>Number(n).toString(16).padStart(2,"0")).join(""):color.startsWith("#")?color:label.textContent?.includes("Unknown")?chartThemeFor(dark).muted:token[dark?5:7];
  expect(contrastRatio(hex,chartThemeFor(dark).surface)).toBeGreaterThanOrEqual(4.5);
 }
});
it.each([false,true])("highlight chip explains soft marks and constant namespace in subtitle, dark=%s", async dark=>{
 await mount(<PanelCard panel={panel} title={panel.title} result={result} loading={false} height={350} group="g" editing={false} agentAvailable={false} onView={()=>{}} onCopyLink={()=>{}} onExplain={()=>{}}/>,dark);
 expect(host.querySelector("[data-highlight-term]")?.textContent).toBe("highlight: error");
 expect(host.querySelector("[data-panel-subtitle]")).toBeNull();
 expect([...host.querySelectorAll("thead th")].map(e=>e.textContent)).not.toContain("Namespace");
 expect([...host.querySelectorAll("thead th")].map(e=>e.textContent)).toContain("Severity");
 const mark=host.querySelector<HTMLElement>("mark")!;
 expect(mark.textContent).toBe("ERROR");
 expect(mark.hasAttribute("data-highlight-match")).toBe(true);
 expect(rowColors(dark).mark).toContain(dark ? "0.22" : "0.3");
 expect(cssValue("[data-highlight-match]", "color")).toBe("inherit");
});
it.each([false,true])("log body expands in place and trace IDs keep their complete title, dark=%s",async dark=>{
 await mount(<RowPanel panel={panel} result={result} height={350} dark={dark}/>,dark);
 const row=host.querySelector<HTMLTableRowElement>("tbody tr")!;
 const text=row.querySelector<HTMLElement>("[data-row-text]")!;
 expect(text.style.maxHeight).toBe("1.5em"); expect(text.style.whiteSpace).toBe("normal");
 expect(host.querySelector<HTMLTableColElement>('col[data-field="body"]')?.style.width).toBe("");
 expect(host.querySelector<HTMLTableColElement>('col[data-field="time"]')?.style.width).toBe("146px");
 expect(host.querySelector<HTMLTableColElement>('col[data-field="severity"]')?.style.width).toBe("90px");
 expect(Number.parseFloat(host.querySelector<HTMLTableElement>("table")!.style.minWidth)).toBeGreaterThanOrEqual(652);
 const trace=row.querySelector<HTMLElement>("[data-trace-id]")!; expect(trace.textContent).toBe(id.slice(0, 8));expect(trace.title).toBe(id);
 expect(row.querySelector('[aria-label="Copy trace ID"]')?.getAttribute("title")).toBe(id);
 const clipboard=Object.getOwnPropertyDescriptor(navigator,"clipboard"),writeText=vi.fn().mockResolvedValue(undefined);
 Object.defineProperty(navigator,"clipboard",{configurable:true,value:{writeText}});
 try { await act(async()=>row.querySelector<HTMLButtonElement>('[aria-label="Copy trace ID"]')!.click()); expect(writeText).toHaveBeenCalledWith(id); expect(row.dataset.rowExpanded).toBe("false"); }
 finally { if(clipboard)Object.defineProperty(navigator,"clipboard",clipboard); else Reflect.deleteProperty(navigator,"clipboard"); }
 await act(async()=>row.click()); expect(row.dataset.rowExpanded).toBe("true"); expect(text.style.maxHeight).toBe("");
 await act(async()=>row.dispatchEvent(new KeyboardEvent("keydown",{key:"Enter",bubbles:true}))); expect(row.dataset.rowExpanded).toBe("false");
});
it.each([false,true])("templates use five neutral chips, numeric dimensions align, trace links clip, dark=%s",async dark=>{
 const p:Panel={id:"t",title:"Table",viz:"table",options:{columns:[{field:"template",format:"log_template"},{field:"duration",format:"bar",unit:"ms"},{field:"trace",format:"trace_link"}]}};
 const f:Frame={columns:[{name:"template",type:"string",role:"dimension"},{name:"duration",type:"number",role:"measure",unit:"ms"},{name:"attempts",type:"number",role:"dimension"},{name:"trace",type:"string",role:"dimension"}],values:[[body],[1450],[3],[id]],rows:1};
 await mount(<TableViz panel={p} result={{...result,frame:f}} height={350}/>,dark);
 expect([...host.querySelectorAll("[data-template-chip]")].map(e=>e.textContent)).toEqual(["<*>","<str>","<num>","<ip>","<time>"]);
 const colors = rowColors(dark);
 expect(colors.chip.toLowerCase()).toBe(surfaces[dark ? "dark" : "light"].inset.toLowerCase());
 expect(colors.ink.toLowerCase()).toBe(surfaces[dark ? "dark" : "light"].text.toLowerCase());
 expect(host.querySelector("mark")).toBeNull();
 const cells=host.querySelectorAll<HTMLElement>("tbody td"); expect(cells[1].textContent).toContain("1.45 s"); expect(cells[2].classList.contains("dashboard-table-number")).toBe(true);
 expect(cells[2].querySelector("p")?.hasAttribute("data-mono")).toBe(true);
 expect(cells[3].textContent).toBe(id.slice(0, 8)); expect(cells[3].querySelector("[title]")?.getAttribute("title")).toBe(id);
});
it("empty/mixed/null constants are retained and severity is never hidden",async()=>{
 await mount(<RowPanel panel={panel} result={{...result,frame:{...frame,values:[...frame.values.slice(0,5),["otel-demo",null]]}}} height={350} dark={false}/>,false);
 expect([...host.querySelectorAll("thead th")].map(e=>e.textContent)).toContain("Namespace");
});

it.each([false,true])("pattern severity, chips, service, count and area trend in preview order, dark=%s",async dark=>{
 const p:Panel={id:"p",title:"Patterns",viz:"log_patterns",query:{from:"logs",by:["body_template"],measures:["count()"]}};
 const f:Frame={columns:[{name:"body_template",type:"string",role:"dimension"},{name:"count",type:"number",role:"measure",unit:"count"},{name:"trend",type:"json",role:"dimension"},{name:"severity",type:"string",role:"dimension"},{name:"service",type:"string",role:"dimension"}],values:[["failed <*> <num>","warning <str>","info <time>"],[12,8,3],["[1,3,8]","[1,2,5]","[1,1,1]"],["ERROR","WARN","INFO"],["payments","checkout","frontend"]],rows:3,trend:{start_ms:0,step_ms:60000}};
 await mount(<RowPanel panel={p} result={{...result,frame:f}} height={350} dark={dark}/>,dark);
 expect([...host.querySelectorAll("thead th")].map(e=>e.textContent)).toEqual(["Severity","Message template","Service","Count","Trend"]);
 expect([...host.querySelectorAll("tbody tr")].map(r=>r.querySelector("td")?.textContent)).toEqual(["Error","Warn","Info"]);
 expect(host.querySelectorAll("[data-template-chip]")).toHaveLength(4);
 expect(host.querySelectorAll("[data-pattern-area]")).toHaveLength(3);
 expect(host.querySelector('svg[aria-label="Pattern count trend"] title')?.textContent).toBe(`${formatTimestamp(0)}: 1`);
});

it.each([false,true])("formatted status badges use readable text and soft backgrounds, dark=%s",async dark=>{
 const p:Panel={id:"p",title:"Health",viz:"table",options:{columns:[{field:"health",format:"status"}]}};
 await mount(<TableViz panel={p} result={{...result,frame:{columns:[{name:"health",type:"string",role:"dimension"}],values:[["unhealthy","degraded"]],rows:2}}} height={200}/>,dark);
 for(const badge of host.querySelectorAll<HTMLElement>(".mantine-Badge-root")) {
  const {ink, background}=badgeColors(badge,dark);
  expect(contrastRatio(toHex(ink),composite(background,chartThemeFor(dark).surface))).toBeGreaterThanOrEqual(4.5);
 }
});

it.each([false,true])("highlighted rows and nested template chips reach text AA on composited surfaces, dark=%s",async dark=>{
 const surface=chartThemeFor(dark).surface;
 const colors = rowColors(dark);
 await mount(<RowText text="ERROR failed <*> <str> <num>" template highlight="<*>"/>,dark);
 const row=host.querySelector<HTMLElement>(".dashboard-row-text")!;
 for(const element of host.querySelectorAll<HTMLElement>("mark,[data-template-chip]")) {
  const ancestors:HTMLElement[]=[];
  for(let node:HTMLElement|null=element;node&&node!==row;node=node.parentElement) ancestors.unshift(node);
  let background = surface;
  for (const node of ancestors) {
   if (node.hasAttribute("data-template-chip")) background = colors.chip;
   if (node.hasAttribute("data-highlight-match")) background = composite(colors.mark, background);
  }
  expect(contrastRatio(colors.ink, background)).toBeGreaterThanOrEqual(4.5);
 }
});

it.each([false,true])("semantic table ink reaches 4.5:1, severity badge uses text tokens, dark=%s",async dark=>{
 const p:Panel={id:"p",title:"Counts",viz:"table",thresholds:[{value:10,status:"warn"},{value:20,status:"bad"}],better:"lower"};
 await mount(<TableViz panel={p} result={{...result,frame:{columns:[{name:"n",type:"number",role:"measure"}],values:[[12]],rows:1}}} height={200}/>,dark);
 const ink=host.querySelector<HTMLElement>("tbody p")!.style.color;
 const hex=ink.startsWith("#") ? ink : "#"+(ink.match(/\d+/g)??[]).map(n=>Number(n).toString(16).padStart(2,"0")).join("");
 expect(contrastRatio(hex,chartThemeFor(dark).surface)).toBeGreaterThanOrEqual(4.5);
 await mount(<RowPanel panel={panel} result={result} height={200} dark={dark}/>,dark);
 const badge=host.querySelector<HTMLElement>(".mantine-Badge-root")!;
 const colors=badgeColors(badge,dark);
 expect(contrastRatio(toHex(colors.ink),composite(colors.background,chartThemeFor(dark).surface))).toBeGreaterThanOrEqual(4.5);
});

it.each([false,true])("short OTLP labels, full titles and isolated service/count columns (%s)",async dark=>{
 const severities=["TRACE4","DEBUG2","INFO3","WARN4","ERROR2","FATAL3","UNSPECIFIED","surprise","SEVERITY_NUMBER_INFO2","17"];
 const labels=["Trace","Debug","Info","Warn","Error","Fatal","—","—","Info","Error"];
 const services=severities.map((_,i)=>"product-catalog-with-a-very-long-service-name-"+i);
 const p:Panel={id:"p",title:"Patterns",viz:"log_patterns",query:{from:"logs",by:["body_template"],measures:["count()"]}};
 const f:Frame={columns:[{name:"severity",type:"string",role:"dimension"},{name:"body_template",type:"string",role:"dimension"},{name:"service",type:"string",role:"dimension"},{name:"count",type:"number",role:"measure",unit:"count"},{name:"trend",type:"json",role:"dimension"}],values:[severities,severities.map(()=>"failed <*>"),services,severities.map(()=>75900),severities.map(()=>"[1,3]")],rows:severities.length};
 await mount(<RowPanel panel={p} result={{...result,frame:f}} height={350} dark={dark} onSelect={()=>{}}/>,dark);
 const badges=[...host.querySelectorAll<HTMLElement>(".mantine-Badge-root")];
 expect(badges.map(b=>b.textContent?.replace(/^[◆■●] /,""))).toEqual(labels);
 expect(badges.map(b=>b.closest<HTMLElement>("[title]")?.title)).toEqual(severities);
 const service=host.querySelector<HTMLElement>('tbody td[data-field="service"]')!;
 expect(parseFloat(service.style.minWidth)).toBeGreaterThanOrEqual(140);
 const value=service.querySelector<HTMLElement>("[title]")!;
 expect(value.title).toBe(services[0]);expect(value.style.textOverflow).toBe("ellipsis");expect(value.style.overflow).toBe("hidden");expect(value.style.whiteSpace).toBe("nowrap");
 const count=host.querySelector<HTMLElement>('tbody td[data-field="count"]')!;
 expect(count.classList.contains("dashboard-table-number")).toBe(true);expect(count.style.paddingLeft).toBe("");
 expect(host.querySelector<HTMLTableColElement>('col[data-field="count"]')?.style.width).toBe("140px");
});

it.each([false,true])("one padded muted footer stacks distinct data notes outside scrolling rows (%s)",async dark=>{
 const p:Panel={id:"t",title:"Traces",viz:"traces",drill:"traces"};
 const note="Service is All; showing the unsplit whole-window frame.";
 const r:PanelResult={...result,frame:{...frame,truncated:true,note},annotation_error:note,annotation_scope:{limited:true,services:[]}};
 await mount(<PanelCard panel={p} title={p.title} result={r} loading={false} height={350} group="g" editing={false} agentAvailable={false} onView={()=>{}} onCopyLink={()=>{}} onExplain={()=>{}}/>,dark);
 const body=host.querySelector<HTMLElement>("[data-panel-body]")!,footer=host.querySelector<HTMLElement>("[data-panel-notes]")!;
 expect(footer).not.toBeNull();expect(body.classList.contains("dashboard-panel-padding")).toBe(true);expect(footer.classList.contains("dashboard-panel-padding")).toBe(true);
 const notes=[...footer.querySelectorAll<HTMLElement>("[data-panel-note]")];
 expect(host.querySelector("[data-panel-subtitle]")).toBeNull();
 expect(notes.map(n=>n.textContent)).toEqual(["Truncated: showing limited data",note,"Annotation service scope is limited."]);
 for(const n of notes){expect(n.style.fontSize).toBe("var(--mantine-font-size-xs)");expect(n.style.color).toBe("var(--mantine-color-dimmed)");}
 expect(host.textContent).not.toContain("Showing 2 rows.");
});

it("SQL sparkline feedback does not repeat as a footer",async()=>{
 const p:Panel={id:"t",title:"Table",viz:"table",sql:"SELECT 1 AS n",options:{columns:[{field:"n",format:"sparkline"}]}};
 await mount(<PanelCard panel={p} title={p.title} result={{...result,frame:{columns:[{name:"n",type:"number",role:"measure"}],values:[[1]],rows:1}}} loading={false} height={350} group="g" editing={false} agentAvailable={false} onView={()=>{}} onCopyLink={()=>{}} onExplain={()=>{}}/>,false);
 expect(host.textContent?.split("Sparkline requires an array column")).toHaveLength(2);
});
