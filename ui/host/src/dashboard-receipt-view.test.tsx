import { savedReceipt, invalidReceipt, correctedReceipt, savedInvalidReceipt } from "./catalog/fixtures";
import { createRootRoute, createRoute, createRouter, RouterProvider, createMemoryHistory } from "@tanstack/react-router";
import type { BuildReceipt } from "./dashboard-receipt";
import { MantineProvider } from "@mantine/core";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { DashboardReceiptView } from "./dashboard-receipt-view";
import { receiptForTurn } from "./dashboard-receipt";
import { build, call, user, result, saved } from "../tests/dashboard-receipts";

function view(receipt:BuildReceipt, running=false, initialExpanded=false, onFix?: (prompt: string) => void) {
 const route=createRootRoute({component:()=> <DashboardReceiptView receipt={receipt} running={running} awaitingAnswer={running} initialExpanded={initialExpanded} onFix={onFix}/>});
 const dashboard=createRoute({getParentRoute:()=>route,path:'/dashboards/$dashboardId',component:()=>null});
 const router=createRouter({routeTree:route.addChildren([dashboard]),history:createMemoryHistory({initialEntries:['/']})});
 return <MantineProvider><RouterProvider router={router}/></MantineProvider>;
}
it.each([
 ["Saved",savedReceipt,false,false], ["Details",savedReceipt,false,true],
 ["Building",{...savedReceipt,saved:undefined},true,false], ["Invalid Panel",invalidReceipt,false,false],
 ["Corrected",correctedReceipt,false,false], ["Saved with invalid panel",savedInvalidReceipt,false,false],
] as const)("renders valid receipt markup for %s before and after disclosure",async (_name,receipt,running,expanded)=>{
 const error=vi.spyOn(console,"error").mockImplementation(()=>undefined);
 const host=document.createElement("div");document.body.append(host);const root=createRoot(host);
 try {await act(async()=>root.render(view(receipt,running,expanded)));
 const assertMarkup=()=>{expect(host.querySelector("p div,p ul,p ol,button button")).toBeNull();expect(error.mock.calls.filter(args=>/cannot (?:be|contain)|descendant|validateDOMNesting/.test(args.join(" ")))).toEqual([]);};
 assertMarkup();
 await act(async()=>host.querySelector<HTMLButtonElement>("button[aria-expanded]")!.click());assertMarkup();
 if(receipt===invalidReceipt){const rows=[...host.querySelectorAll("[data-build-receipt] div")];expect(rows.some(row=>row.textContent?.startsWith("p95 latencyOK"))).toBe(true);}
 }finally{await act(async()=>root.unmount());host.remove();error.mockRestore();}
});
it('renders one quiet status, safe chips, exact saved-version link and keyboard details', async () => {
 const host=document.createElement('div');document.body.append(host);const root=createRoot(host);
 try {
  await act(async()=>root.render(view(receiptForTurn(build(),'u')!)));
  expect(host.querySelectorAll('[role="status"]')).toHaveLength(1);
  expect(host.textContent).toContain('Saved v2 · 1 panel · Checked in 1.2 s');
  expect(host.textContent).toContain('Changed Latency: thresholds');expect(host.textContent).toContain('Layout adjusted');
  expect(host.querySelector('img')).toBeNull();
  const link=host.querySelector('a')!;expect(link.getAttribute('href')).toBe('/dashboards/board');expect(link.textContent).toBe('Open dashboard');
  const details=host.querySelector<HTMLButtonElement>('button[aria-expanded]')!;expect(details.getAttribute('aria-expanded')).toBe('false');
  details.focus();expect(document.activeElement).toBe(details);
  await act(async()=>details.click());expect(details.getAttribute('aria-expanded')).toBe('true');
  expect(host.textContent?.match(/(?:Saved v|saved version |saved v)2/g)).toHaveLength(1);
  expect(host.textContent).toContain('Unknown field');
  expect(host.textContent).toContain('LatencyOK');
  expect(host.textContent).not.toContain('Preview:');
 }finally{await act(async()=>root.unmount());host.remove();}
});
it('shows unchanged panel titles in a rename-only save receipt',async()=>{
 const panel={id:'p95_by_operation',title:'P95 by operation'};
 const messages=[user(),call('rename','edit_dashboard',{id:'board',operations:[{op:'rename',name:'Renamed'}]}),result('rename',{...saved,dashboard:{...saved.dashboard,name:'Renamed',spec:{panels:[panel]}},receipt:{...saved.receipt,changes:[],dashboard_fields:['name'],save_check:{...saved.receipt.save_check,panels:[{id:panel.id,status:'ok',rows:1}]}}})];
 const host=document.createElement('div');const root=createRoot(host);
 try{await act(async()=>root.render(view(receiptForTurn(messages,'u')!)));
 await act(async()=>host.querySelector<HTMLButtonElement>('button[aria-expanded]')!.click());
 expect(host.textContent).toContain('P95 by operationOK');expect(host.textContent).not.toContain('p95_by_operation');
 }finally{await act(async()=>root.unmount());}
});
it.each(['P95 by operation',undefined])('shows one correction chip per panel with title %s and no spec paths',async title=>{
 const panels=[{id:'p95_by_operation',...(title?{title}:{})}];
 const messages=[user(),call('bad','preview_panels',{panels}),result('bad',{panels:[{id:'p95_by_operation',status:'invalid',problems:[{path:'query.sort',message:'Invalid sort'},{path:'panels[0].query.by',message:'Invalid grouping'}]}]}),call('fixed','preview_panels',{panels}),result('fixed',{panels:[{id:'p95_by_operation',status:'ok'}]})];
 const receipt=receiptForTurn(messages,'u')!;
 expect(receipt.corrections).toHaveLength(2);
 const host=document.createElement('div');const root=createRoot(host);
 try{await act(async()=>root.render(view(receipt)));
 const label=title ?? 'p95_by_operation';
 const chips=host.querySelector('[data-edit-chips]')!;
 expect(chips.querySelectorAll('[title]')).toHaveLength(1);expect(chips.textContent).toBe(`Fixed ${label}`);
 await act(async()=>host.querySelector<HTMLButtonElement>('button[aria-expanded]')!.click());
 expect(host.textContent).toContain(`Fixed ${label}. Invalid sort`);expect(host.textContent).toContain(`Fixed ${label}. Invalid grouping`);
 expect(host.textContent).toContain(`${label}OK`);
 expect(host.textContent).not.toContain('query.sort');expect(host.textContent).not.toContain('panels[');
 }finally{await act(async()=>root.unmount());}
});
it('keeps unchecked/error/empty explanations visible with details collapsed', async()=>{
 const messages=build();messages[messages.length-1]=result('save',{...saved,receipt:{...saved.receipt,save_check:{checked:false,reason:'Timed out',elapsed_ms:8000,panels:[{id:'latency',status:'empty',rows:0,diagnosis:'No matching events'}]}}});
 const host=document.createElement('div');document.body.append(host);const root=createRoot(host);
 try{await act(async()=>root.render(view(receiptForTurn(messages,'u')!)));
 expect(host.textContent).toContain('Timed out');expect(host.textContent).toContain('No matching events');expect(host.textContent).not.toContain('Checked in');
 expect(host.querySelector('button[aria-expanded="true"]')).toBeNull();
 }finally{await act(async()=>root.unmount());host.remove();}
});

