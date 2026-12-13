import { expect, it } from "vitest";
import { readFileSync, existsSync } from "node:fs";
import { chartThemeFor, gaugeOption, timeseriesOption } from "../../../panels/compile";
import { withAnnotations } from "../../../panels/annotations";
import type { Frame } from "../../../panels/types";
it.each([{width:220,height:140},{width:500,height:300},{width:159,height:56}])("renders only a linear meter at %o", size => {
  const option = gaugeOption({id:"g",title:"G",viz:"gauge",min:0,max:100,thresholds:[{value:50,status:"warn"},{value:80,status:"bad"}]},75,chartThemeFor(false),undefined,size) as any;
  expect(option.series).toEqual([]);
  const graphics = option.graphic;
  expect(graphics.find((g:any) => g.id === "gauge-track").shape.height).toBe(10);
  expect(graphics.find((g:any) => g.id === "gauge-marker")).toBeDefined();
  expect(graphics.find((g:any) => g.id === "gauge-fill").shape.width).toBeCloseTo((size.width - 8) * .75);
  const bands = graphics.filter((g:any)=>g.type === "rect" && !g.id);
  expect(bands).toHaveLength(2);
  expect(bands[0].shape.x).toBe(4 + (size.width - 8) * .5);
  expect(bands[0].shape.width).toBeCloseTo((size.width - 8) * .3);
  expect(bands[1].shape.x + bands[1].shape.width).toBeCloseTo(size.width - 4);
  expect(graphics.indexOf(bands[1])).toBeLessThan(graphics.findIndex((g:any) => g.id === "gauge-fill"));
  expect(graphics.filter((g:any)=>g.type === "text").map((g:any)=>g.style.text)).toEqual(expect.arrayContaining(["0","100"]));
});
it("keeps the non-healthy range visible from the start of a higher-is-better scale", () => {
  const theme = chartThemeFor(true);
  const option = gaugeOption({id:"g",title:"G",viz:"gauge",min:10,max:30,better:"higher",thresholds:[{value:20,status:"warn"}]},15,theme,
    undefined,{width:208,height:40}) as any;
  const band = option.graphic.find((g:any) => g.type === "rect" && !g.id);
  const fill = option.graphic.find((g:any) => g.id === "gauge-fill");
  expect(band).toMatchObject({shape:{x:4,width:100},style:{fill:theme.status.warn}});
  expect(fill.shape.width).toBe(50);
});
it("draws only current named overlays and preserves the previous Other count", () => {
  const f = (names:string[]):Frame => ({rows:names.length,columns:[{name:"time",type:"time",role:"time"},{name:"service",type:"string",role:"dimension"},{name:"count",type:"number",role:"measure"}],values:[names.map(()=>1000),names,names.map(name=>name.startsWith("Other")?Number(name.match(/\d+/)![0]):1)]});
  const option = timeseriesOption({id:"p",title:"P",viz:"timeseries"},{id:"p",status:"ok",elapsed_ms:1,frame:f(["A","B","Other (5)"]),previous:f(["X","B","Other (4)"]),shift_ms:1000},chartThemeFor(false)) as any;
  expect(option.series.map((s:any)=>s.name)).toEqual(["A","B","Other (5)","B · previous","Other (4) · previous"]);
  expect(option.series.find((s:any)=>s.name === "Other (5)").data).toEqual([[1000,5]]);
  expect(option.series.find((s:any)=>s.name === "Other (4) · previous").data).toEqual([[2000,4]]);
});
it("removes superseded registrations, status chip and invisible annotation geometry", () => {
  expect(existsSync("src/dashboards/status-chip.tsx")).toBe(false);
  const canvas = readFileSync("src/dashboards/echart-canvas.tsx","utf8");
  expect(canvas).not.toMatch(/GraphChart|GaugeChart|anomalyNames/);
  const option = withAnnotations({series:[{type:"line"}],grid:{}},{id:"p",title:"P",viz:"timeseries"},{id:"p",status:"ok",elapsed_ms:1,from_ms:0,to_ms:10000},{deploys:[{namespace:"",service:"A",version:"v",at:new Date(1000).toISOString()}],anomalies:[]},{},chartThemeFor(false)) as any;
  expect(option.series[0].markLine).toBeUndefined();
  expect(option.deployMarkers[0].time).toBe(1000);
});