it("shows progress without stage labels while the dashboard is running", async () => {
 const messages=build();messages.pop();const receipt=receiptForTurn(messages,'u')!;
 const host=document.createElement('div');const root=createRoot(host);
 try {
   await act(async()=>root.render(view(receipt,true)));
   expect(host.querySelector('[data-build-running]')).not.toBeNull();
   expect(host.querySelector('[data-receipt-attention]')).toBeNull();
   expect(host.textContent).not.toMatch(/incomplete|unobserved/);
 } finally {await act(async()=>root.unmount());}
});

it.each(['create_dashboard','edit_dashboard'])('renders interrupted %s with muted outcome-unknown text',async name=>{
 const receipt=receiptForTurn([user(),call('save',name),result('save',{error:{code:'interrupted',message:'Tool execution was interrupted. The save may have completed.'}},'interrupted')],'u')!;
 const host=document.createElement('div');const root=createRoot(host);
 try{await act(async()=>root.render(view(receipt)));
 const notice=Array.from(host.querySelectorAll<HTMLElement>('[data-receipt-attention]')).find(el=>el.textContent==='The save was interrupted. It may still have completed.');
 expect(notice).toBeDefined();expect(notice!.style.color).toBe('var(--mantine-color-dimmed)');expect(notice!.getAttribute('role')).not.toBe('alert');
 expect(host.textContent).not.toMatch(/Save failed|not saved/);
 expect(host.textContent?.match(/save was interrupted/g)).toHaveLength(1);
 }finally{await act(async()=>root.unmount());}
});
it('lists a failed attempt as retried in Details beside the proven save',async()=>{
 const receipt=receiptForTurn([user(),call('failed','edit_dashboard'),result('failed',{error:'stale'}),call('retry','edit_dashboard'),result('retry',saved)],'u')!;
 const host=document.createElement('div');const root=createRoot(host);
 try{await act(async()=>root.render(view(receipt)));expect(host.textContent).toContain('Saved v2');
 await act(async()=>host.querySelector<HTMLButtonElement>('button[aria-expanded]')!.click());
 expect(host.textContent).toContain('Saved after retrying.');expect(host.textContent).not.toContain('failed');
 }finally{await act(async()=>root.unmount());}
});

it('uses milliseconds for short checks and singular counts', async () => {
 const receipt=receiptForTurn(build(),'u')!;
 receipt.saved!.receipt.save_check.elapsed_ms=24;
 receipt.saved!.receipt.save_check.panels[0].rows=1;
 const host=document.createElement('div');const root=createRoot(host);
 try { await act(async()=>root.render(view(receipt))); await act(async()=>host.querySelector<HTMLButtonElement>('button[aria-expanded]')!.click());
 expect(host.textContent).toContain('Checked in 24 ms'); expect(host.textContent).toContain('1 row'); expect(host.textContent).not.toContain('1 rows');
 } finally {await act(async()=>root.unmount());}
});

it.each([invalidReceipt, savedInvalidReceipt])("gives each invalid panel one cause and a repair action", async receipt => {
 const host=document.createElement('div');document.body.append(host);const root=createRoot(host);
 const onFix=vi.fn();
 try {
   await act(async()=>root.render(view(receipt,false,true,onFix)));
   expect(host.textContent?.match(/Unknown field “request_total”/g)).toHaveLength(1);
   expect(host.querySelector('[role="status"]')?.textContent).toContain("Couldn't build 1 of 4 panels");
   expect(host.textContent).not.toMatch(/Validation:|Preview:|unobserved/);
   const button = [...host.querySelectorAll("button")].find(candidate => candidate.textContent === "Ask Pitot to fix it");
   expect(button).toBeTruthy();
   await act(async () => button?.click());
   expect(onFix).toHaveBeenCalledWith(expect.stringContaining("Requests: Unknown field “request_total”."));
 } finally {await act(async()=>root.unmount());host.remove();}
});
